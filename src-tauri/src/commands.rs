//! 全部 Tauri 命令处理器（对应指南 §6.1 命令清单）
//! 命令名与 frontend-bridge.js 中的 invoke 一一对应。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use std::fs;

use crate::fs_io;
use crate::recent;

/// 退出确认状态：前端确认"保存/不保存"后置 true，关闭事件据此放行（避免无限循环）
pub static QUIT_APPROVED: AtomicBool = AtomicBool::new(false);

pub fn set_quit_approved(v: bool) { QUIT_APPROVED.store(v, Ordering::SeqCst); }
pub fn quit_approved() -> bool { QUIT_APPROVED.load(Ordering::SeqCst) }

/// 启动握手：前端初始化时取走命令行待打开文件（无则 None）
/// 替代旧的"延迟 1.5s emit app_open_file"，消除启动后先渲染欢迎页再跳目标文件的闪现
#[tauri::command]
pub fn app_take_pending_file() -> Option<String> {
    crate::PENDING_FILE.lock().ok().and_then(|mut g| g.take())
}

/// 启动打点：前端关键阶段上报（MD_EDIT_BOOT_LOG=1 时落盘 %TEMP%\mdedit-boot.log）
#[tauri::command]
pub fn app_boot_mark(msg: String) {
    crate::boot_log(&msg);
}

/// 显示主窗口：首帧渲染完成后由前端调用（自定义命令不受 ACL 限制，
/// 替代前端 __TAURI__.window.show() —— 该路径受 core:window:allow-show 约束曾静默失效）
#[tauri::command]
pub fn app_show_window(window: tauri::WebviewWindow) {
    crate::boot_log(&format!(
        "app_show_window: before is_visible={:?}",
        window.is_visible()
    ));
    let _ = window.show();
    crate::boot_log(&format!(
        "app_show_window: after is_visible={:?}",
        window.is_visible()
    ));
    let _ = window.set_focus();
}

