'use strict';

/**
 * format-toolbar.js 纯函数引擎单测（Node 直跑，无依赖）
 * 运行：node _test_format_toolbar.js
 *
 * 只测 Engine（无 DOM 依赖）。DOM 层（按钮/菜单/快捷键）需在应用内人工验收。
 */

const assert = require('assert');
const { Engine, MermaidTemplates } = require('./renderer/format-toolbar.js');

let pass = 0;
const fails = [];
function t(name, fn) {
  try {
    fn();
    pass += 1;
  } catch (e) {
    fails.push(name + ' → ' + (e && e.message ? e.message : e));
  }
}

/** 把引擎结果应用到原文，模拟编辑器写回后的文本 */
function apply(value, res) {
  return value.slice(0, res.from) + res.text + value.slice(res.to);
}

// ---------- lineRange ----------
t('lineRange 中间行', () => {
  const r = Engine.lineRange('abc\ndef\nghi', 5, 5);
  assert.deepStrictEqual(r, { s: 4, e: 7 });
});
t('lineRange 末行无换行', () => {
  const r = Engine.lineRange('abc\ndef', 5, 5);
  assert.deepStrictEqual(r, { s: 4, e: 7 });
});
t('lineRange 跨行选区覆盖整段', () => {
  const v = 'l1\nl2\nl3';
  const r = Engine.lineRange(v, 1, 5);
  assert.strictEqual(v.slice(r.s, r.e), 'l1\nl2');
});

// ---------- wrapInline ----------
t('wrapInline 无选区 → 插入占位并选中', () => {
  const v = 'abc';
  const r = Engine.wrapInline(v, 1, 1, '**', '**', '加粗文本');
  assert.strictEqual(apply(v, r), 'a**加粗文本**bc');
  assert.strictEqual(r.selStart, 3);
  assert.strictEqual(r.selEnd, 7);
});
t('wrapInline 有选区 → 包裹并保留选中原文', () => {
  const v = 'abcdef';
  const r = Engine.wrapInline(v, 1, 4, '**', '**', 'x');
  assert.strictEqual(apply(v, r), 'a**bcd**ef');
  assert.strictEqual(r.selStart, 3);
  assert.strictEqual(r.selEnd, 6);
});
t('wrapInline 已包裹 → 剥离标记（幂等）', () => {
  const v = '**abc**';
  const r = Engine.wrapInline(v, 0, 7, '**', '**', 'x');
  assert.strictEqual(apply(v, r), 'abc');
  assert.strictEqual(r.selStart, 0);
  assert.strictEqual(r.selEnd, 3);
});
t('wrapInline 斜体不误伤加粗标记', () => {
  const v = 'abcdef';
  const r = Engine.wrapInline(v, 1, 3, '*', '*', 'x');
  assert.strictEqual(apply(v, r), 'a*bc*def');
});

