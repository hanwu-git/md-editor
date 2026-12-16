//! Word (.docx) 转 Markdown 支持模块(v7.0.0)
//!
//! 职责分工:本模块只做 Rust 侧的"文件搬运与 XML 预处理",
//! Markdown 转换由前端 mammoth.js + turndown.js 完成(renderer/docx-import.js)。
//!
//! 流程:
//! 1. `import_docx_pick`:选 docx → 选输出 .md 路径 → 解压、预处理 document.xml、
//!    内存重打包 → 返回 base64 给前端;
//! 2. 前端 mammoth 解析(图片经 `save_import_image` 落盘到 md 同级 image/ 目录);
//! 3. 前端 turndown 转 Markdown 后调 `import_docx_write` 写盘。
//!
//! 预处理的两类外壳均经 PoC 实测会导致 mammoth 丢图(其getElementsByTagName
//! 只匹配直接子级,见 docs/Word导入功能开发方案.md):
//! - `mc:AlternateContent`(WPS/Word 图片包装,Choice=DrawingML + Fallback=VML)
//! - Word 画布 `wpc:wpc`(graphicData 与 pic:pic 之间多出一层)

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use std::io::{Cursor, Read, Write};
use tauri::WebviewWindow;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::commands::FileResult;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPickResult {
    pub canceled: bool,
    /// 预处理并重打包后的 docx(base64),前端喂给 mammoth
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docx_b64: Option<String>,
    /// 用户选定的输出 .md 路径(图片落盘目录与写盘目标)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub md_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn canceled_result() -> ImportPickResult {
    ImportPickResult { canceled: true, docx_b64: None, md_path: None, error: None }
}

/// 选 docx + 选输出 md 路径 + 预处理重打包,一次性完成导入前置步骤
#[tauri::command]
pub fn import_docx_pick(window: WebviewWindow) -> ImportPickResult {
    use tauri_plugin_dialog::DialogExt;

    let picked = window.dialog().file()
        .add_filter("Word / WPS 文档 (*.docx)", &["docx"])
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();
    let Some(picked) = picked else { return canceled_result(); };
    let docx_path = match picked.into_path() {
        Ok(pb) => pb,
        Err(e) => return ImportPickResult { canceled: false, docx_b64: None, md_path: None, error: Some(format!("无法读取所选文件: {}", e)) },
    };

    // WPS 原生 .wps 与旧版 .doc 是二进制复合格式，无法走现有 zip+XML 管线：直接给出可操作的提示
    let ext = docx_path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if ext == "wps" || ext == "doc" {
        let hint = if ext == "wps" { "WPS 原生格式（.wps）" } else { "旧版 Word 格式（.doc）" };
        return ImportPickResult {
            canceled: false, docx_b64: None, md_path: None,
            error: Some(format!("所选文件是{}，请先在 WPS 中「另存为」Word 文档（.docx）后再导入", hint)),
        };
    }

    // 默认输出文件名:同名 .md
    let default_name = docx_path.file_stem()
        .map(|s| format!("{}.md", s.to_string_lossy()))
        .unwrap_or_else(|| "未命名.md".to_string());
    let save_picked = window.dialog().file()
        .add_filter("Markdown", &["md", "markdown"])
        .add_filter("所有文件", &["*"])
        .set_file_name(&default_name)
        .blocking_save_file();
    let Some(save_picked) = save_picked else { return canceled_result(); };
    let md_path = match save_picked.into_path() {
        Ok(pb) => pb.to_string_lossy().to_string(),
        Err(e) => return ImportPickResult { canceled: false, docx_b64: None, md_path: None, error: Some(format!("无法确定输出路径: {}", e)) },
    };

    match preprocess_docx_file(&docx_path) {
        Ok(b64) => ImportPickResult { canceled: false, docx_b64: Some(b64), md_path: Some(md_path), error: None },
        Err(e) => ImportPickResult { canceled: false, docx_b64: None, md_path: Some(md_path), error: Some(e) },
    }
}

