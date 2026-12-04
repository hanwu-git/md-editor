# Word 导入功能开发方案(v7.0.0 · 已实施)

> 状态:**已实施完成**(2026-12-04,版本 v7.0.0) | 日期:2026-12-04
> 测试样本:`河北新华数据赋能建设方案2026-11-9.docx`(WPS 生成,1.2MB document.xml)

## 〇、PoC 实测结果(2026-12-04)

已在本地 Node 环境跑通完整转换链路,产物位于 `testdata/poc_out/`:

| 验收项 | 结果 |
|---|---|
| 大纲 | 4 个 `#` 一级 + 5 个 `##` 二级,与 Word 大纲完全一致(9/9) |
| 图片 | 6 张全部落盘到 `image/`,md 中相对路径引用正确(6/6) |
| 表格 | 3 张全部转为 GFM 管道表格(3/3) |
| 列表 | 有序/无序/嵌套列表结构还原正确 |
| 体积 | md 仅 15KB(图片独立落盘,而非 base64 内嵌) |
| AI/联网 | 全程无 |

### PoC 踩坑实录(正式开发必须内置的 4 处处理)

1. **`mc:AlternateContent` 外壳**:WPS 把图片包在 `Choice(DrawingML)+Fallback(VML)` 中,mammoth 只走 Fallback 分支 → 预处理剥离外壳只留 Choice 内容;
2. **Word 画布 `wpc:wpc`**:5/6 张图片嵌在画布里,mammoth 的 `getElementsByTagName` 只匹配直接子级(nodes.js L44),链路断裂 → 预处理剥掉画布外壳;
3. **mammoth 参数易错**:`convertToMarkdown(input, options)` 签名 input 在前;自定义图片转换器必须用 `convertImage` 键;图片对象方法是 `readAsBase64String()`;
4. **表格两连坑**:mammoth markdown 模式会把表格拍平成段落(必须走 `convertToHtml` 再用 turndown-GFM 转 Markdown);turndown-GFM 要求首行是 `<th>` 才转管道表格且单元格内 `<p>` 会撑破表格 → 后处理提升表头 + 剥离表内 `<p>`。
5. **图片路径转义**:mammoth 把路径中 `_` `.` 转义为 `\_` `\.` 导致引用失效 → 仅对 `![]()` 内 URL 去转义。

正式开发技术栈:mammoth.js + turndown + turndown-plugin-gfm(vendor 内置,共约 500KB,懒加载)+ Rust 后端解压图片落盘。

## 一、目标

在 md-edit 中新增"导入 Word (.docx)"能力:将 docx 转换为**带大纲层级(标题)、带图片(落盘到 image/ 子目录)**的 Markdown 文件,全程本地程序完成,**不调用 AI、不联网**。

## 二、可行性结论(已实测验证)

docx = ZIP 包 + OOXML XML 文件,转换是纯确定性规则映射,无需 AI。已解包测试样本验证关键链路全部可解析:

| 要素 | OOXML 来源 | 样本实测 |
|---|---|---|
| 大纲/标题 | `styles.xml` 样式名 + `outlineLvl` | 4 个 `heading 1`(一/二/三/四 章)+ 5 个 `heading 2`(自动编号) |
| 图片 | `document.xml.rels` 关系表 → `word/media/` | 6 处引用,media 内 11 张 PNG(含重复对),约 2MB |
| 列表 | `numPr` + `numbering.xml` | 约 46 个 `List Paragraph` 段落,自动编号 |
| 表格 | `w:tbl` | 3 个表格 |
| 加粗/正文 | `w:rPr/w:b` | 正常 |

注意点:该文档样式 ID 是自定义的(`1`/`21`/`ae`),但样式**名称**仍是标准 `heading 1`/`heading 2`,按名称匹配即可覆盖。文档中另有"（四）（五）"等伪标题为普通段落样式,转换后保持普通文本(与 Word 大纲行为一致)。

## 三、技术方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| A. 前端 mammoth.js(推荐) | 新增离线 vendor 文件 `mammoth.browser.min.js`(约 300KB,与 marked/mermaid 同模式),后端只加"保存图片字节"命令 | 解析成熟、表格/列表处理完善、开发量小、纯本地 | 包体 +300KB(懒加载不影响启动) |
| B. 纯 Rust 后端 | 加 `zip` + `quick-xml` crate 自写 OOXML 解析 | 无新 JS 依赖、包体更小 | OOXML 解析边界情况多(编号继承、样式链、表格嵌套),开发量和后续维护量大 |
| C. 外部工具(Pandoc) | 调用外部 exe | 转换质量最高 | **违反"完全本地无外部依赖"的产品定位**,需用户额外安装,不采纳 |