// ---------- 数据结构 ----------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResult {
    pub canceled: bool,
    pub saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fileName: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn basename(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveArgs {
    #[serde(default)]
    pub path: Option<String>,
    pub content: String,
    #[serde(default = "default_encoding")]
    pub encoding: String,
    #[serde(default)]
    pub bom: bool,
    // 另存为对话框的默认文件名（前端传当前文档名）
    #[serde(default)]
    pub filename: Option<String>,
}
fn default_encoding() -> String { "UTF-8".to_string() }

// ---------- 打开文件 ----------

fn read_file_result(app: &AppHandle, path: &str) -> FileResult {
    match fs::read(path) {
        Ok(bytes) => {
            let decoded = fs_io::read_bytes(&bytes);
            let recent_list = recent::push(app, path);
            emit_recent(app, &recent_list);
            FileResult {
                canceled: false,
                saved: true,
                path: Some(path.to_string()),
                fileName: Some(basename(path)),
                content: Some(decoded.content),
                encoding: Some(decoded.encoding),
                bom: Some(decoded.bom),
                error: None,
            }
        }
        Err(e) => {
            FileResult { canceled: false, saved: false, path: Some(path.to_string()), fileName: Some(basename(path)), content: None, encoding: None, bom: None, error: Some(e.to_string()) }
        }
    }
}

#[tauri::command]
pub fn dialog_open_file(app: AppHandle, window: WebviewWindow) -> FileResult {
    use tauri_plugin_dialog::DialogExt;
    // 打开对话框是异步阻塞的，这里用 block_on 内部起线程由前端 await。
    // 用 dialog 插件的 file() + blocking pick 需要运行时。简化：使用 pick file 原生 API。
    let picked = window.dialog().file()
        .add_filter("Markdown/文本", &["md", "markdown", "mdown", "txt"])
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();
    match picked {
        Some(path) => {
            let p = path.into_path().ok();
            let p = p.map(|pb| pb.to_string_lossy().to_string());
            match p {
                Some(p2) if recent::is_existing_file(&p2) => read_file_result(&app, &p2),
                _ => FileResult { canceled: true, saved: false, path: p, fileName: None, content: None, encoding: None, bom: None, error: None },
            }
        }
        None => FileResult { canceled: true, saved: false, path: None, fileName: None, content: None, encoding: None, bom: None, error: None },
    }
}

#[tauri::command]
pub fn dialog_open_recent(app: AppHandle, path: String) -> FileResult {
    if recent::is_existing_file(&path) {
        read_file_result(&app, &path)
    } else {
        FileResult { canceled: false, saved: false, path: Some(path.clone()), fileName: Some(basename(&path)), content: None, encoding: None, bom: None, error: Some("文件不存在".to_string()) }
    }
}

pub(crate) fn save_bytes(app: &AppHandle, path: String, content: &str, encoding: &str, bom: bool) -> FileResult {
    let enc = fs_io::normalize_encoding(encoding);
    let bytes = fs_io::encode_bytes(content, &enc, bom);
    match fs::write(&path, &bytes) {
        Ok(()) => {
            // 写入后加入最近文件并广播
            let list = recent::push(app, &path);
            emit_recent(app, &list);
            let name = basename(&path);
            FileResult { canceled: false, saved: true, path: Some(path), fileName: Some(name), content: None, encoding: Some(enc), bom: Some(bom), error: None }
        }
        Err(e) => {
            let name = basename(&path);
            FileResult { canceled: false, saved: false, path: Some(path), fileName: Some(name), content: None, encoding: None, bom: None, error: Some(e.to_string()) }
        }
    }
}

#[tauri::command]
pub fn dialog_save_file(app: AppHandle, window: WebviewWindow, args: SaveArgs) -> FileResult {
    match args.path {
        Some(p) if !p.is_empty() && recent::is_existing_file(&p) => save_bytes(&app, p, &args.content, &args.encoding, args.bom),
        _ => dialog_save_file_as(app, window, args),
    }
}

#[tauri::command]
pub fn dialog_save_file_as(app: AppHandle, window: WebviewWindow, args: SaveArgs) -> FileResult {
    use tauri_plugin_dialog::DialogExt;
    let default_name = args.filename.clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "未命名.md".to_string());
    let picked = window.dialog().file()
        .add_filter("Markdown/文本", &["md", "markdown", "mdown", "txt"])
        .add_filter("所有文件", &["*"])
        .set_file_name(default_name)
        .blocking_save_file();
    match picked {
        Some(path) => {
            if let Ok(pb) = path.into_path() {
                save_bytes(&app, pb.to_string_lossy().to_string(), &args.content, &args.encoding, args.bom)
            } else {
                FileResult { canceled: true, saved: false, path: Some(args.path.clone().unwrap_or_default()), fileName: None, content: None, encoding: None, bom: None, error: None }
            }
        }
        None => FileResult { canceled: true, saved: false, path: Some(args.path.clone().unwrap_or_default()), fileName: None, content: None, encoding: None, bom: None, error: None },
    }
}

// ---------- 应用信息 ----------

#[tauri::command]
pub fn app_get_recent(app: AppHandle) -> Vec<String> {
    recent::load(&app)
}

#[tauri::command]
pub fn app_get_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub fn dialog_confirm_exit(window: WebviewWindow, file_name: String) -> i32 {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    // 0=取消/关闭 1=不保存 2=保存
    let title = if file_name.is_empty() { "未命名文件" } else { &file_name };
    let result = window.dialog()
        .message(format!("是否保存对「{title}」的更改？"))
        .title("未保存的更改")
        .kind(MessageDialogKind::Warning)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("保存".into(), "不保存".into()))
        .blocking_show();
    // blocking_show 返回 bool：true=主按钮(保存)，false=取消按钮(不保存)
    if result { 2 } else { 1 }
}

// ---------- 视图 ----------
// WebView2 缩放/DevTools 通过窗口 webview 接口操作。

#[tauri::command]
pub fn view_toggle_devtools(window: WebviewWindow) {
    #[cfg(debug_assertions)]
    {
        let _ = window.open_devtools();
    }
}