// ---------- toggleLinePrefix ----------
t('quote 添加', () => {
  const v = 'a\nb';
  const r = Engine.toggleLinePrefix(v, 0, 3, 'quote');
  assert.strictEqual(apply(v, r), '> a\n> b');
});
t('quote 再点移除', () => {
  const v = '> a\n> b';
  const r = Engine.toggleLinePrefix(v, 0, v.length, 'quote');
  assert.strictEqual(apply(v, r), 'a\nb');
});
t('ul 添加/移除', () => {
  const v = 'a\nb';
  const r1 = Engine.toggleLinePrefix(v, 0, 3, 'ul');
  assert.strictEqual(apply(v, r1), '- a\n- b');
  const v2 = apply(v, r1);
  const r2 = Engine.toggleLinePrefix(v2, 0, v2.length, 'ul');
  assert.strictEqual(apply(v2, r2), 'a\nb');
});
t('ol 自动编号', () => {
  const v = 'a\nb\nc';
  const r = Engine.toggleLinePrefix(v, 0, 5, 'ol');
  assert.strictEqual(apply(v, r), '1. a\n2. b\n3. c');
});
t('ol 覆盖已有 ul 前缀', () => {
  const v = '- a\n- b';
  const r = Engine.toggleLinePrefix(v, 0, v.length, 'ol');
  assert.strictEqual(apply(v, r), '1. a\n2. b');
});
t('ul 覆盖已有 ol 前缀', () => {
  const v = '1. a\n2. b';
  const r = Engine.toggleLinePrefix(v, 0, v.length, 'ul');
  assert.strictEqual(apply(v, r), '- a\n- b');
});
t('列表嵌在引用内时不破坏引用标记', () => {
  const v = '> - a';
  const r = Engine.toggleLinePrefix(v, 0, v.length, 'ol');
  assert.strictEqual(apply(v, r), '> 1. a');
});
t('task 添加/移除', () => {
  const v = 'a';
  const r1 = Engine.toggleLinePrefix(v, 0, 1, 'task');
  assert.strictEqual(apply(v, r1), '- [ ] a');
  const v2 = apply(v, r1);
  const r2 = Engine.toggleLinePrefix(v2, 0, v2.length, 'task');
  assert.strictEqual(apply(v2, r2), 'a');
});
t('一行已有前缀、一行没有 → 全部补齐（不是移除）', () => {
  const v = '> a\nb';
  const r = Engine.toggleLinePrefix(v, 0, v.length, 'quote');
  assert.strictEqual(apply(v, r), '> a\n> b');
});

// ---------- setHeading ----------
t('setHeading 正文 → 二级标题', () => {
  const v = 'title';
  const r = Engine.setHeading(v, 0, 5, 2);
  assert.strictEqual(apply(v, r), '## title');
});
t('setHeading 同级再点还原正文', () => {
  const v = '## title';
  const r = Engine.setHeading(v, 0, v.length, 2);
  assert.strictEqual(apply(v, r), 'title');
});
t('setHeading 换级只保留目标级别', () => {
  const v = '## title';
  const r = Engine.setHeading(v, 0, v.length, 3);
  assert.strictEqual(apply(v, r), '### title');
});
t('setHeading 正文(0) 剥离任意标题', () => {
  const v = '###### deep';
  const r = Engine.setHeading(v, 0, v.length, 0);
  assert.strictEqual(apply(v, r), 'deep');
});
t('headingLevel 识别', () => {
  assert.strictEqual(Engine.headingLevel('### x'), 3);
  assert.strictEqual(Engine.headingLevel('#x'), 0);
  assert.strictEqual(Engine.headingLevel('正文'), 0);
});

// ---------- insertBlock ----------
t('insertBlock 文末无空行 → 补前后空行', () => {
  const v = '前文';
  const r = Engine.insertBlock(v, 2, 2, '---', 0, 0);
  assert.strictEqual(apply(v, r), '前文\n\n---\n');
});
t('insertBlock 已有空行 → 不重复补', () => {
  const v = '前文\n\n后文';
  const r = Engine.insertBlock(v, 4, 4, 'X', 0, 0);
  const out = apply(v, r);
  assert.strictEqual(out, '前文\n\nX\n\n后文');
});
t('insertBlock 光标落在块内偏移处', () => {
  const v = '';
  const r = Engine.insertBlock(v, 0, 0, '```js\n代码\n```', 6, 2);
  assert.strictEqual(r.selStart, 6);
  assert.strictEqual(r.selEnd, 8);
});

// ---------- buildTable ----------
t('buildTable 行列数正确（rows 含表头行，另加分隔行）', () => {
  const s = Engine.buildTable(3, 4);
  const lines = s.split('\n');
  assert.strictEqual(lines.length, 4);
  assert.ok(lines[0].includes('列1') && lines[0].includes('列4'));
  assert.strictEqual(lines[1], '| --- | --- | --- | --- |');
});
t('buildTable 首列只有表头+分隔线', () => {
  const s = Engine.buildTable(1, 2);
  assert.strictEqual(s.split('\n').length, 2);
});

