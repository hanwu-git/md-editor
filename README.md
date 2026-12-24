# MD编辑器 v8.0.5

本地 Markdown 编辑器桌面应用，分屏实时预览、Mermaid 流程图、代码高亮、查找替换、多编码支持、明暗主题、视图开关、多标签页、双向跳转、外链系统浏览器打开、格式工具条（点按钮排版，不用记语法）、Word 转 MD 文档、MD 导出 Word 文档。**完全本地运行，无需联网。**

> 基于 **Tauri 2** 重构（v5.0.0 起），替代原 Electron 方案，体积更小、启动更快。

## 快速开始

### 使用已编译的程序

在 `src-tauri/target/debug/` 下双击 **`md-editor.exe`** 即可运行（debug 版）。

正式构建产物（NSIS 安装包）位于 `src-tauri/target/release/bundle/nsis/`。

> 运行需 WebView2 Runtime（Win10/11 通常已自带）。

### 开发运行

```bash
npm install              # 安装前端依赖（首次）
npm run dev              # 开发调试模式
npm run build            # 正式构建（生成 exe + NSIS 安装包）
npm run build:nsis       # 仅生成 NSIS 安装包
```

> Rust 工具链需预先安装：`rustup default stable`。详见 [docs/github-push-setup.md](docs/github-push-setup.md) 第 1A 节。

## 功能特性

| 功能 | 说明 |
|---|---|
| 基础编辑 | 新建 / 打开 / 保存 / 另存为 / 最近打开（持久化，跨会话保留）；支持 `.md`/`.txt` 文件关联打开 |
| 多标签页 | 多文档多标签切换，每标签独立内容/编码/未保存状态；打开同路径自动去重；Ctrl+W 关闭当前标签 |
| Markdown 实时预览 | 分屏布局，左侧源码、右侧实时渲染，约 250ms 防抖自动刷新 |
| 双向跳转 | 预览区**双击任意元素** → 左栏源码跳转到对应行并高亮；左侧光标移动 → 预览区同步高亮对应块 |
| 视图开关 | 可开关右侧预览窗口（关闭时编辑区占满全宽）；可开关双栏同步滚动 |
| Mermaid 流程图 | ` ```mermaid ` 代码块自动渲染为 SVG 流程图，语法错误时显示源码与错误信息；引擎懒加载 |
| 代码语法高亮 | 非 Mermaid 代码块使用 highlight.js 高亮，本地内置，离线可用 |
| 查找替换 | Ctrl+F 查找（匹配计数、上/下一个、区分大小写开关）、Ctrl+H 替换（单次/全部替换） |
| 明暗主题 | 标题栏一键切换，localStorage 持久化，Mermaid 主题联动 |
| 多编码支持 | UTF-8（含 BOM）/ GBK / UTF-16LE / UTF-16BE 自动检测；状态栏点击编码可转码另存 |
| **外链系统浏览器打开** | 预览区点击 `http(s)` 链接时，通过系统默认浏览器打开，不在应用内导航（v6.0.1 修复） |
| **Word / WPS 转 MD 文档** | 转换菜单一键导入 `.docx`（Word 与 WPS 保存的 .docx 均可，已按 WPS 样本适配样式 ID 与图片包装）：标题映射大纲（`#`/`##`）、图片落盘到 `image/` 相对引用、表格转 GFM 管道表格、列表层级还原；mammoth.js + turndown.js 本地转换，全程无 AI、无联网（v7.0.0 新增，v8.0.1 支持 WPS 文档并提示 .wps/.doc 需先另存为 .docx） |
| **MD 导出 Word / WPS 文档** | 转换菜单一键导出 `.docx`（Word 与 WPS 均可直接打开）：标题映射 Heading 1-6、粗斜删/链接/列表/表格/图片/代码块/引用块还原，图片按原尺寸嵌入（超宽等比缩放）；marked AST + docx 库本地生成，全程无 AI、无联网（v7.1.0 新增，v8.0.1 菜单标注 WPS） |
| 单实例锁 | 应用已运行时再次打开文件，自动聚焦原窗口并载入新文件（命令行参数转发） |
| 窗口体验 | 自定义无边框标题栏，可拖拽移动；窗口尺寸/位置/最大化状态记忆 |
| **格式工具条** | 不懂 Markdown 语法也能排版：加粗/斜体/删除线/行内代码、标题级别（正文~H6）、引用/无序/有序/任务列表、代码块（14 种语言）、分割线、表格（5×6 网格选择器）、链接、撤销/重做，全部一键插入（v8.0.0 新增） |
| **Mermaid 图表助手** | 8 种图表模板（流程图/时序图/甘特图/类图/状态图/饼图/思维导图/ER 图）一键插入标准样例，自动包好 ` ```mermaid ` 标记，插入后自动选中待修改文字，光标在图表块内时拦截重复插入（v8.0.0 新增） |
| **插入本地图片** | 工具条选图 → 自动复制到文档同级 `image/` 目录 → 插入 `![](image/…)` 相对引用并自动保存，与截图粘贴同一目录规则（v8.0.0 新增） |
| 快捷键 | Ctrl+F 查找、Ctrl+H 替换、Ctrl+S 保存、Ctrl+Shift+S 另存为、Ctrl+N 新建、Ctrl+O 打开、Ctrl+W 关闭标签；排版类：Ctrl+B 加粗、Ctrl+I 斜体、Ctrl+K 链接、Ctrl+1~6 标题、Ctrl+` 行内代码、Ctrl+Shift+X 删除线、Ctrl+Shift+K 代码块、Ctrl+Shift+D 复制行、Tab/Shift+Tab 缩进、Alt+↑/↓ 整行上下移 |
| 手动检测更新 | 帮助菜单「检测更新…」：联网查询 GitHub 最新 Release 并反馈结果（v7.0.2 新增） |