// 菜单缩放百分比跟踪（100 = 实际大小）。tauri 2 无读取缩放 API，故本地记录；
// WebView 原生缩放与 Ctrl+滚轮同体系，set_zoom 后两者状态一致。
static ZOOM_PCT: AtomicU32 = AtomicU32::new(100);

#[tauri::command]
pub fn view_zoom_in(window: WebviewWindow) {
    // 缩放由前端 CSS 实现（只缩放内容区，标题栏/状态栏不动）；后端仅记录并广播
    let next = (ZOOM_PCT.load(Ordering::SeqCst) + 10).min(300);
    ZOOM_PCT.store(next, Ordering::SeqCst);
    let _ = window.emit("zoom_changed", next);
}
#[tauri::command]
pub fn view_zoom_out(window: WebviewWindow) {
    let next = (ZOOM_PCT.load(Ordering::SeqCst).max(40)) - 10;
    ZOOM_PCT.store(next, Ordering::SeqCst);
    let _ = window.emit("zoom_changed", next);
}
#[tauri::command]
pub fn view_reset_zoom(window: WebviewWindow) {
    ZOOM_PCT.store(100, Ordering::SeqCst);
    let _ = window.emit("zoom_changed", 100);
}
// 同步前端检测到的原生缩放（Ctrl+滚轮）到后端记录；WebView 已自行缩放，此处不重复 set_zoom
#[tauri::command]
pub fn view_sync_zoom(window: WebviewWindow, pct: u32) {
    let p = pct.clamp(30, 300);
    ZOOM_PCT.store(p, Ordering::SeqCst);
    let _ = window.emit("zoom_changed", p);
}
#[tauri::command]
pub fn view_toggle_fullscreen(window: WebviewWindow) {
    let is = window.is_fullscreen().unwrap_or(false);
    let _ = window.set_fullscreen(!is);
}

// ---------- 编辑 ----------

#[tauri::command]
pub fn edit_read_clipboard() -> Option<String> {
    arboard::Clipboard::new()
        .ok()
        .and_then(|mut c| c.get_text().ok())
}

/// 粘贴图片落盘：读取剪贴板位图，保存 PNG 到文档所在目录的 image 子目录，
/// 返回 Markdown 相对引用路径（image/img_时间戳.png）；剪贴板无图片时 Ok(None)
#[tauri::command]
pub fn save_clipboard_image(doc_path: String) -> Result<Option<String>, String> {
    let mut clip = arboard::Clipboard::new()
        .map_err(|e| format!("无法访问剪贴板: {}", e))?;
    let img = match clip.get_image() {
        Ok(i) => i,
        Err(arboard::Error::ContentNotAvailable) => return Ok(None),
        Err(e) => return Err(format!("读取剪贴板图片失败: {}", e)),
    };

    let dir = std::path::Path::new(&doc_path)
        .parent()
        .ok_or_else(|| "无法定位文档目录".to_string())?
        .join("image");
    fs::create_dir_all(&dir).map_err(|e| format!("创建 image 目录失败: {}", e))?;

    // 时间戳文件名；同一秒内多次粘贴时追加序号避免覆盖
    let base = chrono::Local::now().format("img_%Y%m%d_%H%M%S").to_string();
    let mut path = dir.join(format!("{}.png", base));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{}_{}.png", base, n));
        n += 1;
    }

    // arboard 返回 RGBA；宽高异常或数据不完整时 from_raw 返回 None
    let rgba = image::RgbaImage::from_raw(img.width as u32, img.height as u32, img.bytes.into_owned())
        .ok_or_else(|| "图片数据异常".to_string())?;
    rgba.save_with_format(&path, image::ImageFormat::Png)
        .map_err(|e| format!("保存 PNG 失败: {}", e))?;

    let name = path.file_name().unwrap().to_string_lossy().to_string();
    Ok(Some(format!("image/{}", name)))
}

