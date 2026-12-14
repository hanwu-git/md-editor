'use strict';

/**
 * MD编辑器 · 格式工具条（v8.0.0）
 *
 * 设计约束：
 * 1. 产物仍是标准 Markdown 纯文本——所有按钮只对 textarea 的选区/当前行做文本替换
 * 2. 每次操作可撤销——插入走 document.execCommand('insertText')，并入原生撤销栈
 * 3. 零依赖——图标为内联 SVG，不加载任何外部资源
 *
 * 结构：
 *   Engine  —— 纯函数层：输入 (value, start, end, ...) 返回 { from, to, text, selStart, selEnd }
 *              不触碰 DOM，可在 Node 中直接单测（见 _test_format_toolbar.js）
 *   工具条   —— 按钮/下拉菜单/表格选择器，把 Engine 结果写回编辑器
 */
(function () {
  // ========================================================================
  // 一、纯文本变换引擎（无 DOM 依赖）
  // ========================================================================
  var PREFIX_RE = {
    quote: /^\s{0,3}>\s?/,
    ul: /^\s*[-*+]\s+/,
    ol: /^\s*\d+[.)]\s+/,
    task: /^\s*[-*+]\s+\[[ xX]\]\s*/
  };

  var Engine = {
    /** 选区覆盖的整行范围 { s, e }（e 指向行尾，不含换行符） */
    lineRange: function (value, start, end) {
      var s = value.lastIndexOf('\n', start - 1) + 1;
      var e = value.indexOf('\n', end);
      if (e === -1) e = value.length;
      return { s: s, e: e };
    },

    headingLevel: function (line) {
      var m = /^(#{1,6})\s+/.exec(line);
      return m ? m[1].length : 0;
    },

    hasPrefix: function (line, kind) {
      return PREFIX_RE[kind] ? PREFIX_RE[kind].test(line) : false;
    },

    stripPrefix: function (line, kind) {
      return PREFIX_RE[kind] ? line.replace(PREFIX_RE[kind], '') : line;
    },

    /** 行内包裹：无选区插入占位并选中占位；选区已含标记则剥离（幂等切换） */
    wrapInline: function (value, start, end, prefix, suffix, placeholder) {
      var selected = value.slice(start, end);
      var hasMark = selected.length >= prefix.length + suffix.length &&
        selected.indexOf(prefix) === 0 &&
        selected.lastIndexOf(suffix) === selected.length - suffix.length;
      if (hasMark) {
        var inner = selected.slice(prefix.length, selected.length - suffix.length);
        return { from: start, to: end, text: inner, selStart: start, selEnd: start + inner.length };
      }
      if (!selected) {
        var t = prefix + placeholder + suffix;
        return {
          from: start, to: start, text: t,
          selStart: start + prefix.length,
          selEnd: start + prefix.length + placeholder.length
        };
      }
      var wrapped = prefix + selected + suffix;
      return {
        from: start, to: end, text: wrapped,
        selStart: start + prefix.length,
        selEnd: start + prefix.length + selected.length
      };
    },

    /** 剥离任意列表前缀（三种列表互斥，task 需先于 ul 判断） */
    stripListPrefix: function (line) {
      return line
        .replace(PREFIX_RE.task, '')
        .replace(PREFIX_RE.ol, '')
        .replace(PREFIX_RE.ul, '');
    },

    /** 多行前缀开关：全部已有 → 移除；否则逐行添加（有序列表自动编号） */
    toggleLinePrefix: function (value, start, end, kind) {
      var r = Engine.lineRange(value, start, end);
      var lines = value.slice(r.s, r.e).split('\n');
      var nonEmpty = lines.filter(function (l) { return l.trim() !== ''; });
      var all = nonEmpty.length > 0 && nonEmpty.every(function (l) { return Engine.hasPrefix(l, kind); });
      var n = 0;
      var out = lines.map(function (l) {
        if (l.trim() === '') return l;
        var body = Engine.stripPrefix(l, kind);
        if (all) return body;
        n += 1;
        if (kind === 'quote') return '> ' + body;
        // 列表类：剥掉其它列表前缀（互斥），行首引用标记保留（列表嵌在引用内）
        var qm = PREFIX_RE.quote.exec(l);
        var q = qm ? qm[0] : '';
        var clean = Engine.stripListPrefix(q ? l.slice(q.length) : l);
        if (kind === 'ul') return q + '- ' + clean;
        if (kind === 'ol') return q + n + '. ' + clean;
        if (kind === 'task') return q + '- [ ] ' + clean;
        return body;
      });
      var text = out.join('\n');
      return { from: r.s, to: r.e, text: text, selStart: r.s, selEnd: r.s + text.length };
    },

    /** 标题级别：先剥离已有 # 前缀再写目标级别；同级再点还原为正文（level=0） */
    setHeading: function (value, start, end, level) {
      var r = Engine.lineRange(value, start, end);
      var lines = value.slice(r.s, r.e).split('\n');
      var nonEmpty = lines.filter(function (l) { return l.trim() !== ''; });
      var allAtLevel = nonEmpty.length > 0 && nonEmpty.every(function (l) {
        return Engine.headingLevel(l) === level;
      });
      var out = lines.map(function (l) {
        if (l.trim() === '') return l;
        var body = l.replace(/^\s*#{1,6}\s+/, '');
        if (allAtLevel) return body;
        return (level > 0 ? new Array(level + 1).join('#') + ' ' : '') + body;
      });
      var text = out.join('\n');
      return { from: r.s, to: r.e, text: text, selStart: r.s, selEnd: r.s + text.length };
    },

    /** 块级插入：自动保证前后空行（Markdown 块语法要求），并按偏移放置光标 */
    insertBlock: function (value, start, end, block, caretOffset, caretLen) {
      var before = value.slice(0, start);
      var after = value.slice(end);
      var lead = '';
      if (before.length > 0) {
        if (/\n\n$/.test(before)) lead = '';
        else if (/\n$/.test(before)) lead = '\n';
        else lead = '\n\n';
      }
      var trail;
      if (after.length > 0) {
        if (/^\n\n/.test(after)) trail = '';
        else if (/^\n/.test(after)) trail = '\n';
        else trail = '\n\n';
      } else {
        trail = '\n';
      }
      var text = lead + block + trail;
      var caret = start + lead.length + (caretOffset || 0);
      return {
        from: start, to: end, text: text,
        selStart: caret, selEnd: caret + (caretLen || 0)
      };
    },

    /** 缩进 / 反缩进（每级 2 空格） */
    indent: function (value, start, end, dir) {
      var r = Engine.lineRange(value, start, end);
      var lines = value.slice(r.s, r.e).split('\n');
      var out = lines.map(function (l) {
        if (dir > 0) return l.trim() === '' ? l : '  ' + l;
        return l.replace(/^ {1,2}/, '');
      });
      var text = out.join('\n');
      return { from: r.s, to: r.e, text: text, selStart: r.s, selEnd: r.s + text.length };
    },

    /** 整行上移 / 下移（多行选区整块移动） */
    moveLine: function (value, start, end, dir) {
      var r = Engine.lineRange(value, start, end);
      var block = value.slice(r.s, r.e);
      if (dir < 0) {
        if (r.s === 0) return null;
        var prevStart = value.lastIndexOf('\n', r.s - 2) + 1;
        var prev = value.slice(prevStart, r.s - 1);
        var text = block + '\n' + prev;
        return { from: prevStart, to: r.e, text: text, selStart: prevStart, selEnd: prevStart + text.length };
      }
      if (r.e >= value.length) return null;
      var nextEnd = value.indexOf('\n', r.e + 1);
      if (nextEnd === -1) nextEnd = value.length;
      var next = value.slice(r.e + 1, nextEnd);
      var text2 = next + '\n' + block;
      return { from: r.s, to: nextEnd, text: text2, selStart: r.s, selEnd: r.s + text2.length };
    },

    /** 复制当前行 */
    duplicateLine: function (value, start, end) {
      var r = Engine.lineRange(value, start, end);
      var block = value.slice(r.s, r.e);
      var ins = '\n' + block;
      return { from: r.e, to: r.e, text: ins, selStart: r.e + ins.length, selEnd: r.e + ins.length };
    },

    /** 生成 GFM 表格骨架 */
    buildTable: function (rows, cols) {
      var head = [];
      var sep = [];
      var i;
      for (i = 1; i <= cols; i++) head.push('列' + i);
      for (i = 0; i < cols; i++) sep.push('---');
      var lines = ['| ' + head.join(' | ') + ' |', '| ' + sep.join(' | ') + ' |'];
      for (i = 1; i < rows; i++) {
        var cells = [];
        for (var j = 0; j < cols; j++) cells.push(' ');
        lines.push('| ' + cells.join(' | ') + ' |');
      }
      return lines.join('\n');
    },

    /** 生成围栏代码块；返回 { text, caretOffset, caretLen } */
    buildCodeBlock: function (lang) {
      var fence = '```';
      var body = '代码';
      var text = fence + (lang || '') + '\n' + body + '\n' + fence;
      return { text: text, caretOffset: text.indexOf(body), caretLen: body.length };
    },

    /** 判断光标是否位于某个未闭合的 mermaid 围栏内 */
    inMermaidBlock: function (value, pos) {
      var open = value.lastIndexOf('```', pos);
      if (open === -1) return false;
      var close = value.indexOf('```', open + 3);
      if (close !== -1 && close < pos) return false;
      var nl = value.indexOf('\n', open + 3);
      var lang = value.slice(open + 3, nl === -1 ? value.length : nl).trim().toLowerCase();
      return lang === 'mermaid' || lang === 'mmd';
    }
  };

  // ========================================================================
  // 二、Mermaid 模板库（8 种图表，骨架级样例）
  // ========================================================================
  var MERMAID_TEMPLATES = [
    {
      id: 'flow', name: '流程图',
      sample: [
        'flowchart TD',
        '    A[开始] --> B{条件判断}',
        '    B -->|是| C[处理步骤]',
        '    B -->|否| D[结束]',
        '    C --> D'
      ].join('\n'),
      focus: '开始'
    },
    {
      id: 'seq', name: '时序图',
      sample: [
        'sequenceDiagram',
        '    participant 用户',
        '    participant 系统',
        '    participant 数据库',
        '    用户->>系统: 提交请求',
        '    系统->>数据库: 查询数据',
        '    数据库-->>系统: 返回结果',
        '    系统-->>用户: 展示结果'
      ].join('\n'),
      focus: '提交请求'
    },
    {
      id: 'gantt', name: '甘特图',
      sample: [
        'gantt',
        '    title 项目计划',
        '    dateFormat YYYY-MM-DD',
        '    section 第一阶段',
        '    需求调研 :a1, 2026-01-01, 10d',
        '    方案设计 :a2, after a1, 8d',
        '    section 第二阶段',
        '    开发实施 :b1, after a2, 20d',
        '    验收上线 :milestone, after b1, 0d'
      ].join('\n'),
      focus: '项目计划'
    },
    {
      id: 'class', name: '类图',
      sample: [
        'classDiagram',
        '    class 基类 {',
        '        +String 名称',
        '        +执行()',
        '    }',
        '    class 子类 {',
        '        +String 属性',
        '    }',
        '    基类 <|-- 子类'
      ].join('\n'),
      focus: '基类'
    },
    {
      id: 'state', name: '状态图',
      sample: [
        'stateDiagram-v2',
        '    [*] --> 待处理',
        '    待处理 --> 处理中: 受理',
        '    处理中 --> 已完成: 完成',
        '    处理中 --> 已取消: 中止',
        '    已完成 --> [*]'
      ].join('\n'),
      focus: '待处理'
    },
    {
      id: 'pie', name: '饼图',
      sample: [
        'pie title 占比示例',
        '    "类别一" : 45',
        '    "类别二" : 30',
        '    "类别三" : 25'
      ].join('\n'),
      focus: '占比示例'
    },
    {
      id: 'mind', name: '思维导图',
      sample: [
        'mindmap',
        '  root((中心主题))',
        '    分支一',
        '      子项',
        '    分支二',
        '    分支三'
      ].join('\n'),
      focus: '中心主题'
    },
    {
      id: 'er', name: 'ER 图',
      sample: [
        'erDiagram',
        '    部门 ||--o{ 员工 : 包含',
        '    员工 {',
        '        string 姓名',
        '        string 工号',
        '    }'
      ].join('\n'),
      focus: '部门'
    }
  ];

  // ========================================================================
  // 三、图标（内联 SVG，随主题着色）
  // ========================================================================
  var I = 'fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"';
  var ICONS = {
    bold: '<svg viewBox="0 0 16 16" width="16" height="16"><text x="8" y="12" text-anchor="middle" font-size="11.5" font-weight="700" fill="currentColor">B</text></svg>',
    italic: '<svg viewBox="0 0 16 16" width="16" height="16"><text x="8" y="12" text-anchor="middle" font-size="11.5" font-weight="700" font-style="italic" fill="currentColor">I</text></svg>',
    strike: '<svg viewBox="0 0 16 16" width="16" height="16"><text x="8" y="12" text-anchor="middle" font-size="11.5" font-weight="600" text-decoration="line-through" fill="currentColor">S</text></svg>',
    code: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M5.6 5L2.6 8l3 3M10.4 5l3 3-3 3"/></svg>',
    heading: '<svg viewBox="0 0 16 16" width="16" height="16"><text x="7" y="12" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">H</text></svg>',
    quote: '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M5.2 4.2C3.2 5.2 2.2 6.7 2.2 8.7c0 1.4.9 2.4 2.2 2.4 1 0 1.8-.7 1.8-1.7 0-1-.7-1.6-1.6-1.6-.2 0-.3 0-.4.1.2-1 .9-1.7 1.8-2.3l-.8-1.4zm6 0c-2 1-3 2.5-3 4.5 0 1.4.9 2.4 2.2 2.4 1 0 1.8-.7 1.8-1.7 0-1-.7-1.6-1.6-1.6-.2 0-.3 0-.4.1.2-1 .9-1.7 1.8-2.3l-.8-1.4z"/></svg>',
    ul: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><circle cx="3" cy="4.6" r="1" fill="currentColor" stroke="none"/><circle cx="3" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="3" cy="11.4" r="1" fill="currentColor" stroke="none"/><path d="M6.2 4.6h7.6M6.2 8h7.6M6.2 11.4h7.6"/></svg>',
    ol: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M6.6 4.6h7.2M6.6 8h7.2M6.6 11.4h7.2"/><text x="2.2" y="6.2" font-size="5" fill="currentColor" stroke="none">1</text><text x="2.2" y="9.6" font-size="5" fill="currentColor" stroke="none">2</text><text x="2.2" y="13" font-size="5" fill="currentColor" stroke="none">3</text></svg>',
    task: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><rect x="1.6" y="2.6" width="5.2" height="5.2" rx="1.1"/><path d="M2.9 5.2l1.1 1.1 2-2.1"/><path d="M9.6 5.2h4.8M9.6 11.4h4.8M1.6 11.4h4.2"/></svg>',
    codeblock: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><rect x="1.5" y="3" width="13" height="10" rx="1.6"/><path d="M5.2 6.6L3.8 8l1.4 1.4M10.8 6.6L12.2 8l-1.4 1.4"/></svg>',
    hr: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M2 8h12"/></svg>',
    table: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M1.5 6h13M6 6v7.5M10.4 6v7.5"/></svg>',
    link: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M6.4 9.6l3.2-3.2"/><path d="M7.7 4.6l1.2-1.2a2.55 2.55 0 013.6 3.6l-1.2 1.2"/><path d="M8.3 11.4l-1.2 1.2a2.55 2.55 0 01-3.6-3.6l1.2-1.2"/></svg>',
    image: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><rect x="1.5" y="2.5" width="13" height="11" rx="1.6"/><circle cx="5.2" cy="6" r="1"/><path d="M2 12l3.6-3.6 2.3 2.3 2-2L14 12"/></svg>',
    mermaid: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1.6" y="1.6" width="5" height="3.4" rx=".8"/><rect x="9.4" y="1.6" width="5" height="3.4" rx=".8"/><rect x="5.5" y="11" width="5" height="3.4" rx=".8"/><path d="M4.1 5v1.7h7.8V5M8 6.7v4.3"/></svg>',
    undo: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M6 4L3 7l3 3"/><path d="M3 7h6.5a3.5 3.5 0 010 7H8"/></svg>',
    redo: '<svg viewBox="0 0 16 16" width="16" height="16" ' + I + '><path d="M10 4l3 3-3 3"/><path d="M13 7H6.5a3.5 3.5 0 000 7H8"/></svg>',
    more: '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><circle cx="3.4" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.6" cy="8" r="1.2"/></svg>'
  };

  var CODE_LANGS = [
    { id: '', name: '纯文本' },
    { id: 'js', name: 'JavaScript' },
    { id: 'ts', name: 'TypeScript' },
    { id: 'python', name: 'Python' },
    { id: 'java', name: 'Java' },
    { id: 'sql', name: 'SQL' },
    { id: 'json', name: 'JSON' },
    { id: 'xml', name: 'HTML / XML' },
    { id: 'css', name: 'CSS' },
    { id: 'bash', name: 'Bash' },
    { id: 'powershell', name: 'PowerShell' },
    { id: 'c', name: 'C / C++' },
    { id: 'go', name: 'Go' },
    { id: 'rust', name: 'Rust' }
  ];

  // ========================================================================
  // 四、DOM 层：工具条
  // ========================================================================
  var editor = null;
  var hooks = {};
  var root = null;
  var userVisible = true;   // 用户开关（持久化）
  var viewHidden = false;   // 视图条件（txt 文档 / 仅预览模式）
  var openMenuEl = null;
  var menuAnchor = null;

  function $(id) { return document.getElementById(id); }

  function persistVisible() {
    try { localStorage.setItem('md-format-toolbar', userVisible ? '1' : '0'); } catch (e) {}
  }

  function syncVisible() {
    if (!root) return;
    root.classList.toggle('hidden', !userVisible || viewHidden);
  }

  function getSel() {
    return { start: editor.selectionStart, end: editor.selectionEnd };
  }

  /**
   * 把引擎结果写回编辑器。
   * 走 execCommand('insertText')：与手动打字共用同一条原生撤销栈，Ctrl+Z 可逐次回退；
   * 直接赋值 textarea.value 会清空撤销历史（Chromium 行为），失败时才回退 setRangeText。
   */
  function applyResult(res) {
    if (!res) return;
    editor.focus();
    editor.setSelectionRange(res.from, res.to);
    var ok = false;
    try { ok = document.execCommand('insertText', false, res.text); } catch (e) { ok = false; }
    if (!ok) editor.setRangeText(res.text, res.from, res.to, 'end');
    editor.setSelectionRange(res.selStart, res.selEnd);
    if (hooks.onChange) hooks.onChange();
  }

  function run(fn) {
    var r = getSel();
    applyResult(fn(editor.value, r.start, r.end));
  }

  // ---- 具体命令 ----
  function cmdBold() { run(function (v, s, e) { return Engine.wrapInline(v, s, e, '**', '**', '加粗文本'); }); }
  function cmdItalic() { run(function (v, s, e) { return Engine.wrapInline(v, s, e, '*', '*', '斜体文字'); }); }
  function cmdStrike() { run(function (v, s, e) { return Engine.wrapInline(v, s, e, '~~', '~~', '删除文字'); }); }
  function cmdInlineCode() { run(function (v, s, e) { return Engine.wrapInline(v, s, e, '`', '`', '行内代码'); }); }
  function cmdQuote() { run(function (v, s, e) { return Engine.toggleLinePrefix(v, s, e, 'quote'); }); }
  function cmdUl() { run(function (v, s, e) { return Engine.toggleLinePrefix(v, s, e, 'ul'); }); }
  function cmdOl() { run(function (v, s, e) { return Engine.toggleLinePrefix(v, s, e, 'ol'); }); }
  function cmdTask() { run(function (v, s, e) { return Engine.toggleLinePrefix(v, s, e, 'task'); }); }
  function cmdHeading(level) { run(function (v, s, e) { return Engine.setHeading(v, s, e, level); }); }
  function cmdHr() {
    run(function (v, s, e) {
      return Engine.insertBlock(v, s, e, '---', 3, 0);
    });
  }

  function cmdLink() {
    var r = getSel();
    var text = editor.value.slice(r.start, r.end);
    if (text) {
      var ins = '[' + text + ']()';
      applyResult({ from: r.start, to: r.end, text: ins, selStart: r.start + text.length + 3, selEnd: r.start + text.length + 3 });
      return;
    }
    var ins2 = '[链接文字](url)';
    applyResult({ from: r.start, to: r.start, text: ins2, selStart: r.start + 1, selEnd: r.start + 5 });
  }

  function cmdCodeBlock(lang) {
    var r = getSel();
    var b = Engine.buildCodeBlock(lang);
    applyResult(Engine.insertBlock(editor.value, r.start, r.end, b.text, b.caretOffset, b.caretLen));
  }

  function cmdTable(rows, cols) {
    var r = getSel();
    var text = Engine.buildTable(rows, cols);
    applyResult(Engine.insertBlock(editor.value, r.start, r.end, text, 2, 2));
  }

  function cmdMermaid(id) {
    var tpl = null;
    for (var i = 0; i < MERMAID_TEMPLATES.length; i++) {
      if (MERMAID_TEMPLATES[i].id === id) { tpl = MERMAID_TEMPLATES[i]; break; }
    }
    if (!tpl) return;
    var pos = editor.selectionStart;
    if (Engine.inMermaidBlock(editor.value, pos)) {
      alert('当前光标已在图表代码块内，请先移出再插入新的图表');
      return;
    }
    var fence = '```';
    var block = fence + 'mermaid\n' + tpl.sample + '\n' + fence;
    var r = getSel();
    var offset = block.indexOf(tpl.focus);
    applyResult(Engine.insertBlock(editor.value, r.start, r.end, block,
      offset < 0 ? block.length : offset,
      offset < 0 ? 0 : tpl.focus.length));
  }

  function cmdIndent(dir) { run(function (v, s, e) { return Engine.indent(v, s, e, dir); }); }
  function cmdMove(dir) { run(function (v, s, e) { return Engine.moveLine(v, s, e, dir); }); }
  function cmdDuplicate() { run(function (v, s, e) { return Engine.duplicateLine(v, s, e); }); }
  function cmdUndo() { editor.focus(); document.execCommand('undo'); if (hooks.onChange) hooks.onChange(); }
  function cmdRedo() { editor.focus(); document.execCommand('redo'); if (hooks.onChange) hooks.onChange(); }

  async function cmdImage() {
    if (!window.mdAPI || !window.mdAPI.pickCopyImage) {
      alert('当前环境不支持插入本地图片，可截图后用 Ctrl+V 粘贴');
      return;
    }
    var docPath = hooks.ensureDocPath ? await hooks.ensureDocPath() : null;
    if (!docPath) return;
    var rel = null;
    try {
      rel = await window.mdAPI.pickCopyImage(docPath);
    } catch (err) {
      alert('插入图片失败：' + (err && err.message ? err.message : err));
      return;
    }
    if (!rel) return;
    var r = getSel();
    var alt = editor.value.slice(r.start, r.end).replace(/[\[\]]/g, '');
    var ins = '![' + alt + '](' + rel + ')';
    applyResult({ from: r.start, to: r.end, text: ins, selStart: r.start + ins.length, selEnd: r.start + ins.length });
    if (hooks.onAfterImage) {
      try { await hooks.onAfterImage(); } catch (e) { /* 保持脏标记，用户可手动保存 */ }
    }
  }

  // ---- 工具条构建 ----
  function button(id, icon, title, handler) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'ftb-btn';
    b.dataset.id = id;
    b.title = title;
    b.innerHTML = ICONS[icon];
    b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // 不抢编辑器焦点
    b.addEventListener('click', function (e) {
      e.preventDefault();
      closeMenu();
      handler(b);
    });
    return b;
  }

  function sep() {
    var s = document.createElement('span');
    s.className = 'ftb-sep';
    return s;
  }

  function build() {
    root = $('format-toolbar');
    if (!root) return;
    root.innerHTML = '';
    root.classList.add('ftb');

    root.appendChild(button('bold', 'bold', '加粗 (Ctrl+B)', cmdBold));
    root.appendChild(button('italic', 'italic', '斜体 (Ctrl+I)', cmdItalic));
    root.appendChild(button('strike', 'strike', '删除线 (Ctrl+Shift+X)', cmdStrike));
    root.appendChild(button('code', 'code', '行内代码 (Ctrl+`)', cmdInlineCode));
    root.appendChild(sep());

    var h = document.createElement('button');
    h.type = 'button';
    h.className = 'ftb-btn ftb-has-menu';
    h.dataset.id = 'heading';
    h.title = '标题级别 (Ctrl+1 ~ Ctrl+6)';
    h.innerHTML = ICONS.heading + '<span class="ftb-caret"></span>';
    h.addEventListener('mousedown', function (e) { e.preventDefault(); });
    h.addEventListener('click', function (e) {
      e.preventDefault();
      var items = [{ label: '正文', hint: '', run: function () { cmdHeading(0); } }];
      for (var i = 1; i <= 6; i++) {
        (function (lv) {
          items.push({ label: '标题 ' + lv, hint: 'Ctrl+' + lv, run: function () { cmdHeading(lv); } });
        })(i);
      }
      toggleMenu(h, items);
    });
    root.appendChild(h);
    root.appendChild(sep());

    root.appendChild(button('quote', 'quote', '引用', cmdQuote));
    root.appendChild(button('ul', 'ul', '无序列表', cmdUl));
    root.appendChild(button('ol', 'ol', '有序列表', cmdOl));
    root.appendChild(button('task', 'task', '任务列表', cmdTask));
    root.appendChild(sep());

    var cb = document.createElement('button');
    cb.type = 'button';
    cb.className = 'ftb-btn ftb-has-menu';
    cb.dataset.id = 'codeblock';
    cb.title = '代码块 (Ctrl+Shift+K)';
    cb.innerHTML = ICONS.codeblock + '<span class="ftb-caret"></span>';
    cb.addEventListener('mousedown', function (e) { e.preventDefault(); });
    cb.addEventListener('click', function (e) {
      e.preventDefault();
      var items = CODE_LANGS.map(function (l) {
        return { label: l.name, hint: l.id || '', run: function () { cmdCodeBlock(l.id); } };
      });
      toggleMenu(cb, items);
    });
    root.appendChild(cb);

    root.appendChild(button('hr', 'hr', '分割线', cmdHr));

    var tb = document.createElement('button');
    tb.type = 'button';
    tb.className = 'ftb-btn ftb-has-menu';
    tb.dataset.id = 'table';
    tb.title = '插入表格';
    tb.innerHTML = ICONS.table + '<span class="ftb-caret"></span>';
    tb.addEventListener('mousedown', function (e) { e.preventDefault(); });
    tb.addEventListener('click', function (e) {
      e.preventDefault();
      toggleTablePicker(tb);
    });
    root.appendChild(tb);
    root.appendChild(sep());

    root.appendChild(button('link', 'link', '插入链接 (Ctrl+K)', cmdLink));
    root.appendChild(button('image', 'image', '插入本地图片', function () { cmdImage(); }));

    var mm = document.createElement('button');
    mm.type = 'button';
    mm.className = 'ftb-btn ftb-has-menu';
    mm.dataset.id = 'mermaid';
    mm.title = '插入图表（Mermaid）';
    mm.innerHTML = ICONS.mermaid + '<span class="ftb-caret"></span>';
    mm.addEventListener('mousedown', function (e) { e.preventDefault(); });
    mm.addEventListener('click', function (e) {
      e.preventDefault();
      var items = MERMAID_TEMPLATES.map(function (t) {
        return { label: t.name, hint: '', run: function () { cmdMermaid(t.id); } };
      });
      toggleMenu(mm, items);
    });
    root.appendChild(mm);
    root.appendChild(sep());

    root.appendChild(button('undo', 'undo', '撤销 (Ctrl+Z)', cmdUndo));
    root.appendChild(button('redo', 'redo', '重做 (Ctrl+Y)', cmdRedo));

    var spacer = document.createElement('span');
    spacer.className = 'ftb-spacer';
    root.appendChild(spacer);

    var more = document.createElement('button');
    more.type = 'button';
    more.className = 'ftb-btn ftb-has-menu';
    more.dataset.id = 'more';
    more.title = '更多';
    more.innerHTML = ICONS.more;
    more.addEventListener('mousedown', function (e) { e.preventDefault(); });
    more.addEventListener('click', function (e) {
      e.preventDefault();
      toggleMenu(more, [
        { label: '缩进（Tab）', hint: '', run: function () { cmdIndent(1); } },
        { label: '取消缩进（Shift+Tab）', hint: '', run: function () { cmdIndent(-1); } },
        { label: '当前行上移（Alt+↑）', hint: '', run: function () { cmdMove(-1); } },
        { label: '当前行下移（Alt+↓）', hint: '', run: function () { cmdMove(1); } },
        { label: '复制当前行（Ctrl+Shift+D）', hint: '', run: cmdDuplicate },
        { label: '隐藏格式工具条', hint: '视图菜单可恢复', run: function () { setUserVisible(false); } }
      ]);
    });
    root.appendChild(more);

    try { userVisible = localStorage.getItem('md-format-toolbar') !== '0'; } catch (e) {}
    syncVisible();
  }

  function setUserVisible(v) {
    userVisible = !!v;
    persistVisible();
    syncVisible();
  }

  // ---- 菜单 ----
  function closeMenu() {
    if (openMenuEl && openMenuEl.parentNode) openMenuEl.parentNode.removeChild(openMenuEl);
    openMenuEl = null;
    menuAnchor = null;
  }

  function positionPanel(el, anchor) {
    document.body.appendChild(el);
    var r = anchor.getBoundingClientRect();
    var w = el.offsetWidth;
    var h = el.offsetHeight;
    var left = Math.min(r.left, window.innerWidth - w - 8);
    var top = r.bottom + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = top + 'px';
  }

  function toggleMenu(anchor, items) {
    var same = menuAnchor === anchor && openMenuEl;
    closeMenu();
    if (same) return;
    var el = document.createElement('div');
    el.className = 'ftb-menu';
    items.forEach(function (it) {
      var row = document.createElement('div');
      row.className = 'ftb-menu-item';
      var name = document.createElement('span');
      name.textContent = it.label;
      row.appendChild(name);
      if (it.hint) {
        var hint = document.createElement('span');
        hint.className = 'ftb-hint';
        hint.textContent = it.hint;
        row.appendChild(hint);
      }
      row.addEventListener('mousedown', function (e) { e.preventDefault(); });
      row.addEventListener('click', function () {
        closeMenu();
        it.run();
      });
      el.appendChild(row);
    });
    positionPanel(el, anchor);
    openMenuEl = el;
    menuAnchor = anchor;
  }

  function toggleTablePicker(anchor) {
    var same = menuAnchor === anchor && openMenuEl;
    closeMenu();
    if (same) return;
    var MAX_R = 5, MAX_C = 6;
    var el = document.createElement('div');
    el.className = 'ftb-table-picker';
    var hint = document.createElement('div');
    hint.className = 'ftb-picker-hint';
    hint.textContent = '选择表格大小';
    el.appendChild(hint);

    var grid = document.createElement('div');
    grid.className = 'ftb-picker-grid';
    var cells = [];
    var cur = { r: 1, c: 1 };
    function paint() {
      cells.forEach(function (cell) {
        var on = cell.dataset.r <= cur.r && cell.dataset.c <= cur.c;
        cell.classList.toggle('on', on);
      });
      hint.textContent = cur.r + ' 行 × ' + cur.c + ' 列';
    }
    for (var r = 1; r <= MAX_R; r++) {
      for (var c = 1; c <= MAX_C; c++) {
        var cell = document.createElement('span');
        cell.className = 'ftb-picker-cell';
        cell.dataset.r = r;
        cell.dataset.c = c;
        cell.addEventListener('mouseenter', function () {
          cur = { r: Number(this.dataset.r), c: Number(this.dataset.c) };
          paint();
        });
        cell.addEventListener('mousedown', function (e) { e.preventDefault(); });
        cell.addEventListener('click', function () {
          var rr = Number(this.dataset.r), cc = Number(this.dataset.c);
          closeMenu();
          cmdTable(rr, cc);
        });
        cells.push(cell);
        grid.appendChild(cell);
      }
    }
    el.appendChild(grid);
    positionPanel(el, anchor);
    openMenuEl = el;
    menuAnchor = anchor;
    paint();
  }

  // 全局菜单关闭监听：Node 单测环境无 document，跳过
  if (typeof document !== 'undefined') {
    document.addEventListener('mousedown', function (e) {
      if (!openMenuEl) return;
      if (openMenuEl.contains(e.target)) return;
      if (menuAnchor && menuAnchor.contains(e.target)) return;
      closeMenu();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeMenu();
    }, true);
  }

  // ---- 快捷键（仅在编辑器内生效） ----
  function bindKeys() {
    editor.addEventListener('keydown', function (e) {
      if (e.isComposing) return; // 输入法组合期间不拦截
      var mod = e.ctrlKey || e.metaKey;
      if (e.altKey && !mod) {
        if (e.key === 'ArrowUp') { e.preventDefault(); cmdMove(-1); return; }
        if (e.key === 'ArrowDown') { e.preventDefault(); cmdMove(1); return; }
      }
      if (!mod) {
        if (e.key === 'Tab') { e.preventDefault(); cmdIndent(e.shiftKey ? -1 : 1); }
        return;
      }
      var k = e.key.toLowerCase();
      if (e.shiftKey) {
        if (k === 'x') { e.preventDefault(); cmdStrike(); return; }
        if (k === 'k') { e.preventDefault(); var a = root.querySelector('[data-id="codeblock"]'); if (a) toggleMenu(a, CODE_LANGS.map(function (l) { return { label: l.name, hint: l.id || '', run: function () { cmdCodeBlock(l.id); } }; })); return; }
        if (k === 'd') { e.preventDefault(); cmdDuplicate(); return; }
        return;
      }
      if (k === 'b') { e.preventDefault(); cmdBold(); }
      else if (k === 'i') { e.preventDefault(); cmdItalic(); }
      else if (k === 'k') { e.preventDefault(); cmdLink(); }
      else if (e.key === '`') { e.preventDefault(); cmdInlineCode(); }
      else if (/^[1-6]$/.test(e.key)) { e.preventDefault(); cmdHeading(Number(e.key)); }
    });
  }

  // ---- 按钮状态同步：只解析当前行，开销与文档长度无关 ----
  function refreshActive() {
    if (!root || !editor || root.classList.contains('hidden')) return;
    var v = editor.value;
    var pos = editor.selectionStart;
    var s = v.lastIndexOf('\n', pos - 1) + 1;
    var e = v.indexOf('\n', pos);
    if (e === -1) e = v.length;
    var line = v.slice(s, e);
    var before = line.slice(0, pos - s);

    setActive('quote', /^\s{0,3}> /.test(line));
    setActive('ul', /^\s*[-*+]\s+(?!\[[ xX]\])/.test(line));
    setActive('ol', /^\s*\d+[.)]\s+/.test(line));
    setActive('task', /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line));
    setActive('heading', Engine.headingLevel(line) > 0);
    setActive('bold', (before.split('**').length - 1) % 2 === 1);
    setActive('italic', (before.split('*').length - 1) % 2 === 1 && (before.split('**').length - 1) % 2 === 0);
    setActive('code', (before.split('`').length - 1) % 2 === 1);
  }

  function setActive(id, on) {
    var b = root.querySelector('[data-id="' + id + '"]');
    if (b) b.classList.toggle('active', !!on);
  }

  // ========================================================================
  // 五、对外接口
  // ========================================================================
  var api = {
    Engine: Engine,
    MermaidTemplates: MERMAID_TEMPLATES,
    init: function (opts) {
      if (!opts || !opts.editor) return;
      editor = opts.editor;
      hooks = opts;
      build();
      bindKeys();
    },
    applyView: function (v) {
      viewHidden = !!(v && v.hidden);
      syncVisible();
    },
    refreshActive: refreshActive,
    isVisible: function () { return userVisible; },
    setVisible: setUserVisible,
    toggleVisible: function () { setUserVisible(!userVisible); },
    closeMenu: closeMenu
  };

  if (typeof window !== 'undefined') window.mdFormat = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
