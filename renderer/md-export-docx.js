'use strict';
// Markdown 导出 Word (.docx) 模块(v7.1.0 开发中)
// 与 v7.0 Word 转 MD 完全对称的反向链路:
//   marked.lexer(内置,零新增解析器) → token 映射 docx 对象 → Packer.toBlob → 后端写盘。
// 依赖懒加载:vendor/docx.iife.js(1.02MB,完全本地内置,加载后暴露全局 docx)。
// 图片经 read_image_bytes(粘贴图片功能已有命令)读取,以当前文档路径解析相对引用。
// 暴露 window.__mdExportWord,供 app.js 菜单调用。

(function () {
  var pending = {};

  function injectScript(src) {
    if (pending[src]) return pending[src];
    var p = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () {
        delete pending[src];        // 失败不缓存,允许重试
        reject(new Error('脚本加载失败: ' + src));
      };
      s.src = src;
      document.head.appendChild(s);
    });
    pending[src] = p;
    return p;
  }

  function ensureLibs() {
    return injectScript('vendor/docx.iife.js').then(function () {
      if (!window.docx) throw new Error('docx 库加载失败');
    });
  }

  var MAX_IMG_W = 576; // 6 英寸 @96dpi,超出等比缩小

  function dirname(p) {
    var i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i > 0 ? p.slice(0, i) : '';
  }

  // 大文件优化(v8.0.4)：图片字节不再进 JS 内存，docx 里只放带序号的占位数据，
  // 由 Rust 写盘时按占位序号流式替换为磁盘上的真实图片文件。
  var PH_MAGIC = '__MDIMG_PLACEHOLDER__'; // 21 字节 + 4 字节 LE 序号
  var imageCtx = null; // 本次导出的图片登记表 { list: [{seq,path}], byPath: {} }

  function placeholderBytes(seq) {
    var out = new Uint8Array(PH_MAGIC.length + 4);
    for (var i = 0; i < PH_MAGIC.length; i++) out[i] = PH_MAGIC.charCodeAt(i);
    out[PH_MAGIC.length] = seq & 255;
    out[PH_MAGIC.length + 1] = (seq >> 8) & 255;
    out[PH_MAGIC.length + 2] = (seq >> 16) & 255;
    out[PH_MAGIC.length + 3] = (seq >> 24) & 255;
    return out;
  }

  // 扩展名 → docx 支持类型(png/jpg/gif/bmp;其它格式走占位文本,避免整篇导出失败)
  function detectImageType(p) {
    var m = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(p || '');
    var e = m ? m[1].toLowerCase() : '';
    if (e === 'png') return 'png';
    if (e === 'jpg' || e === 'jpeg') return 'jpg';
    if (e === 'gif') return 'gif';
    if (e === 'bmp') return 'bmp';
    return null;
  }

  function registerImage(abs) {
    if (!imageCtx) imageCtx = { list: [], byPath: {} };
    var hit = imageCtx.byPath[abs];
    if (hit) return hit;
    var rec = { seq: imageCtx.list.length + 1, path: abs };
    imageCtx.byPath[abs] = rec;
    imageCtx.list.push(rec);
    return rec;
  }

  function scaleSize(w, h) {
    if (w > MAX_IMG_W) { h = Math.round(h * MAX_IMG_W / w); w = MAX_IMG_W; }
    return { w: w, h: h };
  }

  // 图片 → { path, type, w, h };docPath 为空/读失败/不支持类型时返回 null(调用方渲染占位文本)
  function resolveImage(src, docPath) {
    var s = src.replace(/\\([_.()*#[\]!])/g, '$1');   // 兼容 Word 转 MD 输出的转义路径
    if (!docPath || /^[a-z]+:/i.test(s)) return Promise.resolve(null);
    var abs = dirname(docPath) + '/' + s.replace(/^\.\//, '');
    var type = detectImageType(s);
    if (!type) return Promise.resolve(null);
    if (imageCtx && imageCtx.dims && imageCtx.dims[abs]) {
      var d0 = imageCtx.dims[abs];
      return Promise.resolve({ path: abs, type: type, w: d0.w, h: d0.h });
    }
    // 主路径：后端只解析图片文件头拿宽高(流式、不读图片字节、不传输图片内容)
    var dimP = (window.mdAPI && window.mdAPI.imageDimensions)
      ? window.mdAPI.imageDimensions(abs).catch(function () { return null; })
      : Promise.resolve(null);
    return dimP.then(function (dims) {
      if (dims && dims.w > 0 && dims.h > 0) {
        var sz = scaleSize(dims.w, dims.h);
        if (imageCtx) { imageCtx.dims = imageCtx.dims || {}; imageCtx.dims[abs] = sz; }
        return { path: abs, type: type, w: sz.w, h: sz.h };
      }
      // 兜底：老接口读字节 + blob 测尺寸(仅旧环境/测试沙箱)
      return window.mdAPI.readImageBytes(abs).then(function (arr) {
        if (!arr || !arr.length) return null;
        var bytes = new Uint8Array(arr);
        return new Promise(function (done) {
          var url = URL.createObjectURL(new Blob([bytes]));
          var img = new Image();
          img.onload = function () {
            URL.revokeObjectURL(url);
            var sz = scaleSize(img.naturalWidth || 400, img.naturalHeight || 300);
            done({ path: abs, type: type, w: sz.w, h: sz.h });
          };
          img.onerror = function () {
            URL.revokeObjectURL(url);
            var sz = scaleSize(400, 300);
            done({ path: abs, type: type, w: sz.w, h: sz.h });
          };
          img.src = url;
        });
      }).catch(function () { return null; });
    });
  }

  // CJK flanking 补解析:CommonMark 规定右闭合符前为标点且后紧跟文字时不构成强调闭合,
  // 中文写作「**xxx：**正文」会被 marked 输出为字面星号(实测为往返转换差异的根因)。
  // marked 的 tokenizer 扩展(emStrongMask 等)API 无法等长修复,故在 run 层补还原:
  // 仅当 text 含字面 **/~~ 且闭合符后紧跟汉字等字母类时(内建必失败形态),按加粗/删除线拆段。
  var CJK_LETTER = '[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af]';
  var RE_CJK_EMPH = new RegExp(
    '\\*\\*([^*\\s][^*]*?)\\*\\*(?=' + CJK_LETTER + ')' +   // **加粗**后接中文
    '|~~([^~\\s][^~]*?)~~(?=' + CJK_LETTER + ')', 'g');     // ~~删除~~后接中文

  function rescanCjkEmphasis(str, docPath, boldBase) {
    var D = window.docx;
    var out = [];
    var last = 0;
    var m;
    RE_CJK_EMPH.lastIndex = 0;
    while ((m = RE_CJK_EMPH.exec(str)) !== null) {
      if (m.index > last) out.push(new D.TextRun(Object.assign({ text: str.slice(last, m.index) }, boldBase)));
      if (m[1] !== undefined) out.push(new D.TextRun(Object.assign({ text: m[1], bold: true }, boldBase)));
      else out.push(new D.TextRun(Object.assign({ text: m[2], strike: true }, boldBase)));
      last = RE_CJK_EMPH.lastIndex;
    }
    if (last < str.length) out.push(new D.TextRun(Object.assign({ text: str.slice(last) }, boldBase)));
    return out;
  }

  // 内联 token → docx run 数组(顺序保持;async 递归保证嵌套 link/strong 内的图片先落定)
  async function inlineRuns(tokens, docPath, boldBase) {
    var D = window.docx;
    var out = [];
    var arr = tokens || [];
    for (var i = 0; i < arr.length; i++) {
      var t = arr[i];
      switch (t.type) {
        case 'text':
          // marked 裸文本 token 无子 tokens;含字面 **/~~ 时走 CJK 补解析,否则直接输出
          if (t.tokens && t.tokens.length) {
            out = out.concat(await inlineRuns(t.tokens, docPath, boldBase));
          } else if (/\*\*|~~/.test(t.text || '')) {
            out = out.concat(rescanCjkEmphasis(t.text || '', docPath, boldBase));
          } else {
            out.push(new D.TextRun(Object.assign({ text: t.text || '' }, boldBase)));
          }
          break;
        case 'escape':
          out.push(new D.TextRun({ text: t.text }));
          break;
        case 'strong':
          if (t.tokens && t.tokens.length) {
            out = out.concat(await inlineRuns(t.tokens, docPath, Object.assign({}, boldBase, { bold: true })));
          } else {
            out.push(new D.TextRun(Object.assign({ text: t.text || '', bold: true }, boldBase)));
          }
          break;
        case 'em':
          if (t.tokens && t.tokens.length) {
            out = out.concat(await inlineRuns(t.tokens, docPath, Object.assign({}, boldBase, { italics: true })));
          } else {
            out.push(new D.TextRun(Object.assign({ text: t.text || '', italics: true }, boldBase)));
          }
          break;
        case 'del':
          if (t.tokens && t.tokens.length) {
            out = out.concat(await inlineRuns(t.tokens, docPath, Object.assign({}, boldBase, { strike: true })));
          } else {
            out.push(new D.TextRun(Object.assign({ text: t.text || '', strike: true }, boldBase)));
          }
          break;
        case 'codespan':
          out.push(new D.TextRun({ text: t.text, font: 'Consolas', shading: { type: D.ShadingType.CLEAR, fill: 'F2F2F2' } }));
          break;
        case 'br':
          out.push(new D.TextRun({ break: 1 }));
          break;
        case 'link':
          out.push(new D.ExternalHyperlink({
            children: t.tokens ? await inlineRuns(t.tokens, docPath, boldBase)
              : [new D.TextRun({ text: t.text || t.href, style: 'Hyperlink' })],
            link: t.href
          }));
          break;
        case 'image': {
          var im = await resolveImage(t.href, docPath);
          if (!im) {
            out.push(new D.TextRun({ text: '[图片: ' + (t.text || t.href) + ']', color: '999999', italics: true }));
          } else {
            var rec = registerImage(im.path);
            out.push(new D.ImageRun({
              data: placeholderBytes(rec.seq),
              type: im.type,
              transformation: { width: im.w, height: im.h }
            }));
          }
          break;
        }
        case 'html':
          out.push(new D.TextRun({ text: String(t.text || '').replace(/<[^>]*>/g, '') }));
          break;
        default:
          out.push(new D.TextRun({ text: t.text || '' }));
      }
    }
    return out;
  }

  // 单个块级段落构建器:prefixRun 用于任务列表状态字符,styleBase 供表格/标题做 run 级样式(size/color/bold)
  function para(t, docPath, extra, prefixRun, styleBase) {
    var D = window.docx;
    return inlineRuns(t.tokens || [], docPath, styleBase || {}).then(function (runs) {
      if (prefixRun) runs = [prefixRun].concat(runs);
      return new D.Paragraph(Object.assign({ children: runs }, extra || {}));
    });
  }

  // 正文段落标准样式(v7.1.4 方案3 无损项):两端对齐、首行缩进 2 字符(480 twips @12pt)、
  // 段后 6pt、1.5 倍行距、孤行控制关。仅顶层正文段落使用;列表/表格/引用/代码保持各自布局。
  // 注意:OOXML w:jc 的两端对齐合法值是 "both"(docx 库 AlignmentType.JUSTIFIED),
  // 写成 "justified" 属于非法枚举,Word/WPS 会判定文件内容无效拒绝打开(v8.0.1 修复)。
  function bodyExtra() {
    return {
      alignment: 'both',
      indent: { firstLine: 480 },
      spacing: { after: 120, line: 360, lineRule: 'auto' },
      widowControl: false
    };
  }

  // 列表:numbering config 收集器(每个有序列表分配一个 reference)
  function makeNumbering() {
    var refs = [];
    function nextRef(start) {
      var id = 'ol' + refs.length;
      var levels = [];
      for (var lv = 0; lv < 5; lv++) {
        levels.push({ level: lv, format: 'decimal', text: '%' + (lv + 1) + '.', alignment: 'start', start: start || 1 });
      }
      refs.push({ reference: id, levels: levels });
      return id;
    }
    return { refs: refs, nextRef: nextRef };
  }

  function listBlocks(t, docPath, level, num) {
    var D = window.docx;
    var refId = t.ordered ? num.nextRef(t.start) : null;
    var itemOps = t.items.map(function (item) {
      var prefixRun = item.task ? new D.TextRun({ text: item.checked ? '☑ ' : '☐ ' }) : null;
      var innerOps = item.tokens.map(function (ct) {
        if (ct.type === 'list') return listBlocks(ct, docPath, level + 1, num);  // 嵌套列表
        var extra = t.ordered
          ? { numbering: { reference: refId, level: level } }
          : { bullet: { level: level } };
        return para(ct, docPath, extra, prefixRun);
      });
      return Promise.all(innerOps);
    });
    return Promise.all(itemOps).then(function (arrs) {
      var blocks = [];
      arrs.forEach(function (a) {
        a.forEach(function (b) {
          if (Array.isArray(b)) blocks = blocks.concat(b); else blocks.push(b);
        });
      });
      return blocks;
    });
  }

  // blockquote:递归其内部块,统一加左竖线样式
  function quoteBlocks(t, docPath) {
    var D = window.docx;
    var quoteExtra = {
      indent: { left: 360 },
      border: { left: { style: D.BorderStyle.SINGLE, size: 12, color: 'CCCCCC', space: 12 } },
      spacing: { after: 80 }
    };
    var ops = t.tokens.map(function (ct) {
      if (ct.type === 'list') return listBlocks(ct, docPath, 0, makeNumbering());
      if (ct.type === 'code') return codeBlocks(ct);
      if (ct.type === 'blockquote') return quoteBlocks(ct, docPath);
      return para(ct, docPath, quoteExtra);
    });
    return Promise.all(ops).then(function (arrs) {
      var out = [];
      arrs.forEach(function (a) {
        if (Array.isArray(a)) out = out.concat(a); else out.push(a);
      });
      return out;
    });
  }

  function codeBlocks(t) {
    var D = window.docx;
    var lines = String(t.text || '').replace(/\n$/, '').split('\n');
    return Promise.resolve(lines.map(function (line) {
      return new D.Paragraph({
        children: [new D.TextRun({ text: line.length ? line : ' ', font: 'Consolas', size: 18 })],
        shading: { type: D.ShadingType.CLEAR, fill: 'F5F5F5' },
        spacing: { after: 0, line: 240 }
      });
    }));
  }

  // ============ Mermaid → PNG(v7.1.4:导出时把流程图渲染为图片嵌入,不再输出源码文本) ============
  // 固定 default 主题:Word 交付物为白底,dark 主题色块不适合正式文档
  function ensureMermaidLib() {
    if (window.mermaid) {
      // 编辑器可能已按预览配置(strict+htmlLabels)初始化过,导出前强制重设为画布安全配置
      window.mermaid.initialize(mermaidExportConfig());
      return Promise.resolve();
    }
    return injectScript('vendor/mermaid.min.js').then(function () {
      if (!window.mermaid) throw new Error('mermaid 库加载失败');
      window.mermaid.initialize(mermaidExportConfig());
    });
  }
  function mermaidExportConfig() {
    return {
      startOnLoad: false,
      theme: 'default',
      securityLevel: 'loose',
      fontFamily: '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
      // 关闭 htmlLabels:避免 SVG 含 foreignObject(Chromium canvas 拒绝绘制含 foreignObject 的 SVG,否则导出空白)
      flowchart: { htmlLabels: false },
      htmlLabels: false
    };
  }

  // SVG 文本 → PNG(2x 分辨率渲染保证清晰度);返回 { bytes, w, h } 显示逻辑尺寸(≤6 英寸宽)
  function svgToPngBytes(svgText) {
    var m = svgText.match(/viewBox="([^"]+)"/);
    var w = 800, h = 600;
    if (m) {
      var p = m[1].trim().split(/\s+/).map(Number);
      if (p.length === 4 && p[2] > 0 && p[3] > 0) { w = Math.round(p[2]); h = Math.round(p[3]); }
    }
    // 显式宽高:无 width 属性的 SVG 在 Chromium 里 naturalWidth 可能为 0
    if (!/width="[\d.]+"/.test(svgText.slice(0, 400))) {
      svgText = svgText.replace('<svg', '<svg width="' + w + '" height="' + h + '"');
    }
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        try {
          var iw = img.naturalWidth || w, ih = img.naturalHeight || h;
          var scale = 2;  // 2x 渲染,Word 内按逻辑尺寸显示(矢量级清晰)
          var cw = Math.min(Math.round(iw * scale), 3200), ch = Math.round(ih * cw / iw);
          var c = document.createElement('canvas');
          c.width = cw; c.height = ch;
          c.getContext('2d').drawImage(img, 0, 0, cw, ch);
          c.toBlob(function (blob) {
            if (!blob) { resolve(null); return; }
            blob.arrayBuffer().then(function (ab) {
              // Word 内显示尺寸:宽 ≤ 576px(6 英寸 @96dpi),等比
              var dw = Math.min(iw, 576), dh = Math.round(ih * dw / iw);
              resolve({ bytes: new Uint8Array(ab), w: dw, h: dh });
            }).catch(function () { resolve(null); });
          }, 'image/png');
        } catch (e) { resolve(null); }
      };
      img.onerror = function () { resolve(null); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
    });
  }

  var mermaidSeq = 0;
  async function mermaidToPng(code) {
    var r = await window.mermaid.render('mmdexp' + (++mermaidSeq), String(code || ''));
    var svgText = typeof r === 'string' ? r : (r && r.svg) || '';
    if (!svgText) return null;
    return svgToPngBytes(svgText);
  }

  // 代码块入口:mermaid 块渲染为图片嵌入,其余保持代码块文本;渲染失败兜底输出源码
  async function codeBlockOrMermaid(t) {
    if (/^mermaid$/i.test(t.lang || '')) {
      try {
        await ensureMermaidLib();
        var png = await mermaidToPng(t.text);
        if (png && png.bytes && png.bytes.length) {
          var D = window.docx;
          return [new D.Paragraph({
            alignment: 'center',
            spacing: { before: 80, after: 80 },
            children: [new D.ImageRun({ data: png.bytes, transformation: { width: png.w, height: png.h } })]
          })];
        }
      } catch (e) {
        console.error('Mermaid 导出失败,回退为源码块:', e);
      }
    }
    return codeBlocks(t);
  }

  function tableBlock(t, docPath, formal) {
    var D = window.docx;
    var sz = formal ? { size: 18 } : {};  // 正式格式:表格内容小五 9pt
    function cell(cell, isHeader, align) {
      var alignExtra = {};
      if (align === 'center') alignExtra.alignment = D.AlignmentType.CENTER;
      if (align === 'right') alignExtra.alignment = D.AlignmentType.RIGHT;
      var pOp = isHeader
        ? inlineRuns(cell.tokens || [], docPath, Object.assign({ bold: true }, sz)).then(function (runs) { return new D.Paragraph(Object.assign({ children: runs }, alignExtra)); })
        : para(cell, docPath, alignExtra, null, sz);
      return pOp.then(function (p) {
        return new D.TableCell({
          children: [p],
          shading: isHeader ? { type: D.ShadingType.CLEAR, fill: 'EEEEEE' } : undefined,
          margins: { top: 60, bottom: 60, left: 100, right: 100 }
        });
      });
    }
    var headerOp = Promise.all((t.header || []).map(function (c, i) {
      return cell(c, true, (t.align && t.align[i]) || null);
    })).then(function (cells) { return new D.TableRow({ children: cells }); });
    var rowOps = (t.rows || []).map(function (r) {
      return Promise.all(r.map(function (c, i) {
        return cell(c, false, (t.align && t.align[i]) || null);
      })).then(function (cells) { return new D.TableRow({ children: cells }); });
    });
    return Promise.all([headerOp].concat(rowOps)).then(function (rowsArr) {
      return new D.Table({ rows: rowsArr, width: { size: 100, type: D.WidthType.PERCENTAGE } });
    });
  }

  function hrBlock() {
    var D = window.docx;
    return Promise.resolve(new D.Paragraph({
      text: '',
      border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: '999999', space: 1 } },
      spacing: { after: 200 }
    }));
  }

  // 标题样式表(正式格式):字号 half-points、加粗、颜色、段前/段后 twips、outlineLevel。
  // H1-H3 黑色加粗(16/14/12pt);H4/H5 深蓝 #0F4761 不加粗(14pt);H6 兜底 12pt 黑。
  // 字体宋体(标准第 3 节「标题与正文同字体」;5.1 说明「微软雅黑」与之矛盾,以第 3 节为准)。
  // 全部写入 styles.xml(defaultStyles.heading1-6),标题段落只挂 pStyle+numPr——真正的样式绑定,
  // 满足标准第 8 条「styles.xml 里要能查到 w:outlineLvl」
  var FORMAL_HEADING = {
    1: { size: 32, bold: true, color: '000000', before: 480, after: 120, outline: 0 },
    2: { size: 28, bold: true, color: '000000', before: 240, after: 80, outline: 1 },
    3: { size: 24, bold: true, color: '000000', before: 160, after: 80, outline: 2 },
    4: { size: 28, bold: false, color: '0F4761', before: 80, after: 40, outline: 3 },
    5: { size: 28, bold: false, color: '0F4761', before: 80, after: 40, outline: 4 },
    6: { size: 24, bold: true, color: '000000', before: 80, after: 40, outline: 5 }
  };

  function formalStyles() {
    var FONT = { ascii: 'SimSun', hAnsi: 'SimSun', eastAsia: 'SimSun' };
    var ds = { document: { run: { font: FONT, size: 24 } } };  // 正文小四 12pt,中西文统一宋体
    [1, 2, 3, 4, 5, 6].forEach(function (lv) {
      var st = FORMAL_HEADING[lv];
      ds['heading' + lv] = {
        run: { size: st.size, bold: st.bold, color: st.color, font: FONT },
        paragraph: { spacing: { before: st.before, after: st.after }, outlineLevel: st.outline }
      };
    });
    return ds;
  }

  function headingBlock(t, formal) {
    var D = window.docx;
    var map = ['HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4', 'HEADING_5', 'HEADING_6'];
    var depth = Math.min(t.depth, 6);
    if (!formal) {
      return para(t, null, { heading: D.HeadingLevel[map[depth - 1]], spacing: { before: 240, after: 120 } });
    }
    // 正式格式:外观全在样式级(styles.xml),段落只挂 pStyle + 多级编号 1/1.1/1.1.1
    return para(t, null, {
      heading: D.HeadingLevel[map[depth - 1]],
      numbering: { reference: 'hnum', level: Math.min(depth, 5) - 1 }
    });
  }

  // 标题纯文本(封面主标题用)
  function headingText(t) {
    var s = '';
    (t.tokens || []).forEach(function (x) {
      if (x.text) s += x.text;
      else if (x.tokens) s += x.tokens.map(function (y) { return y.text || ''; }).join('');
    });
    return s.trim();
  }

  // 封面(正式格式):若干空行近似垂直居中 + 主标题 28pt 加粗居中 + 副题 14pt + 日期 14pt,分页后进正文。
  // 编制单位无数据来源,封面由主标题/副题(文件名)/日期组成,可生成后在 Word 中补改
  function coverBlocks(title, fileName) {
    var D = window.docx;
    var d = new Date();
    var ds = d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
    var out = [];
    for (var i = 0; i < 7; i++) out.push(new D.Paragraph({ children: [] }));
    out.push(new D.Paragraph({
      alignment: 'center',
      children: [new D.TextRun({ text: title, size: 56, bold: true })]
    }));
    out.push(new D.Paragraph({
      alignment: 'center',
      spacing: { before: 340, line: 384, lineRule: 'auto' },
      children: [new D.TextRun({ text: fileName, size: 28 })]
    }));
    out.push(new D.Paragraph({
      alignment: 'center',
      spacing: { before: 200, line: 360, lineRule: 'auto' },
      children: [new D.TextRun({ text: ds, size: 28 })]
    }));
    out.push(new D.Paragraph({ children: [new D.PageBreak()] }));
    return out;
  }

  // CJK flanking 兼容处理已内联至 run 层(见 rescanCjkEmphasis),导出前无需文本预处理

  /**
   * 导出主流程
   * @param {string} mdText Markdown 全文
   * @param {string|null} docPath 当前文档绝对路径(相对图片基准;null 时图片渲染占位)
   * @param {boolean} formal 正式格式模式:v7.1.4 标准格式说明——标题多级编号/样式表/封面/表格 9pt
   * @returns {Promise<{docxB64: string, images: Array<{seq: number, path: string}>}>}
   *   docxB64 为仅含占位图片的骨架 docx base64；images 为占位序号→真实图片绝对路径表，
   *   交后端写盘时流式替换真实图片(大文件不再经 JS/IPC 搬运图片字节)
   */
  function exportDocx(mdText, docPath, formal) {
    var D = window.docx;
    imageCtx = { list: [], byPath: {}, dims: {} }; // 每次导出重建图片登记表
    var tokens = window.marked.lexer(mdText).filter(function (t) { return t.type !== 'space'; });
    var firstH1Text = null;
    if (formal) {
      for (var i = 0; i < tokens.length; i++) {
        if (tokens[i].type === 'heading' && tokens[i].depth === 1) { firstH1Text = headingText(tokens.splice(i, 1)[0]); break; }
      }
    }
    var num = makeNumbering();
    if (formal) {
      // 标题多级编号:1 / 1.1 / 1.1.1 …(样式绑定,由 Word 自动生成)
      num.refs.push({
        reference: 'hnum',
        levels: [0, 1, 2, 3, 4].map(function (lv) {
          var fmt = [];
          for (var k = 0; k <= lv; k++) fmt.push('%' + (k + 1));
          return { level: lv, format: 'decimal', text: fmt.join('.') + '.', alignment: 'start', start: 1 };
        })
      });
    }
    var blockOps = tokens.map(function (t) {
      switch (t.type) {
        case 'heading': return headingBlock(t, formal);
        case 'paragraph': return para(t, docPath, bodyExtra());
        case 'text': return para(t, docPath, bodyExtra());
        case 'list': return listBlocks(t, docPath, 0, num);
        case 'table': return tableBlock(t, docPath, formal);
        case 'code': return codeBlockOrMermaid(t);
        case 'blockquote': return quoteBlocks(t, docPath);
        case 'hr': return hrBlock();
        case 'html': return Promise.resolve([new D.Paragraph({ children: [new D.TextRun({ text: String(t.text || '').replace(/<[^>]*>/g, '') })] })]);
        case 'def': return Promise.resolve(null);
        default: return Promise.resolve(null);
      }
    });
    return Promise.all(blockOps).then(function (arrs) {
      var children = [];
      arrs.forEach(function (a) {
        if (!a) return;
        if (Array.isArray(a)) children = children.concat(a); else children.push(a);
      });
      // 封面(仅正式格式;主标题缺失时用文件名兜底)
      if (formal) {
        var base = docPath ? docPath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '') : '';
        if (!base) base = '未命名文档';
        children = coverBlocks(firstH1Text || base, base).concat(children);
      }
      if (!children.length) children = [new D.Paragraph({ text: '' })];
      // 页面设置:标准第 2 节——A4 纵向,上下 2.54cm/左右 3.17cm,页眉 1.5cm/页脚 1.75cm(twips)
      // 页脚页码「当前页-总页数」,宋体 9pt 居中
      var doc = new D.Document({
        numbering: { config: num.refs },
        // 正式格式:标准样式级定义(正文宋体小四 + Heading1-6 字号/加粗/颜色/间距/outlineLvl 全写入 styles.xml);
        // 通用模式:仅文档默认字体字号(标题保持库内置主题样式)
        styles: formal
          ? { default: formalStyles() }
          : {
              default: {
                document: { run: { font: { ascii: 'SimSun', hAnsi: 'SimSun', eastAsia: 'SimSun' }, size: 24 } }
              }
            },
        sections: [{
          properties: {
            page: {
              size: { width: 11906, height: 16838 },  // A4 纵向
              margin: { top: 1440, bottom: 1440, left: 1797, right: 1797, header: 850, footer: 992 }
            }
          },
          footers: {
            default: new D.Footer({
              children: [new D.Paragraph({
                alignment: 'center',
                children: [new D.TextRun({ size: 18, children: [D.PageNumber.CURRENT, '-', D.PageNumber.TOTAL_PAGES] })]
              })]
            })
          },
          children: children
        }]
      });
      return D.Packer.toBlob(doc);
    }).then(function (blob) {
      return blob.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        var bin = '';
        var CH = 8192;
        for (var i = 0; i < bytes.length; i += CH) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
        }
        return { docxB64: btoa(bin), images: imageCtx.list.slice() };
      });
    });
  }

  window.__mdExportWord = {
    ensureLibs: ensureLibs,
    export: exportDocx
  };
})();
