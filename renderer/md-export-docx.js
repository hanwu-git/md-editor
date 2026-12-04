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

  function bytesToDataUrl(bytes) {
    var bin = '';
    var CH = 8192;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return 'data:image/png;base64,' + btoa(bin);
  }

  // 图片 → { bytes, w, h };docPath 为空/读失败时返回 null(调用方渲染占位文本)
  function resolveImage(src, docPath) {
    var s = src.replace(/\\([_.()*#[\]!])/g, '$1');   // 兼容 Word 转 MD 输出的转义路径
    if (!docPath || /^[a-z]+:/i.test(s)) return Promise.resolve(null);
    var abs = dirname(docPath) + '/' + s.replace(/^\.\//, '');
    return window.mdAPI.readImageBytes(abs).then(function (arr) {
      if (!arr || !arr.length) return null;
      var bytes = new Uint8Array(arr);
      return new Promise(function (done) {
        var url = URL.createObjectURL(new Blob([bytes]));
        var img = new Image();
        img.onload = function () {
          URL.revokeObjectURL(url);
          var w = img.naturalWidth || 400, h = img.naturalHeight || 300;
          if (w > MAX_IMG_W) { h = Math.round(h * MAX_IMG_W / w); w = MAX_IMG_W; }
          done({ bytes: bytes, w: w, h: h });
        };
        img.onerror = function () { URL.revokeObjectURL(url); done({ bytes: bytes, w: 400, h: 300 }); };
        img.src = url;
      });
    }).catch(function () { return null; });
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
            out.push(new D.ImageRun({ data: im.bytes, transformation: { width: im.w, height: im.h } }));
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

  // 单个块级段落构建器:prefixRun 用于任务列表状态字符
  function para(t, docPath, extra, prefixRun) {
    var D = window.docx;
    return inlineRuns(t.tokens || [], docPath, {}).then(function (runs) {
      if (prefixRun) runs = [prefixRun].concat(runs);
      return new D.Paragraph(Object.assign({ children: runs }, extra || {}));
    });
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

  function tableBlock(t, docPath) {
    var D = window.docx;
    function cell(cell, isHeader, align) {
      var alignExtra = {};
      if (align === 'center') alignExtra.alignment = D.AlignmentType.CENTER;
      if (align === 'right') alignExtra.alignment = D.AlignmentType.RIGHT;
      var pOp = isHeader
        ? inlineRuns(cell.tokens || [], docPath, { bold: true }).then(function (runs) { return new D.Paragraph(Object.assign({ children: runs }, alignExtra)); })
        : para(cell, docPath, alignExtra);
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

  function headingBlock(t) {
    var D = window.docx;
    var map = ['HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4', 'HEADING_5', 'HEADING_6'];
    return para(t, null, {
      heading: D.HeadingLevel[map[Math.min(t.depth, 6) - 1]],
      spacing: { before: 240, after: 120 }
    });
  }

  // CJK flanking 兼容处理已内联至 run 层(见 rescanCjkEmphasis),导出前无需文本预处理

  /**
   * 导出主流程
   * @param {string} mdText Markdown 全文
   * @param {string|null} docPath 当前文档绝对路径(相对图片基准;null 时图片渲染占位)
   * @returns {Promise<string>} docx 文件 base64(交后端选路径写盘)
   */
  function exportDocx(mdText, docPath) {
    var D = window.docx;
    var tokens = window.marked.lexer(mdText).filter(function (t) { return t.type !== 'space'; });
    var num = makeNumbering();
    var blockOps = tokens.map(function (t) {
      switch (t.type) {
        case 'heading': return headingBlock(t);
        case 'paragraph': return para(t, docPath, {});
        case 'text': return para(t, docPath, {});
        case 'list': return listBlocks(t, docPath, 0, num);
        case 'table': return tableBlock(t, docPath);
        case 'code': return codeBlocks(t);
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
      var doc = new D.Document({
        numbering: { config: num.refs },
        styles: {
          default: {
            document: { run: { font: { ascii: 'Calibri', eastAsia: 'SimSun' }, size: 21 } }  // 五号 10.5pt,中文宋体
          }
        },
        sections: [{
          properties: { page: { size: { width: 11906, height: 16838 } } },  // A4 纵向(twips)
          children: children.length ? children : [new D.Paragraph({ text: '' })]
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
        return btoa(bin);
      });
    });
  }

  window.__mdExportWord = {
    ensureLibs: ensureLibs,
    export: exportDocx
  };
})();
