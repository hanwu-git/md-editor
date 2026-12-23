'use strict';
// 端到端验证:md → docx(通用 + 正式格式),检查生成包的 XML 关键特征
// 用法: node _test_export_docx.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const W = path.resolve(__dirname, 'renderer');
const sandbox = { console, setTimeout, clearTimeout, Date, URL, Blob: null, btoa: null, Image: null, TextEncoder, TextDecoder };
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// btoa/Blob 最小实现(docx Packer.toBlob 需要浏览器 API)
sandbox.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
sandbox.Blob = class { constructor(parts) { this._b = Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'binary') : Buffer.from(p))); } arrayBuffer() { return Promise.resolve(this._b.buffer.slice(this._b.byteOffset, this._b.byteOffset + this._b.byteLength)); } };
// readImageBytes mock:返回 1x1 png
sandbox.window.mdAPI = {
  readImageBytes: () => Promise.resolve(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])),
  // 新链路:只返回宽高(不读图片字节);docx 中用占位图片,写盘时由 Rust 替换真实文件
  imageDimensions: () => Promise.resolve({ w: 800, h: 600 })
};
// canvas/Image stub(mermaid→PNG 链路集成测试;真实渲染在浏览器 debug 版验证)
const PNG_1PX = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
sandbox.Image = class {
  set src(v) { this._s = v; this.naturalWidth = 400; this.naturalHeight = 200; setTimeout(() => this.onload && this.onload(), 0); }
  get src() { return this._s; }
};
sandbox.document = {
  createElement(tag) {
    if (tag !== 'canvas') return {};
    return { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb) => cb(sandbox.Blob ? new sandbox.Blob([PNG_1PX]) : null) };
  }
};
// mermaid 渲染桩:返回固定 SVG(带 viewBox)
sandbox.window.mermaid = {
  initialize() {},
  render: async (id, code) => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg" id="' + id + '" viewBox="0 0 400 200"><text>' + code.slice(0, 20) + '</text></svg>' })
};

function load(f) { vm.runInContext(fs.readFileSync(path.join(W, f), 'utf8'), sandbox, { filename: f }); }
load('vendor/marked.umd.js');
load('vendor/docx.iife.js');
load('md-export-docx.js');

const MD = [
  '# 测试文档主标题',
  '',
  '这是正文第一段,**加粗**和*斜体*混排,验证两端对齐与首行缩进。',
  '',
  '## 第一节 概述',
  '',
  '### 1.1 背景',
  '',
  '正文段落二。',
  '',
  '#### 深层四级标题',
  '',
  '四级下的正文。',
  '',
  '# 第二部分(验证正文 H1 样式)',
  '',
  '第二部分正文。',
  '',
  '- 列表项 A',
  '- 列表项 B',
  '',
  '| 表头1 | 表头2 |',
  '| --- | --- |',
  '| 甲 | 乙 |',
  '',
  '> 引用文字',
  '',
  '![示意图](image/pic.png)',
  '',
  '```mermaid',
  'graph TD; A-->B; B-->C;',
  '```',
  '',
  '```js',
  'console.log(1);',
  '```'
].join('\n');

function unzip(buf) {
  // 最小 zip 解析:仅提取各条目(存储/deflate)——用 Node zlib
  const zlib = require('zlib');
  const entries = {};
  let off = 0;
  const sig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  while (true) {
    const i = buf.indexOf(sig, off);
    if (i < 0) break;
    const method = buf.readUInt16LE(i + 8);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString();
    const dataStart = i + 30 + nameLen + extraLen;
    const csize = buf.readUInt32LE(i + 18);
    const data = buf.slice(dataStart, dataStart + csize);
    entries[name] = method === 0 ? data : zlib.inflateRawSync(data);
    off = dataStart + csize;
  }
  return entries;
}

function check(name, xml, tests) {
  const fails = [];
  tests.forEach(([desc, ok]) => { if (!ok) fails.push(desc); });
  console.log((fails.length ? 'FAIL' : 'PASS') + '  ' + name + (fails.length ? '  缺失: ' + fails.join('; ') : ''));
  return fails.length === 0;
}

