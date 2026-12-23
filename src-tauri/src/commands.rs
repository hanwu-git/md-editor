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
pub async fn export_pdf(window: WebviewWindow, default_name: String) -> FileResult {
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
    // 异步保存对话框：不阻塞主线程（主线程必须持续跑消息循环，WebView2 打印完成回调才能送达）
    let (tx_pick, mut rx_pick) = tauri::async_runtime::channel::<Option<String>>(1);
    window.dialog().file()
        .add_filter("PDF 文档", &["pdf"])
        .set_file_name(&name)
        .save_file(move |picked| {
            let p = picked
                .and_then(|f| f.into_path().ok())
                .map(|pb| pb.to_string_lossy().to_string());
            let _ = tx_pick.blocking_send(p);
        });
    let path = match rx_pick.recv().await {
        Some(Some(p)) => p,
        _ => return canceled_result(),
    };

    // 在主线程启动 PrintToPdf（不阻塞主线程）；完成回调经 std 通道交给后台线程，
    // 再由后台线程把结果送回异步命令（避免旧实现嵌套消息泵收不到完成回调导致界面卡在“正在生成”）。
    let (tx_done, mut rx_done) = tauri::async_runtime::channel::<Result<(), String>>(1);
    let path2 = path.clone();
    let sched = window.with_webview(move |wv| {
        let started = (|| -> Result<mpsc::Receiver<(Option<String>, bool)>, String> {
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
                Ok(rx)
            }
        })();
        match started {
            Ok(rx) => {
                // 大文档(数百张图/数百页)打印耗时可能远超 2 分钟，放宽到 10 分钟
                std::thread::spawn(move || {
                    let res = match rx.recv_timeout(Duration::from_secs(600)) {
                        Ok((None, true)) => Ok(()),
                        Ok((err, _)) => Err(err.unwrap_or_else(|| "PDF 生成失败".to_string())),
                        Err(_) => Err("导出超时".to_string()),
                    };
                    let _ = tx_done.blocking_send(res);
                });
            }
            Err(e) => {
                let _ = tx_done.blocking_send(Err(e));
            }
        }
    });
    if let Err(e) = sched {
        return FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e.to_string()) };
    }
    match rx_done.recv().await {
        Some(Ok(())) => {
            let name = basename(&path);
            FileResult { canceled: false, saved: true, path: Some(path), fileName: Some(name), content: None, encoding: None, bom: None, error: None }
        }
        Some(Err(e)) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e) },
        None => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some("导出失败：内部通道关闭".to_string()) },
    }
}

// ---------- MD 导出 Word 文档 ----------

/// 前端导出的图片占位映射：seq 对应 docx 骨架中的占位序号，path 为磁盘真实图片绝对路径
#[derive(serde::Deserialize)]
pub struct ReplaceImage {
    pub seq: u32,
    pub path: String,
}

#[derive(serde::Serialize)]
pub struct ImageDim {
    pub w: u32,
    pub h: u32,
}

/// 占位标记：与 md-export-docx.js 中 PH_MAGIC 保持一致（21 字节 + 4 字节 LE 序号）
const DOCX_PH_MAGIC: &[u8] = b"__MDIMG_PLACEHOLDER__";

fn docx_placeholder_seq(data: &[u8]) -> Option<u32> {
    if data.len() == DOCX_PH_MAGIC.len() + 4 && data.starts_with(DOCX_PH_MAGIC) {
        let o = DOCX_PH_MAGIC.len();
        Some(u32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]))
    } else {
        None
    }
}

/// 流式解析图片文件头拿宽高（PNG/GIF/BMP/JPEG），不解码像素、不整文件读入。
/// 供 MD→Word 计算图片显示尺寸，避免大图经 IPC/base64 搬进 WebView。
fn parse_image_size(path: &str) -> Option<(u32, u32)> {
    use std::io::{BufReader, Read, Seek, SeekFrom};
    let file = fs::File::open(path).ok()?;
    let mut r = BufReader::new(file);
    let mut head = [0u8; 32];
    let n = read_up_to(&mut r, &mut head);
    if n >= 24 && head[..8] == [137, 80, 78, 71, 13, 10, 26, 10] {
        let w = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
        let h = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
        if w > 0 && h > 0 { return Some((w, h)); }
    }
    if n >= 10 && &head[..4] == b"GIF8" {
        let w = u16::from_le_bytes([head[6], head[7]]) as u32;
        let h = u16::from_le_bytes([head[8], head[9]]) as u32;
        if w > 0 && h > 0 { return Some((w, h)); }
    }
    if n >= 26 && &head[..2] == b"BM" {
        let w = i32::from_le_bytes([head[18], head[19], head[20], head[21]]).abs() as u32;
        let h = i32::from_le_bytes([head[22], head[23], head[24], head[25]]).abs() as u32;
        if w > 0 && h > 0 { return Some((w, h)); }
    }
    if n >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF {
        // JPEG：逐个标记扫描到 SOF 段（含宽高）
        let _ = r.seek(SeekFrom::Start(2));
        let mut b = [0u8; 1];
        loop {
            if r.read_exact(&mut b).is_err() { return None; }
            if b[0] != 0xFF { continue; }
            let mut marker;
            loop {
                if r.read_exact(&mut b).is_err() { return None; }
                if b[0] != 0xFF { marker = b[0]; break; }
            }
            match marker {
                0x00 | 0x01 | 0xD0..=0xD7 => continue, // 填充/RST，无长度字段
                0xD9 | 0xDA => return None,            // EOI / SOS 前未见 SOF
                _ => {}
            }
            let mut lenb = [0u8; 2];
            if r.read_exact(&mut lenb).is_err() { return None; }
            let seg_len = u16::from_be_bytes(lenb) as u32;
            if seg_len < 2 { return None; }
            if matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF) {
                let mut sof = [0u8; 5];
                if r.read_exact(&mut sof).is_err() { return None; }
                let h = u16::from_be_bytes([sof[1], sof[2]]) as u32;
                let w = u16::from_be_bytes([sof[3], sof[4]]) as u32;
                return if w > 0 && h > 0 { Some((w, h)) } else { None };
            }
            if r.seek(SeekFrom::Current((seg_len - 2) as i64)).is_err() { return None; }
        }
    }
    None
}

