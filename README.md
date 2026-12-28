# 墨阁编辑器（VS Code 扩展）

把仓库里**打过补丁的 Monaco** 做成 VS Code 的自定义编辑器，供 `.txt` / `.md` 使用。

只保留「编辑器」这一件事：**小说、章节、作品管理一概不做**。

核心是那个原生补丁 —— `editor.justifyWrappedLines`：**满行两端对齐**。
不是 CSS 取巧，而是在 Monaco 渲染层把满行拉伸到右边界齐平（除段落末行），
光标、选区、查找高亮的位置天然正确。

---

## 内核来自 monaco-editor-core

扩展里的 Monaco 是从 **[monaco-editor-core](https://www.npmjs.com/package/monaco-editor-core)** 构建的
（不是完整的 `monaco-editor`）：

- 只要**编辑器内核**：不要 90 种语言定义，也不需要 json/css/html/ts 的语言服务
  （写作编辑器本来也不用）—— 主包 **4.19MB**，比完整包小 400KB；
- `npm run build:monaco` 先跑 `scripts/monaco-patch.js`（打 8 处补丁，自检锚点是否命中），
  再跑 `scripts/monaco-build.js`（esbuild 打成单文件 ESM），产物落在 `media/monaco/`；
- 中文界面字符串来自 monaco-editor-core 自带的 `esm/nls.messages.zh-cn.js` ✓。

> 补丁脚本对两种源码布局都兼容：
> `export class Foo {…}`（monaco-editor-core）和 `class Foo {…} export { Foo }`（monaco-editor）——
> 插入模块级常量时会把 `export` 留在类前面，否则打包会报 “No matching export”。

---

## 安装 / 运行

```bash
git clone https://github.com/17-qxm/moge-editor.git
cd moge-editor
npm install          # 装构建用的 esbuild + monaco-editor-core + 类型检查依赖
npm run sync         # 打补丁 + 构建 Monaco 到 media/monaco/
npm run verify       # 离线自检（不启动 VS Code）
npm run typecheck    # 类型检查（主进程 + webview 分两个 project）
npm run check:webview  # 真浏览器（Electron）跑一遍 webview 侧并量 DOM
```

开发模式加载（推荐先用这个试）：

```bash
code --extensionDevelopmentPath=D:/path/to/moge-editor
```

打包成 `.vsix`（**零依赖打包器**，不需要 vsce）：

```bash
npm run package      # 产物在 moge-editor-0.2.0.vsix
code --install-extension moge-editor-0.2.0.vsix
```

> `npm run package` 会先 `npm run sync`（打补丁 + 构建 Monaco），再打包；
> 打包器是仓库自带的 `scripts/package.js`（零依赖，自己写的 zip；
> 会强制带上 Monaco 与 KaTeX 的许可文件，缺了直接报错退出）。
> 升级 monaco-editor-core 后只要重跑 `npm run build:monaco` 即可。

---

## 怎么用

### 1. 换用墨阁编辑器

对任意 `.txt` / `.md` 文件：

- 右键标签页 → **重新打开编辑器方式…（Reopen Editor With…）** → 选 **墨阁编辑器**；
- 或者一条命令搞定：**墨阁：把 .md / .txt 的默认编辑器设为墨阁**（命令面板 `Ctrl+Shift+P`），
  它会写 `workbench.editorAssociations`：

  ```jsonc
  "workbench.editorAssociations": {
    "*.md": "moge.editor",
    "*.txt": "moge.editor"
  }
  ```

### 2. 写作向的默认手感

打开就是「能安心写字」的状态：

| 项 | 默认 |
| --- | --- |
| 正文列 | **居中定宽**（默认 780px = **文字区**宽度，**不含行号**；行号挂在左边空白里），左右两条边缘可以拖拽调宽窄，**双击把手复位** |
| 自动换行 | 开，且**续行不缩进**（左右边界都齐平） |
| 满行两端对齐 | **开**（满行拉齐右边界，段落末行仍左对齐） |
| 中文断行 | `normal`（可在设置里切 `keepAll`） |
| 双击选词 | 中文标点算词的一部分（`，。！？；：、（）【】《》〈〉“”‘’…—～`） |
| 引号 / 括号自动配对 | **关**（中文里手打「」比自动配对准） |
| 字体 | 宋体族（`Songti SC` → `Source Han Serif SC` → `Noto Serif CJK SC` → `STSong` → `SimSun`），行高 = 字号 × 1.85 |
| 缩进 | **Monaco 原生**：Tab 键插 2 个空格（`moge.insertSpaces` / `moge.tabSize`） |
| 补全 / 提示 / hover | 全关 |
| minimap / 概览标尺 / 装订线 | 全关 |

> 以前那套「段首缩进」（用注入文本假造出来的缩进，只影响显示）**已删除**：
> 它和真实缩进会打架，而且会让文件看起来像有缩进、实际没有。
> 现在缩进一律走 Monaco 的原生机制；`.md` 的段首缩进改成了**显示级**的
> （`moge.indentDisplay`，CSS `text-indent`，不写进文件），
> 要清掉文件里已有的段首空格，跑命令 **墨阁：清除段首空格**。

### 3. 界面上的设置按钮

正文列**右上角**（窗口的最右上角）有个「墨阁」图标（钢笔 + 文字行，取自 writer 仓库的
`public/favicon.svg`，**只留字形、去掉深色底**），点一下它就**长大变成**设置面板：

- 按钮 **38×34**（字形 24×17）；**收起态有一颗 1px 的圆角边框**（看得出是颗按钮）；
- 展开时按钮**就是卡片头部右上角的一份子**：**自己的边框 / 底色 / 描边全部去掉**，
  卡片的轮廓就是它的轮廓；高度 = 卡片头部高度（34px），右边 / 上边与卡片齐平，
  右上角圆角 = 卡片的 12px 圆角 —— 看上去是**一个形状**，不是两个东西；
- 面板收起时缩成图标那么大（`scale(0.14)`，变换原点定在右上角 = 图标的位置），
  打开时从图标那儿「长大」成面板（`cubic-bezier` 带回弹）；
- 图标**留在面板的右上角**（鼠标移上去不会变出底色），点它就缩回小按钮（来回切换都对得上）；
- 面板贴着按钮往左展开，正好落在**正文列右边那道空档**里，不压正文。

| 面板里的东西 | 说明 |
| --- | --- |
| 满行两端对齐 | 开关 |
| 打字机模式 | 开关 |
| Markdown 渲染 | 开关 |
| 段首缩进 | 无 / 2 个汉字 / 4 个汉字 |
| 缩进宽度 | 2 / 4 / 8 个空格 |
| 明暗 | 跟随 VS Code / 暗黑 / 亮色 |
| 配色 | 墨阁 / 羊皮纸 / 水墨 / 黑白 |
| 字号 | − / + 步进（右边显示当前缩放倍率） |
| 空格宽度 | 0.5 汉字 / 跟随字体 |
| 每日目标 | 直接填字数 |
| 字数 / 字符 / 段落 / 行数 | 当前文件的一览（标签在上、数字在下） |
| 在 VS Code 设置里打开 | 跳到 VS Code 的「墨阁编辑器」设置页 |

面板里的改动会**立刻**作用到编辑器（写进 VS Code 的用户设置）。

### 4. `.md` 与 `.txt` 是两回事

墨阁按**文档的语言**（`document.languageId`）区分两种文件：

| | `.md`（Markdown） | `.txt`（纯文本） |
| --- | --- | --- |
| Markdown 渲染 | 开 | **关**（原样显示，`*`、`~~`、`#` 都是普通字符） |
| 段首按 Tab | **不写进文件**（普通段落） | 插入 N 个**全角空格**（U+3000） |
| 列表项里按 Tab | 调整层级（Shift+Tab 提一级） | Monaco 原生 |
| 行首打 `#` | 自动补成 `# ` | 不补 |

> **为什么 `.md` 的段首按 Tab 不写进文件**：
> 按 CommonMark，空行之后缩进 4 格的内容是「**缩进代码块**」，
> GitHub 会把整段显示成代码块 —— 而你在编辑器里一点都看不出来。
> 所以 `.md` 的段首缩进改成**显示级**的（CSS `text-indent`，`moge.indentDisplay` 开启），
> 文件内容一个字都不动。
>
> 想知道哪些段落「看起来是正文、其实被缩进成了代码块」，
> 用命令 **墨阁：清除段首空格** —— 它只清普通段落的行首空白，
> 列表和代码块的缩进原样保留。

`.txt` 里也想用 Markdown 渲染？用 VS Code 自带的关联：

```jsonc
// settings.json
"files.associations": { "*.txt": "markdown" }
```

其它位置的 Tab 走 Monaco 原生行为（`moge.tabSize` / `moge.insertSpaces`）。

### 5. Markdown 实时渲染（像 Typora 那样）

打开 `.md` 时**直接看到排好版的样子**，语法标记自动藏起来：

| 语法 | 效果 |
| --- | --- |
| `# 标题` ~ `###### 标题` | 标记隐藏，字号按比例放大（h1 1.8em ~ h6 1.05em），并用行高倍数撑开行距、不会被裁；h1/h2 带下边框 |
| `**粗体**` / `__粗体__` / `*斜体*` / `~~删除线~~` | 标记隐藏，只留样式 |
| `***粗斜体***` | 标记隐藏，粗 + 斜体同时生效 |
| `` `行内代码` `` | 标记隐藏，等宽 + 浅色底。**n 个反引号**围起来也行（CommonMark 规则：里面可以有更少的反引号） |
| `[文字](地址)` | 方括号与地址隐藏，文字是主题链接色 + 下划线。地址后面带标题 `[文字](地址 "标题")` 时标题一并隐藏，且**不会混进地址里** |
| `![图](地址)` | 语法隐藏，**真正显示图片**（远程地址直接加载；相对路径按文档所在目录解析；加载失败显示 alt 文字） |
| `[![徽章](图)](地址)` | 徽章：外层链接 + 内层图片一起处理，**不会漏出 `](地址)`** |
| `> 引用` | 每行的 `>` 隐藏，整块左边框 + 斜体。**嵌套引用**（`> >`）每层的 `>` 都隐藏 |
| `- 列表` / `1. 列表` | 列表符号保留（留住列表感），整块上样式 |
| `---` 分隔线 | 文字透明，只留一条短横线 |
| 围栏代码块 | 围栏行隐藏；**整行**底色（isWholeLine 铺满整行）+ 首尾圆角 + 等宽字体 + 左右 14px 留白；**语言标签**（`js`）小徽标 + **VS Code 自带的语法高亮** |
| 表格 | 分隔行隐藏，表头加粗 + 下边框，竖线调暗 |

- 开关：设置 `moge.markdown`，或命令 **墨阁：切换 Markdown 渲染（渲染模式 / 源码模式）**；
- 字数统计按**可见文本**算（链接地址那种尾巴不算字）；
- 实现：`lib/markdown.js`（扫描器，Node 侧共用一份）+ `media/markdown-view.js`（翻译成 Monaco 装饰）+ `media/markdown.css`（样式）。

**Typora 式编辑**：**光标所在的那一行**才露出 markdown 源码（`# `、`**`、`> `、围栏、
表格分隔行……），可以直接改；光标移开，标记又藏回去变回渲染态。**只动这一行** ——
三行连着的 `**…**` 段里，光标点到一行，不会把三行的 `**` 一起变出来。

行内标记（`**`、`*`、`~~`、`` ` ``、`[]()`）是**按「块」判定**的：光标落在哪个行内语法块里，
就只露那个块 —— **同一行里有两对 `**` 时，光标在第一对里就只露第一对**，第二对照常渲染；
一对 `**` 跨了多行时，只露**光标所在那一行**的标记，其它行不动。

实现：`refreshMarkdown()` 把 `caretOffset`（`model.getOffsetAt(editor.getPosition())`）
传进 `applyMarkdown`；块级标记用 `b.setRevealLine(caretLine)`（整行都算「在块里」），
行内标记用 `b.setRevealInline()` / `b.setRevealInlineLine()`（按 `markerStart..markerEnd` 判断）。
`onDidChangeCursorSelection` 里按**偏移**（不是行号）判断要不要重算 ——
所以光标在**同一行内**从一个 `**` 走到另一个 `**`，露出的源码也会跟着换。

**跨行的强调**：`*粗\n体*` 这种强调**跨行也算**（CommonMark 允许），
但行内代码和链接**必须在一行内**（跨行的 `` ` `` 和 `[]()` 不算语法）。
实现：`lib/markdown.js` 的 `scanInlineRange()` 多了 `lineEndOf` / `crossLine` 两个参数 ——
段落块整段扫（`crossLine = true`），其它块仍逐行扫。

**Markdown 渲染后的两端对齐**：字距是按**渲染出来的**字符加的，被 `display:none` 藏起来的
标记（`**` 等）既不占宽度也不吃字距。所以补丁里数的是**可见字符数**
（`mogeVisibleCharCount()` 遍历 DOM，跳过 `display:none`、`.mtkz` 定宽空白盒、零宽字符），
而不是 `textContent` 的长度 —— 后者会把字距摊薄，行尾差 3~4px 对不齐。

**粘贴富文本自动转成 Markdown**：从 Word / 网页 / 微信复制过来的内容，粘贴进去是干净的
Markdown（标题 `#`、加粗 `**`、列表 `-`、有序列表自动编号、引用 `>`、代码块围栏、
表格转管道表、链接 `[文字](地址)`…）。剪贴板里**本来就是 Markdown 源码**时**不转**
（避免 `**加粗**` 被转义成 `\*\*加粗\*\*`）。按住 `Ctrl`（macOS `Cmd`）粘贴可强制保持原样。
实现：`lib/paste-md.js`（零依赖纯函数，主进程 / webview / 单测共用一份）。

**数学公式（KaTeX）**：引擎与字体已经内置（`media/vendor/katex/`，KaTeX 0.19.4 + 20 个 woff2），
`media/katex-loader.js` 提供**按需加载**（文档里没有公式时一个字节都不加载）。

| 写法 | 效果 |
| --- | --- |
| `$…$` | **行内**公式。渲染态只显示公式、源码完全看不见；光标进入就**就地**换成 LaTeX 源码（等宽 + 底色 + 左边一条竖线），可以直接改 |
| `$$…$$` | **块级**公式。渲染态整块居中显示；光标进入时**上面保留渲染结果、下面露出源码**（源码是文件里的真实行，改完直接生效） |

- 判定规则照 **Pandoc** 的 `tex_math_dollars`：开 `$` 后要非空白、闭 `$` 前要非空白、
  闭 `$` 后不能紧跟数字（`$100 和 $200` 是两个价格不是公式）、不跨行、`\$` 是转义。
  中文正文里 `$` 可能是价格，所以判定必须严。
- **公式里的 `*` `_` `[` `]` 不是 Markdown 语法** —— 扫描器给行内语法加了「跳过区间」，
  `$a*b*c$` 不会被解析成斜体，`$a*b$ 和 $c*d$ 的乘积` 中间的正文也不会被吃掉。
- 实现：`lib/markdown.js`（扫描）+ `media/markdown-view.js`（藏源码）+ `media/math-view.js`（KaTeX 渲染）。

> 渲染结果走 **viewZone**（Monaco 的 decoration 只能注入单行纯文本，装不下 KaTeX 的 HTML）。
> 已知的小瑕疵：块级公式在**渲染态**时，源码虽然看不见但**行高还在**（monaco 0.58 不支持把行高压成 0），
> 所以公式上方会有几行空白 —— 渲染结果被放在块的后面，空白就成了「上边距」。

**加粗行也能对齐**：Monaco 是按**正常字重**算换行点的，而 Markdown 加粗渲染出来是粗体 ——
宋体这类字体没有真正的粗体，浏览器合成出来的粗体每字要宽约 0.95px（400 字重 7.50px/字，
700 字重 8.45px/字；**汉字两者一样，都是 16px/字**）。再加上 Monaco 内部度量与浏览器渲染
有系统性偏差（实测同一段文字，Monaco 估 ~770px、浏览器渲染 806px），于是含加粗的行会
**比预估的宽** —— 整行溢出正文列、末尾的字被裁掉，而且被对齐逻辑的「保护阈值」判成病态行
直接放弃对齐。所以：

- 「保护阈值」放宽成「正文区的 12%」与「两个字宽」里**取大的那个**；
- 每字字距压缩有**上限 1.0px/字**（一行 N 字最多吸收 N px 溢出）——
  实测加粗那种情况压到 -0.74px/字就够，右边缘正好落在列边界上；
- **段落末行也压**（只压不拉）：末行本来不拉伸（保持左对齐），但太宽时同样用负字距压回正文列宽，
  避免末尾的字被裁掉。

**第五遍：复核**：前四遍是「按估计摊字距」，除数是**可见字符数**，但真正吃字距的字符数
未必等于它（隐藏的 markdown 标记不生成盒子、定宽空格 `.mtkz`、段首 `text-indent` 都不吃字距）。
所以最后量一次**实际渲染宽度**，再补一次差值 —— 这样「右边缘落在正文列边界上」才是真的，
而不是估出来的。

（实测 `AstrBot/EULA.md` 第 16 行，一行 42 个加粗拉丁字母：超宽 27px → 压回正好 780.01px。）

**折行也按「可见宽度」算**：Monaco 原生的折行只看**源文本**，不看渲染后的 DOM ——
所以被藏起来的长 URL 照样占折行位置（实测 81 字符的隐藏地址独占一整行，徽章行会散架）。
所以补丁里让折行计算把**被 `.moge-md-hide` 隐藏的字符当成零宽**：
隐藏的语法不再占宽度，行该在哪折就在哪折。

**链接 / 图片的记号位置是精确算出来的**，不靠字符特征去猜：扫描器给每个行内语法
带上 `hide`（要藏哪几段的绝对偏移）和 `children`（嵌套在里面的语法）。
所以「链接里套图片」（徽章 `[![图](i.png)](href)`）能正确处理 ——
之前会把内层图片的 `]` 当成链接的结尾，外层的 `](href)` 就漏成明文了。

> ⚠️ **远程图片会被真实加载**：CSP 的 `img-src` 放行了 `https:` / `http:`，
> 所以文档里的远程图片会向第三方服务器发请求（带 IP，可能带 Referer）。
> 这是 Typora / VS Code 预览 Markdown 的常规行为，但如果你在处理敏感文档，注意这一点。
> 相对路径经 `asWebviewUri` 转成本地资源 URI，只读你自己的文件
> （文档所在目录**和它所属的工作区目录**都在 webview 的 `localResourceRoots` 里，
> 否则本地图片会被拒 —— 工作区放行是为了支持 `../assets/a.png` 这种写法）。

**图片是怎么画出来的**：Monaco 的装饰插不了 `<img>` 元素，所以图片是这样做的：

1. 扫描器给出图片的精确范围（`hide`）和地址；
2. `media/markdown-view.js` 给这一段套一个**专属 class**（`moge-md-img-N`），
   同时在前面注入一个零宽字符当锚点；
3. 每张图的规则动态写进 `<style id="moge-md-img-style">`：
   `::after` 用 `background-image: url(...)` + `background-size: contain` 把图画出来；
4. 图片的**原始宽高**先探测一次（`new Image()`），按比例算显示尺寸，
   卡在**最高 1.4em 高 / 最宽 16em**里（不会撑爆行高，也不会被拉变形）；
5. 加载失败 → 换成「🖼 + alt 文字」的占位，不会整行空白。

相对路径按**当前文档所在目录**解析（主进程把目录的 webview URI 通过 `baseUri` 传下来）。

**编辑小逻辑**：打一个反引号 `` ` `` → 自动补成一对 `` `` ``（光标在中间，直接写行内代码）；
再打反引号会跳过闭合的那个；`[` 也会自动补 `]`（`]` 会跳过）。围栏代码块里不配对（照常单打）。
实现：`registerMarkdownEditing()` 的 `editor.addAction`（KeyCode.Backquote / BracketLeft / BracketRight）。

**行首打 `#` → 自动补成 `# `**（井号 + 空格）：Markdown 的标题记号是「井号 + 空格」，
`#标题`（没有空格）在 CommonMark 里**根本不算标题** —— 少了空格，编辑器和 GitHub 上的渲染就对不上。
所以扫描器要求井号后面必须是空格 / 制表符（否则当普通文字），编辑器也顺手帮你补上：
连着打 `#` 想写 `## ` 时，空格会跟着往后挪（`# ` → `## ` → `### `）。
代码块里不补（`#` 照常单个输入）。
实现：`registerMarkdownEditing()` 里的 `editor.onKeyDown`（看 `browserEvent.key === '#'`，
不绑具体键位，所以非美式键盘布局也对）。