// ---------- buildCodeBlock ----------
t('buildCodeBlock 带语言与光标位置', () => {
  const b = Engine.buildCodeBlock('js');
  assert.strictEqual(b.text, '```js\n代码\n```');
  assert.strictEqual(b.text.slice(b.caretOffset, b.caretOffset + b.caretLen), '代码');
});

// ---------- indent ----------
t('indent 加缩进（每级 2 空格，空行不动）', () => {
  const v = 'a\n\nb';
  const r = Engine.indent(v, 0, 4, 1);
  assert.strictEqual(apply(v, r), '  a\n\n  b');
});
t('indent 反缩进', () => {
  const v = '  a\n    b';
  const r = Engine.indent(v, 0, v.length, -1);
  assert.strictEqual(apply(v, r), 'a\n  b');
});

// ---------- moveLine ----------
t('moveLine 上移', () => {
  const v = 'a\nb\nc';
  const r = Engine.moveLine(v, 2, 2, -1);
  assert.strictEqual(apply(v, r), 'b\na\nc');
});
t('moveLine 下移', () => {
  const v = 'a\nb\nc';
  const r = Engine.moveLine(v, 2, 2, 1);
  assert.strictEqual(apply(v, r), 'a\nc\nb');
});
t('moveLine 首行上移 → null', () => {
  assert.strictEqual(Engine.moveLine('a\nb', 0, 0, -1), null);
});
t('moveLine 末行下移 → null', () => {
  assert.strictEqual(Engine.moveLine('a\nb', 2, 2, 1), null);
});
t('moveLine 多行整块下移一行', () => {
  const v = 'a\nb\nc\nd';
  const r = Engine.moveLine(v, 2, 4, 1);
  assert.strictEqual(apply(v, r), 'a\nd\nb\nc');
});

// ---------- duplicateLine ----------
t('duplicateLine 复制当前行到下一行', () => {
  const v = 'a\nb';
  const r = Engine.duplicateLine(v, 0, 0);
  assert.strictEqual(apply(v, r), 'a\na\nb');
});

// ---------- inMermaidBlock ----------
t('inMermaidBlock 块内为 true', () => {
  const v = '```mermaid\nflowchart TD\n  A-->B\n```';
  assert.strictEqual(Engine.inMermaidBlock(v, 25), true);
});
t('inMermaidBlock 块外为 false', () => {
  const v = '```mermaid\nA-->B\n```\n正文';
  assert.strictEqual(Engine.inMermaidBlock(v, v.length - 1), false);
});
t('inMermaidBlock 普通代码块为 false', () => {
  const v = '```js\nconst a = 1;\n```';
  assert.strictEqual(Engine.inMermaidBlock(v, 20), false);
});

// ---------- Mermaid 模板库 ----------
t('Mermaid 模板 8 种且结构完整', () => {
  assert.strictEqual(MermaidTemplates.length, 8);
  const ids = MermaidTemplates.map((x) => x.id);
  ['flow', 'seq', 'gantt', 'class', 'state', 'pie', 'mind', 'er'].forEach((id) => {
    assert.ok(ids.includes(id), '缺少模板 ' + id);
  });
  MermaidTemplates.forEach((x) => {
    assert.ok(x.sample && x.sample.indexOf('\n') > 0, x.id + ' 样例为空');
    assert.ok(x.focus && x.sample.includes(x.focus), x.id + ' focus 不在样例中');
  });
});
t('Mermaid 流程图模板首行为图类型声明', () => {
  assert.strictEqual(MermaidTemplates[0].sample.split('\n')[0], 'flowchart TD');
});

// ---------- 汇总 ----------
console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  fails.forEach((f) => console.log('  [FAIL] ' + f));
  process.exit(1);
}
