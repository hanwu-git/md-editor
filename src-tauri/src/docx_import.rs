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
use std::collections::HashMap;
use std::fs::File;
use std::io::{Cursor, Read, Write};
use tauri::WebviewWindow;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::commands::FileResult;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPickResult {
    pub canceled: bool,
    /// 预处理并重打包后的 docx 骨架(base64，不含 word/media 图片)，前端喂给 mammoth
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docx_b64: Option<String>,
    /// 用户选定的输出 .md 路径(图片落盘目录与写盘目标)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub md_path: Option<String>,
    /// 已直接落盘的图片相对路径，下标 = document.xml 中 __MDIMG_0001__ 标记序号 - 1
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn canceled_result() -> ImportPickResult {
    ImportPickResult { canceled: true, docx_b64: None, md_path: None, images: None, error: None }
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
        Err(e) => return ImportPickResult { canceled: false, docx_b64: None, md_path: None, images: None, error: Some(format!("无法读取所选文件: {}", e)) },
    };

    // WPS 原生 .wps 与旧版 .doc 是二进制复合格式，无法走现有 zip+XML 管线：直接给出可操作的提示
    let ext = docx_path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if ext == "wps" || ext == "doc" {
        let hint = if ext == "wps" { "WPS 原生格式（.wps）" } else { "旧版 Word 格式（.doc）" };
        return ImportPickResult {
            canceled: false, docx_b64: None, md_path: None, images: None,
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
        Err(e) => return ImportPickResult { canceled: false, docx_b64: None, md_path: None, images: None, error: Some(format!("无法确定输出路径: {}", e)) },
    };

    match preprocess_docx_file(&docx_path, &md_path) {
        Ok((b64, images)) => ImportPickResult {
            canceled: false, docx_b64: Some(b64), md_path: Some(md_path),
            images: Some(images), error: None,
        },
        Err(e) => ImportPickResult { canceled: false, docx_b64: None, md_path: Some(md_path), images: None, error: Some(e) },
    }
}

/// 读取 docx → 预处理 document.xml → 图片直接落盘到输出 image/ 目录 → 内存重打包(不含 media) → base64
/// 图片不再随 docx 经 IPC/base64 搬进 WebView（大文档 400MB+ 图片会导致传输与解码卡死）。
fn preprocess_docx_file(path: &std::path::Path, md_path: &str) -> Result<(String, Vec<String>), String> {
    let file = File::open(path).map_err(|e| format!("读取文件失败: {}", e))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("不是有效的 .docx 文件: {}", e))?;

    // 提取并预处理 document.xml(不存在视为非 docx)
    let mut document_xml = String::new();
    {
        let entry = archive.by_name("word/document.xml")
            .map_err(|_| "缺少 word/document.xml,可能不是 Word 文档".to_string())?;
        Read::read_to_string(&mut std::io::BufReader::new(entry), &mut document_xml)
            .map_err(|e| format!("解析 document.xml 失败: {}", e))?;
    }
    // 图片关系表(可选)
    let mut rels_xml = String::new();
    if let Ok(entry) = archive.by_name("word/_rels/document.xml.rels") {
        let mut br = std::io::BufReader::new(entry);
        let _ = Read::read_to_string(&mut br, &mut rels_xml);
    }
    let rels = parse_relationships(&rels_xml);

    let processed = preprocess_document_xml(&document_xml);
    let (processed, images) = inject_image_markers(&processed, &rels, md_path, &mut archive)?;

    // 重打包:复制除 word/media/ 以外的全部条目,document.xml 替换为预处理版本。
    // 图片已直接落盘,mammoth 的图片转换器按 __MDIMG__ 标记取路径、不读取 zip 内字节。
    let mut out = Cursor::new(Vec::with_capacity(2 * 1024 * 1024));
    {
        let mut writer = ZipWriter::new(&mut out);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated);
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)
                .map_err(|e| format!("读取 docx 内部条目失败: {}", e))?;
            let name = entry.name().to_string();
            if entry.is_dir() || name.starts_with("word/media/") {
                continue; // 目录条目跳过；图片已落盘，不再进骨架 zip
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
    Ok((B64.encode(out.into_inner()), images))
}