**链接 Ctrl + 点击**：`links: true` + `registerLinkProvider`（从扫描结果的 `[文字](地址)` 出链接）
+ `registerLinkOpener` → `vscode.postMessage({type:'openLink'})` → 扩展侧 `vscode.env.openExternal`。

**代码块语法高亮**：`scripts/monaco-build.js` 从 `monaco-editor` 的 `languages/definitions` 里
挑了 23 种常用语言（js/ts/css/html/xml/python/shell/cpp/csharp/java/go/rust/yaml/sql/php/ruby/lua…）
打成 `media/monaco/monaco-langs.js`；`registerCodeLanguages()` 注册
`setMonarchTokensProvider`；`applyCodeHighlight()` 用 `monaco.editor.tokenize()` 拿 token
→ `moge-md-syn-<类型>` 的 inline class → markdown.css 里上色（深色主题换一套 VS Code 深色色）。
围栏行本身不参与 tokenize（` ``` ` 会被 JS 当模板字符串开头）。

> 隐藏标记用的是 `display:none`。Monaco 的光标位置是量 DOM 得到的，所以隐藏之后
> 光标 / 选区依然落在正确的地方。
> 但也正因为隐藏了，两端对齐的字距统计必须只数**可见**字符（见上面「Markdown 渲染后的两端对齐」）。

### 5.5 主题：明暗与配色是两件独立的事

设置面板「外观」下面有两栏，它们**互相独立**：

| 栏 | 选项 | 管什么 |
| --- | --- | --- |
| **明暗**（`moge.theme.mode`） | 跟随 VS Code / 暗黑 / 亮色 | 用配色预设的**哪一份**（浅色版 / 深色版） |
| **配色**（`moge.theme.palette`） | 跟随 VS Code / 墨阁 / 羊皮纸 / 水墨 / 黑白 | 编辑器的**颜色**本身 |

- 「明暗 = 跟随 VS Code」时，按 VS Code 当前是深是浅来挑预设的那一份；
- 「配色 = 跟随 VS Code」时，**完全采用 VS Code 当前的配色** ——
  不是「只跟着明暗走」，而是背景、前景、选区、当前行、行号、空白符、浮层全都跟 VS Code 用同一套值。
  （这一档下「明暗」那一栏对它无效 —— 跟的就是 VS Code 现在的样子。）

> 以前「跟随 VS Code」是把配色预设整个盖掉的（切羊皮纸没反应），
> 现在两件事分开了：**明暗跟着 VS Code，配色照你选的来**。
> 想继续要「和 VS Code 一模一样」，把配色那一栏选成「跟随 VS Code」。

- VS Code 不给扩展 API 读主题颜色，但 webview 里那些 `--vscode-*` 变量是活的，换主题它们就变；
- 换 VS Code 主题 → 编辑器立刻跟着变（不需要重开文件）。

> ⚠️ Monaco 的主题颜色**只认 hex**（`#rgb` / `#rrggbb` / `#rrggbbaa`）。
> 喂给它 `transparent` 或 `rgba()`，它会解析失败并把当前行画成刺眼的红 ——
> 所以这里统一把颜色转成 hex 再交给它（`toHexColor`）。