## 版本信息

| 位置 | 值 |
|---|---|
| 可执行文件名 | `md-editor.exe` |
| 应用标识 | `com.hanwu.mdeditor` |
| 应用窗口标题栏 | `未命名 - MD编辑器 v8.0.5` |
| 版本号（4 处需同步） | `package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` / `Cargo.lock` |

### 版本号规则

每次更新必改版本号：大更新 → 首位（major）；修复超过 3 个问题 → 中间位（minor）；其他 → 末尾位（patch）。

## 版本历史

| 版本 | 要点 |
|---|---|
| 1.0.0 | 初始版本（源码自 app.asar 提取恢复） |
| 1.1.0 | 落地 9 项未完成功能：首次保存不落盘修复、BOM 保留、最近文件持久化、视图菜单 5 项、编码选择器转码、查找区分大小写、粘贴修复、窗口状态记忆、死代码清理 |
| 1.1.1 | 启动性能优化：自缓存单文件启动器（日常启动 25.6s → ~1.7s）+ 放开 GPU 硬件加速 |
| 1.1.2 | 启动器缓存三重校验（版本错配/损坏/半截解压自动重建）+ 视图菜单新增预览开关、同步滚动开关 |
| 1.1.3 | 支持右键"打开方式"打开 .md/.txt 文件（命令行传参打开）；Windows 单实例锁：应用已运行时再次打开文件会聚焦原窗口并载入新文件 |
| 2.0.x | 多标签页（tab 独立内容/编码/未保存状态、同路径去重、Ctrl+W 关闭、关闭窗口批量确认脏 tab）；自动折行开关；欢迎页作初始页随打开内容自动关闭 |
| 3.0.0 | 双架构打包：同时产出 64 位与 32 位绿色版+安装版安装包 |
| 4.0.0 | 双向精确跳转：预览区双击元素 → 左栏源码对应行聚焦高亮；左栏光标移动 → 预览对应块高亮；修复安装版卸载 nsProcess 进程结束（Unicode 插件）；帮助/关于文案补充新功能；全量重新打包 |
| 5.0.0 | **Tauri 2 重构**：从 Electron 迁移至 Tauri 2 + Rust 后端 + WebView2 渲染；自定义无边框标题栏；单实例锁迁移至 tauri-plugin-single-instance；窗口状态记忆迁移至 tauri-plugin-window-state；保留全部编辑/预览/查找/编码功能 |
| 6.0.1 | **修复外链打开问题**：预览区 `http(s)` 链接点击后不再在 WebView 内导航，改为通过 `tauri-plugin-opener` 调用系统默认浏览器打开；前端事件委托拦截 `<a>` 标签点击，后端 `open_external` 命令校验协议后调 opener 插件 |
| 7.0.0 | **新增 Word 转 MD 文档**：文件菜单一键导入 `.docx` → 带大纲/图片/表格的 Markdown；Rust 后端解压 docx 并预处理 document.xml（剥离 `mc:AlternateContent` 与 `wpc:wpc` 画布外壳，规避 mammoth 直接子级匹配丢图），前端 mammoth.js 解析 + turndown.js 转 Markdown，图片落盘 `image/` 相对引用，表格转 GFM 管道表格；vendor 内置 mammoth/turndown 懒加载，转换全程本地无 AI 无联网 |
| 7.0.1 | **Word 转 MD 增加转换进度提示**：大文档解析耗时，转换期间居中显示三阶段提示（加载组件 → 解析转换 → 写入文件，带旋转指示器），阶段间让出主线程保证提示先绘制，转换完成/失败自动隐藏 |
| 7.0.2 | **新增手动检测更新菜单**：帮助菜单新增「检测更新…」，联网查询 GitHub 最新 Release；结果必反馈（已是最新 / 发现新版弹提示条 / 网络失败提示原因），发现新版时清除"忽略此版本"标记强制提示，与自动检测共用持久化状态 |
| 8.0.5 | **菜单优化：转换类功能集中到「转换」一级菜单**：顶部新增「转换」菜单，下拉平铺 Word / WPS 文档 → Markdown、Markdown → Word / WPS 文档、Markdown → 正式格式 Word / WPS、Markdown → PDF（保留 Ctrl+P 提示）；从「文件」菜单移除上述 4 项，文件菜单仅保留新建/打开/保存/另存为/最近/退出 |
| 8.0.4 | **大文档 MD 导出 Word / PDF 优化**：①MD→Word 不再把图片字节经 IPC/JS 内存搬运，Rust 只流式解析文件头（PNG/GIF/BMP/JPEG）取宽高，docx 骨架中图片为带序号占位，写盘时由后端按占位流式替换磁盘真实图片直接写 zip（419MB 文档约 10 秒完成，含 555 张图校验无残留占位）；②修复 MD→PDF 卡在「正在生成 PDF…」：旧同步命令嵌套消息泵收不到 WebView2 PrintToPdf 完成回调，改为异步命令 + 非阻塞启动 + 回调通道，超时放宽到 10 分钟；③导出 PDF 前强制加载全部懒加载预览图片（558 张约 17 秒）避免漏印空白，打印样式隐藏提示层 |
| 8.0.3 | **大文档 Word 转 MD 优化（400MB+ 不再卡死）**：①图片改由 Rust 侧按文档顺序直接落盘到输出 `image/` 目录，document.xml 中注入 `__MDIMG_XXXX__` 标记并保留原 alt，前端按标记取路径，不再把 400MB+ 图片经 IPC/base64 搬进 WebView；②重打包跳过 `word/media/*`，zip 以流式文件读取，442MB 文档骨架仅 0.79MB；③预览本地图片改走 Tauri asset 协议（原生懒加载，按需加载，不再并发 IPC 返回字节数组），保留旧 IPC 读取为兜底 |
| 8.0.2 | **修复查找定位不滚动**：①原文范围查找下一处/上一处时编辑区不自动滚动到命中位置——旧实现先 `editor.focus()` 再 `setSelectionRange`，WebView2 下 focus 按旧光标位置滚动（常停在文末）、setSelectionRange 不再把选区带入视口；改为显式镜像测距滚动，把命中处滚到视口居中（与预览范围一致）；②定位时不再抢走查找框焦点，点击 ↑/↓/查找 按钮后焦点回到查找框；③查找框新增键盘 ↑/↓ 导航（上/下一处，输入法组合期间跳过）；④预览范围滚动原本正常，本次同步补齐键盘 ↑/↓ 导航 |
| 8.0.1 | **Word ↔ MD 增加 WPS 适配 + 修复导出文档打不开**：①**修复 MD 导出 Word 生成的 docx 无法在 Word/WPS 打开**——正文段落对齐属性误写为非法枚举 `w:jc="justified"`（OOXML 合法值应为 `both`），Word 判定文件内容无效拒绝打开；改为 `both` 后经 Open XML SDK 严格校验零错误；②导入与导出对话框过滤器标注「Word / WPS 文档」；③菜单改为「导入 Word / WPS 文档…」「导出为 Word / WPS 文档…」「导出正式格式 Word / WPS…」（产物为 .docx，Word 与 WPS 均可直接打开）；④选中 WPS 原生 `.wps` 或旧版 `.doc` 时给出明确提示“请先在 WPS 中另存为 .docx 后再导入” |
| 8.0.0 | **新增格式工具条与 Mermaid 图表助手**：①编辑区标题栏下方新增格式工具条——加粗/斜体/删除线/行内代码、标题级别下拉（正文~H6）、引用/无序/有序/任务列表、代码块（14 种语言）、分割线、表格（5×6 网格实时显示行列数）、链接、插入本地图片、Mermaid 图表（8 种模板）、撤销/重做；窄窗口横向滚动 + 常驻「⋯」更多菜单（缩进/整行移动/复制行/隐藏工具条）；②所有按钮只生成标准 Markdown 纯文本，写回走 `execCommand('insertText')` 并入原生撤销栈（Ctrl+Z 可逐次回退，不会像直接赋值那样清空撤销历史）；③按钮激活态跟随光标实时高亮，只解析**当前行**，开销与文档长度无关，不破坏 7.1.1/7.1.2 的大文档输入性能；④新增排版快捷键 Ctrl+B/I/K/1~6、Ctrl+Shift+X/K/D、Alt+↑↓、Tab/Shift+Tab（IME 组合期间自动跳过，不抢输入法按键）；⑤新增 Rust 命令 `pick_copy_image`：「插入本地图片」弹原生选图对话框，自动复制到文档同级 `image/` 目录并插入 `![](image/…)` 相对引用，与截图粘贴同一目录规则；⑥视图菜单可隐藏/恢复工具条（状态持久化），仅预览模式与 txt 文档自动隐藏；⑦Mermaid 8 种模板（流程图/时序图/甘特图/类图/状态图/饼图/思维导图/ER 图）一键插入标准样例并自动选中待改文字，光标已在图表块内时拦截重复插入 |
| 7.1.4 | **Word 导出标准格式升级**：①通用导出补正式文档基线——页边距上下 2.54cm/左右 3.17cm、页眉 1.5cm/页脚 1.75cm、页脚页码「当前页-总页数」、中西文统一宋体、正文小四 12pt、两端对齐、首行缩进 2 字符、段后 6pt、1.5 倍行距、孤行控制关；②新增「导出正式格式 Word…」菜单——标题样式级定义（H1-H3 黑色加粗 16/14/12pt，H4/H5 深蓝 #0F4761 不加粗，全部写入 styles.xml 并显式带 outlineLvl，导航窗格/目录域可用）、标题绑定多级自动编号 1/1.1/1.1.1、封面（主标题 28pt/副题/日期，首个 H1 摘入封面）、表格内容 9pt 小五；③` ```mermaid ` 代码块导出时渲染为 PNG 图片嵌入（2x 分辨率、htmlLabels 关闭规避 foreignObject 画布空白、固定 default 主题适配白底文档），渲染失败自动回退源码块；④修复通用导出取路径字段错误（tab.path→tab.filePath），此前图片引用因路径为空全部退化为占位文本，现在图片真正嵌入文档 |
| 7.1.3 | **修复「仅预览 + 预览关」矛盾状态白屏**：旧版本遗留的偏好组合（预览=关、仅预览=开）会让预览面板与编辑面板同时 `display:none`，打开复杂文档时整个窗口空白，关闭再打开仅预览后恢复。修复：视图偏好应用时强制校正「仅预览开 ⇒ 预览开」不变式并写回存储；矛盾组合在启动恢复、打开/切换文档时均会被兜底纠正 |
| 7.1.2 | **修复表格中拼音输入按键错序**：选字后的预览跳转联动会滚动预览并经反向联动滚动编辑器，WebView2 强制中断正在进行的下一个字拼音组合，表现为"第一个字母变成第二个"（表格大块滚动幅度大，更易触发）。四处修复：跳转滚动加同步锁切断反向联动链；选字/打字不再触发跳转（打字时光标就在刚输入处，跳转无定位意义，定位靠点击/导航键/大纲）；IME 组合中的渲染顺延 300ms 避免落进下一个字的组合期；组合中预览滚动不反向滚编辑器（双保险） |
| 7.1.1 | **复杂文档输入性能修复**：修复大文档/多 Mermaid 图场景下拼音输入法响应极慢的问题（三层根因：①每键同步全量重建行号 DOM → 增量更新，行数不变直接跳过；②IME 组合期间每键触发渲染/预览跳转/行列计算 → 组合感知，选字完成后才排队，行列信息 100ms 防抖；③停顿 250ms 后全量重渲染所有 Mermaid 图与代码高亮 → 结果缓存，重渲染时只真正绘制改动块，其余缓存回填，同源多图自动加序号防 SVG id 冲突，主题切换自动清缓存） |
| 7.1.0 | **新增 MD 导出 Word 文档**：文件菜单「导出为 Word 文档…」，marked AST → docx 库本地生成（标题/粗斜删/链接/嵌套列表+任务列表/GFM 表格/图片嵌入/代码块/引用块/分割线），图片经 `read_image_bytes` 按原尺寸嵌入，A4 + 中文宋体默认样式；与 Word 转 MD 完全对称（同一进度提示、复用既有命令零新增 Rust 依赖）；修复 CommonMark flanking 规则导致中文「**加粗：**后接正文」解析为字面星号的往返差异（run 层补解析，内容零污染）；真实文档往返测试：段落 107=107、表格 3=3、图片 6=6、字符种类 663/663 零缺失 |

