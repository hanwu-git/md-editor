'use strict';
// Word (.docx) 转 Markdown 转换模块(v7.0.0)
// 依赖懒加载:vendor/mammoth.browser.min.js + vendor/turndown.js(完全本地内置,无 CDN)。
// docx 的 XML 预处理(剥离 mc:AlternateContent / wpc 画布外壳)已在 Rust 后端完成,
// 此模块只负责:mammoth 解析 HTML → 图片经后端落盘为相对路径 → turndown 转 Markdown。
// 暴露 window.__docxImport,供 app.js 菜单调用。

(function () {
  var pending = {}; // src -> Promise,去重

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
    return Promise.all([
      injectScript('vendor/mammoth.browser.min.js'),
      injectScript('vendor/turndown.js')
    ]).then(function () {
      if (!window.mammoth) throw new Error('mammoth 加载失败');
      if (!window.TurndownService) throw new Error('turndown 加载失败');
    });
  }

  // GFM 管道表格规则:turndown 核心不转换 <table>,自行按行拼装
  function addTableRule(td) {
    td.addRule('gfmTable', {
      filter: ['table'],
      replacement: function (content, node) {
        var rows = Array.prototype.slice.call(node.querySelectorAll('tr'));
        var lines = rows.map(function (tr) {
          var cells = Array.prototype.slice.call(tr.children);
          if (!cells.length) return null;
          return '| ' + cells.map(function (c) {
            var t = c.textContent.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
            return t || ' ';
          }).join(' | ') + ' |';
        }).filter(Boolean);
        if (!lines.length) return content || '';
        var cols = (rows[0] && rows[0].children.length) || 1;
        var sep = '| ' + new Array(cols).join('x').split('x').map(function () { return '---'; }).join(' | ') + ' |';
        return [lines[0], sep].concat(lines.slice(1)).join('\n');
      }
    });
  }

  function b64ToArrayBuffer(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  // 兼容 WPS 自定义样式 ID:按标准样式名映射大纲层级(样本实测 styleId 为 1/21 等私有值)
  var STYLE_MAP = [
    "p[style-name='Heading 1'] => h1:fresh",
    "p[style-name='heading 1'] => h1:fresh",
    "p[style-name='Heading 2'] => h2:fresh",
    "p[style-name='heading 2'] => h2:fresh"
  ].join('\n');

  /**
   * 转换主流程
   * @param {string} docxB64 后端预处理重打包后的 docx(base64)
   * @param {string} mdPath  输出 .md 绝对路径(图片落盘到其同级 image/ 目录)
   * @returns {Promise<string>} Markdown 全文
   */
  function convert(docxB64, mdPath) {
    var imgSeq = 0;
    var extByType = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/bmp': 'bmp' };

    // 图片转换器:字节经后端落盘,md 中引用相对路径(与粘贴图片的 image/ 目录约定一致)
    var imageConverter = mammoth.images.imgElement(function (image) {
      return image.readAsBase64String().then(function (data) {
        imgSeq += 1;
        var ext = extByType[image.contentType] || 'png';
        return window.mdAPI.saveImportImage({ mdPath: mdPath, dataB64: data, ext: ext, seq: imgSeq })
          .then(function (rel) {
            if (!rel) throw new Error('图片落盘失败');
            return { src: rel };
          });
      });
    });

    return mammoth.convertToHtml(
      { arrayBuffer: b64ToArrayBuffer(docxB64) },
      { styleMap: STYLE_MAP, convertImage: imageConverter }
    ).then(function (result) {
      var td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
      addTableRule(td);
      var md = td.turndown(result.value);
      // mammoth 把图片路径中的 _ . 等转义为 \_ \. 导致引用失效;仅对图片 URL 去转义
      return md.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (m0, alt, url) {
        return '![' + alt + '](' + url.replace(/\\([_.()*#[\]!])/g, '$1') + ')';
      });
    });
  }

  window.__docxImport = {
    ensureLibs: ensureLibs,
    convert: convert
  };
})();