### 6. Ctrl + 滚轮缩放

`Ctrl`（macOS 是 `⌘`）+ 鼠标滚轮缩放文字大小，和 VS Code 一样。

- 倍率**按文件记住**（和正文列宽度一样存在 webview state 里）；
- 面板的字号右边会显示当前倍率（如 `×1.2`）；
- 想要「**跟随 VS Code**」：打开 `moge.zoomSyncToVSCode`，
  缩放时会同步改 VS Code 自己的 `editor.fontSize`，旁边的原生编辑器也跟着变；
- 不想跟就关掉（默认关），墨阁的缩放只影响自己。

### 7. 命令

命令面板（`Ctrl+Shift+P`）里搜「墨阁」：

| 命令 | 说明 |
| --- | --- |
| 墨阁：切换满行两端对齐 | 快捷键 `Ctrl+Alt+J` |
| 墨阁：切换打字机模式 | 快捷键 `Ctrl+Alt+T`：打开时把光标行放到视窗正中，之后固定在这个相对高度 |
| 墨阁：切换编辑器明暗模式 | 跟随 VS Code → 暗黑 → 亮色（决定用配色预设的哪一份） |
| 墨阁：切换编辑器配色 | 跟随 VS Code → 墨阁 → 羊皮纸 → 水墨 → 黑白 |
| 墨阁：清除段首空格 | 把**普通段落**的行首空格 / 制表符 / 全角空格去掉（列表 / 代码块 / 引用的缩进原样保留） |
| 墨阁：用墨阁编辑器打开 | **就地切换**当前文件到墨阁编辑器（`.md` / `.txt` 打开时，**编辑器标题栏右上角**有这颗钢笔图标） |
| 墨阁：放大 / 缩小字号 | |
| 墨阁：查看字数统计 | 发一条通知（字数 / 字符数 / 段落数 / 行数 / 选区 / 今日新增） |
| 墨阁：把 .md / .txt 的默认编辑器设为墨阁 | |