/// 插入本地图片（v8.0.0）：弹原生选图对话框，复制到文档同级 image/ 目录，
/// 返回 Markdown 相对引用路径（image/文件名）；用户取消返回 Ok(None)。
/// 与 save_clipboard_image 同一目录规则，粘贴与选文件插入的图片位置一致。
#[tauri::command]
pub fn pick_copy_image(window: WebviewWindow, doc_path: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = window.dialog().file()
        .add_filter("图片", &["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg"])
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();
    let src = match picked {
        Some(p) => p.into_path().map_err(|_| "无法解析所选文件路径".to_string())?,
        None => return Ok(None),
    };

    let dir = std::path::Path::new(&doc_path)
        .parent()
        .ok_or_else(|| "无法定位文档目录".to_string())?
        .join("image");
    fs::create_dir_all(&dir).map_err(|e| format!("创建 image 目录失败: {}", e))?;

    let base = chrono::Local::now().format("img_%Y%m%d_%H%M%S").to_string();
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("png").to_lowercase();
    let mut path = dir.join(format!("{}.{}", base, ext));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{}_{}.{}", base, n, ext));
        n += 1;
    }

    fs::copy(&src, &path).map_err(|e| format!("复制图片失败: {}", e))?;
    let name = path.file_name().unwrap().to_string_lossy().to_string();
    Ok(Some(format!("image/{}", name)))
}

// ---------- PDF 导出 ----------

/// 导出预览区为 PDF：前端弹保存对话框选路径后，用 WebView2 原生 PrintToPdf 渲染。
/// 渲染管线来自系统 WebView2 运行时（Edge 共用组件），不增加任何打包体积；
/// 只导出预览区靠 styles.css 的 @media print 样式隔离。
#[tauri::command]
pub fn export_pdf(window: WebviewWindow, default_name: String) -> FileResult {
    use tauri_plugin_dialog::DialogExt;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_7, ICoreWebView2Environment6,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use std::sync::mpsc;
    use std::time::Duration;
    use windows_core::{Interface, HSTRING};

    fn canceled_result() -> FileResult {
        FileResult { canceled: true, saved: false, path: None, fileName: None, content: None, encoding: None, bom: None, error: None }
    }

    let name = if default_name.trim().is_empty() { "文档.pdf".to_string() } else { default_name };
    let picked = window.dialog().file()
        .add_filter("PDF 文档", &["pdf"])
        .set_file_name(&name)
        .blocking_save_file();
    let path = match picked {
        Some(p) => match p.into_path() {
            Ok(pb) => pb.to_string_lossy().to_string(),
            Err(_) => return canceled_result(),
        },
        None => return canceled_result(),
    };

    let (tx_done, rx_done) = mpsc::channel::<Result<(), String>>();
    let path2 = path.clone();
    let sched = window.with_webview(move |wv| {
        // PrintToPdf 是异步操作：完成回调持有 handler/settings 引用，必须在主线程
        // 泵消息等待完成（wry 同款模式），让局部变量存活到回调结束，避免 use-after-free
        let result = (|| -> Result<(), String> {
            unsafe {
                let core = wv.controller().CoreWebView2().map_err(|e| e.to_string())?;
                let core7: ICoreWebView2_7 = core.cast().map_err(|e| e.to_string())?;
                // A4 纵向 + 0.4in 页边距，打印背景色（代码块/表格底纹保留）
                let env6: ICoreWebView2Environment6 = wv.environment().cast().map_err(|e| e.to_string())?;
                let settings = env6.CreatePrintSettings().map_err(|e| e.to_string())?;
                settings.SetPageWidth(8.27).map_err(|e| e.to_string())?;
                settings.SetPageHeight(11.69).map_err(|e| e.to_string())?;
                settings.SetMarginTop(0.4).map_err(|e| e.to_string())?;
                settings.SetMarginBottom(0.4).map_err(|e| e.to_string())?;
                settings.SetMarginLeft(0.4).map_err(|e| e.to_string())?;
                settings.SetMarginRight(0.4).map_err(|e| e.to_string())?;
                settings.SetShouldPrintBackgrounds(true.into()).map_err(|e| e.to_string())?;
                let (tx, rx) = mpsc::channel::<(Option<String>, bool)>();
                let handler = PrintToPdfCompletedHandler::create(Box::new(move |error_code, ok| {
                    let _ = tx.send((error_code.err().map(|e| e.to_string()), ok));
                    Ok(())
                }));
                core7.PrintToPdf(&HSTRING::from(&path2), &settings, &handler)
                    .map_err(|e| e.to_string())?;
                match webview2_com::wait_with_pump(rx) {
                    Ok((None, true)) => Ok(()),
                    Ok((err, _)) => Err(err.unwrap_or_else(|| "PDF 生成失败".to_string())),
                    Err(_) => Err("内部通信失败".to_string()),
                }
            }
        })();
        let _ = tx_done.send(result);
    });
    if let Err(e) = sched {
        return FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e.to_string()) };
    }
    match rx_done.recv_timeout(Duration::from_secs(120)) {
        Ok(Ok(())) => {
            let name = basename(&path);
            FileResult { canceled: false, saved: true, path: Some(path), fileName: Some(name), content: None, encoding: None, bom: None, error: None }
        }
        Ok(Err(e)) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e) },
        Err(_) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some("导出超时".to_string()) },
    }
}