## v6.0.1 外链修复详情

**问题**：点击预览区中的外部链接（如 `https://example.com`），WebView2 在应用内直接导航，导致编辑器界面被替换为链接内容，用户无法返回。

**根因**：前端未拦截 `<a>` 标签默认行为，Tauri 默认允许 WebView 导航。

**修复方案**（三层联动）：

1. **前端拦截**（[renderer/app.js](renderer/app.js)）：事件委托监听 `click` 事件，检测 `<a[href]>` 且 `href` 匹配 `http(s)://`，调用 `e.preventDefault()` 阻止默认导航，转调 `mdAPI.openExternal(href)`。
2. **桥接层**（[renderer/frontend-bridge.js](renderer/frontend-bridge.js)）：`openExternal` 方法调用 Tauri 后端 `open_external` 命令。
3. **后端命令**（[src-tauri/src/commands.rs](src-tauri/src/commands.rs)）：`open_external` 命令校验 URL 协议为 `http`/`https`，通过 `tauri-plugin-opener` 调用系统默认浏览器打开。

**验证结果**（自动化测试通过）：
- 预览区点击链接 → 系统默认浏览器（本机为夸克）新增对应标签页
- 应用内 WebView 地址保持 `tauri.localhost` 不变，界面未被替换

## 技术栈

