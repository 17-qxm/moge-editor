# 墨阁编辑器（VS Code 扩展）

**让 VS Code 自己变成一个能安心写字的编辑器。**

> 零依赖：不自带编辑器内核，不引入任何 npm 包。
> VS Code 的编辑器本来就是 Monaco，扩展只负责把它调成写作向。

---

## 为什么这样设计

早期版本把「打过补丁的 Monaco」（含满行两端对齐）整份塞进 webview 里跑，
4.6MB 的内核、要自己同步版本、打包体积大。

现在改成：**用 VS Code 自己的编辑器**，扩展只做三件事——

1. 把 VS Code 的**原生设置**调成写作向（写进语言级设置 `[markdown]` / `[plaintext]`）；
2. 提供原生 API 能做的写作功能（打字机模式、字数统计、清除段首空格……）；
3. 附带两套配色主题（墨阁白昼 / 墨阁黑夜）。

好处：没有第二套内核、不用管 Monaco 版本、扩展本体只有 **16KB**，
而且所有排版项都能在 VS Code 的设置界面里逐项微调 —— 不需要经过我们。

## 功能

### 1. 写作排版（一键套用 / 撤销）

命令：**墨阁：应用写作排版到 .md / .txt**（撤销：**墨阁：撤销写作排版**）。
第一次打开 `.md` / `.txt` 时会主动问你要不要套用。

套用的是这些 VS Code 原生设置（以 `[markdown]` / `[plaintext]` 语言级覆盖写入）：

| 项 | 值 |
| --- | --- |
| 自动换行 | `on`，**续行不缩进**（`wrappingIndent: none`）、`advanced` 策略 |
| 中文分词符 | `，。！？；：、（）【】《》〈〉“”‘’…—～` 并上 ASCII 分词集（双击能选中整段中文） |
| 引号 / 括号自动配对 | `never`（中文里手打「」更准） |
| 自动包裹 / 括号匹配 / 括号配色 | `never` / `never` / 关 |
| 补全、提示、hover、内联提示、代码镜头 | 全关 |
| minimap、字形边距、概览标尺、装饰线 | 全关 |
| 当前行高亮 | `line`；选区高亮、词条高亮 | 关 |
| 光标 | 平滑闪烁 + 平滑移动动画 |
| 滚动 | 平滑滚动、不滚过末行、缩略条 10px |
| 字体 | 宋体族（`Songti SC` → `Source Han Serif SC` → `Noto Serif CJK SC` → `STSong` → `SimSun`） |
| 字号 / 行高 | 16px / 1.85 倍（可在设置里改） |
| 缩进 | Tab 插 4 个空格（可改成制表符 / 2 / 8） |
| 粘性滚动 | 开 |

### 2. 打字机模式

命令 **墨阁：切换打字机模式**（`Ctrl+Alt+T`）：光标所在行始终停在视窗靠上位置，
写长文时视线不用跟着跑。

### 3. 字数统计（状态栏）

状态栏右侧常驻 **字数**，口径与网页版一致：**汉字逐字计 1，英文 / 数字按词计 1，标点与空白不计**。

- 有选区时显示 `选 N`；
- 设了每日目标（`moge.dailyGoal`）时显示 `今日 320/1000`，达标后状态栏变黄；
- 悬浮展开：字数 / 字符数 / 段落数 / 行数 / 今日新增；
- 命令 **墨阁：查看字数统计**（`Ctrl+Alt+W`）。

「今日新增」按「文件 × 日期」记在扩展的全局状态里，只累计净增加。

### 4. 清除段首空格

命令 **墨阁：清除段首空格**：把每一行行首的空格 / 制表符 / 全角空格去掉（真删文件内容）。

### 5. 配色主题

内置 **墨阁白昼** / **墨阁黑夜** 两套主题（编辑器配色 + 侧边栏 + 活动栏）。
命令 **墨阁：切换主题** 在「跟随 VS Code / 白昼 / 黑夜」之间轮换。

### 6. 编辑器右上角的设置按钮

打开 `.md` / `.txt` 时，编辑器标题栏右上角会出现一个**齿轮**，
点一下直接跳到 VS Code 的设置页并过滤到「墨阁编辑器」。

---

## 安装

从源码打包（零依赖，不需要 vsce）：

```bash
git clone https://github.com/17-qxm/moge-editor.git
cd moge-editor
npm run package          # 产出 moge-editor-0.2.0.vsix
code --install-extension moge-editor-0.2.0.vsix
```

开发模式加载：

```bash
code --extensionDevelopmentPath=D:/path/to/moge-editor
```

自检：

```bash
npm run verify           # 离线自检（桩 VS Code API，不启动 VS Code）
```

## 设置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `moge.writingProfile` | `true` | 打开 .md / .txt 时提示套用写作排版 |
| `moge.typewriter` | `false` | 打字机模式 |
| `moge.fontFamily` | `serif` | `serif` / `sans` |
| `moge.fontSize` | `16` | 字号（px） |
| `moge.lineHeight` | `1.85` | 行高倍数 |
| `moge.tabSize` | `4` | 缩进宽度（2 / 4 / 8） |
| `moge.insertSpaces` | `true` | Tab 插空格（关掉就插制表符） |
| `moge.detectIndentation` | `false` | 自动探测文件里的缩进方式 |
| `moge.dailyGoal` | `0` | 每日目标字数（0 = 不设） |
| `moge.theme` | `auto` | `auto` / 墨阁白昼 / 墨阁黑夜 |

## 已知限制

- **满行两端对齐做不了**。那需要改 Monaco 的渲染层，而 VS Code 不给扩展
  「改自己的编辑器」的口子 —— 原生编辑器没有 `justify` 这个选项。
  如果你确实需要它，本仓库的 `feat/webview-monaco` 分支留着一份
  「自带补丁版 Monaco + webview 编辑器」的实现（那是另一条路线：自带 4.6MB 内核）。
- 写作排版是**语言级覆盖**：会写进工作区的 `.vscode/settings.json`，
  用 **墨阁：撤销写作排版** 可以清掉。
- 段首缩进没有做（那种「只显示不落盘」的假缩进会和真实缩进打架）；
  要清掉文件里已有的段首空格，用 **墨阁：清除段首空格**。

## 目录

```
moge-editor/
├── package.json          扩展清单（命令 / 菜单 / 主题 / moge.* 设置）
├── extension.js          主进程：写作排版、打字机、字数统计、命令
├── lib/count-words.js    统一字数算法（与网页版同口径）
├── themes/
│   ├── moge-light.json   墨阁白昼
│   └── moge-dark.json    墨阁黑夜
├── scripts/package.js    零依赖 .vsix 打包器（自己写的 zip）
└── test/verify.js        离线自检（桩 VS Code API）
```

## 许可证

MIT