**推荐方案 A**:与现有 vendor 模式(marked/mermaid/highlight.js 全部内置离线)完全一致,风险最低。

### 方案 A 转换流程

1. 用户选"文件 → 导入 Word(.docx)"→ 文件对话框选 docx;
2. 后端解压 docx(zip),提取 `word/media/*` 到目标 md 同级 `image/` 目录(复用现有粘贴图片的 `image/` 目录约定),按关系表 rId→文件名映射返回;
3. 前端 mammoth 解析 `document.xml`,图片经自定义 imageConverter 用**相对路径** `image/xxx.png` 引用(而非 base64);
4. HTML→Markdown(mammoth 内置 convertToMarkdown,复杂表格保留 HTML 表格——marked 预览可正常渲染);
5. 新建标签页载入结果,用户确认后另存为 .md。

## 四、对 md-edit 的影响面(核心评估)

### 新增(不改既有逻辑)

| 文件 | 变更 |
|---|---|
| `renderer/vendor/mammoth.browser.min.js` | 新增离线库,懒加载(仅导入时加载) |
| `renderer/docx-import.js` | 新增导入转换逻辑模块 |
| `src-tauri/src/docx_import.rs` | 新增:解压 docx、提取 media、rId 映射 |
| `docs/Word导入功能开发方案.md` | 本文档 |

### 修改(均为小切口、可插拔)

| 文件 | 变更 | 影响 |
|---|---|---|
| `commands.rs` | +2 个命令:`import_docx`(解压提取)、`save_import_image`(图片落盘) | 纯新增命令,不动现有命令 |
| `lib.rs` | 注册新模块/命令 | 1 行 |
| `index.html` / 菜单 | +"导入 Word"菜单项 | 1 项 |
| `app.js` | 菜单事件接线 + 懒加载调用 | 新增分支,不改编辑/预览/保存路径 |
| `frontend-bridge.js` | +2 个 invoke 封装 | 纯新增 |
| `Cargo.toml` | +`zip` crate(仅后端解压用) | 无破坏性 |
| 版本号 4 处 | 6.1.2 → 6.2.0(新功能进 minor) | 按既有版本规则 |

### 不受影响

- 既有编辑/预览/查找/编码/多标签/双向跳转/PDF 导出逻辑 **零改动**;
- 启动性能零影响(mammoth 懒加载);
- 文件关联、单实例、窗口记忆不受影响;
- 打包产物仅增约 300KB。

### 风险与对策

| 风险 | 对策 |
|---|---|
| 复杂样式文档(艺术字、SmartArt、图表对象)丢失 | V1 明确不支持,导入后提示检查;SmartArt 等在 Word 中本就非正文流 |
| 图片重名/重复 | media 内同名文件按 rId 引用不会冲突;重复图片按原样保留(不做去重,忠实转换) |
| 自动编号(一、二、…)(一)(二)…) 在 Word 中是编号不占字符 | 转换时读取 numbering.xml 展开为字面文本写入标题/列表,保证 md 大纲完整 |
| WPS 私有扩展 | 本样本已验证可解析;异常段落降级为普通文本 |

## 五、实施步骤(小任务拆分,每步验证)

1. **PoC 脚本验证**:先用 Node 脚本(不进应用)对测试样本跑 mammoth 转换,确认标题/图片/列表/表格输出质量 → 你过目产物;
2. 后端:`docx_import.rs` + 2 个命令 + `zip` 依赖 → cargo 编译通过;
3. 前端:`docx-import.js` + 菜单项 + 懒加载 → 应用内导入测试样本,核对大纲与图片显示;
4. 边界:空 docx、无图片 docx、.doc 旧格式拒绝并提示;
5. 版本号 4 处同步(最终按用户要求升至 **7.0.0**),更新 README 功能表与版本历史。

> 实施落点(2026-12-04):后端 [src-tauri/src/docx_import.rs](../src-tauri/src/docx_import.rs)(选文件+预处理重打包/图片落盘/写盘 3 个命令 + zip/base64 依赖 + 4 个单元测试);前端 renderer/docx-import.js(mammoth+turndown 转换模块)、frontend-bridge.js 增 3 个 invoke、app.js 文件菜单新增「Word 转 MD 文档…」;vendor 新增 mammoth.browser.min.js(405KB)与 turndown.js(27KB),均懒加载。端到端验证:Rust 预处理真实样本 → Node 转换链路,大纲 9/9、图片 6/6、表格 3 张、路径无转义残留。

## 六、验收标准(以测试样本为准)

- 4 个一级标题、5 个二级标题正确映射为 `#`/`##`,大纲可识别;
- 6 处图片引用落盘到 `image/` 且预览区可见;
- 3 个表格内容完整(允许 HTML 表格形式);
- 列表层级与自动编号文本还原正确;
- 全程无网络请求。