> **标题栏那颗钢笔图标是「就地切换」，不是「新开一个」**：
> VS Code 的 `vscode.openWith` 只会新开一个标签，直接用的话同一个文件会同时开着
> 「原生编辑器」和「墨阁编辑器」两个。所以这里先记住原来那个标签，
> 用墨阁打开之后把旧的关掉，焦点留在墨阁上。
> 已经有一个墨阁编辑器开着这个文件时，就直接切过去（连新开都不新开）。
> 实现：`findTabsByUri()` 找标签 + `vscode.window.tabGroups.close(tab, preserveFocus)` 关旧的
> （`TabGroup` 本身没有 `close()` 方法，要用 `tabGroups.close()`）。

**打字机模式是「锚点式」的**：打开时把光标行放到视窗**正中**；之后编辑（光标上下移动），
光标在视窗里的**上下相对位置不变**（scrollTop 跟着走，不会漂）；你自己小小滚一下，
就以**滚动后的位置**为新的锚点，接着保持那个高度。
实现：`typewriterAnchor`（px：光标行顶到视口顶的距离）+ `onDidScrollChange` 里重记锚点。

状态栏右侧常驻 **字数 + 字符数**（有选区补「选 N」，设了每日目标再补「今日 x/y」），
悬浮展开全部明细；**点击发一条通知**（`文件名 · 字数 1,234 · 字符 2,345 · 段落 12 · 行 40`），
通知里还有「复制统计」「查看每日目标」两个按钮。
口径与网页版一致：**汉字逐字计 1，英文 / 数字按词计 1，标点与空白不计**。