- **Tauri 2**（Rust 后端 + WebView2 渲染，替代 Electron）
- marked 18（Markdown 解析，内置）
- mammoth 1.10（Word docx → HTML 解析，内置 `renderer/vendor/`，仅导入 Word 时懒加载）
- turndown 7（HTML → Markdown 转换，内置 `renderer/vendor/`，仅导入 Word 时懒加载）
- docx 9（Markdown → Word docx 生成，内置 `renderer/vendor/`，仅导出 Word 时懒加载）
- mermaid 11（流程图渲染，懒加载，内置 `renderer/vendor/`）
- highlight.js 11（语法高亮，懒加载，内置 `renderer/vendor/`）
- encoding_rs（多编码读写，Rust 原生）
- zip + base64（Word 转 MD：docx 解压/重打包与图片传输，Rust 原生）
- NSIS（安装包打包，Tauri 内置 bundle）

### Tauri 插件

| 插件 | 用途 |
|---|---|
| tauri-plugin-dialog | 文件打开/保存对话框 |
| tauri-plugin-single-instance | 单实例锁 + 命令行参数转发 |
| tauri-plugin-window-state | 窗口位置/大小记忆 |
| tauri-plugin-clipboard-manager | 剪贴板操作 |
| tauri-plugin-opener | 通过系统默认浏览器打开外链（v6.0.1 新增） |