// ---------- 图片关系解析与直接落盘（大文件优化） ----------

struct RelTarget {
    target: String,
    external: bool,
}

/// 解析 word/_rels/document.xml.rels 中所有 Relationship（Id -> Target）
fn parse_relationships(xml: &str) -> HashMap<String, RelTarget> {
    let mut map = HashMap::new();
    let mut rest = xml;
    const OPEN: &str = "<Relationship";
    while let Some(pos) = rest.find(OPEN) {
        let after = &rest[pos..];
        let Some(gt) = after.find('>') else { break; };
        let tag = &after[..=gt];
        if let (Some(id), Some(target)) = (attr_value(tag, "Id"), attr_value(tag, "Target")) {
            let external = attr_value(tag, "TargetMode")
                .map(|m| m.eq_ignore_ascii_case("External"))
                .unwrap_or(false);
            map.insert(id.to_string(), RelTarget { target: target.to_string(), external });
        }
        rest = &after[gt + 1..];
    }
    map
}

/// 定位标签内属性值区间(引号内字节起止)；属性名需完整匹配（前面是空白或标签名）
fn find_attr_span(tag: &str, name: &str) -> Option<(usize, usize)> {
    let b = tag.as_bytes();
    let mut i = 0usize;
    while i < b.len() && !matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/') { i += 1; }
    while i < b.len() {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        if i >= b.len() { break; }
        if b[i] == b'>' || b[i] == b'/' { break; }
        let name_start = i;
        while i < b.len() && !matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b'=' | b'>' | b'/') { i += 1; }
        let attr_name = &tag[name_start..i];
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        if i >= b.len() || b[i] != b'=' { continue; }
        i += 1;
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        if i >= b.len() { break; }
        let quote = b[i];
        if quote != b'"' && quote != b'\'' {
            let vstart = i;
            while i < b.len() && !matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b'>') { i += 1; }
            if attr_name == name { return Some((vstart, i)); }
            continue;
        }
        let vstart = i + 1;
        i += 1;
        while i < b.len() && b[i] != quote { i += 1; }
        let vend = i;
        if i < b.len() { i += 1; }
        if attr_name == name { return Some((vstart, vend)); }
    }
    None
}

fn attr_value<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    find_attr_span(tag, name).map(|(s, e)| &tag[s..e])
}