> 状态栏只在**墨阁编辑器是当前活动编辑器**时显示；
> 切到别的编辑器它就藏起来（不会拿旧文件的数据来烦你）。

### 8. 设置项

全部在 `moge.*` 下（`Ctrl+,` 搜「墨阁」）：

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `moge.justify` | `true` | 满行两端对齐 |
| `moge.fontFamily` | `serif` | `serif` / `sans` |
| `moge.fontSize` | `16` | 字号（px） |
| `moge.lineHeight` | `1.85` | 行高倍数 |
| `moge.indentChars` | `2` | 段首缩进（**按汉字算**）：纯文本里光标在段落最前面按 Tab 插入这么多个**全角空格** |
| `moge.indentDisplay` | `false` | 显示级段首缩进：Markdown 普通段落首行缩进这么多（**只影响显示，不写进文件**） |
| `moge.markdown` | `true` | Markdown 实时渲染（隐藏语法标记，像 Typora 那样）；**只对 Markdown 文件生效** |
| `moge.dailyGoal` | `0` | 每日目标字数（0 = 不设）；状态栏与面板会显示今日进度 |
| `moge.typewriter` | `false` | 打字机模式 |
| `moge.theme.mode` | `vscode` | 明暗模式：`vscode` 跟随 VS Code（按它是深是浅来选预设的那一份）/ `dark` 强制暗黑 / `light` 强制亮色 |
| `moge.theme.palette` | `moge` | 配色预设：`vscode` 跟随 VS Code（完全用 VS Code 当前的配色）/ `moge` 墨阁 / `paper` 羊皮纸 / `ink` 水墨 / `mono` 黑白 |
| `moge.theme.background` | 空 | 背景色覆盖（留空 = 用预设） |
| `moge.theme.foreground` | 空 | 文字色覆盖 |
| `moge.theme.cursor` | 空 | 光标色覆盖 |
| `moge.theme.selection` | 空 | 选区底色覆盖 |
| `moge.theme.lineHighlight` | 空 | 当前行高亮覆盖 |
| `moge.theme.gutter` | 空 | 行号色覆盖 |
| `moge.theme.whitespace` | 空 | 空白字符色覆盖 |
| `moge.theme.widgetBackground` | 空 | 浮层底色覆盖（查找 / 悬浮提示） |
| `moge.theme.widgetBorder` | 空 | 浮层边框色覆盖 |
| `moge.wordWrap` | `true` | 自动换行 |
| `moge.wordBreak` | `normal` | 中文断行 |
| `moge.tabSize` | `4` | 缩进宽度（Tab 键 / 自动缩进用多少空格）；**默认跟随 VS Code 时这一项不生效**，在面板里改它会自动关掉跟随 |
| `moge.followVSCodeIndent` | `true` | 缩进跟随 VS Code 自己的 `editor.tabSize` / `insertSpaces`（改 VS Code 的设置也会实时生效） |
| `moge.insertSpaces` | `true` | 按 Tab 插空格（关掉就插制表符） |
| `moge.spaceWidth` | `half` | 一个空格多大：`half` = 0.5 个汉字（中文排版习惯）/ `latin` = 跟随拉丁字体（更窄） |
| `moge.mouseWheelZoom` | `true` | Ctrl（macOS 是 ⌘）+ 滚轮缩放文字 |
| `moge.zoomSyncToVSCode` | `false` | 缩放时同步改 VS Code 的 `editor.fontSize`（「跟随 VS Code」） |
| `moge.showWhitespace` | `selection` | 空白字符显示 |
| `moge.contentWidth` | `780` | **文字区**宽度（px，**不含**行号那一块）；0 = 满宽铺满 |