## 目录结构

```
md-editor/
├── renderer/              # 前端（HTML/CSS/JS，无框架）
│   ├── index.html         # 主页面
│   ├── app.js             # 应用主逻辑（编辑/预览/查找/外链拦截）
│   ├── format-toolbar.js  # 格式工具条 + Mermaid 图表模板（点按钮排版，v8.0.0）
│   ├── docx-import.js     # Word 转 MD 转换模块（mammoth + turndown，v7.0.0）
│   ├── md-export-docx.js  # MD 导出 Word 转换模块（marked AST + docx 库，v7.1.0）
│   ├── frontend-bridge.js # 前后端桥接（Tauri invoke 封装）
│   ├── styles.css         # 明暗双主题样式
│   ├── lazy-loader.js     # 按需懒加载器
│   └── vendor/            # 内置第三方库（marked / mermaid / highlight / mammoth / turndown / docx）
├── src-tauri/             # Rust 后端
│   ├── src/
│   │   ├── main.rs        # 入口
│   │   ├── lib.rs         # 插件注册、窗口管理、单实例处理
│   │   ├── commands.rs    # Tauri 命令（文件IO、外链打开等）
│   │   ├── docx_import.rs # Word 转 MD：docx 解压/预处理/图片落盘/写盘（v7.0.0）
│   │   ├── fs_io.rs       # 文件读写、编码处理
│   │   └── recent.rs      # 最近文件记录
│   ├── Cargo.toml         # Rust 依赖与版本号
│   ├── Cargo.lock         # 依赖锁定（需提交）
│   ├── tauri.conf.json    # Tauri 配置（窗口/图标/安装包/文件关联）
│   ├── build.rs           # 构建脚本
│   ├── bundle/            # NSIS 安装包自定义配置
│   └── icons/             # 应用图标（多尺寸）
├── build/                 # 安装包构建资源
│   ├── installer.nsi      # NSIS 安装脚本
│   ├── launcher.nsi       # 启动器脚本
│   └── plugins/nsProcess.dll
├── scripts/               # 构建辅助脚本
├── docs/                  # 文档
│   ├── github-push-setup.md           # GitHub 推送配置说明
│   ├── TAURI重构开发指南.md           # Tauri 重构开发指南
│   ├── 启动优化与缓存校验技术方案.md   # 启动优化技术方案
│   └── 功能增补计划-格式工具条与Mermaid助手.md # v8.0.0 格式工具条方案与验收
├── .gitignore
├── package.json
├── main.js                # Electron 旧版入口（保留兼容）
├── preload.js             # Electron 旧版预加载（保留兼容）
└── dev.js                 # 开发辅助
```