/// 标签结束 '>' 位置（跳过引号内内容）
fn find_tag_end(s: &str, from: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut quote: u8 = 0;
    let mut i = from;
    while i < b.len() {
        let c = b[i];
        if quote != 0 {
            if c == quote { quote = 0; }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// 把标签上的 name 属性改写为 marker + 原值（原值缺失/为空时可从 fallback 属性取原始 alt）
fn inject_attr_marker(tag: &str, name: &str, marker: &str, fallback: Option<&str>) -> String {
    if let Some((vs, ve)) = find_attr_span(tag, name) {
        let old = &tag[vs..ve];
        let alt = if old.trim().is_empty() {
            fallback.and_then(|f| attr_value(tag, f)).unwrap_or("")
        } else { old };
        let mut out = String::with_capacity(tag.len() + marker.len());
        out.push_str(&tag[..vs]);
        out.push_str(marker);
        out.push_str(alt);
        out.push_str(&tag[ve..]);
        return out;
    }
    let alt = fallback.and_then(|f| attr_value(tag, f)).unwrap_or("");
    let insert_at = if tag.ends_with("/>") {
        tag.len() - 2
    } else if tag.ends_with('>') {
        tag.len() - 1
    } else {
        tag.len()
    };
    let mut out = String::with_capacity(tag.len() + marker.len() + alt.len() + name.len() + 5);
    out.push_str(&tag[..insert_at]);
    out.push(' ');
    out.push_str(name);
    out.push_str("=\"");
    out.push_str(marker);
    out.push_str(alt);
    out.push('"');
    out.push_str(&tag[insert_at..]);
    out
}

/// 给一个 <w:drawing> 块中的 wp:docPr 注入图片标记，保留原 alt(descr，缺失退回 title)
fn inject_drawing_marker(block: &str, marker: &str) -> Option<String> {
    const DOCPR: &str = "<wp:docPr";
    let pos = block.find(DOCPR)?;
    let after = &block[pos + DOCPR.len()..];
    let next = after.chars().next().unwrap_or(' ');
    if !(next.is_whitespace() || next == '>' || next == '/') { return None; }
    let gt = find_tag_end(block, pos)?;
    let tag = &block[pos..=gt];
    let new_tag = inject_attr_marker(tag, "descr", marker, Some("title"));
    let mut out = String::with_capacity(block.len() + marker.len());
    out.push_str(&block[..pos]);
    out.push_str(&new_tag);
    out.push_str(&block[gt + 1..]);
    Some(out)
}

/// 找 DrawingML 块里第一个 a:blip 的 r:embed / r:link 关系 ID
fn find_blip_relationship(block: &str) -> Option<String> {
    const BLIP: &str = "<a:blip";
    let mut search = 0usize;
    while let Some(rel) = block[search..].find(BLIP) {
        let start = search + rel;
        let after = &block[start + BLIP.len()..];
        let next = after.chars().next().unwrap_or(' ');
        if next.is_whitespace() || next == '>' || next == '/' {
            if let Some(gt_rel) = after.find('>') {
                let tag = &after[..=gt_rel];
                if let Some(v) = attr_value(tag, "r:embed").or_else(|| attr_value(tag, "r:link")) {
                    if !v.is_empty() { return Some(v.to_string()); }
                }
            }
        }
        search = start + BLIP.len();
    }
    None
}

/// 把关系 Target(通常是 media/image1.png)规范成 zip 内条目名(word/media/image1.png)
fn media_entry_name(target: &str) -> String {
    let mut t = target.trim().replace('\\', "/");
    while let Some(rest) = t.strip_prefix("./") { t = rest.to_string(); }
    let t = t.trim_start_matches('/');
    if t.starts_with("word/") { t.to_string() } else { format!("word/{}", t) }
}

fn image_ext(entry_name: &str) -> String {
    std::path::Path::new(entry_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase()
}

/// 读取关系指向的图片并直接落盘；同一媒体文件复用同一路径；外链图片直接返回 URL。
/// 媒体缺失返回 Ok(None)（跳过该图片，不影响其余转换）。
fn resolve_image(
    rel: &RelTarget,
    md_path: &str,
    archive: &mut ZipArchive<File>,
    cache: &mut HashMap<String, String>,
) -> Result<Option<String>, String> {
    if rel.external {
        return Ok(Some(rel.target.clone()));
    }
    let entry_name = media_entry_name(&rel.target);
    if let Some(rel_path) = cache.get(&entry_name) {
        return Ok(Some(rel_path.clone()));
    }
    let mut entry = match archive.by_name(&entry_name) {
        Ok(e) => e,
        Err(_) => return Ok(None),
    };
    let mut buf = Vec::with_capacity(entry.size() as usize);
    Read::read_to_end(&mut entry, &mut buf)
        .map_err(|e| format!("读取图片 {} 失败: {}", entry_name, e))?;
    drop(entry);
    let seq = (cache.len() + 1) as u32;
    let rel_path = write_image_bytes(md_path, &buf, &image_ext(&entry_name), seq)?;
    cache.insert(entry_name, rel_path.clone());
    Ok(Some(rel_path))
}

/// 给 document.xml 中的图片绘制注入唯一标记 __MDIMG_XXXX__，并把图片直接落盘；
/// 返回(改后的 xml, 图片相对路径表)，路径表下标 = 标记序号 - 1。
fn inject_image_markers(
    xml: &str,
    rels: &HashMap<String, RelTarget>,
    md_path: &str,
    archive: &mut ZipArchive<File>,
) -> Result<(String, Vec<String>), String> {
    let mut images: Vec<String> = Vec::new();
    let mut cache: HashMap<String, String> = HashMap::new();
    let mut out = String::with_capacity(xml.len() + 4096);
    let mut cursor = 0usize;

    // 1) DrawingML: <w:drawing ...> ... </w:drawing>
    const DRAW_OPEN: &str = "<w:drawing";
    const DRAW_CLOSE: &str = "</w:drawing>";
    while let Some(rel) = xml[cursor..].find(DRAW_OPEN) {
        let start = cursor + rel;
        let after = &xml[start + DRAW_OPEN.len()..];
        let next = after.chars().next().unwrap_or(' ');
        if !(next.is_whitespace() || next == '>' || next == '/') {
            out.push_str(&xml[cursor..start + DRAW_OPEN.len()]);
            cursor = start + DRAW_OPEN.len();
            continue;
        }
        let Some(close_rel) = xml[start..].find(DRAW_CLOSE) else {
            out.push_str(&xml[cursor..]);
            cursor = xml.len();
            break;
        };
        let end = start + close_rel + DRAW_CLOSE.len();
        let block = &xml[start..end];
        out.push_str(&xml[cursor..start]);
        let mut pushed = false;
        if let Some(rid) = find_blip_relationship(block) {
            if let Some(rel_target) = rels.get(&rid) {
                if let Some(rel_path) = resolve_image(rel_target, md_path, archive, &mut cache)? {
                    let marker = format!("__MDIMG_{:04}__", images.len() + 1);
                    if let Some(new_block) = inject_drawing_marker(block, &marker) {
                        out.push_str(&new_block);
                        images.push(rel_path);
                        pushed = true;
                    }
                }
            }
        }
        if !pushed {
            out.push_str(block);
        }
        cursor = end;
    }
    out.push_str(&xml[cursor..]);

    // 2) VML 旧式图片: <v:imagedata ... r:id="rIdN" ...>，mammoth 从 o:title 取 altText
    let xml1 = out;
    let mut out2 = String::with_capacity(xml1.len() + 1024);
    let mut cursor = 0usize;
    const VML_OPEN: &str = "<v:imagedata";
    while let Some(rel) = xml1[cursor..].find(VML_OPEN) {
        let start = cursor + rel;
        let after = &xml1[start + VML_OPEN.len()..];
        let next = after.chars().next().unwrap_or(' ');
        out2.push_str(&xml1[cursor..start]);
        if !(next.is_whitespace() || next == '>' || next == '/') {
            out2.push_str(VML_OPEN);
            cursor = start + VML_OPEN.len();
            continue;
        }
        let Some(gt_rel) = after.find('>') else {
            out2.push_str(&xml1[start..]);
            cursor = xml1.len();
            break;
        };
        let tag = &xml1[start..start + VML_OPEN.len() + gt_rel + 1];
        let mut handled = false;
        if let Some(rid) = attr_value(tag, "r:id") {
            if let Some(rel_target) = rels.get(rid) {
                if let Some(rel_path) = resolve_image(rel_target, md_path, archive, &mut cache)? {
                    let marker = format!("__MDIMG_{:04}__", images.len() + 1);
                    out2.push_str(&inject_attr_marker(tag, "o:title", &marker, None));
                    images.push(rel_path);
                    handled = true;
                }
            }
        }
        if !handled {
            out2.push_str(tag);
        }
        cursor = start + VML_OPEN.len() + gt_rel + 1;
    }
    out2.push_str(&xml1[cursor..]);
    Ok((out2, images))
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

/// 图片字节写入输出 md 同级 image/ 目录,返回 Markdown 相对引用路径(image/img_XX.ext);重名自动追加序号。
fn write_image_bytes(md_path: &str, bytes: &[u8], ext: &str, seq: u32) -> Result<String, String> {
    let dir = std::path::Path::new(md_path)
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
    std::fs::write(&path, bytes).map_err(|e| format!("保存图片失败: {}", e))?;
    Ok(format!("image/{}", path.file_name().unwrap().to_string_lossy()))
}

/// 导入过程中的图片落盘(base64 版,保留旧接口供兼容)
#[tauri::command]
pub fn save_import_image(md_path: String, data_b64: String, ext: String, seq: u32) -> Result<String, String> {
    let bytes = B64.decode(data_b64.trim())
        .map_err(|e| format!("图片数据解码失败: {}", e))?;
    write_image_bytes(&md_path, &bytes, &ext, seq)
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

    #[test]
    fn parse_relationships_reads_targets() {
        let rels = r#"<Relationships xmlns="x"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rId2" Type=".../hyperlink" Target="https://a.com" TargetMode="External"/></Relationships>"#;
        let map = parse_relationships(rels);
        assert_eq!(map.len(), 2);
        assert_eq!(map.get("rId1").unwrap().target, "media/image1.png");
        assert!(!map.get("rId1").unwrap().external);
        assert!(map.get("rId2").unwrap().external);
    }

    #[test]
    fn inject_drawing_marker_preserves_alt_and_skips_without_docpr() {
        let block = r#"<w:drawing><wp:inline><wp:docPr id="1" name="图片 1" descr="原题注"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>"#;
        assert_eq!(find_blip_relationship(block).as_deref(), Some("rId1"));
        let out = inject_drawing_marker(block, "__MDIMG_0001__").unwrap();
        assert!(out.contains("descr=\"__MDIMG_0001__原题注\""));
        assert!(out.contains("r:embed=\"rId1\""));
        // 无 wp:docPr 的块不注入
        let bare = r#"<w:drawing><a:blip r:embed="rId1"/></w:drawing>"#;
        assert!(inject_drawing_marker(bare, "__MDIMG_0001__").is_none());
    }

    #[test]
    fn media_entry_name_normalizes() {
        assert_eq!(media_entry_name("media/image1.png"), "word/media/image1.png");
        assert_eq!(media_entry_name("/word/media/a.jpeg"), "word/media/a.jpeg");
        assert_eq!(media_entry_name("./media/a.png"), "word/media/a.png");
    }

    /// 端到端预处理验证:设置环境变量 DOCX_SAMPLE 指向真实 docx 后运行
    /// (`cargo test -- --ignored`),骨架 docx 写入 target/preprocessed_rust.docx，
    /// 图片落盘到 target/preprocessed_images/image/，供 Node 侧转换链路测试使用。
    #[test]
    #[ignore]
    fn preprocess_sample_docx() {
        let path = match std::env::var("DOCX_SAMPLE") {
            Ok(p) if !p.is_empty() => p,
            _ => return, // 未提供样本时静默跳过
        };
        let md_path = std::path::Path::new("target/preprocessed_images/sample.md");
        std::fs::create_dir_all(md_path.parent().unwrap()).expect("创建输出目录失败");
        let (out, images) = preprocess_docx_file(std::path::Path::new(&path), md_path.to_str().unwrap())
            .expect("预处理失败");
        let bytes = B64.decode(out).expect("base64 解码失败");
        let dest = std::path::Path::new("target/preprocessed_rust.docx");
        std::fs::write(dest, bytes).expect("写出失败");
        std::fs::write("target/preprocessed_images/images.json", serde_json::to_string(&images).unwrap())
            .expect("写出图片表失败");
    }
}

// ---------- 结果写盘 ----------

/// 导入结果写盘:UTF-8 无 BOM,写入最近文件并广播;随后前端复用 openRecent 载入标签页
#[tauri::command]
pub fn import_docx_write(app: tauri::AppHandle, path: String, content: String) -> FileResult {
    crate::commands::save_bytes(&app, path, &content, "UTF-8", false)
}