fn read_up_to<R: std::io::Read>(r: &mut R, buf: &mut [u8]) -> usize {
    let mut total = 0;
    while total < buf.len() {
        match r.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(k) => total += k,
            Err(_) => break,
        }
    }
    total
}

#[tauri::command]
pub fn image_dimensions(path: String) -> Option<ImageDim> {
    parse_image_size(&path).map(|(w, h)| ImageDim { w, h })
}

/// 将 docx 骨架中的占位图片流式替换为磁盘真实图片并写出：
/// 骨架 zip 仅含文本与小占位，输出直接写文件（不在内存里拼 400MB+ docx）。
fn assemble_docx_to_file(skeleton: &[u8], images: &[ReplaceImage], out_path: &str) -> Result<(), String> {
    use std::collections::HashMap;
    use std::io::Cursor;
    use zip::ZipArchive;

    let mut map: HashMap<u32, &str> = HashMap::new();
    for im in images {
        map.insert(im.seq, im.path.as_str());
    }
    let mut archive = ZipArchive::new(Cursor::new(skeleton))
        .map_err(|e| format!("docx 骨架损坏: {}", e))?;
    let writer = zip::ZipWriter::new(fs::File::create(out_path).map_err(|e| format!("创建输出文件失败: {}", e))?);
    match write_docx_entries(&mut archive, writer, &map) {
        Ok(replaced) => {
            if replaced != map.len() {
                let _ = fs::remove_file(out_path);
                return Err(format!("图片占位数量不匹配（已替换 {} / 应有 {}）", replaced, map.len()));
            }
            Ok(())
        }
        Err(e) => {
            let _ = fs::remove_file(out_path);
            Err(e)
        }
    }
}

fn write_docx_entries(
    archive: &mut zip::ZipArchive<std::io::Cursor<&[u8]>>,
    mut writer: zip::ZipWriter<fs::File>,
    map: &std::collections::HashMap<u32, &str>,
) -> Result<usize, String> {
    use std::io::{Read as _, Write as _};
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;

    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut replaced = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("读取 docx 条目失败: {}", e))?;
        if entry.is_dir() { continue; }
        let name = entry.name().to_string();
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| format!("读取条目 {} 失败: {}", name, e))?;
        drop(entry);
        if name.starts_with("word/media/") {
            if let Some(seq) = docx_placeholder_seq(&buf) {
                let path = map.get(&seq).ok_or_else(|| format!("缺少占位图片 {} 的真实路径", seq))?;
                let real = fs::read(path).map_err(|e| format!("读取图片 {} 失败: {}", path, e))?;
                writer.start_file(name, stored).map_err(|e| format!("写入 docx 失败: {}", e))?;
                writer.write_all(&real).map_err(|e| format!("写入 docx 失败: {}", e))?;
                replaced += 1;
            } else {
                writer.start_file(name, stored).map_err(|e| format!("写入 docx 失败: {}", e))?;
                writer.write_all(&buf).map_err(|e| format!("写入 docx 失败: {}", e))?;
            }
            continue;
        }
        writer.start_file(name, deflated).map_err(|e| format!("写入 docx 失败: {}", e))?;
        writer.write_all(&buf).map_err(|e| format!("写入 docx 失败: {}", e))?;
    }
    writer.finish().map_err(|e| format!("完成 docx 写入失败: {}", e))?;
    Ok(replaced)
}

