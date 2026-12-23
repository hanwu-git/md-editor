'use strict';

// ---------- MD编辑器 · Tauri 前端桥 ----------
// 替代原 Electron preload.js 的角色：注入 window.mdAPI。
// 依赖 Tauri 的 withGlobalTauri 全局对象 window.__TAURI__（core.invoke / event.listen）。
// 全部命令名与后端 Rust #[tauri::command] 一一对应（见指南 §6.1）。

(function () {
  const T = window.__TAURI__;
  const invoke = T && T.core ? T.core.invoke : null;

  // 命令通道映射（前端方法 → Tauri 命令名 + 参数构造）
  function call(cmd, args) {
    if (!invoke) {
      return Promise.reject(new Error('__TAURI__ 不可用'));
    }
    return invoke(cmd, args || {});
  }

  window.mdAPI = {
    openFile:        () => call('dialog_open_file'),
    openRecent:      (filePath) => call('dialog_open_recent', { path: filePath }),
    saveFile:        (payload) => call('dialog_save_file', { args: { content: payload.content, encoding: payload.encoding, bom: payload.bom, path: payload.path || null } }),
    saveFileAs:      (payload) => call('dialog_save_file_as', { args: { content: payload.content, encoding: payload.encoding, bom: payload.bom, filename: payload.defaultName || null } }),
    confirmExit:     (fileName) => call('dialog_confirm_exit', { fileName: fileName || '' }),
    getVersion:      () => call('app_get_version'),
    getRecent:       () => call('app_get_recent'),
    // 启动握手：取走命令行待打开文件（无则 null）
    takePendingFile: () => call('app_take_pending_file'),
    // 启动打点：上报前端关键阶段到 %TEMP%\mdedit-boot.log（仅 MD_EDIT_BOOT_LOG=1 时落盘）
    bootMark:        (m) => call('app_boot_mark', { msg: m }).catch(() => {}),
    // 首帧渲染完成后显示窗口（tauri.conf 窗口 visible:false，消除启动白框）；
    // 走自定义命令：前端 window.show() 受 ACL core:window:allow-show 约束，曾静默失效
    showWindow:      () => call('app_show_window'),

    toggleDevTools:  () => call('view_toggle_devtools'),
    zoomIn:          () => call('view_zoom_in'),
    zoomOut:         () => call('view_zoom_out'),
    resetZoom:       () => call('view_reset_zoom'),
    syncZoom:        (pct) => call('view_sync_zoom', { pct }),
    toggleFullscreen:() => call('view_toggle_fullscreen'),

    readClipboard:   () => call('edit_read_clipboard'),
    // 粘贴图片：剪贴板位图存到文档目录 image/ 下，返回相对引用路径（无图片返回 null）
    saveClipboardImage: (docPath) => call('save_clipboard_image', { docPath }),
    // 插入本地图片(v8.0.0)：选图 → 复制到文档同级 image/ → 返回相对引用路径（取消返回 null）
    pickCopyImage: (docPath) => call('pick_copy_image', { docPath }),
    exportPdf: (defaultName) => call('export_pdf', { defaultName }),
    setTitle:        (title) => call('window_set_title', { title }),
    minimize:        () => call('win_minimize'),
    maximize:        () => call('win_maximize'),
    closeWindow:     () => call('win_close'),

    // WebView2 无主进程脏标记需求，空实现保持接口兼容
    setDirty:        () => Promise.resolve(),
    quitApproved:    () => call('app_quit_approved'),
    quitCanceled:    () => call('app_quit_canceled'),

    setDefaultMdAssoc:  () => call('set_default_md_assoc'),
    clearDefaultMdAssoc: () => call('clear_default_md_assoc'),
    readImageBytes:   (path) => call('read_image_bytes', { path }),
    // 只解析图片文件头拿宽高(不读/不传图片字节):MD 导出 Word 时算显示尺寸用(大文件优化)
    imageDimensions:  (path) => call('image_dimensions', { path }),
    // 本地图片转 asset 协议 URL：WebView 原生流式加载，不经 IPC/base64（大文档图片优化）
    toAssetUrl: (path) => {
      if (!path) return null;
      if (T && T.core && typeof T.core.convertFileSrc === 'function') {
        try { return T.core.convertFileSrc(path); } catch (e) { return null; }
      }
      try {
        return 'http://asset.localhost/' + encodeURIComponent(String(path).replace(/\\/g, '/'));
      } catch (e) { return null; }
    },

    // 外链通过系统默认浏览器打开（v6.0.1）：避免 WebView2 应用内导航
    openExternal:     (url) => call('open_external', { url }),

    // Word 转 MD 文档(v7.0.0):选 docx+输出路径+预处理重打包 / 图片落盘 / 结果写盘
    importDocxPick:    () => call('import_docx_pick'),
    saveImportImage:   (args) => call('save_import_image', args),
    writeImportedDocx: (path, content) => call('import_docx_write', { path, content }),

    // MD 导出 Word 文档:保存对话框选 .docx 路径 + 二进制写盘(base64)
    exportDocxSave: (defaultName, docxB64, images) => call('export_docx_save', { defaultName, docxB64, images }),

    onMenuCommand:   (cb) => {
      if (!T || !T.event) return;
      const on = (evt, k) => T.event.listen(evt, () => cb(k));
      on('menu:new', 'new');
      on('menu:open', 'open');
      on('menu:save', 'save');
      on('menu:save_as', 'saveAs');
      T.event.listen('menu:open_recent', (x) => cb('openRecent', x.payload));
      T.event.listen('menu:outline', () => cb('outline'));
      T.event.listen('menu:check_unsaved', (x) => cb('checkUnsaved', x.payload));
    },
    onRecentUpdated: (cb) => { if (T && T.event) T.event.listen('recent_updated', (x) => cb(x.payload)); },
    onOpenFile:      (cb) => { if (T && T.event) T.event.listen('app_open_file', (x) => cb(x.payload)); },
    onThemeCommand:  (cb) => { if (T && T.event) T.event.listen('theme_set', (x) => cb(x.payload)); },
    onZoomChanged:   (cb) => { if (T && T.event) T.event.listen('zoom_changed', (x) => cb(x.payload)); },
  };
})();