// ---------- MD 导出 Word 文档 ----------

/// 保存对话框选择 .docx 输出路径，前端生成的 docx（base64）解码后写盘。
/// 与 export_pdf 同模式：对话框 + 结果统一走 FileResult。
#[tauri::command]
pub fn export_docx_save(window: WebviewWindow, default_name: String, docx_b64: String) -> FileResult {
    use tauri_plugin_dialog::DialogExt;
    let name = if default_name.trim().is_empty() { "文档.docx".to_string() } else { default_name };
    let picked = window.dialog().file()
        .add_filter("Word / WPS 文档 (*.docx)", &["docx"])
        .set_file_name(&name)
        .blocking_save_file();
    let path = match picked {
        Some(p) => match p.into_path() {
            Ok(pb) => pb.to_string_lossy().to_string(),
            Err(_) => return FileResult { canceled: true, saved: false, path: None, fileName: None, content: None, encoding: None, bom: None, error: None },
        },
        None => return FileResult { canceled: true, saved: false, path: None, fileName: None, content: None, encoding: None, bom: None, error: None },
    };
    use base64::Engine as _;
    match base64::engine::general_purpose::STANDARD.decode(&docx_b64) {
        Ok(bytes) => match fs::write(&path, &bytes) {
            Ok(_) => FileResult { canceled: false, saved: true, path: Some(path.clone()), fileName: Some(basename(&path)), content: None, encoding: None, bom: None, error: None },
            Err(e) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e.to_string()) },
        },
        Err(e) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(format!("docx 数据解码失败: {}", e)) },
    }
}

// ---------- 窗口 ----------

#[tauri::command]
pub fn window_set_title(window: WebviewWindow, title: String) {
    let _ = window.set_title(&title);
}

#[tauri::command]
pub fn win_minimize(window: WebviewWindow) { let _ = window.minimize(); }
#[tauri::command]
pub fn win_maximize(window: WebviewWindow) {
    let is_max = window.is_maximized().unwrap_or(false);
    if is_max { let _ = window.unmaximize(); } else { let _ = window.maximize(); }
}
#[tauri::command]
pub fn win_close(window: WebviewWindow) { let _ = window.close(); }

// ---------- 退出 ----------

/// 前端确认退出（保存或不保存后调用）：置批准标记并真正关闭窗口。
/// 先隐藏窗口再销毁——窗口立即消失，销毁阶段偶发的延迟（大文档/大量图片时
/// WebView 渲染进程回收较慢）不会被用户感知
#[tauri::command]
pub fn app_quit_approved(window: WebviewWindow) {
    set_quit_approved(true);
    let _ = window.hide();
    let _ = window.close();
}

/// 前端取消退出：清除批准标记
#[tauri::command]
pub fn app_quit_canceled() {
    set_quit_approved(false);
}

// ---------- 辅助：最近文件事件 ----------

