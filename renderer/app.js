'use strict';

(function () {
  // ============ 状态 ============
  const state = {
    // 当前激活文档的镜像（绝大多数既有逻辑仍读写这些字段，改造成本最小）
    filePath: null,
    fileName: '未命名',
    encoding: 'UTF-8',
    bom: false,
    dirty: false,
    // 多标签：tabs 保存所有打开文档；活跃 tab 内容始终镜像到上面字段 + editor.value
    tabs: [],
    activeTabId: null,
    recent: [],
    theme: 'light',
    version: '',
    showPreview: true,
    previewOnly: false,
    syncScroll: true,
    wrap: true
  };

  const $ = (id) => document.getElementById(id);
  const editor = $('editor');
  const preview = $('preview');
  const lineNums = $('line-nums');

  // ============ marked 配置 ============
  marked.use({ gfm: true, breaks: true });

  const renderer = new marked.Renderer();
  const origCode = renderer.code.bind(renderer);
  renderer.code = function ({ text, lang, escaped }) {
    const langStr = (lang || '').toLowerCase();
    if (langStr === 'mermaid' || langStr === 'mmd') {
      // 保留文本在 pre 内部；textContent 会自动解码 HTML 实体，Mermaid 按行解析原始语法
      return `<pre class="mermaid">${escapeHtml(text)}</pre>`;
    }
    return origCode({ text, lang, escaped });
  };
  // 自定义图片：把相对路径解析为绝对路径并标记，渲染后读取本地文件展示
  renderer.image = function ({ href, title, text }) {
    const alt = text ? ` alt="${escapeAttr(text.split(/\s+/)[0])}"` : '';
    const ttl = title ? ` title="${escapeAttr(title)}"` : '';
    return `<span class="md-img" data-mdimage="${escapeAttr(href)}"><img src="" loading="lazy"${alt}${ttl}></span>`;
  };
  marked.setOptions({ renderer });

  function escapeAttr(s) {
    return s.replace(/"/g, '&quot;');
  }

  // ---- 本地图片渲染：相对/绝对路径 → 绝对路径 → 读取字节 → data URL ----

  // 把 md 里引用的图片路径解析为绝对路径（相对路径基于当前文件所在目录）
  function resolveImagePath(href) {
    if (!href) return null;
    let h = href.trim();
    if (/^data:/i.test(h)) return h;              // data URL 直接返回
    if (/^https?:\/\//i.test(h)) return h;         // 网络图片保持原样
    if (/^[a-zA-Z]:[\\/]/.test(h) || h.startsWith('\\\\')) return h; // 已是绝对路径
    const t = curTab();
    const base = (t && t.filePath) ? t.filePath.replace(/[\\/][^\\/]*$/, '') : '';
    if (!base) return h;
    // 合并路径（处理 ./ 与 ../
    const joined = base + '/' + h;
    const parts = joined.split(/[\\/]/);
    const out = [];
    for (const p of parts) {
      if (p === '.' || p === '') continue;
      if (p === '..') { out.pop(); continue; }
      out.push(p);
    }
    return out.join('\\');
  }

  const MIME_BY_EXT = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon'
  };

  function dataUrl(bytes, path) {
    const ext = (path.split('.').pop() || '').toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'image/png';
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return `data:${mime};base64,${btoa(bin)}`;
  }

  // 渲染后处理所有 [data-mdimage] 图片节点（去重加载）
  function loadLocalImages() {
    if (!window.mdAPI || !window.mdAPI.readImageBytes) return;
    const nodes = Array.from(preview.querySelectorAll('[data-mdimage]'));
    nodes.forEach((el) => {
      if (el.dataset.loading || el.dataset.loaded) return;
      const href = el.dataset.mdimage;
      el.dataset.loading = '1';
      const abs = resolveImagePath(href);
      // 网络/data 图片无需后端读取
      if (/^data:/i.test(abs) || /^https?:\/\//i.test(abs)) {
        const img = el.querySelector('img');
        if (img) img.src = abs;
        el.dataset.loaded = '1';
        return;
      }
      // 优先走 asset 协议：浏览器原生懒加载/流式读取，避免大文档数百张大图经 IPC+base64 卡死
      const asset = window.mdAPI.toAssetUrl ? window.mdAPI.toAssetUrl(abs) : null;
      if (asset) {
        const img = el.querySelector('img');
        if (img) img.src = asset;
        el.dataset.loaded = '1';
        return;
      }
      window.mdAPI.readImageBytes(abs).then((bytes) => {
        const img = el.querySelector('img');
        if (img && Array.isArray(bytes) && bytes.length) img.src = dataUrl(bytes, abs);
        else if (img) img.alt = '(图片加载失败)';
        el.dataset.loaded = '1';
      }).catch(() => {
        const img = el.querySelector('img');
        if (img) img.alt = '(图片加载失败)';
        el.dataset.loaded = '1';
      });
    });
  }

  // 原生 HTML <img> 标签（Word 转 Markdown 常见）：marked 原样输出，相对路径
  // 会被 WebView 解析到应用内部地址导致全部裂图。这里复用本地图片管线，
  // 把非网络/data 的 src 换成 data URL。带内存缓存，避免每次输入后整篇重载。
  const nativeImgCache = new Map(); // abs -> dataUrl
  // 原生 <img>（非 Markdown 语法）管线：串行渐进加载，避免大文档数百张图同时
  // IPC 读取+解码造成卡顿；配合 loading=lazy，视口外图片滚动到才解码
  function loadNativeImages() {
    if (!window.mdAPI || !window.mdAPI.readImageBytes) return;
    const pending = [];
    preview.querySelectorAll('img').forEach((img) => {
      if (img.closest('.md-img')) return;            // Markdown 语法图片由 data-mdimage 管线处理
      const raw = img.getAttribute('src');
      if (!raw || img.dataset.nativeDone) return;
      const abs = resolveImagePath(raw);
      if (!abs) return;
      if (/^data:/i.test(abs) || /^https?:\/\//i.test(abs)) { img.dataset.nativeDone = '1'; return; }
      img.dataset.nativeDone = '1';
      img.loading = 'lazy';
      img.decoding = 'async';
      const asset = window.mdAPI.toAssetUrl ? window.mdAPI.toAssetUrl(abs) : null;
      if (asset) { img.src = asset; return; }
      const cached = nativeImgCache.get(abs);
      if (cached) { img.src = cached; return; }
      pending.push([img, abs]);
    });
    // 串行队列：一张读完换下一张，UI 保持流畅，图片自上而下渐进出现；
    // 重渲染后旧队列中引用的 img 已被丢弃，仅缓存照常生效
    let chain = Promise.resolve();
    for (const [img, abs] of pending) {
      chain = chain
        .then(() => window.mdAPI.readImageBytes(abs))
        .then((bytes) => {
          if (Array.isArray(bytes) && bytes.length) {
            const url = dataUrl(bytes, abs);
            nativeImgCache.set(abs, url);
            img.src = url;
          } else {
            img.alt = '(图片加载失败)';
          }
        })
        .catch(() => { img.alt = '(图片加载失败)'; });
    }
  }

  // ============ 渲染管线 ============
  let renderTimer = null;

  // ---- 双向精确跳转：预览块元素 ↔ 源码字符偏移 ----
  let srcLineStarts = [];   // 源码每行起始偏移
  let editorLineH = 24;      // 编辑区行高（px），由显示高度推算
  let jumpTimer = null;
  // 参与映射的块级 token 类型 → 其渲染出的顶层元素标签
  const TOKEN_TAGS = {
    heading: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'],
    paragraph: ['P'],
    blockquote: ['BLOCKQUOTE'],
    hr: ['HR'],
    code: ['PRE'],
    list: ['UL', 'OL'],
    table: ['TABLE'],
  };
  const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'source', 'col', 'area', 'base', 'embed', 'track', 'wbr']);
  // 会出现在词法结果里但不产生顶层元素的 token
  const SKIP_TOKENS = new Set(['def']);

  // 统计一段原生 HTML 会产生多少个顶层元素（与 preview.children 口径一致，注释不算）
  function countTopLevelEls(html) {
    let depth = 0, count = 0;
    const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      if (m[0].startsWith('<!--')) continue;
      const tag = m[1].toLowerCase();
      if (m[0][1] === '/') { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0) count++;
      if (!VOID_TAGS.has(tag) && !/\/>$/.test(m[0])) depth++;
    }
    return count;
  }

  // 渲染后按源码顺序逐个对齐「预览顶层元素 ↔ token」，写入 data-src-pos。
  // 不再要求"总数相等才标注"：html 块（Word 转出的裸 <img>/<table>）会产生不定数量的顶层元素，
  // 总数口径稍有不符就会让整篇文档丧失跳转。改为顺序对齐，对齐中断时保留已验证的前缀映射。
  function annotatePreview(src) {
    const topEls = Array.from(preview.children);
    const tokens = marked.lexer(src).filter((t) => t.type !== 'space');
    let cursor = 0, ei = 0;
    for (const tok of tokens) {
      if (SKIP_TOKENS.has(tok.type)) continue;
      let pos = src.indexOf(tok.raw, cursor);
      if (pos < 0) pos = cursor;
      if (tok.type === 'html') {
        // 原生 HTML 块：产生的所有顶层元素同属这一段源码，标注同一位置
        const n = countTopLevelEls(tok.raw);
        if (n === 0) { cursor = pos + tok.raw.length; continue; }
        if (ei + n > topEls.length) break;
        for (let k = 0; k < n; k++) topEls[ei + k].dataset.srcPos = String(pos);
        cursor = pos + tok.raw.length;
        ei += n;
        continue;
      }
      const tags = TOKEN_TAGS[tok.type];
      const el = topEls[ei];
      if (!tags || !el || !tags.includes(el.tagName)) break; // 结构异常：保留前缀，停止标注
      el.dataset.srcPos = String(pos);
      cursor = pos + tok.raw.length;
      ei++;
    }
  }

  function buildLineStarts(s) {
    const arr = [0];
    for (let i = 0; i < s.length; i++) if (s[i] === '\n') arr.push(i + 1);
    return arr;
  }

  // 由偏移转 0 起行号
  function lineOf(pos) {
    let l = 0;
    for (let i = 0; i < srcLineStarts.length; i++) { if (srcLineStarts[i] > pos) break; l = i; }
    return l;
  }

  function flashEl(el) {
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth; // 重排以重触发动画
    el.classList.add('flash');
    setTimeout(() => el && el.classList.remove('flash'), 1200);
  }

  // 镜像测距：计算源码偏移在编辑区内容坐标系中的视觉 Y（px，含软换行与 CSS 缩放）。
  // 按"行号×行高"估算在自动折行长段落（如图片下方的大段文字）下会大幅偏移，
  // 用同样式隐藏镜像 div 精确测出该偏移折行后的真实位置
  const _caretMirror = document.createElement('div');
  function caretVisualTop(ta, offset) {
    const cs = getComputedStyle(ta);
    const m = _caretMirror;
    m.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;margin:0;border:0;padding:0;box-sizing:content-box;';
    m.style.width = (ta.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) + 'px';
    m.style.fontFamily = cs.fontFamily;
    m.style.fontSize = cs.fontSize;
    m.style.fontWeight = cs.fontWeight;
    m.style.fontStyle = cs.fontStyle;
    m.style.letterSpacing = cs.letterSpacing;
    m.style.lineHeight = cs.lineHeight;
    m.style.tabSize = cs.tabSize;
    // 与 #editor / #editor.wrap 的换行行为保持一致
    if (state.wrap) { m.style.whiteSpace = 'pre-wrap'; m.style.overflowWrap = 'anywhere'; }
    else { m.style.whiteSpace = 'pre'; m.style.overflowWrap = 'normal'; }
    m.textContent = ta.value.slice(0, offset);
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    m.appendChild(marker);
    if (!m.parentNode) (ta.parentNode || document.body).appendChild(m);
    return marker.offsetTop;
  }

  // 右侧双击/点击一块 → 左侧选中并滚动到对应源码行
  // 联动开启时双击定位：先自动取消联动并同步状态栏/菜单显示（不再自动恢复），
  // 否则恢复联动后编辑器滚动事件会按比例把预览带跑，目标块脱离视野
  function jumpPreviewToSource(el, clickFrac) {
    const pos = Number(el.dataset.srcPos);
    if (!(pos >= 0)) return;
    if (state.syncScroll) setSyncScroll(false);
    flashEl(el);
    const line = lineOf(pos);
    const start = srcLineStarts[line];
    const next = line + 1 < srcLineStarts.length ? srcLineStarts[line + 1] : editor.value.length;
    const end = Math.max(start, next - (next > start ? 1 : 0)); // 去掉行尾换行
    editor.focus();
    editor.setSelectionRange(start, end);
    // 精确定位：把目标行滚到与预览点击点相同的相对高度；
    // 镜像测距失败时回退"行号×实时行高"估算
    const vpH = editor.clientHeight;
    let top = -1;
    try { top = caretVisualTop(editor, start); } catch (e) { top = -1; }
    if (top >= 0) {
      const padTop = parseFloat(getComputedStyle(editor).paddingTop) || 0;
      const frac = (typeof clickFrac === 'number' && isFinite(clickFrac)) ? Math.min(0.85, Math.max(0, clickFrac)) : 0;
      const target = padTop + top - frac * vpH;
      const maxTop = Math.max(0, editor.scrollHeight - vpH);
      editor.scrollTop = Math.max(0, Math.min(maxTop, target));
    } else {
      const lineH = parseFloat(getComputedStyle(editor).lineHeight) || editorLineH || 24;
      editor.scrollTop = line * lineH;
    }
    lineNums.scrollTop = editor.scrollTop;
    updateCursorInfo();
    // 锁住一帧同步，防残留滚动事件把预览带跑
    scrollSyncLock = true;
    requestAnimationFrame(() => { scrollSyncLock = false; });
  }

  // 左侧光标位置 → 右侧滚动到最近的预览块并高亮（toTop=true 时置顶，用于大纲跳转）
  // v7.1.2 修复：跳转滚动预览会触发 preview scroll 事件 → 反向联动滚动编辑器 →
  // WebView2 强制中断正在进行的 IME 拼音组合（表现为表格中打字"第一个字母变成第二个"）。
  // 与 jumpPreviewToSource 相同模式：锁住一帧同步，切断「跳转滚动 → 反向联动」链
  function jumpEditorToPreview(toTop) {
    if (!previewVisible()) return;
    const pos = editor.selectionStart;
    let best = null;
    for (const e of preview.querySelectorAll('[data-src-pos]')) {
      if (Number(e.dataset.srcPos) <= pos) best = e; else break;
    }
    if (best) {
      scrollSyncLock = true;
      flashEl(best);
      if (toTop) best.scrollIntoView({ block: 'start', behavior: 'auto' });
      else best.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      requestAnimationFrame(() => { scrollSyncLock = false; });
    }
  }

  function scheduleJumpEditor() {
    clearTimeout(jumpTimer);
    jumpTimer = setTimeout(jumpEditorToPreview, 220);
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderAll, 250);
    updateLineNumbers();
  }

  // ============ 本地图片目录提示：文档引用相对路径图片时在状态栏给出位置提醒 ============
  function updateImageDirHint() {
    const chip = $('status-imgdir');
    if (!chip) return;
    const t = curTab();
    const dirs = [];
    if (t && t.filePath) {
      const seen = new Set();
      // Markdown ![alt](path) 与原生 <img src="path">，仅取相对路径引用
      const re = /!\[[^\]]*\]\(([^)\s]+)\)|<img[^>]+src=["']([^"']+)["']/gi;
      let m;
      while ((m = re.exec(editor.value)) !== null) {
        const href = (m[1] || m[2] || '').trim();
        if (!href) continue;
        // 以源码里的原始引用为准：网络/data/绝对路径引用不随文档走，无需提示
        if (/^(https?:|data:)/i.test(href)) continue;
        if (/^[a-zA-Z]:[\\/]/.test(href) || href.startsWith('\\\\') || href.startsWith('/')) continue;
        const abs = resolveImagePath(href);
        if (!abs) continue;
        const dir = abs.replace(/[\\/][^\\/]*$/, '');
        if (dir && !seen.has(dir)) { seen.add(dir); dirs.push(dir); }
      }
    }
    if (dirs.length === 0) {
      chip.style.display = 'none';
      chip.textContent = '';
      chip.title = '';
      return;
    }
    chip.style.display = '';
    chip.textContent = '图片目录: ' + dirs[0] + (dirs.length > 1 ? ` 等${dirs.length}处` : '');
    chip.title = '本文档引用了本地图片，位于：\n' + dirs.join('\n')
      + '\n\n复制/移动本文档时请同步复制上述图片目录，否则图片将无法显示。';
  }

  function renderAll() {
    const t0 = performance.now();
    // IME 组合保护（v7.1.2）：compositionend 排队的渲染可能落进下一个字的组合期，
    // 表格大块渲染 + 联动滚动会打断组合导致按键错序 → 组合中顺延重试
    if (composing) { renderTimer = setTimeout(renderAll, 300); return; }
    const src = editor.value;
    srcLineStarts = buildLineStarts(src);
    let html;
    try {
      html = marked.parse(src);
    } catch (e) {
      html = `<p style="color:#c0392b">渲染失败：${escapeHtml(e.message)}</p>`;
    }
    preview.innerHTML = html;
    annotatePreview(src); // 记录「预览块元素 ↔ 源码字符偏移」映射，供双向精确跳转
    updateImageDirHint(); // 状态栏本地图片目录提示

    // 兼容性增强：将"看起来像 Mermaid 图"的缩进代码块提升为围栏式 mermaid 以参与渲染
    promoteIndentedMermaid();

    // 本地图片：读取相对/绝对路径的图片并展示（含原生 HTML <img> 标签）
    loadLocalImages();
    loadNativeImages();

    // 代码高亮（非 mermaid）
    highlightCodeBlocks();

    // Mermaid 渲染
    renderMermaid().then(() => {
      const ms = Math.round(performance.now() - t0);
      $('render-time').textContent = `渲染 ${ms}ms · 自动刷新`;
      $('status-render').textContent = `渲染 ${ms}ms`;
    });

    // 浮动大纲：标题变化时重建
    buildOutline();
  }

  // ============ 浮动大纲面板 ============
  // 从源码提取 #~###### 标题（跳过围栏代码块），点击跳转到对应位置（编辑+预览联动）
  let outlineItems = [];
  let outlineSig = '';
  let outlineActiveIdx = -1;

  function extractOutline(src) {
    const items = [];
    const lines = src.split('\n');
    let fence = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(```|~~~)/.test(l)) { fence = !fence; continue; }
      if (fence) continue;
      const m = l.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (m) items.push({ level: m[1].length, text: m[2].replace(/[`*_~]/g, '').trim(), line: i });
    }
    return items;
  }

  function buildOutline() {
    const items = extractOutline(editor.value);
    const sig = items.map((h) => h.level + '\u0001' + h.text).join('\u0002');
    outlineItems = items;
    if (sig === outlineSig) { updateOutlineActive(); return; }
    outlineSig = sig;
    const list = $('outline-list');
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="outline-empty">本文档没有标题（以 # 开头的行）</div>';
    } else {
      const frag = document.createDocumentFragment();
      items.forEach((h, idx) => {
        const d = document.createElement('div');
        d.className = 'outline-item lv' + h.level;
        d.textContent = h.text;
        d.title = h.text;
        d.dataset.idx = idx;
        frag.appendChild(d);
      });
      list.appendChild(frag);
    }
    updateOutlineActive();
  }

  // 大纲点击 → 精确跳转：编辑区按镜像测距定位（标题行落视口上方 1/4 处），预览跟随
  function outlineJump(idx) {
    const h = outlineItems[idx];
    if (!h) return;
    const line = h.line;
    const start = srcLineStarts[line];
    if (!(start >= 0)) return;
    const next = line + 1 < srcLineStarts.length ? srcLineStarts[line + 1] : editor.value.length;
    const end = Math.max(start, next - (next > start ? 1 : 0));
    editor.focus();
    editor.setSelectionRange(start, end);
    const vpH = editor.clientHeight;
    let top = -1;
    try { top = caretVisualTop(editor, start); } catch (e) { top = -1; }
    if (top >= 0) {
      const padTop = parseFloat(getComputedStyle(editor).paddingTop) || 0;
      // 标题行置顶（贴合视口顶端，受滚动上限保护）
      const target = padTop + top;
      editor.scrollTop = Math.max(0, Math.min(Math.max(0, editor.scrollHeight - vpH), target));
    } else {
      const lineH = parseFloat(getComputedStyle(editor).lineHeight) || editorLineH || 24;
      editor.scrollTop = Math.max(0, line * lineH);
    }
    lineNums.scrollTop = editor.scrollTop;
    updateCursorInfo();
    jumpEditorToPreview(true);
    scrollSyncLock = true;
    requestAnimationFrame(() => { scrollSyncLock = false; });
    updateOutlineActive();
  }

  // 按光标所在位置标记当前章节标题（最近的上级标题）
  function updateOutlineActive() {
    if (!outlineItems.length) return;
    const line = srcLineStarts.length ? lineOf(editor.selectionStart) : 0;
    let idx = -1;
    for (let i = 0; i < outlineItems.length; i++) {
      if (outlineItems[i].line <= line) idx = i; else break;
    }
    if (idx === outlineActiveIdx) return;
    outlineActiveIdx = idx;
    const list = $('outline-list');
    list.querySelectorAll('.outline-item.active').forEach((el) => el.classList.remove('active'));
    if (idx >= 0) {
      const el = list.querySelector('.outline-item[data-idx="' + idx + '"]');
      if (el) {
        el.classList.add('active');
        if (!$('outline-panel').classList.contains('hidden')) {
          const r = el.getBoundingClientRect(), lr = list.getBoundingClientRect();
          if (r.top < lr.top || r.bottom > lr.bottom) el.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }

  function toggleOutline(force) {
    const panel = $('outline-panel');
    const show = typeof force === 'boolean' ? force : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    $('status-outline').classList.toggle('on', show);
    try { localStorage.setItem('md-outline', show ? '1' : '0') } catch (e) {}
    if (show) {
      buildOutline();
      // 面板打开时把当前章节滚动到可视区（隐藏期间错过的定位更新在此补偿）
      requestAnimationFrame(() => {
        const act = $('outline-list').querySelector('.outline-item.active');
        if (act) act.scrollIntoView({ block: 'center' });
      });
    }
  }

  function initOutline() {
    $('status-outline').addEventListener('click', () => toggleOutline());
    $('outline-close').addEventListener('click', () => toggleOutline(false));
    $('outline-list').addEventListener('click', (e) => {
      const it = e.target.closest('.outline-item');
      if (it) outlineJump(Number(it.dataset.idx));
    });
    // 面板拖动（按住标题栏）+ 边缘 8 方向拖拽调整大小；几何（位置+尺寸）持久化
    const panel = $('outline-panel'), bar = $('outline-head');
    const MINW = 180, MINH = 120;
    const applyGeom = (l, t, w, h) => {
      panel.style.right = 'auto';
      panel.style.left = Math.round(l) + 'px';
      panel.style.top = Math.round(t) + 'px';
      panel.style.width = Math.round(w) + 'px';
      panel.style.height = Math.round(h) + 'px';
      panel.style.maxHeight = 'none';
    };
    const saveGeom = () => {
      const r = panel.getBoundingClientRect();
      try { localStorage.setItem('md-outline-geom', JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height })); } catch (e) {}
    };
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.id === 'outline-close') return;
      dragging = true;
      try { bar.setPointerCapture(e.pointerId); } catch (err) {}
      const r = panel.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      panel.style.right = 'auto';
      e.preventDefault();
    });
    bar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const r = panel.getBoundingClientRect();
      const x = Math.max(4, Math.min(window.innerWidth - r.width - 4, ox + e.clientX - sx));
      const y = Math.max(4, Math.min(window.innerHeight - 40, oy + e.clientY - sy));
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
    });
    const stopDrag = () => { if (dragging) { dragging = false; saveGeom(); } };
    bar.addEventListener('pointerup', stopDrag);
    bar.addEventListener('pointercancel', stopDrag);
    // 边缘调整大小：8 个隐藏手柄（内贴边），pointerdown 后按方向改写几何
    let rsDir = null, rsRect = null, rsStart = null;
    ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].forEach((d) => {
      const h = document.createElement('div');
      h.className = 'outline-rs';
      h.dataset.dir = d;
      panel.appendChild(h);
    });
    panel.addEventListener('pointerdown', (e) => {
      const h = e.target.closest ? e.target.closest('.outline-rs') : null;
      if (!h) return;
      rsDir = h.dataset.dir;
      const r = panel.getBoundingClientRect();
      applyGeom(r.left, r.top, r.width, r.height);   // 归一化为 left/top 锚定，避免 right 定位下宽度方向跳变
      rsRect = panel.getBoundingClientRect();
      rsStart = { x: e.clientX, y: e.clientY };
      try { panel.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    panel.addEventListener('pointermove', (e) => {
      if (!rsDir) return;
      const dx = e.clientX - rsStart.x, dy = e.clientY - rsStart.y;
      let l = rsRect.left, t = rsRect.top, w = rsRect.width, hh = rsRect.height;
      if (rsDir.indexOf('e') >= 0) w = Math.max(MINW, Math.min(window.innerWidth - 8 - l, rsRect.width + dx));
      if (rsDir.indexOf('s') >= 0) hh = Math.max(MINH, Math.min(window.innerHeight - 8 - t, rsRect.height + dy));
      if (rsDir.indexOf('w') >= 0) { const nl = Math.max(4, Math.min(l + w - MINW, l + dx)); w += l - nl; l = nl; }
      if (rsDir.indexOf('n') >= 0) { const nt = Math.max(4, Math.min(t + hh - MINH, t + dy)); hh += t - nt; t = nt; }
      applyGeom(l, t, w, hh);
    });
    const stopResize = () => { if (rsDir) { rsDir = null; saveGeom(); } };
    panel.addEventListener('pointerup', stopResize);
    panel.addEventListener('pointercancel', stopResize);
    // 恢复上次的几何（位置+尺寸，含窗口变小后的边界钳制）
    try {
      const g = JSON.parse(localStorage.getItem('md-outline-geom') || 'null');
      if (g && g.w >= MINW && g.h >= MINH) {
        const w = Math.min(g.w, window.innerWidth - 8);
        const h = Math.min(g.h, window.innerHeight - 8);
        const x = Math.max(4, Math.min(g.x, window.innerWidth - w - 4));
        const y = Math.max(4, Math.min(g.y, window.innerHeight - 40));
        applyGeom(x, y, w, h);
      }
    } catch (e) {}
    // 恢复上次的显示状态
    let show = false;
    try { show = localStorage.getItem('md-outline') === '1'; } catch (e) {}
    if (show) toggleOutline(true);
  }

  // Mermaid 图类型关键字（简称可识别）
  const MERMAID_DIAGRAM_TYPES = [
    'graph', 'flowchart', 'sequenceDiagram', 'classDiagram', 'stateDiagram',
    'stateDiagram-v2', 'erDiagram', 'gantt', 'pie', 'journey', 'gitGraph',
    'quadrantChart', 'mindmap', 'timeline', 'xychart', 'block-beta',
    'architecture-beta', 'zenuml', 'sankey-beta', 'c4', 'kanban', 'packet-beta'
  ];

  // 判断一段文本是否像 Mermaid 图：忽略前导空白后首行命中图类型关键字，且整体含箭头/连接语法
  function looksLikeMermaid(text) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return false;
    const first = lines[0].toLowerCase();
    const matchType = MERMAID_DIAGRAM_TYPES.some((t) => first === t || first.startsWith(t + ' '));
    if (!matchType) return false;
    // 至少含一条箭头/连接以便确认为图
    const hasLink = lines.some((l) => l.includes('-->') || l.includes('---') || l.includes('-->|') || l.includes('==>'));
    if (hasLink) return true;
    // gantt 图没有箭头，改用其专有语法（section / after 依赖）确认
    if (first === 'gantt') {
      return lines.some((l) => l.startsWith('section')) || lines.some((l) => l.includes(' after '));
    }
    return false;
  }

  // 将预览里未带 mermaid 标注、但形态像缩进式 Mermaid 的 <pre><code> 提升为 <pre class="mermaid">
  function promoteIndentedMermaid() {
    const codes = Array.from(preview.querySelectorAll('pre code'));
    codes.forEach((code) => {
      const pre = code.closest('pre');
      if (!pre || pre.classList.contains('mermaid')) return;
      if (code.querySelector('br, .hljs') && !looksLikeMermaid(code.textContent)) return;
      const text = code.textContent;
      if (!looksLikeMermaid(text)) return;
      const clean = text.replace(/\s+$/g, '');
      const pre2 = document.createElement('pre');
      pre2.className = 'mermaid';
      pre2.textContent = clean;
      pre.replaceWith(pre2);
    });
  }

  // 代码高亮结果缓存（v7.1.0 性能修复）：innerHTML 全量替换后 data-highlighted 标记随 DOM 丢失，
  // 原实现每次 renderAll 全量重新高亮所有代码块；改为按 语言+源码 缓存高亮 HTML，命中直接回填
  const hlCache = new Map();
  const HL_CACHE_MAX = 400;

  function highlightCodeBlocks() {
    const blocks = preview.querySelectorAll('pre code:not([data-highlighted])');
    if (!blocks.length) return;
    window.__lazyLoader.ensureHighlight().then((hljs) => {
      if (!hljs) return; // 全部源失败 → 降级跳过，不做高亮
      try {
        blocks.forEach((block) => {
          const lang = (block.className.match(/language-([\w+-]+)/) || [])[1] || '';
          const key = lang + '\u0001' + block.textContent;
          if (hlCache.has(key)) {
            block.innerHTML = hlCache.get(key);
          } else {
            hljs.highlightElement(block);
            hlCache.set(key, block.innerHTML);
            if (hlCache.size > HL_CACHE_MAX) hlCache.clear();
          }
          block.classList.add('hljs');      // 缓存命中路径不走 highlightElement，需补 class
          block.dataset.highlighted = '1';
        });
      } catch (e) {
        // 忽略高亮失败
      }
    });
  }

  // Mermaid 渲染结果缓存（v7.1.0 性能修复）：innerHTML 全量替换后所有节点是全新的，
  // 原实现每次 renderAll 都对全部图重新 run（单块几十~几百 ms，多图文档冻结主线程 1~3 秒）。
  // 改为：源码+主题作 key 缓存渲染结果，重渲染时命中直接回填，只真正渲染新增/修改的图
  const mermaidCache = new Map();            // key: theme\u0001src → svg HTML / 错误框 HTML
  const MERMAID_CACHE_MAX = 300;
  const MERMAID_SVG_USE = new Map();         // 同源图回填多份时给 svg id 加后缀，避免内部引用冲突
  function clearMermaidCache() { mermaidCache.clear(); MERMAID_SVG_USE.clear(); }

  // 同一源码的图在文档中出现多份时，回填同一份缓存 svg 会导致内部 id/url(#)/href 冲突 → 加序号后缀
  function dedupeSvgIds(html, srcKey) {
    const n = (MERMAID_SVG_USE.get(srcKey) || 0) + 1;
    MERMAID_SVG_USE.set(srcKey, n);
    if (n === 1) return html;
    const suf = '-u' + n;
    return html
      .replace(/id="([^"]+)"/g, 'id="$1' + suf + '"')
      .replace(/url\(#([^)]+)\)/g, 'url(#$1' + suf + ')')
      .replace(/href="#([^"]+)"/g, 'href="#$1' + suf + '"');
  }

  async function renderMermaid() {
    const nodes = Array.from(preview.querySelectorAll('pre.mermaid'));
    if (!nodes.length) return; // 无 mermaid 节点 → 不触碰 3.4MB 依赖
    // 先取全部源码（run 之后 textContent 会变成 svg 内容，不能再作 key）
    const srcs = nodes.map((n) => n.dataset.mermaid || n.textContent || '');
    // 命中缓存直接回填，只收集真正需要渲染的节点
    const pending = [];
    const pendingSrc = [];
    nodes.forEach((n, i) => {
      const key = state.theme + '\u0001' + srcs[i];
      if (mermaidCache.has(key)) {
        n.innerHTML = dedupeSvgIds(mermaidCache.get(key), srcs[i]);
      } else {
        pending.push(n);
        pendingSrc.push(srcs[i]);
      }
    });
    if (!pending.length) return; // 全部命中缓存 → 零渲染开销
    let runError = null;
    try {
      const mmd = await window.__lazyLoader.ensureMermaid(() => {
        // fontFamily 显式对齐应用字体：mermaid 用它量宽，默认值（trebuchet ms）与中文实际渲染字体不一致会导致节点右侧文字被裁
        mermaid.initialize({ startOnLoad: false, theme: state.theme === 'dark' ? 'dark' : 'default', securityLevel: 'strict',
          fontFamily: '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif' });
      });
      // #workspace 上的 CSS zoom ≠ 1 时量宽会整体失真（如 110% 时节点右侧裁掉 1~2 字符）。
      // CSS zoom 是乘积关系，给 mermaid 容器临时设倒数（1/z）才能把有效缩放还原为 1:1 精确量宽；
      // 渲染完成后恢复原值，SVG 随全局缩放（矢量无损）
      const gz = zoomPct / 100;
      const invZoom = gz === 1 ? null : String(1 / gz);
      const savedZoom = pending.map((n) => { const z = n.style.zoom; if (invZoom !== null) n.style.zoom = invZoom; return z; });
      try {
        await mmd.run({ nodes: pending });
      } finally {
        pending.forEach((n, i) => { n.style.zoom = savedZoom[i]; });
      }
    } catch (e) {
      runError = e;
      console.error('Mermaid run error:', e);
    }
    // 兜底检查：渲染失败的节点显示源码 + 具体错误信息（结果一并入缓存，避免重复失败重渲染）
    pending.forEach((node, i) => {
      const key = state.theme + '\u0001' + pendingSrc[i];
      if (node.querySelector('svg')) {
        mermaidCache.set(key, node.innerHTML);
      } else {
        const raw = pendingSrc[i];
        // 尝试提取 mermaid 自带的错误文本
        const builtInErr = node.querySelector('.error-text, .mermaid-error-text, [class*="error"]');
        let detail = '';
        if (builtInErr) detail = builtInErr.textContent;
        else if (runError) detail = runError.message || '语法错误';
        const errBox = document.createElement('div');
        errBox.className = 'mermaid-error';
        errBox.innerHTML =
          `<div class="err-msg">Mermaid 渲染失败${detail ? '：' + escapeHtml(detail) : ''}</div>` +
          `<pre>${escapeHtml(raw)}</pre>`;
        const cached = errBox.innerHTML;
        node.replaceWith(errBox);
        mermaidCache.set(key, cached);
      }
    });
    // 缓存上限：超出即整体清空（文档级内存控制，避免大文档长期驻留）
    if (mermaidCache.size > MERMAID_CACHE_MAX) clearMermaidCache();
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ============ 行号 ============
  // 增量更新（v7.1.0 性能修复）：打字中绝大多数按键不改变行数，缓存行数后直接跳过，
  // 避免「每键全量重建行号 DOM」拖慢输入法响应（此前复杂文档拼音卡顿的主因之一）
  let lastLineCount = -1;
  function updateLineNumbers() {
    const count = editor.value.split('\n').length;
    if (count === lastLineCount) return;
    lastLineCount = count;
    let html = '';
    for (let i = 1; i <= count; i++) html += i + '<br>';
    lineNums.innerHTML = html;
  }

  // ============ 光标/行列/字数 ============
  function updateCursorInfo() {
    const pos = editor.selectionStart;
    const text = editor.value;
    const upto = text.substring(0, pos);
    const line = upto.split('\n').length;
    const lastNL = upto.lastIndexOf('\n');
    const col = lastNL === -1 ? pos + 1 : pos - lastNL;
    const chars = text.length;
    $('status-cursor').textContent = `第 ${line} 行 · 第 ${col} 列 · ${chars.toLocaleString()} 字符`;
    // 光标位置变化 → 同步大纲当前章节（面板展开时滚动定位当前项）
    updateOutlineActive();
    // 格式工具条按钮状态（只解析当前行，开销与文档长度无关）
    if (window.mdFormat) window.mdFormat.refreshActive();
  }

  // ============ 查找 / 替换 ============
  const search = {
    term: '',           // 当前搜索词
    matches: [],        // 匹配区间数组 [[start, end], ...]；预览范围时为命中节点信息数组
    current: -1,        // 当前高亮索引
    caseSensitive: false,
    scope: 'src'        // 搜索范围：src=原文窗口，preview=预览窗口
  };

  function getMatches(term) {
    const text = editor.value;
    const res = [];
    if (!term) return res;
    const lower = search.caseSensitive ? text : text.toLowerCase();
    const t = search.caseSensitive ? term : term.toLowerCase();
    let idx = 0;
    while (true) {
      const pos = lower.indexOf(t, idx);
      if (pos === -1) break;
      res.push([pos, pos + term.length]);
      idx = pos + term.length;
    }
    return res;
  }

  // 预览范围查找：把预览文本节点中的命中包上 <mark class="search-hit">，
  // 文档序与 search.matches 对齐，供上一处/下一处导航
  function clearPreviewMarks() {
    preview.querySelectorAll('mark.search-hit').forEach((m) => {
      const parent = m.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parent.normalize();
    });
  }

  function getPreviewMatches(term) {
    clearPreviewMarks();
    if (!term) return [];
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const p = n.parentNode;
        if (!p || p.nodeName === 'MARK' || p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE') return NodeFilter.FILTER_REJECT;
        return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    const needle = search.caseSensitive ? term : term.toLowerCase();
    const hits = [];
    for (const node of nodes) {
      const text = node.nodeValue;
      const hay = search.caseSensitive ? text : text.toLowerCase();
      let idx = 0;
      while (true) {
        const pos = hay.indexOf(needle, idx);
        if (pos === -1) break;
        hits.push({ node, start: pos, end: pos + term.length });
        idx = pos + term.length;
      }
    }
    // 倒序包裹，同一节点内的多处命中不会因前面的替换而失效
    for (let i = hits.length - 1; i >= 0; i--) {
      const { node, start, end } = hits[i];
      if (!node.parentNode) continue;
      try {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        const mark = document.createElement('mark');
        mark.className = 'search-hit';
        range.surroundContents(mark);
      } catch (e) { /* 越界等异常命中跳过 */ }
    }
    return hits;
  }

  function updateMatches() {
    search.matches = search.scope === 'preview' ? getPreviewMatches(search.term) : getMatches(search.term);
    // 不在输入过程中自动跳到第一处：中文输入法拼写阶段每次都会触发 input，
    // 若此时 focus() 编辑区会把光标从查找框抢走。跳转由 Enter / ↑↓ / 「查找」按钮触发。
    search.current = -1;
    if (search.scope === 'preview') renderSearch(); // 预览高亮可即时显示（不涉及焦点）
    updateSearchCount();
  }

  // 原文范围查找定位：把命中偏移滚动到编辑区视口居中位置。
  // 不能依赖 setSelectionRange 的原生滚动：实测 WebView2 下先 focus() 会按旧光标位置
  // 滚动（常在文末），随后 setSelectionRange 不会把新选区带回视口（v8.0.1 修复）。
  function scrollEditorToOffset(offset) {
    const vpH = editor.clientHeight;
    const padTop = parseFloat(getComputedStyle(editor).paddingTop) || 0;
    let top = -1;
    try { top = caretVisualTop(editor, offset); } catch (e) { top = -1; }
    let target;
    if (top >= 0) {
      target = padTop + top - vpH / 2;
    } else {
      const lineH = parseFloat(getComputedStyle(editor).lineHeight) || editorLineH || 24;
      target = lineOf(offset) * lineH - vpH / 2;
    }
    const maxTop = Math.max(0, editor.scrollHeight - vpH);
    editor.scrollTop = Math.max(0, Math.min(maxTop, target));
    lineNums.scrollTop = editor.scrollTop;
  }

  function renderSearch() {
    if (!search.term) return;
    if (search.scope === 'preview') {
      const marks = preview.querySelectorAll('mark.search-hit');
      marks.forEach((m) => m.classList.remove('current'));
      const cur = marks[search.current];
      if (cur) {
        cur.classList.add('current');
        cur.scrollIntoView({ block: 'center' });
      }
      return;
    }
    if (search.current >= 0 && search.matches[search.current]) {
      const [s, e] = search.matches[search.current];
      // 不抢焦点（保持查找框焦点，可连续按 Enter/↑↓ 导航）；显式滚动定位到命中处
      editor.setSelectionRange(s, e);
      scrollEditorToOffset(s);
    }
  }

  function updateSearchCount() {
    if (!search.matches.length) {
      $('search-count').textContent = search.term ? '无结果' : '';
      return;
    }
    const n = search.matches.length;
    // 尚未跳转时只显示总数，避免出现 0/3 这种误导性计数
    $('search-count').textContent = search.current >= 0 ? `${search.current + 1}/${n}` : `共 ${n} 处`;
  }

  function openSearch(showReplace) {
    $('searchbar').classList.remove('hidden');
    // 替换只对原文生效；预览范围下隐藏替换行
    $('replace-row').classList.toggle('hidden', !(showReplace && search.scope === 'src'));
    $('search-input').focus();
    $('search-input').select();
    if (!search.term) {
      const sel = editor.value.substring(editor.selectionStart, editor.selectionEnd);
      if (sel) { $('search-input').value = sel; search.term = sel; }
    }
    updateMatches();
  }

  function closeSearch() {
    $('searchbar').classList.add('hidden');
    clearPreviewMarks();
    editor.focus();
  }

  // 切换搜索范围：原文 / 预览
  function setSearchScope(scope) {
    if (search.scope === scope) return;
    clearPreviewMarks();
    search.scope = scope;
    $('scope-src').classList.toggle('active', scope === 'src');
    $('scope-preview').classList.toggle('active', scope === 'preview');
    if (scope === 'preview') $('replace-row').classList.add('hidden');
    updateMatches();
  }

  function searchNext() {
    if (!search.matches.length) return;
    search.current = (search.current + 1) % search.matches.length;
    renderSearch();
    updateSearchCount();
  }

  function searchPrev() {
    if (!search.matches.length) return;
    search.current = search.current < 0
      ? search.matches.length - 1
      : (search.current - 1 + search.matches.length) % search.matches.length;
    renderSearch();
    updateSearchCount();
  }

  function replaceOne() {
    if (search.scope === 'preview') return; // 替换仅支持原文范围
    if (!search.term || !search.matches.length) return;
    const ci = search.current >= 0 ? search.current : 0;
    const [s, e] = search.matches[ci];
    const rep = $('replace-input').value;
    const val = editor.value;
    editor.value = val.substring(0, s) + rep + val.substring(e);
    editor.setSelectionRange(s, s + rep.length);
    markDirty(true);
    updateMatches();           // 重新计算匹配（位置偏移）
    updateLineNumbers();
    scheduleRender();
    showSearchMsg('已替换 1 处');
  }

  function replaceAll() {
    if (search.scope === 'preview') return; // 替换仅支持原文范围
    if (!search.term) return;
    const rep = $('replace-input').value || '';
    const text = editor.value;
    const t = search.caseSensitive ? search.term : search.term.toLowerCase();
    const lower = search.caseSensitive ? text : text.toLowerCase();
    const parts = [];
    let last = 0, idx = 0, count = 0;
    while ((idx = lower.indexOf(t, last)) !== -1) {
      parts.push(text.substring(last, idx) + rep);
      last = idx + search.term.length;
      count++;
    }
    if (!count) { showSearchMsg('没有可替换的内容'); return; }
    parts.push(text.substring(last));
    editor.value = parts.join('');
    markDirty(true);
    updateMatches();
    updateLineNumbers();
    scheduleRender();
    showSearchMsg(`已全部替换 ${count} 处`);
  }

  // 替换结果提示：短暂显示后淡出（避免连点替换时提示重叠）
  let searchMsgTimer = null;
  function showSearchMsg(text) {
    const el = $('search-msg');
    if (!el) return;
    el.textContent = text;
    el.classList.add('on');
    if (searchMsgTimer) clearTimeout(searchMsgTimer);
    searchMsgTimer = setTimeout(() => {
      el.classList.remove('on');
      el.textContent = '';
    }, 1800);
  }

  function initSearchbar() {
    // 搜索范围切换：原文 / 预览
    $('scope-src').addEventListener('click', () => { setSearchScope('src'); $('search-input').focus(); });
    $('scope-preview').addEventListener('click', () => { setSearchScope('preview'); $('search-input').focus(); });
    $('search-case').addEventListener('click', () => {
      search.caseSensitive = !search.caseSensitive;
      $('search-case').classList.toggle('active', search.caseSensitive);
      updateMatches();
      $('search-input').focus();
    });
    $('search-input').addEventListener('keydown', (e) => {
      if (e.isComposing) return; // 输入法确认候选词：不要当成导航键
      if (e.key === 'Enter') {
        e.preventDefault();
        e.shiftKey ? searchPrev() : searchNext();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        searchNext();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        searchPrev();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
      }
    });
    $('replace-input').addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        replaceOne();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
      }
    });
    // 点击导航按钮后把焦点还给查找框，便于继续用 Enter/↑↓ 连续跳转
    $('search-next').addEventListener('click', () => { searchNext(); $('search-input').focus(); });
    $('search-prev').addEventListener('click', () => { searchPrev(); $('search-input').focus(); });
    $('search-find').addEventListener('click', () => { searchNext(); $('search-input').focus(); });
    $('replace-one').addEventListener('click', () => replaceOne());
    $('replace-all').addEventListener('click', () => replaceAll());
    $('search-close').addEventListener('click', () => closeSearch());
    // 输入法组合输入期间跳过匹配计算：composition 中每个拼音字母都会触发 input，
    // 既无意义又会让高亮/计数频繁抖动；确认选词后（compositionend）再统一计算
    let composing = false;
    $('search-input').addEventListener('compositionstart', () => { composing = true; });
    $('search-input').addEventListener('compositionend', () => {
      composing = false;
      search.term = $('search-input').value;
      updateMatches();
    });
    $('search-input').addEventListener('input', () => {
      if (composing) return;
      search.term = $('search-input').value;
      updateMatches();
    });
  }

  // ============ 主题 ============
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    state.theme = theme;
    $('theme-label').textContent = theme === 'dark' ? '深色' : '浅色';
    try { localStorage.setItem('md-theme', theme); } catch (e) {}
    // mermaid 主题联动：仅已加载时同步（未加载 → 留给 ensureMermaid 首次加载回调）
    const m = (window.__lazyLoader && window.__lazyLoader.isMermaidLoaded()) ? window.mermaid : null;
    if (m && m.initialize) {
      try { m.initialize({ startOnLoad: false, theme: theme === 'dark' ? 'dark' : 'default', securityLevel: 'strict',
        fontFamily: '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif' }); } catch (e) {}
    }
    clearMermaidCache(); // 缓存 key 含主题，切换主题仍清空确保全量按新主题重渲染
    renderAll();
  }

  // 首次启动：询问是否设为默认 MD 文件编辑器（用 localStorage 标记是否已询问过）
  function maybeAskSetDefaultAssoc() {
    if (!window.mdAPI || !window.mdAPI.setDefaultMdAssoc) return;
    let asked = false;
    try { asked = localStorage.getItem('md-assoc-asked') === '1'; } catch (e) {}
    if (asked) return;
    const overlay = $('assoc-overlay');
    if (!overlay) return;
    overlay.classList.remove('hidden');

    const done = (action) => {
      overlay.classList.add('hidden');
      try { localStorage.setItem('md-assoc-asked', '1'); } catch (e) {}
      if (action === 'yes') {
        window.mdAPI.setDefaultMdAssoc().catch(() => {
          alert('设置默认编辑器失败，请稍后重试。');
        });
      }
    };

    overlay.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        done(b.dataset.assoc);
      }, { once: true });
    });
  }

  // ============ 缩放（统一入口）============
  // 缩放用 CSS zoom 只作用于 #workspace（内容区），标题栏/菜单/标签/状态栏不在缩放子树内，天然不动、零闪动；
  // zoom 生效后 #workspace 的局部布局盒自动变为父容器的 1/z，渲染时再放大 z 倍，视觉上正好铺满视口，
  // 因此不能再对 width/height 做 100/z% 反补偿（那会在局部盒里再缩一次，放大时只剩 1/z 宽度）
  let zoomPct = 100;
  function applyZoomUI(pct) {
    $('zoom-level').textContent = pct + '%';
    const ws = $('workspace');
    ws.style.zoom = String(pct / 100);
    // 清掉旧版本留下的反补偿值，交回 flex 布局铺满
    ws.style.width = '';
    ws.style.height = '';
  }
  function zoomTo(target, cmd) {
    zoomPct = Math.min(300, Math.max(30, target));
    applyZoomUI(zoomPct);
    cmd();
  }

  // ============ 标题 / 状态 ============
  function updateTitleBar() {
    const d = state.dirty ? ' · 已修改' : '';
    // 左上角只放当前文件名；应用名+版本号固定显示在右上角主题按钮右侧
    $('title-text').textContent = state.fileName;
    $('app-brand').textContent = `MD编辑器 v${state.version}`;
    // 任务栏原生标题保留应用名便于识别
    if (window.mdAPI) mdAPI.setTitle(`${state.fileName} - MD编辑器${d}`);
    $('file-name').textContent = state.fileName;
    if (state.dirty) {
      $('dirty-label').textContent = '未保存修改';
      $('dirty-label').classList.remove('hidden');
      $('status-dirty').textContent = '未保存修改';
      $('status-dirty').classList.add('dirty');
    } else {
      $('dirty-label').classList.add('hidden');
      $('status-dirty').textContent = '已保存';
      $('status-dirty').classList.remove('dirty');
    }
    $('status-encoding').textContent = `${state.encoding}${state.bom ? ' (BOM)' : ''}`;
  }

  // ============ 多标签（Tab）============
  let TAB_SEQ = 0;

  function makeTab(initial) {
    const tab = {
      id: ++TAB_SEQ,
      filePath: null,
      fileName: '未命名',
      encoding: 'UTF-8',
      bom: false,
      dirty: false,
      welcome: false,
      content: ''
    };
    if (initial) Object.assign(tab, initial);
    state.tabs.push(tab);
    return tab;
  }

  function curTab() {
    return state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0] || null;
  }

  // 把当前激活 tab 在界面的编辑状态（编辑器内容 + 状态镜像）写回其 tab 快照
  function snapshotCurToTab() {
    const t = curTab();
    if (!t) return;
    t.filePath = state.filePath;
    t.fileName = state.fileName;
    t.encoding = state.encoding;
    t.bom = state.bom;
    t.dirty = state.dirty;
    t.content = editor.value;
  }

  // 界面载入某 tab：把其快照恢复到 state 镜像与编辑器（不触发用户编辑流）
  function loadTab(t) {
    if (!t) return;
    state.filePath = t.filePath;
    state.fileName = t.fileName;
    state.encoding = t.encoding;
    state.bom = t.bom;
    state.dirty = t.dirty;
    editor.value = t.content;
    updateLineNumbers();
    renderAll();
    applyViewPrefs();
    updatePreviewChipsUI();
    updateCursorInfo();
    // 直接恢复 dirty 标志 & 上报，不经过 markDirty(避免重复 updateTitleBar）
    if (window.mdAPI) mdAPI.setDirty(t.dirty);
    updateTitleBar();
    renderTabs();
  }

  // 激活某个 tab；切换前先把当前编辑状态存回原 tab
  function switchTab(id) {
    const t = state.tabs.find((x) => x.id === id);
    if (!t || t.id === state.activeTabId) return;
    snapshotCurToTab();
    state.activeTabId = t.id;
    loadTab(t);
  }

  // 渲染标签栏 DOM
  function renderTabs() {
    const bar = $('tabbar');
    bar.innerHTML = '';
    if (state.tabs.length <= 1) { // 单 tab 时不显示标签栏，保持简洁
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    state.tabs.forEach((t) => {
      const el = document.createElement('div');
      el.className = 'tab' + (t.id === state.activeTabId ? ' active' : '');
      el.title = t.filePath || t.fileName;
      const name = document.createElement('span');
      name.className = 'tab-name';
      name.textContent = t.fileName;
      el.appendChild(name);
      if (t.dirty) {
        const dot = document.createElement('span');
        dot.className = 'tab-dot';
        el.appendChild(dot);
      } else {
        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '×';
        close.title = '关闭';
        close.addEventListener('click', (e) => {
          e.stopPropagation();
          closeTab(t.id);
        });
        el.appendChild(close);
      }
      // 点击中部切换
      const label = document.createElement('span');
      label.style.flex = '1';
      el.addEventListener('click', (e) => {
        if (e.target === close) return;
        switchTab(t.id);
      });
      // 中键关闭
      el.addEventListener('auxclick', (e) => {
        if (e.button === 1) { e.preventDefault(); closeTab(t.id); }
      });
      bar.appendChild(el);
    });
  }

  // 关闭标签；关闭前若有未保存修改需确认
  function closeTab(id) {
    const idx = state.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const t = state.tabs[idx];
    const closeNow = () => {
      if (t.id === state.activeTabId) {
        // 删除前快照（保证关闭激活 tab 不丢最新编辑）
        snapshotCurToTab();
        state.tabs.splice(idx, 1);
        // 激活相邻 tab
        const next = state.tabs[Math.min(idx, state.tabs.length - 1)] || null;
        if (next) { state.activeTabId = next.id; loadTab(next); }
        else closeWindow();          // 最后一个 tab 关闭 → 关闭窗口
      } else {
        state.tabs.splice(idx, 1);
        renderTabs();
      }
    };
    // 仅关闭激活的 dirty tab 时确认；非激活 tab 的 dirty 内容保存在其快照，关闭仍提示
    if (t.dirty) {
      confirmSaveFor(t).then((r) => {
        if (r === 'save') {
          saveTabContent(t).then((ok) => { if (ok) { t.dirty = false; closeNow(); } });
        } else if (r === 'nosave') { closeNow(); }
        // cancel → 不关闭
      });
    } else {
      closeNow();
    }
  }

  // 打开其他内容（打开/新建/双击）时：若未编辑过的欢迎页还在，自动关闭它
  function closeWelcomeIfClean() {
    const w = state.tabs.find((t) => t.welcome);
    if (!w || w.dirty) return;       // 不存在或已被编辑 → 保留
    if (w.id === state.activeTabId) {
      state.tabs = state.tabs.filter((t) => t.id !== w.id);
      const next = state.tabs[state.tabs.length - 1] || null;
      if (next) { state.activeTabId = next.id; loadTab(next); }
    } else {
      state.tabs = state.tabs.filter((t) => t.id !== w.id);
      renderTabs();
    }
  }

  // 添加或复用 tab：同一路径已打开则切过去；否则新建并激活
  function addOrActivateTab(path, fileName, content, encoding, bom) {
    closeWelcomeIfClean();            // 打开新内容前自动收起未编辑的欢迎页
    const norm = path ? path.replace(/\\/g, '/') : null;
    const exist = norm ? state.tabs.find((t) => t.filePath && t.filePath.replace(/\\/g, '/') === norm) : null;
    if (exist) {
      switchTab(exist.id);
      return exist;
    }
    snapshotCurToTab();   // 新 tab 前保存当前编辑状态
    const t = makeTab({ filePath: path || null, fileName: fileName || (path ? path.split(/[\\/]/).pop() : '未命名'), encoding, bom, content });
    state.activeTabId = t.id;
    loadTab(t);
    return t;
  }

  // ============ 文件操作 ============
  // 新建：新开一个"未命名"tab（不再覆盖原文档，原 tab 保留）
  async function newFile() {
    addOrActivateTab(null, '未命名', '', 'UTF-8', false);
  }

  async function openFile() {
    const res = await mdAPI.openFile();
    if (!res || res.canceled) return;
    if (res.error) { alert(res.error); return; }
    addOrActivateTab(res.path, res.fileName, res.content, res.encoding, res.bom);
    addRecent(res.path);
  }

  async function openRecent(filePath) {
    const res = await mdAPI.openRecent(filePath);
    if (!res || res.canceled) return;
    if (res.error) { alert(res.error); return; }
    addOrActivateTab(res.path, res.fileName, res.content, res.encoding, res.bom);
    addRecent(res.path);
  }

  // 保存指定 tab；默认保存当前激活 tab。返回是否已成功保存（false=取消/失败）
  function saveTabContent(tab) {
    const t = tab || curTab();
    if (!t) return Promise.resolve(false);
    return mdAPI.saveFile({ path: t.filePath, content: t.content, encoding: t.encoding, bom: t.bom }).then((res) => {
      if (!res || res.canceled) return false;
      if (res.error) { alert('保存失败：' + res.error); return false; }
      if (res.saved && res.path) {
        t.filePath = res.path;
        t.fileName = res.path.split(/[\\/]/).pop();
        t.dirty = false;
        addRecent(res.path);
        // 若是对当前激活 tab 保存，同步界面镜像
        if (t.id === state.activeTabId) {
          state.filePath = t.filePath;
          state.fileName = t.fileName;
          state.dirty = false;
          if (window.mdAPI) mdAPI.setDirty(false);
          updateTitleBar();
        }
        renderTabs();
      }
      return true;
    });
  }

  async function saveFile() {
    try {
      await saveTabContent(curTab());
    } catch (e) {
      alert('保存失败：' + (e && e.message ? e.message : e));
    }
  }

  async function saveFileAs() {
    const t = curTab();
    if (!t) return;
    // 对话框默认填当前文档名（用户仍可在对话框里改名）；未命名文档给 未命名.md
    const name = (t.fileName && t.fileName !== '未命名')
      ? (/\.\w+$/.test(t.fileName) ? t.fileName : t.fileName + '.md')
      : '未命名.md';
    // 另存为按当前状态栏所选编码（含 BOM）写出，可用于转码保存
    try {
      const res = await mdAPI.saveFileAs({ content: t.content, encoding: t.encoding, bom: t.bom, defaultName: name });
      if (!res || res.canceled) return;
      if (res.error) { alert('另存为失败：' + res.error); return; }
      if (res.saved && res.path) {
        t.filePath = res.path;
        t.fileName = res.path.split(/[\\/]/).pop();
        t.dirty = false;
        addRecent(res.path);
        if (t.id === state.activeTabId) {
          state.filePath = t.filePath;
          state.fileName = t.fileName;
          state.dirty = false;
          if (window.mdAPI) mdAPI.setDirty(false);
          updateTitleBar();
        }
        applyViewPrefs();
        updatePreviewChipsUI();
        renderTabs();
      }
    } catch (e) {
      alert('另存为失败（命令异常）：' + (e && e.message ? e.message : e));
    }
  }

  // 导出 PDF 前准备：打印会一次性排版整篇文档，预览里 loading="lazy" 的图片若尚未加载
  // 会漏印成空白。这里把图片切为立即加载并等待完成（设上限避免坏图/超大文档永远卡住）。
  async function prepareImagesForPrint() {
    const imgs = Array.from(preview.querySelectorAll('img'));
    const pending = [];
    imgs.forEach((img) => {
      if (img.complete) return;
      img.loading = 'eager';
      if (!img.getAttribute('src')) return;
      pending.push(new Promise((resolve) => {
        const done = () => resolve();
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
      }));
    });
    if (!pending.length) return;
    await Promise.race([
      Promise.all(pending),
      new Promise((resolve) => setTimeout(resolve, 180000))
    ]);
  }

  // 导出预览区为 PDF：弹保存对话框选路径，WebView2 原生 PrintToPdf 渲染（A4，含背景色）
  async function exportPdf() {
    if (!window.mdAPI || !mdAPI.exportPdf) return;
    const t = curTab();
    const base = ((t && t.filePath) ? state.fileName : (state.fileName || '未命名')).replace(/\.md$/i, '');
    const toast = $('convert-toast');
    const text = $('convert-text');
    try {
      if (toast) {
        if (text) text.textContent = '正在准备导出 PDF（加载图片）…';
        toast.classList.remove('hidden');
        await new Promise((r) => setTimeout(r, 50));
      }
      await prepareImagesForPrint();
      if (text) text.textContent = '正在生成 PDF…';
      const r = await mdAPI.exportPdf(base + '.pdf');
      if (toast) toast.classList.add('hidden');
      if (!r || r.canceled) return;
      if (r.error) { alert('导出 PDF 失败：' + r.error); return; }
      if (!r.saved) { alert('导出 PDF 失败'); return; }
      alert('已导出 PDF：\n' + r.path);
    } catch (e) {
      if (toast) toast.classList.add('hidden');
      alert('导出 PDF 失败（命令异常）：' + (e && e.message ? e.message : e));
    }
  }

  // Word 转 MD 文档(v7.0.0):后端选 docx+输出路径+XML 预处理 → 前端 mammoth/turndown
  // 本地转换(图片落盘 image/)→ 写盘 → 复用打开流程载入新标签页。全程本地、不联网。
  // 大文档解析耗时(v7.0.1):居中提示转换进度,阶段间让出主线程保证提示先绘制
  async function importWordToMd() {
    if (!window.mdAPI || !window.__docxImport) return;
    const toast = $('convert-toast');
    const text = $('convert-text');
    const stage = (msg) => {
      if (text) text.textContent = msg;
      toast.classList.remove('hidden');
      // 让出主线程,确保提示先绘制再进入耗时的同步解析
      return new Promise((r) => setTimeout(r, 50));
    };
    try {
      await stage('正在读取 Word / WPS 文档并提取图片…');
      const pick = await mdAPI.importDocxPick();
      if (!pick || pick.canceled) return;
      if (pick.error) { alert('导入 Word / WPS 转 MD 失败：' + pick.error); return; }
      await stage('正在加载转换组件…');
      await window.__docxImport.ensureLibs();
      await stage('正在解析 Word / WPS 文档并转换…');
      const md = await window.__docxImport.convert(pick.docxB64, pick.mdPath, pick.images);
      await stage('正在写入文件…');
      const wres = await mdAPI.writeImportedDocx(pick.mdPath, md);
      if (wres && wres.error) { alert('写入失败：' + wres.error); return; }
      const res = await mdAPI.openRecent(pick.mdPath);
      if (res && !res.canceled && !res.error) {
        addOrActivateTab(res.path, res.fileName, res.content, res.encoding, res.bom);
        addRecent(res.path);
      }
    } catch (e) {
      alert('导入 Word / WPS 转 MD 失败：' + (e && e.message ? e.message : e));
    } finally {
      toast.classList.add('hidden');
    }
  }

  // MD 导出 Word 文档:marked AST → docx 库生成(base64)→ 后端选路径写盘。
  // 与 importWordToMd 对称,复用同一进度提示;图片按当前文档路径解析相对引用。
  // formal=true 为正式格式模式(v7.1.4):标题多级编号、样式表(黑/深蓝)、封面、表格 9pt
  async function exportWordFile(formal) {
    if (!window.mdAPI || !window.__mdExportWord) return;
    const content = editor.value;
    if (!content.trim()) { alert('当前文档为空，无可导出内容'); return; }
    const tab = curTab();
    const docPath = (tab && tab.filePath) || null;
    let defaultName = '文档.docx';
    if (tab && tab.fileName) {
      defaultName = tab.fileName.replace(/\.(md|markdown|mdown|txt)$/i, '') + '.docx';
    }
    const toast = $('convert-toast');
    const text = $('convert-text');
    const stage = (msg) => {
      if (text) text.textContent = msg;
      toast.classList.remove('hidden');
      return new Promise((r) => setTimeout(r, 50));
    };
    try {
      await stage('正在加载转换组件…');
      await window.__mdExportWord.ensureLibs();
      await stage(formal ? '正在生成正式格式 Word / WPS 文档（图片读取中）…' : '正在生成 Word / WPS 文档（图片读取中）…');
      const out = await window.__mdExportWord.export(content, docPath, !!formal);
      await stage('正在写入文件（嵌入图片）…');
      const r = await mdAPI.exportDocxSave(defaultName, out.docxB64, out.images);
      if (r && r.canceled) return;
      if (r && r.error) { alert('导出 Word / WPS 失败：' + r.error); return; }
      alert('已导出（Word / WPS 均可直接打开）：\n' + (r && r.path ? r.path : ''));
    } catch (e) {
      alert('导出 Word / WPS 失败：' + (e && e.message ? e.message : e));
    } finally {
      toast.classList.add('hidden');
    }
  }

  function markDirty(d) {
    state.dirty = d;
    const t = curTab();
    if (t) { t.dirty = d; t.content = editor.value; }
    if (window.mdAPI) mdAPI.setDirty(d);
    updateTitleBar();
    renderTabs();
  }

  function addRecent(p) {
    if (!state.recent.includes(p)) state.recent.unshift(p);
    state.recent = state.recent.slice(0, 8);
  }

  // ============ 未保存确认 ============
  function closeWindow() {
    if (window.mdAPI) mdAPI.closeWindow();
    else window.close();
  }

  // 关闭/退出时：批量确认所有有未保存修改的 tab，全部处理完才放行退出
  async function handleExitConfirmation() {
    snapshotCurToTab();   // 先保存当前激活 tab 的最新编辑
    for (const t of state.tabs) {
      if (!t.dirty) continue;
      const r = await showConfirm(t.fileName);
      if (r === 'save') {
        const ok = await saveTabContent(t);
        if (!ok) { mdAPI.quitCanceled(); return; }   // 取消或保存失败 → 中断退出
      } else if (r === 'nosave') {
        // 继续下一个
      } else {
        mdAPI.quitCanceled();
        return;
      }
    }
    mdAPI.quitApproved();
  }

  // 针对某个 tab 的保存确认（标题显示该文件）
  function confirmSaveFor(t) {
    return showConfirm(t.fileName);
  }

  function showConfirm(fileName) {
    return new Promise((resolve) => {
      $('confirm-title').textContent = `是否保存对 ${fileName || state.fileName} 的更改？`;
      $('save-confirm-overlay').classList.remove('hidden');
      const handler = (e) => {
        const btn = e.target.dataset.confirm;
        if (!btn) return;
        $('save-confirm-overlay').classList.add('hidden');
        document.removeEventListener('click', handler);
        resolve(btn);
      };
      // 点击遮罩取消
      $('save-confirm-overlay').addEventListener('click', (e) => {
        if (e.target === $('save-confirm-overlay')) {
          $('save-confirm-overlay').classList.add('hidden');
          document.removeEventListener('click', handler);
          resolve('cancel');
        }
      });
      document.querySelectorAll('.confirm-buttons button').forEach((b) => {
        b.addEventListener('click', handler, { once: true });
      });
    });
  }

  // ============ 菜单（HTML 模拟） ============
  function buildMenubar() {
    const menubar = $('menubar');
    const menus = {
      '文件': [
        { label: '新建', acc: 'Ctrl+N', action: () => newFile() },
        { label: '打开…', acc: 'Ctrl+O', action: () => openFile() },
        { type: 'sep' },
        { label: '保存', acc: 'Ctrl+S', action: () => saveFile() },
        { label: '另存为…', acc: 'Ctrl+Shift+S', action: () => saveFileAs() },
        { type: 'sep' },
        { label: '最近打开的文件', sub: true, recent: true },
        { type: 'sep' },
        { label: '退出', acc: 'Alt+F4', danger: true, action: () => window.close() }
      ],
      // 转换类功能集中入口：具体转换项作为下拉菜单项
      '转换': [
        { label: 'Word / WPS 文档 → Markdown…', action: () => importWordToMd() },
        { type: 'sep' },
        { label: 'Markdown → Word / WPS 文档…', action: () => exportWordFile() },
        { label: 'Markdown → 正式格式 Word / WPS…', action: () => exportWordFile(true) },
        { type: 'sep' },
        { label: 'Markdown → PDF…', acc: 'Ctrl+P', action: () => exportPdf() }
      ],
      '编辑': [
        { label: '撤销', acc: 'Ctrl+Z', action: () => document.execCommand('undo') },
        { label: '重做', acc: 'Ctrl+Y', action: () => document.execCommand('redo') },
        { type: 'sep' },
        { label: '查找…', acc: 'Ctrl+F', action: () => openSearch(false) },
        { label: '替换…', acc: 'Ctrl+H', action: () => openSearch(true) },
        { type: 'sep' },
        { label: '剪切', acc: 'Ctrl+X', action: () => document.execCommand('cut') },
        { label: '复制', acc: 'Ctrl+C', action: () => document.execCommand('copy') },
        { label: '粘贴', acc: 'Ctrl+V', action: pasteFromClipboard },
        { label: '全选', acc: 'Ctrl+A', action: () => editor.select() }
      ],
      '视图': [
        { label: '显示预览窗口', checked: () => state.showPreview, action: () => togglePreview() },
        { label: '仅预览模式', checked: () => state.previewOnly, action: () => togglePreviewOnly() },
        { label: '同步滚动', checked: () => state.syncScroll, action: () => toggleSyncScroll() },
        { label: '自动折行', checked: () => state.wrap, action: () => toggleWrap() },
        { label: '格式工具条', checked: () => !!(window.mdFormat && window.mdFormat.isVisible()), action: () => { if (window.mdFormat) window.mdFormat.toggleVisible(); } },
        { type: 'sep' },
        // 移除「重新加载」：location.reload() 会丢弃未保存的编辑内容（与 6.0.20 原生菜单保持一致）
        { label: '开发者工具', acc: 'Ctrl+Shift+I', action: () => { if (window.mdAPI) mdAPI.toggleDevTools(); } },
        { type: 'sep' },
        { title: '缩放' },
        { label: '实际大小', acc: 'Ctrl+0', action: () => { if (window.mdAPI) zoomTo(100, mdAPI.resetZoom); } },
        { label: '放大', acc: 'Ctrl++', action: () => { if (window.mdAPI) zoomTo(zoomPct + 10, mdAPI.zoomIn); } },
        { label: '缩小', acc: 'Ctrl+-', action: () => { if (window.mdAPI) zoomTo(zoomPct - 10, mdAPI.zoomOut); } },
        { type: 'sep' },
        { label: '全屏', acc: 'F11', action: () => { if (window.mdAPI) mdAPI.toggleFullscreen(); } },
        { label: '大纲', acc: 'Ctrl+Shift+O', action: () => toggleOutline() }
      ],
      '主题': [
        { label: '浅色', action: () => applyTheme('light') },
        { label: '深色', action: () => applyTheme('dark') }
      ],
      '帮助': [
        { label: `关于 MD编辑器`, action: () => showAbout() },
        { label: '检测更新…', action: () => checkUpdateManual() }
      ]
    };

    // 目录项
    Object.keys(menus).forEach((name) => {
      const mi = document.createElement('span');
      mi.className = 'menu-item';
      mi.textContent = name;
      mi.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllMenus();
        mi.classList.add('open');
        showMenu(mi, menus[name]);
      });
      menubar.appendChild(mi);
    });

    const hint = document.createElement('span');
    hint.id = 'menubar-hint';
    hint.textContent = 'Ctrl+S 保存 · Ctrl+Shift+S 另存为';
    menubar.appendChild(hint);

    document.addEventListener('click', closeAllMenus);

    function closeAllMenus() {
      document.querySelectorAll('.menu-popup').forEach((p) => p.remove());
      document.querySelectorAll('.menu-item.open').forEach((m) => m.classList.remove('open'));
    }

    function showMenu(anchor, items) {
      const popup = document.createElement('div');
      popup.className = 'menu-popup';
      items.forEach((it) => {
        if (it.type === 'sep') {
          const sep = document.createElement('div');
          sep.className = 'sep';
          popup.appendChild(sep);
          return;
        }
        if (it.title) {
          const t = document.createElement('div');
          t.className = 'mi-title';
          t.textContent = it.title;
          popup.appendChild(t);
          return;
        }
        const row = document.createElement('div');
        row.className = 'mi';
        if (it.danger) row.classList.add('mi-danger');
        if (typeof it.checked === 'function') {
          const check = document.createElement('span');
          check.className = 'check';
          check.textContent = it.checked() ? '✓' : '';
          row.appendChild(check);
        }
        const span = document.createElement('span');
        span.textContent = it.label;
        row.appendChild(span);
        if (it.acc) {
          const acc = document.createElement('span');
          acc.className = 'acc';
          acc.textContent = it.acc;
          row.appendChild(acc);
        }
        if (it.recent) {
          popup.appendChild(row);
          const recents = state.recent;
          if (recents.length) {
            recents.forEach((p) => {
              const r = document.createElement('div');
              r.className = 'mi';
              r.style.paddingLeft = '28px';
              r.style.fontSize = '12px';
              r.textContent = p.split(/[\\/]/).pop();
              r.title = p;
              r.addEventListener('click', (e) => {
                e.stopPropagation();
                closeAllMenus();
                openRecent(p);
              });
              popup.appendChild(r);
            });
          } else {
            const none = document.createElement('div');
            none.className = 'mi disabled';
            none.textContent = '（无）';
            popup.appendChild(none);
          }
          return;
        }
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          closeAllMenus();
          if (it.action) it.action();
        });
        popup.appendChild(row);
      });
      // 定位
      const rect = anchor.getBoundingClientRect();
      popup.style.top = (rect.bottom + 2) + 'px';
      popup.style.left = rect.left + 'px';
      document.body.appendChild(popup);
    }
  }

  function showAbout() {
    alert(`${'MD编辑器'} v${state.version}\n\n本地 Markdown 编辑器\n· 分屏实时预览，多标签页编辑\n· 双向跳转：预览双击 → 源码行 / 光标移动 → 预览高亮\n· Mermaid 流程图\n· 代码语法高亮\n· 多编码支持 (UTF-8 / GBK / UTF-16)\n· 查找替换、自动折行、同步滚动\n· 支持打开方式直接编辑 .md/.markdown/.txt\n· 明暗主题，完全离线运行\n\n由 hhwxxx 进行开发`);
  }

  // ============ 粘贴（经主进程 clipboard 中转） ============
  async function pasteFromClipboard() {
    if (!window.mdAPI) { document.execCommand('paste'); return; }
    const text = await mdAPI.readClipboard();
    if (!text) return;
    editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
    editor.focus();
    markDirty(true);
    updateLineNumbers();
    scheduleRender();
    updateCursorInfo();
  }

  // ============ 粘贴图片：剪贴板位图落盘到文档目录 image/ 并插入相对引用 ============
  editor.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.kind === 'file' && it.type && /^image\//.test(it.type)) {
        e.preventDefault();
        pasteImageFromClipboard();
        return;
      }
    }
  });

  async function pasteImageFromClipboard() {
    let t = curTab();
    if (!t) return;
    // 未保存文档：自动弹出另存为选择落点，随后图片自动存入所选目录的 image 子目录
    if (!t.filePath) {
      await saveFileAs();
      t = curTab();
      if (!t || !t.filePath) return; // 用户取消另存为，放弃粘贴
    }
    let rel = null, failed = false;
    try { rel = await mdAPI.saveClipboardImage(t.filePath); } catch (err) { failed = true; }
    if (failed) { alert('图片保存失败'); return; }
    if (!rel) { alert('剪贴板中没有图片'); return; }
    editor.setRangeText(`![](${rel})`, editor.selectionStart, editor.selectionEnd, 'end');
    editor.focus();
    markDirty(true);
    updateLineNumbers();
    scheduleRender();
    updateCursorInfo();
    // 图片已落盘，文档随之自动保存，引用即刻写入文件
    try { await saveFile(); } catch (e) { /* 保存失败保持脏标记，用户可手动保存 */ }
  }

  // ============ 视图开关：预览显隐 + 双向滚动同步 ============
  let scrollSyncLock = false;

  // 按滚动比例同步两个容器（编辑区与预览区内容高度不同，比例对齐）
  function syncScrollByRatio(from, to) {
    const fMax = from.scrollHeight - from.clientHeight;
    const tMax = to.scrollHeight - to.clientHeight;
    if (fMax <= 0 || tMax <= 0) return;
    to.scrollTop = (from.scrollTop / fMax) * tMax;
  }

  // txt 文档没有 Markdown 预览：打开/切换到 txt 时自动只显示编辑框，
  // 不改动用户的 showPreview 偏好（切回 md 恢复原状）
  function isTxtFile() {
    const t = curTab();
    return !!(t && t.filePath && /\.txt$/i.test(t.filePath));
  }
  function previewVisible() { return state.showPreview && !isTxtFile(); }

  function applyViewPrefs() {
    // 不变式校正（v7.1.3）：仅预览开 ⇒ 预览必须开。否则两个面板同时 display:none 全窗空白。
    // 矛盾组合可能来自旧版本遗留的 localStorage（两个偏好独立恢复），打开/切换文档时在此兜底
    if (state.previewOnly && !state.showPreview) {
      state.showPreview = true;
      try { localStorage.setItem('md-show-preview', '1'); } catch (e) {}
    }
    const txt = isTxtFile();
    $('workspace').classList.toggle('no-preview', !previewVisible());
    $('workspace').classList.toggle('preview-only', !txt && state.previewOnly);
    // 格式工具条：txt 文档与仅预览模式下隐藏（v8.0.0）
    if (window.mdFormat) window.mdFormat.applyView({ hidden: txt || state.previewOnly });
    applyWrap();
  }

  // 自动折行：开 → wrap=soft + pre-wrap 软换行；关 → wrap=off + pre 横向滚动
  function applyWrap() {
    editor.wrap = state.wrap ? 'soft' : 'off';
    editor.classList.toggle('wrap', state.wrap);
  }

  function togglePreview() {
    if (isTxtFile()) { alert('txt 文档为纯文本，不提供预览窗口'); return; }
    state.showPreview = !state.showPreview;
    // 关闭预览时自动退出仅预览模式
    if (!state.showPreview && state.previewOnly) {
      state.previewOnly = false;
    }
    applyViewPrefs();
    updatePreviewChipsUI();
    try { localStorage.setItem('md-show-preview', state.showPreview ? '1' : '0'); } catch (e) {}
  }

  function togglePreviewOnly() {
    if (isTxtFile()) { alert('txt 文档为纯文本，不提供预览窗口'); return; }
    state.previewOnly = !state.previewOnly;
    // 开启仅预览时确保预览窗口是显示的
    if (state.previewOnly && !state.showPreview) {
      state.showPreview = true;
    }
    applyViewPrefs();
    updatePreviewChipsUI();
    try { localStorage.setItem('md-preview-only', state.previewOnly ? '1' : '0'); } catch (e) {}
  }

  // 状态栏预览/仅预览指示控件：开=高亮，与视图菜单共用状态
  function updatePreviewChipsUI() {
    const pv = $('preview-toggle');
    const po = $('preview-only-toggle');
    const txt = isTxtFile();
    if (pv) {
      pv.textContent = txt ? '预览 无' : (state.showPreview ? '预览 开' : '预览 关');
      pv.classList.toggle('on', !txt && state.showPreview);
    }
    if (po) {
      po.textContent = txt ? '仅预览 无' : (state.previewOnly ? '仅预览 开' : '仅预览 关');
      po.classList.toggle('on', !txt && state.previewOnly);
    }
  }

  // 联动开关统一入口：状态栏控件与视图菜单共用，保证两处显示一致
  function setSyncScroll(on) {
    state.syncScroll = !!on;
    updateSyncToggleUI();
    try { localStorage.setItem('md-sync-scroll', state.syncScroll ? '1' : '0'); } catch (e) {}
  }

  function toggleSyncScroll() {
    setSyncScroll(!state.syncScroll);
  }

  // 状态栏联动指示控件：开=高亮，关=置灰，点击切换
  function updateSyncToggleUI() {
    const chip = $('sync-toggle');
    if (!chip) return;
    chip.textContent = state.syncScroll ? '联动 开' : '联动 关';
    chip.classList.toggle('on', state.syncScroll);
  }

  function toggleWrap() {
    state.wrap = !state.wrap;
    applyWrap();
    try { localStorage.setItem('md-wrap', state.wrap ? '1' : '0'); } catch (e) {}
  }

  // ============ 编码选择器（状态栏） ============
  const ENCODINGS = [
    { label: 'UTF-8', encoding: 'UTF-8', bom: false },
    { label: 'UTF-8 (BOM)', encoding: 'UTF-8', bom: true },
    { label: 'GBK', encoding: 'GBK', bom: false },
    { label: 'UTF-16LE', encoding: 'UTF-16LE', bom: false },
    { label: 'UTF-16BE', encoding: 'UTF-16BE', bom: false }
  ];

  function showEncodingMenu(anchor) {
    document.querySelectorAll('.menu-popup').forEach((p) => p.remove()); // 复用菜单关闭逻辑，避免叠加
    const popup = document.createElement('div');
    popup.className = 'menu-popup menu-popup-up';
    ENCODINGS.forEach((enc) => {
      const row = document.createElement('div');
      row.className = 'mi';
      const cur = state.encoding === enc.encoding && state.bom === enc.bom;
      const span = document.createElement('span');
      span.textContent = (cur ? '✓ ' : '') + enc.label;
      row.appendChild(span);
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        popup.remove();
        state.encoding = enc.encoding;
        state.bom = enc.bom;
        const t = curTab();
        if (t) { t.encoding = enc.encoding; t.bom = enc.bom; }
        updateTitleBar();
      });
      popup.appendChild(row);
    });
    const rect = anchor.getBoundingClientRect();
    popup.style.left = rect.left + 'px';
    popup.style.bottom = (window.innerHeight - rect.top + 6) + 'px';
    document.body.appendChild(popup);
    // 点击菜单外任意处关闭
    setTimeout(() => {
      const closer = (ev) => {
        if (!popup.contains(ev.target)) {
          popup.remove();
          document.removeEventListener('click', closer);
        }
      };
      document.addEventListener('click', closer);
    }, 0);
  }

  function initEncodingPicker() {
    const enc = $('status-encoding');
    enc.title = '点击更改编码（保存 / 另存为时按此编码写出，可用于转码）';
    enc.classList.add('clickable');
    enc.addEventListener('click', (e) => {
      e.stopPropagation();
      showEncodingMenu(enc);
    });
  }

  // ============ 快捷键 ============
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (e.shiftKey) saveFileAs();
      else saveFile();
    } else if (mod && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newFile();
    } else if (mod && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      openFile();
    } else if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openSearch(false);
    } else if (mod && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      openSearch(true);
    } else if (mod && e.key.toLowerCase() === 'p') {
      // 导出 PDF（浏览器打印习惯键位）
      e.preventDefault();
      exportPdf();
    } else if (mod && e.key.toLowerCase() === 'r') {
      // 禁用 WebView2 默认刷新（Ctrl+R / Ctrl+Shift+R），避免误按丢失未保存内容
      e.preventDefault();
    } else if (e.key === 'F11') {
      // 全屏（原由不可见的原生菜单承载，6.0.22 起由前端接管）
      e.preventDefault();
      if (window.mdAPI) mdAPI.toggleFullscreen();
    }
  });

  // ============ 菜单命令（主进程菜单触发） ============
  if (window.mdAPI) {
    mdAPI.onMenuCommand((cmd, payload) => {
      if (cmd === 'new') newFile();
      else if (cmd === 'open') openFile();
      else if (cmd === 'save') saveFile();
      else if (cmd === 'saveAs') saveFileAs();
      else if (cmd === 'openRecent') openRecent(payload);
      else if (cmd === 'outline') toggleOutline();
      else if (cmd === 'checkUnsaved') {
        // 主进程请求确认（关闭窗口/退出前）
        handleExitConfirmation(payload && payload.action);
      }
    });
    mdAPI.onThemeCommand((theme) => applyTheme(theme));
    // 状态栏缩放控件：点击 +/− 调整缩放，点击百分比恢复实际大小
    $('zoom-in-btn').addEventListener('click', () => zoomTo(zoomPct + 10, mdAPI.zoomIn));
    $('zoom-out-btn').addEventListener('click', () => zoomTo(zoomPct - 10, mdAPI.zoomOut));
    $('zoom-level').addEventListener('click', () => zoomTo(100, mdAPI.resetZoom));
    // 状态栏联动指示控件：点击切换左右滚动联动
    $('sync-toggle').addEventListener('click', toggleSyncScroll);
    // 状态栏预览/仅预览/保存控件：与视图菜单同一套切换函数，状态互相同步
    $('preview-toggle').addEventListener('click', togglePreview);
    $('preview-only-toggle').addEventListener('click', togglePreviewOnly);
    $('save-toggle').addEventListener('click', () => saveFile());
    updatePreviewChipsUI();
    // 缩放变化由后端推送校准（菜单/状态栏入口已预测设置，此处通常无视觉变化；原生菜单入口靠此补偿）
    mdAPI.onZoomChanged((pct) => {
      zoomPct = pct;
      applyZoomUI(pct);
    });
    // 拦截 Ctrl+滚轮与 Ctrl+=/-/0 浏览器原生缩放，统一走 CSS 缩放（避免整页缩放导致标题栏闪动）
    window.addEventListener('wheel', (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        zoomTo(zoomPct + (e.deltaY < 0 ? 10 : -10), () => mdAPI.syncZoom(zoomPct));
      }
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (!e.ctrlKey || e.altKey) return;
      const k = e.key;
      if (e.shiftKey && k.toLowerCase() === 'o') { e.preventDefault(); toggleOutline(); return; }
      if (e.shiftKey && k.toLowerCase() === 'i') { e.preventDefault(); mdAPI.toggleDevTools(); return; }
      if (k === '=' || k === '+') { e.preventDefault(); zoomTo(zoomPct + 10, () => mdAPI.syncZoom(zoomPct)); }
      else if (k === '-') { e.preventDefault(); zoomTo(zoomPct - 10, () => mdAPI.syncZoom(zoomPct)); }
      else if (k === '0') { e.preventDefault(); zoomTo(100, () => mdAPI.syncZoom(100)); }
    });
    mdAPI.getVersion().then((v) => {
      state.version = v;
      updateTitleBar();
    });

    // 自动检查更新：延迟 10 秒，完全不影响启动；网络不通时静默失败
    setTimeout(() => { checkUpdate(); }, 10000);

    // 最近文件：启动时从主进程拉取持久化列表，此后由主进程推送保持同步
    mdAPI.getRecent().then((files) => {
      if (Array.isArray(files)) state.recent = files;
    });
    mdAPI.onRecentUpdated((files) => {
      if (Array.isArray(files)) state.recent = files;
    });

    // 外部传入文件路径（右键"打开方式"/命令行启动时打开指定文件）
    mdAPI.onOpenFile((filePath) => {
      openRecent(filePath);
    });
  }

  // ============ 自动检查更新 ============
  // 启动 10 秒后异步探测 GitHub 最新 Release：不阻塞界面、网络异常一律静默。
  function parseVer(v) {
    return String(v || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  }
  function isNewerVer(remote, local) {
    const a = parseVer(remote), b = parseVer(local);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] || 0, y = b[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }

  function showUpdateBar(tag, url) {
    const bar = $('update-bar');
    if (!bar) return;
    $('update-text').textContent = `发现新版本 v${tag}`;
    bar.classList.remove('hidden');
    $('update-go').onclick = () => {
      bar.classList.add('hidden');
      mdAPI.openExternal(url).catch(() => {});
    };
    $('update-ignore').onclick = () => {
      try { localStorage.setItem('md-skip-update', tag); } catch (_) {}
      bar.classList.add('hidden');
    };
    $('update-close').onclick = () => bar.classList.add('hidden');
  }

  async function checkUpdate() {
    if (!state.version) return;
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      const res = await fetch('https://api.github.com/repos/hanwu-git/md-editor/releases/latest', {
        signal: ctl.signal,
        cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json' }
      });
      clearTimeout(timer);
      if (!res.ok) return;
      const rel = await res.json();
      const tag = String((rel && rel.tag_name) || '').replace(/^v/i, '');
      if (!tag || !isNewerVer(tag, state.version)) return;
      // 记录本次检测到的最新版本号和检测时间（持久化，便于追溯更新状态）
      try {
        localStorage.setItem('md-latest-version', tag);
        localStorage.setItem('md-latest-check', String(Date.now()));
      } catch (_) {}
      // 用户已忽略该版本 → 同版本号不再提示（更高版本仍会提示）
      try { if (localStorage.getItem('md-skip-update') === tag) return; } catch (_) {}
      showUpdateBar(tag, rel.html_url || 'https://github.com/hanwu-git/md-editor/releases/latest');
    } catch (_) {
      // 无网络 / 超时 / DNS 失败：静默忽略，不打扰用户
    }
  }

  // ============ 手动检测更新(v7.0.2) ============
  // 帮助菜单「检测更新…」入口：与自动检测相反，结果必须反馈给用户——
  // 已是最新 / 发现新版 / 网络失败均有明确提示；发现新版时清除忽略标记强制弹出提示条
  let checkingUpdate = false;
  async function checkUpdateManual() {
    if (checkingUpdate) { alert('正在检测更新，请稍候…'); return; }
    if (!state.version) { alert('版本信息尚未就绪，请稍后再试'); return; }
    checkingUpdate = true;
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      const res = await fetch('https://api.github.com/repos/hanwu-git/md-editor/releases/latest', {
        signal: ctl.signal,
        cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json' }
      });
      clearTimeout(timer);
      if (!res.ok) { alert(`检测更新失败（GitHub 返回 ${res.status}），请稍后再试`); return; }
      const rel = await res.json();
      const tag = String((rel && rel.tag_name) || '').replace(/^v/i, '');
      if (!tag) { alert('检测更新失败：未获取到版本信息'); return; }
      // 记录检测状态（与自动检测共用同一存储键）
      try {
        localStorage.setItem('md-latest-version', tag);
        localStorage.setItem('md-latest-check', String(Date.now()));
      } catch (_) {}
      if (!isNewerVer(tag, state.version)) {
        alert(`当前已是最新版本 v${state.version}`);
        return;
      }
      // 发现新版本：手动触发属用户主动行为，清除"忽略此版本"标记强制提示
      try { localStorage.removeItem('md-skip-update'); } catch (_) {}
      showUpdateBar(tag, rel.html_url || 'https://github.com/hanwu-git/md-editor/releases/latest');
    } catch (_) {
      alert('检测更新失败：无法连接 GitHub，请检查网络后重试');
    } finally {
      checkingUpdate = false;
    }
  }

  // ============ 分隔条拖拽 ============
  function initDivider() {
    const divider = $('divider');
    let dragging = false;
    divider.addEventListener('mousedown', (e) => {
      dragging = true;
      const ws = $('workspace');
      const rect = ws.getBoundingClientRect();
      document.body.style.cursor = 'col-resize';
      const move = (ev) => {
        if (!dragging) return;
        const ratio = (ev.clientX - rect.left) / rect.width;
        const clamped = Math.min(0.7, Math.max(0.3, ratio));
        $('left-pane').style.flex = `0 0 ${clamped * 100}%`;
        $('right-pane').style.flex = `0 0 ${(1 - clamped) * 100}%`;
      };
      const up = () => {
        dragging = false;
        document.body.style.cursor = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  // ============ 标题栏按钮 ============
  $('min-btn').addEventListener('click', () => { if (window.mdAPI) mdAPI.minimize(); });
  $('max-btn').addEventListener('click', () => { if (window.mdAPI) mdAPI.maximize(); });
  $('close-btn').addEventListener('click', () => {
    if (window.mdAPI) {
      mdAPI.closeWindow();
    } else {
      window.close();
    }
  });
  $('theme-toggle').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  // ============ 编辑器事件 ============
  // 光标信息防抖（v7.1.0 性能修复）：updateCursorInfo 的 substring+split 是 O(n) 全前缀复制，
  // 大文档每键两次开销明显；移出 input 同步链，100ms 防抖更新（点击/导航仍即时）
  let cursorTimer = null;
  function scheduleCursorInfo() {
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(updateCursorInfo, 100);
  }

  // IME 组合状态（v7.1.0 性能修复）：拼音组合期间每个字母都是 input 事件，
  // 组合期间不触发预览跳转联动；渲染防抖也延后到组合结束，避免候选窗被全量渲染冻结
  let composing = false;
  editor.addEventListener('compositionstart', () => { composing = true; });
  editor.addEventListener('compositionend', () => {
    composing = false;
    scheduleRender();      // 组合结束（选字完成）立即排队渲染
    scheduleCursorInfo();  // 不再触发跳转联动：选字后 220ms 拽预览会反向滚动编辑器，打断下一字组合（v7.1.2）
  });

  editor.addEventListener('input', () => {
    markDirty(true);
    if (composing) return;  // 组合期间：仅标记脏，不渲染/不跳转/不更新行列
    scheduleRender();
    scheduleCursorInfo();
  });
  editor.addEventListener('scroll', () => {
    lineNums.scrollTop = editor.scrollTop;
    if (state.syncScroll && !scrollSyncLock) {
      scrollSyncLock = true;
      syncScrollByRatio(editor, preview);
      requestAnimationFrame(() => { scrollSyncLock = false; });
    }
  });
  preview.addEventListener('scroll', () => {
    // v7.1.2：IME 组合中禁止反向联动滚动编辑器（滚动会强制中断拼音组合）
    if (composing || (state.syncScroll && !scrollSyncLock)) {
      scrollSyncLock = true;
      if (state.syncScroll && !composing) syncScrollByRatio(preview, editor);
      requestAnimationFrame(() => { scrollSyncLock = false; });
    }
  });
  editor.addEventListener('keyup', updateCursorInfo);
  editor.addEventListener('click', updateCursorInfo);

  // ---- 双向精确跳转事件 ----
  // 左侧编辑区：按光标/选择位置驱动右侧滚动并高亮对应预览块
  // v7.1.2：input（打字）不再触发跳转联动——打字时光标就在刚输入处，跳转无定位意义，
  // 且联动滚动会打断表格中的 IME 组合（第一个字母变第二个的根因）；定位靠点击/导航键/大纲
  editor.addEventListener('click', scheduleJumpEditor);
  editor.addEventListener('keyup', (e) => {
    if (composing) return;
    scheduleCursorInfo();
    // 仅导航/控制键立即跳转联动；打字由 input 事件驱动，不再拽预览
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown') scheduleJumpEditor();
  });
  // 右侧预览：双击某块 → 左侧选中并滚动到对应源码行，落位高度跟随点击点在预览中的相对位置
  preview.addEventListener('dblclick', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-src-pos]') : null;
    if (!el) return;
    let frac = 0;
    try {
      const r = preview.getBoundingClientRect();
      frac = (e.clientY - r.top) / Math.max(1, r.height);
    } catch (err) { frac = 0; }
    jumpPreviewToSource(el, frac);
  });

  // 外链系统浏览器打开（v6.0.1）：拦截预览区 <a> 点击，http(s) 链接交后端调系统浏览器
  preview.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      if (window.mdAPI && mdAPI.openExternal) mdAPI.openExternal(href).catch(() => {});
    }
  });

  // Ctrl+W：多标签时关闭当前标签；仅一个标签时关闭窗口
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      if (state.tabs.length > 1 && state.activeTabId != null) closeTab(state.activeTabId);
      else closeWindow();
    }
  });

  // ============ 格式工具条（v8.0.0） ============
  // 按钮 → 标准 Markdown 文本变换；所有插入走 execCommand 并入原生撤销栈
  function initFormatToolbar() {
    if (!window.mdFormat) return;
    window.mdFormat.init({
      editor: editor,
      // 任何格式操作后：统一走既有脏标记 + 行号 + 渲染 + 状态栏刷新链路
      onChange: () => { markDirty(true); updateLineNumbers(); scheduleRender(); updateCursorInfo(); },
      // 插入本地图片前确保文档已落盘（未保存先另存为，用户取消则放弃插入）
      ensureDocPath: async () => {
        let t = curTab();
        if (!t) return null;
        if (!t.filePath) {
          await saveFileAs();
          t = curTab();
          if (!t || !t.filePath) return null;
        }
        return t.filePath;
      },
      // 图片已复制到 image/：与粘贴图片一致，随即自动保存文档
      onAfterImage: async () => { try { await saveFile(); } catch (e) { /* 保持脏标记，可手动保存 */ } }
    });
  }

  // ============ 初始化 ============
  function init() {
    // 启动打点：MD_EDIT_BOOT_LOG=1 时上报到 %TEMP%\mdedit-boot.log
    const mark = (m) => { try { if (mdAPI && mdAPI.bootMark) mdAPI.bootMark(m); } catch (e) {} };
    mark('frontend: init 开始');
    // 主题恢复
    let saved = 'light';
    try { saved = localStorage.getItem('md-theme') || 'light'; } catch (e) {}
    if (saved === 'dark') {
      document.documentElement.dataset.theme = 'dark';
      state.theme = 'dark';
    }

    // 视图偏好恢复（预览显隐 / 滚动同步，默认均开启）
    try {
      if (localStorage.getItem('md-show-preview') === '0') state.showPreview = false;
      if (localStorage.getItem('md-preview-only') === '1') state.previewOnly = true;
      if (localStorage.getItem('md-sync-scroll') === '0') state.syncScroll = false;
      if (localStorage.getItem('md-wrap') === '0') state.wrap = false;
      editorLineH = parseFloat(getComputedStyle(editor).lineHeight) || editorLineH;
    } catch (e) {}
    updateSyncToggleUI();
    applyViewPrefs();

    buildMenubar();
    initDivider();
    initSearchbar();
    initEncodingPicker();
    initOutline();
    initFormatToolbar();

    // 初始示例内容（不含 mermaid，避免首启触发 3.4MB 懒加载）
    const sample = `# 欢迎使用 MD编辑器

这是一个**本地 Markdown 编辑器**，支持：

- Markdown 实时渲染
- 大纲导航：标题前加 # 号写大纲——一个 # 是一级标题、两个 ## 是二级、三个 ### 是三级（最多六级），左侧自动高亮当前章节；点状态栏「大纲」或按 Ctrl+Shift+O 可打开浮动大纲面板，点击条目直达对应位置
- Mermaid 流程图（输入 \`\`\`mermaid 代码块后自动加载渲染）
- 代码语法高亮
- 明暗主题切换
- 多编码支持（UTF-8 / GBK）
- 查找替换（Ctrl+F / Ctrl+H）
- 粘贴图片：复制/截图后，在编辑区直接 Ctrl+V 粘贴——图片会自动保存到文档所在目录下的 image 文件夹，并在文中插入引用；新文档尚未保存时会先弹出另存为窗口，选好位置后图片自动落到该目录的 image 文件夹里
- 保存位置提示：状态栏会显示本文档引用的本地图片所在目录（图片目录芯片），复制或移动文档时，请连同该目录一起复制，否则图片无法显示

## 代码高亮示例

\`\`\`js
const app = new Editor();
app.render();
\`\`\`

> 提示：按 Ctrl+S 保存文件，Ctrl+Shift+S 另存为。全程离线运行。
`;

    // 首帧渲染完成后显示窗口（tauri.conf 窗口 visible:false，消除启动白框），
    // 再执行"设为默认编辑器"询问（窗口隐藏时弹 confirm 会造成无窗口假死）
    const showNow = () => {
      mark('frontend: showWindow（内容就绪，窗口即将可见）');
      try { if (mdAPI.showWindow) mdAPI.showWindow(); } catch (e) {}
      maybeAskSetDefaultAssoc();
    };

    // 启动握手：命令行/文件关联传入的文件直接作为首个内容（跳过欢迎页，消除闪现）；
    // 无待打开文件时渲染欢迎页（首个文档作为欢迎页，打开其他内容时若未被编辑则自动关闭）
    const bootWelcome = () => {
      const t0 = makeTab();
      t0.content = sample;
      t0.welcome = true;
      state.activeTabId = t0.id;
      editor.value = sample;
      updateLineNumbers();
      renderAll();
      updateCursorInfo();
      updateTitleBar();
      renderTabs();
      showNow();
    };
    if (mdAPI && mdAPI.takePendingFile) {
      mdAPI.takePendingFile().then(async (f) => {
        mark(f ? ('frontend: takePendingFile -> ' + f) : 'frontend: takePendingFile -> 无待打开文件');
        if (f) {
          try { await openRecent(f); mark('frontend: openRecent 完成（内容已渲染）'); }
          catch (e) { bootWelcome(); return; }
          showNow();
        } else {
          bootWelcome();
        }
      }).catch(() => bootWelcome());
    } else {
      bootWelcome();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();