> **删掉的设置**（以前在列，其实没效果或与说明不符）：
> `language`（没有 markdown 高亮，只是换了个未知语言 id）、
> `detectIndentation`（模型是我们自建的，探测不生效）、
> `trimAutoWhitespace` / `insertFinalNewline`（Monaco 的同名选项与说明不符，
> 这两件事交给 VS Code 自己的 `files.trimTrailingWhitespace` / `files.insertFinalNewline`）、
> `guides` / `columnSelection` / `bracketPairColorization`（写作用不到）。

---

## 实现要点

### Monaco 补丁（8 处）

`scripts/monaco-patch.js` 一共打 **8 处**补丁（按上游文件分）：

| # | 上游文件 | 改了什么 |
| --- | --- | --- |
| A | `common/config/editorOptions.js` | 新增 `justifyWrappedLines` 选项（墨阁自己的，两端对齐的总开关） |
| B | `viewParts/viewLines/viewLineOptions.js` | 把选项值带进渲染层，并参与 `equals()`（配置变了行才重建） |
| C | `viewParts/viewLines/viewLine.js` | 满行不走等宽字快速路径（那条路径不认 `letter-spacing`）；行尾句末标点单独成一个 token（`moge-justify-punctuation`），只给这个 token 加负字距补偿 |
| D | `viewParts/viewLines/viewLines.js` | **两端对齐主体**（约 330 行）：收集可见行 → 清旧字距 → 量自然宽度 → 写 `letter-spacing` → 复核一遍 |
| E | `viewParts/selections/selections.js` | 选区高亮片左右各外扩 2px（`MOGE_SELECTION_PADDING`） |
| F1 | `common/viewModel/viewModelLines.js` | 收集被藏起来的字符区间（`moge-md-hide`），交给折行计算 |
| F2 | `browser/view/domLineBreaksComputer.js` | 折行用的离屏 DOM 里，把隐藏区间包成 `display:none` 的 span（**隐藏字符当零宽**） |
| F3 | `common/viewModel/viewModelImpl.js` | 装饰变化时触发重新折行（`onHiddenRangesChanged`） |

其中与**折行 / 对齐**相关的细节：

- 折行点按**渲染后的可见宽度**算（被 `display:none` 藏起来的标记当零宽）；
- 两端对齐按**可见字符数**算字距（跳过 `display:none`、`.mtkz` 定宽空白盒、零宽字符）；
- 加粗行（合成粗体比正常字重略宽）的溢出保护阈值取「正文区 12%」与「两个字宽」的较大者，
  段落末行也允许用负字距压回正文列宽；
- 字距压缩每字最多 1.0px（有边界，见「已知限制」）；
- 收尾还有一遍**复核**：量一次实际渲染宽度再补差值（真正吃字距的字符数未必等于可见字符数）；
- **代码块 / 标题 / 分隔线不参与对齐**（它们各有自己的宽度口径）；
- 压不回来的行（仍超宽）会打上 `data-moge-overflow="1"`，可观测。

### 主题：明暗与配色分开

编辑器的主题由两个**互相独立**的设置决定：

1. **明暗**（`moge.theme.mode`）：`vscode`（跟随 VS Code 当前是深是浅）/ `dark` / `light` ——
   它只决定用配色预设的哪一份（浅色版 / 深色版）；