## 构建说明

### 前提条件

- **Rust 工具链**：`rustup default stable`（推荐 MSVC 工具链 `stable-x86_64-pc-windows-msvc`）
- **Node.js**：用于安装 `@tauri-apps/cli`
- **WebView2 Runtime**：运行时依赖（Win10/11 通常已自带）

### 构建命令

```bash
npm install              # 安装前端依赖
npm run build            # 生成 release exe + NSIS 安装包
npm run build:nsis       # 仅生成 NSIS 安装包
```

构建产物：
- `src-tauri/target/release/md-editor.exe`（可执行文件）
- `src-tauri/target/release/bundle/nsis/`（NSIS 安装包）

> **已知限制**：若项目目录含中文路径，GNU ld 链接器可能失败。解决方案：将源码拷贝到纯 ASCII 路径下构建，或使用 MSVC 工具链。

## 常见问题

### SmartScreen / 杀毒软件拦截

exe 未做代码签名，Windows SmartScreen 或杀软首次运行可能提示"未知发布者"。
点击"更多信息 → 仍要运行"即可，或加入杀软信任区。

### 数据存放位置

| 数据 | 位置 |
|---|---|
| 文档本身 | 你打开/保存的路径 |
| 最近文件列表、窗口状态 | `%APPDATA%\com.hanwu.mdeditor\` |
| 主题/视图偏好 | 应用 localStorage |

### 外链打开没反应

确认 `tauri-plugin-opener` 已在 `Cargo.toml` 和 `lib.rs` 中注册（v6.0.1 已内置）。

## 许可

MIT © hanwu