/// 读取 docx → 预处理 document.xml → 内存重打包 → base64
fn preprocess_docx_file(path: &std::path::Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败: {}", e))?;
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("不是有效的 .docx 文件: {}", e))?;

    // 提取并预处理 document.xml(不存在视为非 docx)
    let mut document_xml = String::new();
    {
        let entry = archive.by_name("word/document.xml")
            .map_err(|_| "缺少 word/document.xml,可能不是 Word 文档".to_string())?;
        Read::read_to_string(&mut std::io::BufReader::new(entry), &mut document_xml)
            .map_err(|e| format!("解析 document.xml 失败: {}", e))?;
    }
    let processed = preprocess_document_xml(&document_xml);

    // 重打包:复制全部条目,document.xml 替换为预处理版本
    let mut out = Cursor::new(Vec::with_capacity(2 * 1024 * 1024));
    {
        let mut writer = ZipWriter::new(&mut out);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated);
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)
                .map_err(|e| format!("读取 docx 内部条目失败: {}", e))?;
            let name = entry.name().to_string();
            if entry.is_dir() {
                continue; // zip 目录条目无需复制,读取时按需创建
            }
            if name == "word/document.xml" {
                writer.start_file(name.clone(), options)
                    .map_err(|e| format!("重打包失败: {}", e))?;
                writer.write_all(processed.as_bytes())
                    .map_err(|e| format!("重打包写入失败: {}", e))?;
            } else {
                let mut buf = Vec::new();
                Read::read_to_end(&mut entry, &mut buf)
                    .map_err(|e| format!("读取条目 {} 失败: {}", name, e))?;
                writer.start_file(name, options)
                    .map_err(|e| format!("重打包失败: {}", e))?;
                writer.write_all(&buf)
                    .map_err(|e| format!("重打包写入失败: {}", e))?;
            }
        }
        writer.finish().map_err(|e| format!("重打包完成失败: {}", e))?;
    }
    Ok(B64.encode(out.into_inner()))
}

/// 预处理 document.xml:剥离 mc:AlternateContent 外壳与 wpc 画布外壳
fn preprocess_document_xml(xml: &str) -> String {
    let s = strip_alternate_content(xml);
    strip_wpc(&s)
}

/// 剥离所有 mc:AlternateContent 块,只保留其 mc:Choice 的内部内容(DrawingML 分支)。
/// Fallback(VML)分支 mammoth 无法解析,直接丢弃。
fn strip_alternate_content(xml: &str) -> String {
    const OPEN: &str = "<mc:AlternateContent";
    const CHOICE: &str = "<mc:Choice";
    const CHOICE_END: &str = "</mc:Choice>";
    const BLOCK_END: &str = "</mc:AlternateContent>";

    let mut out = String::with_capacity(xml.len());
    let mut rest = xml;
    loop {
        let Some(start) = rest.find(OPEN) else { break; };
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        // 结构异常兜底:找不到 Choice 就整块丢弃
        let Some(choice_at) = after.find(CHOICE) else {
            rest = match after.find(BLOCK_END) { Some(i) => &after[i + BLOCK_END.len()..], None => "" };
            continue;
        };
        // Choice 开标签结束('>')之后是内容起点
        let Some(gt) = after[choice_at..].find('>') else {
            rest = match after.find(BLOCK_END) { Some(i) => &after[i + BLOCK_END.len()..], None => "" };
            continue;
        };
        let content_start = choice_at + gt + 1;
        let content = &after[content_start..];
        match content.find(CHOICE_END) {
            Some(end) => {
                out.push_str(&content[..end]);
                let tail = &content[end + CHOICE_END.len()..];
                rest = match tail.find(BLOCK_END) { Some(i) => &tail[i + BLOCK_END.len()..], None => "" };
            }
            None => {
                // 未闭合异常:丢弃整块
                rest = match content.find(BLOCK_END) { Some(i) => &content[i + BLOCK_END.len()..], None => "" };
            }
        }
    }
    out.push_str(rest);
    out
}

/// 剥离 Word 画布 wpc:wpc 外壳,让 a:graphicData 直接包含 pic:pic,
/// 使 mammoth 的直接子级匹配链(a:graphic > a:graphicData > pic:pic > pic:blipFill > a:blip)可达。
fn strip_wpc(xml: &str) -> String {
    let mut s = xml.to_string();
    // wpc:bg 背景填充块整体删除
    s = remove_blocks(&s, "<wpc:bg", "</wpc:bg>");
    s = s.replace("<wpc:whole/>", "");
    // 画布开/闭标签本身剥掉,保留内部内容
    s = remove_open_tags(&s, "<wpc:wpc");
    s = s.replace("</wpc:wpc>", "");
    s
}

/// 删除所有 `open_prefix` 开头的完整块(开标签 … 闭标签)
fn remove_blocks(s: &str, open_prefix: &str, close_tag: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        let Some(start) = rest.find(open_prefix) else { break; };
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        rest = match after.find(close_tag) {
            Some(i) => &after[i + close_tag.len()..],
            None => "",
        };
    }
    out.push_str(rest);
    out
}