2. **配色预设**（`moge.theme.palette`）：墨阁（纯白纯黑）、羊皮纸（暖白深褐）、水墨（中性高对比）、
   黑白（极简），每套都带亮 / 暗两份；外加一档 `vscode` = **完全采用 VS Code 当前的配色**
   （背景、前景、选区、当前行、行号、空白符、浮层全都跟 VS Code 用同一套值）；
3. **单项覆盖**：`moge.theme.background` 等 9 项，留空 = 用预设，填了就压过预设。

> 「明暗 = 跟随 VS Code」**不会**再把配色预设盖掉 —— 切羊皮纸是有效果的。
> 想继续要「和 VS Code 一模一样」，把**配色**那一栏选成「跟随 VS Code」。

实现上不预先定义一堆主题，而是每次设置变化时**现算一张颜色表**（预设 → 覆盖），
再 `monaco.editor.defineTheme('moge-user', …)` + `monaco.editor.setTheme('moge-user')`。
好处：加配色只要往 `PALETTES` 里加一份，不用发版。

### 原生缩进（空格 / Tab）

缩进不再用「注入文本假缩进」，而是**Monaco 原生机制**：

- `moge.followVSCodeIndent`（默认开）—— 缩进跟随 VS Code 的 `editor.tabSize` / `editor.insertSpaces`；
  关掉它才用下面两项；
- `moge.tabSize`（2 / 4 / 8）—— Tab 键与自动缩进用多少空格（仅在「不跟随 VS Code」时生效）；
- `moge.insertSpaces` —— Tab 键插空格（`true`）还是制表符（`false`）（同上）。

> **没有**「自动探测文件里已有缩进」这个开关 —— 早期版本有，已删。

改设置时除了 `editor.updateOptions()`，还会同步 `model.updateOptions()`
（Monaco 把 tabSize / insertSpaces 存在**模型**上，只改编辑器选项不生效）。

### 居中正文列 + 可拖拽边缘

正文列是**居中的定宽文字区**（默认 780px，范围 420–1240px）；它住在一个更宽的**编辑器框**
（`.moge-frame`）里，框比正文列宽出「行号 + 滚动条」。左右各挂一条 10px 宽的把手：

- 拖拽把手 → 实时改列宽（Monaco 的 `automaticLayout` 跟着重排）；
- **双击把手** → 复位到默认宽度；
- 宽度记在 webview 的 state 里（`vscode.setState`），跟着这个文件走；
- `moge.contentWidth = 0` → 编辑器框铺满整个窗口（行号照样在左边），
  文字区 = 窗口宽 − 行号 − 滚动条。
- **正文列的宽度不含行号**：行号（`contentLeft`，约 71~77px）挂在正文列**左边**的那片空白里，
  不再吃正文列自己的宽度。所以你拖出来的那个数（780）就是**文字区**的宽度。
- 编辑器框 = 正文列宽 + 行号宽 + 滚动条宽（`applyGutterShift()` + CSS），
  行号挂在正文列**左边**的空白里，正文列在窗口里居中，右边因此自然多出一份空白
  （实测右边留白 353px vs 左边留白 276px，差值正好是行号宽 77px）。
- **窗口比正文列还窄时**：编辑器框铺满整个窗口（`left = 0`），正文列被挤窄一点
  （Monaco 按可用宽度折行），行号仍在框内的左边。

### 自定义编辑器 + 双向同步

扩展注册 `customEditors`（viewType `moge.editor`，priority `option`），
webview 里跑真正的 Monaco。同步策略：

- **webview → 文档**：webview 报全文，主进程用**公共前后缀裁剪**算出最小替换，
  再 `applyEdit` —— 这样光标位置与撤销粒度都不丢（不是「整篇替换」）。
- **文档 → webview**：文档被外部改动时（撤销、另开编辑器改、Git 冲突）把全文推回 webview。
- **不回环**：自己刚写进去的内容靠 `appliedQueue` 认领，
  文档变更事件回来时先认领再决定要不要回推。

**会话 epoch**：主进程给每个 webview 会话发一个随机 `epoch`，随 `init` 下发。
webview 只认带**当前 epoch** 的 `edit`，旧会话的迟到消息直接丢弃 ——
webview 重载时，旧脚本在卸载前 flush 出的编辑不会盖到新会话上。
webview 在 `init` 完成前**不发**编辑，只缓冲本地视角；`init` 到达后用 `initAck` 对账
（本地有改动就把全文带回去，没有就只回执，让主进程核对文档有没有被外部改过）。

**换行符归一化**：Monaco 的 `model.getValue()` 返回 LF 规范化的文本，
而 VS Code 文档的 `getText()` 用它真实的 EOL（可能是 CRLF）。
两边直接比较会把「每一次换行」都当成改动 → 一次按键变成整篇替换（撤销粒度丢失、换行符被改）。
所以比较前先统一到 LF，算出最小替换后再按文档的真实 EOL 写回。

### 为什么用 ESM 具名导入拿 Monaco

打过补丁的 Monaco 产物只在**有 AMD loader** 的环境里才会挂 `globalThis.monaco`；
webview 里没有 AMD，所以一律 `await import('./monaco/monaco.esm.js')` 取具名导出
（`editor` / `languages` / `Range` / `Uri` …）。

worker 也得自己指：`globalThis.MonacoEnvironment.getWorkerUrl` 在模块末尾会被产物覆盖，
所以 import 之后再指回 webview 里的 `editor.worker.js`。

### CSP

webview 的 CSP 显式放开同源脚本与 worker：

```
default-src 'none';
img-src <cspSource> data: https: http:;
style-src <cspSource> 'unsafe-inline';
font-src <cspSource> data: [KaTeX 字体来源];
script-src <cspSource> 'nonce-…';
worker-src <cspSource> blob:;
connect-src <cspSource> blob:;
```

