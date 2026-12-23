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
   * @param {string} docxB64 后端预处理重打包后的 docx 骨架(base64，不含图片)
   * @param {string} mdPath  输出 .md 绝对路径(保留参数，图片已由后端落盘到其同级 image/ 目录)
   * @param {string[]} images 后端已落盘的图片相对路径表(下标 = __MDIMG__ 标记序号 - 1)
   * @returns {Promise<string>} Markdown 全文
   */
  function convert(docxB64, mdPath, images) {
    var imgList = Array.isArray(images) ? images : [];
    // 大文件优化：图片已由 Rust 侧按文档顺序直接落盘，这里只解析 document.xml 中注入的
    // __MDIMG_XXXX__ 标记取相对路径，不再把图片字节经 IPC/base64 搬进 WebView
    // （442MB 文档 + 576 张图片曾因此传输/解码卡死）。
    var imageConverter = mammoth.images.imgElement(function (image) {
      var alt = image.altText || '';
      var m = /^__MDIMG_(\d+)__([\s\S]*)$/.exec(alt);
      if (m) {
        var rel = imgList[parseInt(m[1], 10) - 1];
        return { src: rel || '', alt: m[2] || '' };
      }
      return { src: '' };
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