/// 删除所有以 open_prefix 开头的开标签(含属性,止于 '>')
fn remove_open_tags(s: &str, open_prefix: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        let Some(start) = rest.find(open_prefix) else { break; };
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        rest = match after.find('>') {
            Some(i) => &after[i + 1..],
            None => "",
        };
    }
    out.push_str(rest);
    out
}

// ---------- 图片落盘 ----------

/// 导入过程中的图片落盘:base64 字节写入输出 md 同级 image/ 目录,
/// 返回 Markdown 相对引用路径(image/img_XX.ext);重名自动追加序号。
#[tauri::command]
pub fn save_import_image(md_path: String, data_b64: String, ext: String, seq: u32) -> Result<String, String> {
    let bytes = B64.decode(data_b64.trim())
        .map_err(|e| format!("图片数据解码失败: {}", e))?;
    let dir = std::path::Path::new(&md_path)
        .parent()
        .ok_or_else(|| "无法定位输出目录".to_string())?
        .join("image");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 image 目录失败: {}", e))?;

    let ext = {
        let e = ext.trim().to_lowercase();
        if e.is_empty() || e.len() > 5 || e.contains('/') || e.contains('\\') { "png".to_string() } else { e }
    };
    let base = format!("img_{:02}", seq.max(1));
    let mut path = dir.join(format!("{}.{}", base, ext));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{}_{}.{}", base, n, ext));
        n += 1;
    }
    std::fs::write(&path, &bytes).map_err(|e| format!("保存图片失败: {}", e))?;
    Ok(format!("image/{}", path.file_name().unwrap().to_string_lossy()))
}

// ---------- 测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_alternate_content_keeps_choice_branch() {
        let xml = r#"<w:p><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><a:blip r:embed="rId8"/></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape/></w:pict></mc:Fallback></mc:AlternateContent></w:p>"#;
        let out = strip_alternate_content(xml);
        assert!(out.contains("<w:drawing>"));
        assert!(out.contains("r:embed=\"rId8\""));
        assert!(!out.contains("AlternateContent"));
        assert!(!out.contains("v:shape"));
        // 块外内容保留
        assert!(out.starts_with("<w:p>") && out.ends_with("</w:p>"));
    }

    #[test]
    fn strip_alternate_content_handles_missing_choice() {
        let xml = "<a/><mc:AlternateContent><w:junk/></mc:AlternateContent><b/>";
        let out = strip_alternate_content(xml);
        assert_eq!(out, "<a/><b/>");
    }

    #[test]
    fn strip_wpc_unwraps_canvas() {
        let xml = r#"<a:graphicData uri="...canvas"><wpc:wpc xmlns:wpc="..."><wpc:bg><a:solidFill/></wpc:bg><wpc:whole/><pic:pic><a:blip r:embed="rId8"/></pic:pic></wpc:wpc></a:graphicData>"#;
        let out = strip_wpc(xml);
        assert!(!out.contains("wpc"));
        assert!(out.contains("<pic:pic>"));
        // graphicData 开闭标签保留
        assert!(out.starts_with("<a:graphicData") && out.ends_with("</a:graphicData>"));
    }

    #[test]
    fn strip_wpc_plain_picture_untouched() {
        let xml = "<a:graphicData><pic:pic><a:blip r:embed=\"rId9\"/></pic:pic></a:graphicData>";
        assert_eq!(strip_wpc(xml), xml);
    }

    /// 端到端预处理验证:设置环境变量 DOCX_SAMPLE 指向真实 docx 后运行
    /// (`cargo test -- --ignored`),产物写入 target/preprocessed_rust.docx,
    /// 供 Node 侧转换链路测试使用。
    #[test]
    #[ignore]
    fn preprocess_sample_docx() {
        let path = match std::env::var("DOCX_SAMPLE") {
            Ok(p) if !p.is_empty() => p,
            _ => return, // 未提供样本时静默跳过
        };
        let out = preprocess_docx_file(std::path::Path::new(&path)).expect("预处理失败");
        let bytes = B64.decode(out).expect("base64 解码失败");
        let dest = std::path::Path::new("target/preprocessed_rust.docx");
        std::fs::write(dest, bytes).expect("写出失败");
    }
}

// ---------- 结果写盘 ----------

/// 导入结果写盘:UTF-8 无 BOM,写入最近文件并广播;随后前端复用 openRecent 载入标签页
#[tauri::command]
pub fn import_docx_write(app: tauri::AppHandle, path: String, content: String) -> FileResult {
    crate::commands::save_bytes(&app, path, &content, "UTF-8", false)
}