> `img-src` 放行了 `https:` / `http:` —— 否则文档里的远程图片（徽章之类）加载不出来。
> 代价是**打开含远程图片的文档会向那些站点发请求**（带 IP，可能带 Referer）。
> 这是 Typora / VS Code 预览 Markdown 的常规行为，处理敏感文档时要注意。
> 相对路径的图片经 `asWebviewUri` 转成本地资源 URI，只读你自己的文件。
> `font-src` 在有 KaTeX 时会多一个字体来源（与 Monaco 同源，通常就是 `<cspSource>`）。

> **许可**：本扩展是 MIT（见仓库根目录的 `LICENSE`）。
> 内含**修改过的 Monaco**（MIT），它的许可证与第三方声明
> 一并打进 `.vsix`（`media/monaco/LICENSE`、`media/monaco/ThirdPartyNotices.txt`）。
> 内含 **KaTeX 0.19.4**（MIT）与它的字体（SIL OFL 1.1），
> 声明单独放（`media/vendor/katex/LICENSE`、`media/vendor/katex/ThirdPartyNotices.txt`），
> 不与 Monaco 的声明混在一起。

---

## 目录

```
moge-editor/
├── package.json            扩展清单（customEditors / 命令 / moge.* 设置）
├── LICENSE                 MIT（本扩展）
├── extension.js            主进程：文档 ⇄ webview 双向同步、命令、状态栏字数
├── lib/
│   ├── count-words.js      统一字数算法
│   ├── word-stats.js       字数口径 + 「今日新增」的净增算法（按天存一份）
│   ├── sync-protocol.js    同步协议：串行队列、空事件识别、最小替换、换行符归一化、停顿合并
│   ├── paste-md.js         富文本 HTML → Markdown（零依赖，纯函数，主进程/webview/单测共用）
│   └── markdown.js         Markdown 扫描器（与 webview 共用一份）
├── media/
│   ├── moge-editor.js      webview 侧：加载 Monaco、拼写作向选项、打字机、主题、居中正文列
│   ├── moge-editor.css     webview 样式（正文列 / 拖拽把手 / 设置面板）
│   ├── moge-icon.svg       墨阁字形（浅色主题用）
│   ├── moge-icon-dark.svg  墨阁字形（深色主题用）
│   ├── moge-icon.png       扩展图标（市场用）
│   ├── markdown-view.js    把扫描结果翻译成 Monaco 装饰
│   ├── markdown.css        Markdown 渲染样式
│   ├── math-view.js        数学公式的渲染（KaTeX → viewZone）
│   ├── count-words.js      同一份字数算法（webview 侧统计用）
│   ├── katex-loader.js     KaTeX 按需加载器（用到公式时才拉）
│   ├── vendor/katex/       KaTeX 0.19.4 + woff2 字体 + 许可（MIT + SIL OFL 1.1）
│   └── monaco/             从 monaco-editor-core 打补丁构建的 Monaco（构建产物，不进 git）
├── scripts/
│   ├── monaco-patch.js     ★ 给 monaco-editor-core 打「满行两端对齐」补丁（8 处）
│   ├── monaco-build.js     ★ 用 esbuild 打成 media/monaco/monaco.esm.js
│   ├── sync-assets.js      打补丁 + 构建 + 同步字数算法
│   ├── package.js          零依赖 .vsix 打包器（自己写的 zip）
│   └── run-electron-check.js 用 Electron 跑真浏览器检查
├── tsconfig.json           主进程的类型检查配置
├── tsconfig.webview.json   webview 侧的类型检查配置
└── test/
    ├── verify.js           离线自检（桩 vscode API）
    ├── markdown-test.js    扫描器单测（纯 Node）
    ├── word-stats-test.js  字数与「今日新增」单测
    ├── sync-protocol-test.js 同步协议单测
    ├── paste-md-test.js    富文本转 Markdown 单测（纯 Node）
    ├── harness.js          模拟 webview 的测试页
    └── electron-check.cjs  真浏览器检查（量 DOM：拉伸、缩进、设置是否生效、markdown 渲染）
```

## 已知限制

- **内核来自 monaco-editor-core，所以没有任何语言定义**：
  Markdown **没有语法高亮 / 大纲**（围栏代码块里的语法高亮是单独打包进去的）。
  要语言服务的话得换回完整的 `monaco-editor`（主包会大 400KB，且语言服务本身还有 12MB）。
- **数学公式的已知限制**：
  - 判定规则照 Pandoc，`花了 $100 买了 $200 的东西` 这种中文句式会被当成公式
    （两个 `$` 都合法）—— 写 `\$` 即可。
  - 行内公式的编辑态是**就地换源码**（Typora 式），不是「下方另起一行」——
    行内公式只有一行，要「下方多一行」就得用 `contenteditable`，
    那样输入法 / 撤销栈 / 选区 / 复制粘贴全要重写。
  - 块级公式在**渲染态**时源码看不见但**行高还在**（monaco 0.58 不支持把行高压成 0），
    公式上方会有几行空白。
- 打包的 Monaco 里 `useGpu` 渲染路径下两端对齐不生效（补丁需要 DOM 测量），
  VS Code 的 webview 走的是 DOM 路径，没问题。
- **满行两端对齐是「均匀字距补偿」**，不是 Knuth-Plass 最优断行：
  一行全是汉字时，整行字距会略微变宽。详见 writer 仓库的 `docs/typescript-justify.md`。
- **加粗行的溢出有上限**：每字最多压 1.0px 字距，一行 N 字最多吸收 N px 的溢出。
  溢出超过这个量（极端情况：整行都是加粗的超长英文单词）时末尾仍会被裁，
  靠换字体 / 缩小字号解决 —— 硬压字距只会让整行挤成一团。