(async () => {
  // ---------- 通用模式 ----------
  let res = await sandbox.window.__mdExportWord.export(MD, null);
  let b64 = res.docxB64;
  let zip = unzip(Buffer.from(b64, 'base64'));
  let doc = zip['word/document.xml'].toString();
  let stl = zip['word/styles.xml'].toString();
  let foot = '';
  for (const k of Object.keys(zip)) if (/footer/.test(k)) foot += zip[k].toString();
  let sect = doc.match(/<w:sectPr[\s\S]*?<\/w:sectPr>/) || [''];
  let ok1 = check('通用模式', doc, [
    ['A4', /w:w="11906"/.test(sect[0]) && /w:h="16838"/.test(sect[0])],
    ['左右边距3.17cm(1797)', /w:left="1797"/.test(sect[0]) && /w:right="1797"/.test(sect[0])],
    ['上下边距2.54cm(1440)', /w:top="1440"/.test(sect[0]) && /w:bottom="1440"/.test(sect[0])],
    ['页眉1.5cm(850)/页脚1.75cm(992)', /w:header="850"/.test(sect[0]) && /w:footer="992"/.test(sect[0])],
    ['页脚页码域', /PAGE/.test(foot) && /NUMPAGES/.test(foot)],
    ['正文宋体(styles.xml,ascii+hAnsi+eastAsia)', /w:ascii="SimSun"/.test(stl) && /w:hAnsi="SimSun"/.test(stl) && /w:eastAsia="SimSun"/.test(stl)],
    ['小四12pt(styles.xml sz=24)', /w:sz w:val="24"/.test(stl)],
    ['两端对齐(合法枚举 both,禁止 justified)', doc.includes('w:val="both"') && !doc.includes('w:val="justified"')],
    ['首行缩进480', /w:firstLine="480"/.test(doc)],
    ['1.5倍行距(line=360)', /w:line="360"/.test(doc)],
    ['孤行控制关', /<w:widowControl w:val="0"|<w:widowControl w:val="false"/.test(doc)],
    ['标题真实样式Heading', /w:val="Heading1"/.test(doc) && /w:val="Heading2"/.test(doc)],
    ['表格存在', doc.includes('<w:tbl>')],
    ['表头加粗', /<w:b\/>/.test(doc)],
    ['mermaid块渲染为图片(drawing)', doc.includes('<w:drawing>')],
    ['mermaid图片入media(zip内嵌图)', Object.keys(zip).some((k) => /^word\/media\//.test(k))]
  ]);

  // ---------- 正式格式模式 ----------
  res = await sandbox.window.__mdExportWord.export(MD, 'e:/tmp/测试文档.md', true);
  b64 = res.docxB64;
  zip = unzip(Buffer.from(b64, 'base64'));
  doc = zip['word/document.xml'].toString();
  stl = zip['word/styles.xml'].toString();
  const numXml = zip['word/numbering.xml'].toString();
  // 标题段落(含 pStyle)的 pPr
  const headParas = (doc.match(/<w:p><w:pPr><w:pStyle w:val="Heading\d"[\s\S]*?<\/w:pPr>/g) || []);
  const sectF = doc.match(/<w:sectPr[\s\S]*?<\/w:sectPr>/) || [''];
  ok1 = check('正式格式', doc, [
    ['封面主标题28pt(56)', /w:sz w:val="56"/.test(doc)],
    ['封面分页', doc.includes('w:type="page"') || doc.includes('<w:br w:type="page"/>')],
    ['标题段落绑定编号(numPr)', headParas.length >= 4 && headParas.every((p) => p.includes('<w:numPr>'))],
    ['多级编号定义%1.%2(numbering.xml)', numXml.includes('%1.%2') && numXml.includes('%1')],
    ['正文H1样式16pt黑色加粗(styles.xml)', (function () {
      const seg = stl.match(/w:styleId="Heading1"[\s\S]*?<\/w:style>/) || [''];
      return /w:sz w:val="32"/.test(seg[0]) && /w:color w:val="000000"/.test(seg[0]) && /<w:b\/>/.test(seg[0]);
    })()],
    ['H4样式深蓝0F4761不加粗(styles.xml)', (function () {
      const seg = stl.match(/w:styleId="Heading4"[\s\S]*?<\/w:style>/) || [''];
      return /w:color w:val="0F4761"/.test(seg[0]) && !/<w:b\/>/.test(seg[0]);
    })()],
    ['Heading样式仍真实(pStyle Heading1/2/4)', /w:pStyle w:val="Heading1"/.test(doc) && /w:pStyle w:val="Heading2"/.test(doc) && /w:pStyle w:val="Heading4"/.test(doc)],
    ['styles.xml Heading带outlineLvl', [1, 2, 3, 4].every(function (i) {
      const seg = stl.match(new RegExp('w:styleId="Heading' + i + '"[\\s\\S]*?<\\/w:style>')) || [''];
      return /w:outlineLvl/.test(seg[0]);
    })],
    ['表格9pt(18)', /w:sz w:val="18"/.test(doc)],
    ['页脚页码域', (function () { let f = ''; for (const k of Object.keys(zip)) if (/footer/.test(k)) f += zip[k].toString(); return /PAGE/.test(f) && /NUMPAGES/.test(f); })()],
    ['正文首行缩进保留', /w:firstLine="480"/.test(doc)],
    ['mermaid块渲染为图片(drawing)', doc.includes('<w:drawing>')],
    ['mermaid图片入media(zip内嵌图)', Object.keys(zip).some((k) => /^word\/media\//.test(k))]
  ]);

  // H1 摘入封面后正文不应再有 56 号重复标题:统计 sz=56 出现次数(主标题+副题字号28等)
  const n56 = (doc.match(/w:sz w:val="56"/g) || []).length;
  console.log((n56 === 1 ? 'PASS' : 'WARN') + '  封面主标题唯一性(sz=56 出现 ' + n56 + ' 次)');

  // ---------- 大文件优化：图片只留占位，返回路径映射 ----------
  const mediaKeys = Object.keys(zip).filter((k) => /^word\/media\/.*\.png$/.test(k));
  const ph = mediaKeys.map((k) => zip[k]).find((b) => b.slice(0, 21).toString() === '__MDIMG_PLACEHOLDER__');
  const phSeq = ph ? ph.readUInt32LE(21) : -1;
  check('图片占位映射', doc, [
    ['返回图片路径表(1 项)', Array.isArray(res.images) && res.images.length === 1],
    ['路径解析为绝对路径', /e:\/tmp\/image\/pic\.png$/.test((res.images[0] || {}).path || '')],
    ['占位图片入 media(序号 1)', phSeq === 1],
    ['图片按比例缩至 576x432', /cx="5486400"/.test(doc) && /cy="4114800"/.test(doc)]
  ]);
  console.log('DONE');
})().catch(e => { console.error('E2E FAILED:', e.message); process.exit(1); });