fn emit_recent(app: &AppHandle, list: &[String]) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit("recent_updated", list.to_vec());
    }
}

// ---------- 默认 MD 文件关联 ----------
// 通过 HKCU\Software\Classes 注册本程序为 .md/.markdown/.mdown/.txt 的打开程序（仅当前用户，无需管理员）。
// 关联 ProgID：mdeditor.md

const ASSOC_PROGID: &str = "mdeditor.md";
const ASSOC_EXTS: [&str; 4] = [".md", ".markdown", ".mdown", ".txt"];

fn assoc_exe_path() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 建立 mdeditor.md ProgID 及 .md/.markdown/.mdown/.txt 关联（指向本程序 exe）
fn write_assoc() -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let exe = assoc_exe_path();
    if exe.is_empty() {
        return Err("无法确定程序路径".into());
    }
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (classes, _) = hkcu
        .create_subkey("Software\\Classes")
        .map_err(|e| e.to_string())?;

    // 1) ProgID：mdeditor.md -> (default=MD编辑器文档) + DefaultIcon + shell/open/command
    let progid_path = format!("{}\\shell\\open\\command", ASSOC_PROGID);
    let (progid, _) = classes
        .create_subkey(&progid_path)
        .map_err(|e| e.to_string())?;
    let cmd: &str = &format!("\"{}\" \"%1\"", exe);
    progid.set_value("", &cmd).map_err(|e| e.to_string())?;

    let icon_path = format!("{}\\DefaultIcon", ASSOC_PROGID);
    let (icon, _) = classes.create_subkey(&icon_path).map_err(|e| e.to_string())?;
    let icon_val: &str = &format!("\"{}\",0", exe);
    icon.set_value("", &icon_val).map_err(|e| e.to_string())?;

    // 2) 扩展名 -> ProgID
    for ext in ASSOC_EXTS {
        let (key, _) = classes.create_subkey(ext).map_err(|e| e.to_string())?;
        let value: &str = ASSOC_PROGID;
        key.set_value("", &value).map_err(|e| e.to_string())?;
    }
    let _ = icon;

    Ok(())
}

/// 移除本程序建立的关联
fn remove_assoc() -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let classes = hkcu
        .open_subkey("Software\\Classes")
        .map_err(|e| e.to_string())?;

    // 移除 ProgID，仅当确实是我们的 mdeditor.md
    if let Ok(v) = classes.get_value::<String, _>("") {
        // 无操作：ProgID 本身不带默认值
        let _ = v;
    }
    let _ = classes.delete_subkey_all(ASSOC_PROGID);

    // 仅当扩展名当前指向我们的 ProgID 时才删除扩展名键
    for ext in ASSOC_EXTS {
        if let Ok(cur) = classes.get_value::<String, _>(ext) {
            if cur == ASSOC_PROGID {
                let _ = classes.delete_subkey_all(ext);
            }
        }
    }

    Ok(())
}

/// 设为默认 md 编辑器（写关联注册表）
#[tauri::command]
pub fn set_default_md_assoc() -> Result<bool, String> {
    write_assoc()?;
    Ok(true)
}

/// 取消默认 md 编辑器（移除本程序建立的关联）
#[tauri::command]
pub fn clear_default_md_assoc() -> Result<bool, String> {
    remove_assoc()?;
    Ok(true)
}

// ---------- 图片读取（渲染 md 内相对路径图片） ----------

/// 读取本地图片文件的原始字节，供前端转为 data URL 显示。
/// 返回 Vec<u8>（Tauri 序列化为 JSON 数字数组）；文件不存在返回空数组。
#[tauri::command]
pub fn read_image_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| e.to_string())
}

// ---------- 外链系统浏览器打开（v6.0.1） ----------

/// 通过系统默认浏览器打开外部 http(s) 链接，避免 WebView2 应用内导航。
/// 仅允许 http/https 协议，其他协议一律拒绝。
#[tauri::command]
pub fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let lower = url.to_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("仅支持 http/https 协议的外部链接".into());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}