/// 保存对话框选择 .docx 输出路径，前端生成的 docx 骨架（base64）解码后写盘。
/// images 非空时：骨架里是占位图片，本命令按占位序号从磁盘流式替换真实图片再写出。
/// 与 export_pdf 同模式：对话框 + 结果统一走 FileResult。
#[tauri::command]
pub fn export_docx_save(window: WebviewWindow, default_name: String, docx_b64: String, images: Option<Vec<ReplaceImage>>) -> FileResult {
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
    let bytes = match base64::engine::general_purpose::STANDARD.decode(&docx_b64) {
        Ok(b) => b,
        Err(e) => return FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(format!("docx 数据解码失败: {}", e)) },
    };
    let write_res = match images.as_ref().filter(|v| !v.is_empty()) {
        Some(imgs) => assemble_docx_to_file(&bytes, imgs, &path),
        None => fs::write(&path, &bytes).map_err(|e| e.to_string()),
    };
    match write_res {
        Ok(_) => FileResult { canceled: false, saved: true, path: Some(path.clone()), fileName: Some(basename(&path)), content: None, encoding: None, bom: None, error: None },
        Err(e) => FileResult { canceled: false, saved: false, path: Some(path), fileName: None, content: None, encoding: None, bom: None, error: Some(e) },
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("mdedit_test_{}_{}", std::process::id(), name))
    }

    #[test]
    fn placeholder_seq_roundtrip() {
        let mut b = DOCX_PH_MAGIC.to_vec();
        b.extend_from_slice(&7u32.to_le_bytes());
        assert_eq!(docx_placeholder_seq(&b), Some(7));
        assert_eq!(docx_placeholder_seq(b"normal png bytes"), None);
    }

    #[test]
    fn parse_image_size_headers() {
        // PNG
        let mut png = vec![0u8; 24];
        png[..8].copy_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
        png[16..20].copy_from_slice(&320u32.to_be_bytes());
        png[20..24].copy_from_slice(&200u32.to_be_bytes());
        let p = temp_path("dim.png");
        fs::write(&p, &png).unwrap();
        assert_eq!(parse_image_size(p.to_str().unwrap()), Some((320, 200)));
        let _ = fs::remove_file(&p);

        // GIF
        let mut gif = vec![0u8; 10];
        gif[..6].copy_from_slice(b"GIF89a");
        gif[6..8].copy_from_slice(&64u16.to_le_bytes());
        gif[8..10].copy_from_slice(&48u16.to_le_bytes());
        let p = temp_path("dim.gif");
        fs::write(&p, &gif).unwrap();
        assert_eq!(parse_image_size(p.to_str().unwrap()), Some((64, 48)));
        let _ = fs::remove_file(&p);

        // JPEG (SOF0)
        let jpg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00,
            0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xC8, 0x03, 0x01, 0x11, 0x00,
        ];
        let p = temp_path("dim.jpg");
        fs::write(&p, &jpg).unwrap();
        assert_eq!(parse_image_size(p.to_str().unwrap()), Some((200, 100)));
        let _ = fs::remove_file(&p);

        // BMP (宽度 30, 高度 -40 取绝对值)
        let mut bmp = vec![0u8; 26];
        bmp[..2].copy_from_slice(b"BM");
        bmp[18..22].copy_from_slice(&30i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&(-40i32).to_le_bytes());
        let p = temp_path("dim.bmp");
        fs::write(&p, &bmp).unwrap();
        assert_eq!(parse_image_size(p.to_str().unwrap()), Some((30, 40)));
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn assemble_replaces_placeholders_and_rejects_mismatch() {
        use std::io::Write as _;
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipArchive, ZipWriter};

        // 构造骨架 docx
        let mut skeleton = std::io::Cursor::new(Vec::new());
        {
            let mut w = ZipWriter::new(&mut skeleton);
            let opt = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            w.start_file("word/document.xml", opt).unwrap();
            w.write_all(b"<document/>").unwrap();
            w.start_file("word/media/image1.png", opt).unwrap();
            let mut ph = DOCX_PH_MAGIC.to_vec();
            ph.extend_from_slice(&1u32.to_le_bytes());
            w.write_all(&ph).unwrap();
            w.finish().unwrap();
        }
        let skeleton = skeleton.into_inner();

        let img_path = temp_path("real_image.png");
        fs::write(&img_path, [137u8, 80, 78, 71, 1, 2, 3]).unwrap();
        let imgs = vec![ReplaceImage { seq: 1, path: img_path.to_str().unwrap().to_string() }];
        let out = temp_path("assembled.docx");
        assemble_docx_to_file(&skeleton, &imgs, out.to_str().unwrap()).unwrap();

        let mut za = ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
        let mut media = Vec::new();
        std::io::Read::read_to_end(&mut za.by_name("word/media/image1.png").unwrap(), &mut media).unwrap();
        assert_eq!(media, vec![137, 80, 78, 71, 1, 2, 3]);
        let mut doc = String::new();
        std::io::Read::read_to_string(&mut za.by_name("word/document.xml").unwrap(), &mut doc).unwrap();
        assert_eq!(doc, "<document/>");
        drop(za);
        let _ = fs::remove_file(&out);

        // 登记了不存在的占位序号：应报错且不留下半成品文件
        let bad = vec![
            ReplaceImage { seq: 1, path: img_path.to_str().unwrap().to_string() },
            ReplaceImage { seq: 2, path: img_path.to_str().unwrap().to_string() },
        ];
        let out2 = temp_path("assembled_bad.docx");
        let err = assemble_docx_to_file(&skeleton, &bad, out2.to_str().unwrap());
        assert!(err.is_err());
        assert!(!out2.exists());
        let _ = fs::remove_file(&img_path);
    }
}