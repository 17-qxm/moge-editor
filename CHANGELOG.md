# 更新日志

## 0.2.0

### 内核换成 monaco-editor-core

- Monaco 改从 **[monaco-editor-core](https://www.npmjs.com/package/monaco-editor-core)** 构建：
  只要编辑器内核，不要 90 种语言定义，也不需要 json/css/html/ts 的语言服务
  —— 主包 4.19MB（比完整 `monaco-editor` 小 400KB），中文界面字符串照旧。
- 补丁脚本兼容两种源码布局（`export class Foo` 与 `class Foo … export { Foo }`），
  插入模块级常量时不会把 `export` 和类拆开。
- 打包改成仓库自带的零依赖打包器（`scripts/package.js`，自己写的 zip），不再需要 vsce。

### 修「设置项改了不生效」

- 所有 `moge.*` 设置项都会在 VS Code 设置界面改动后**立刻**作用到编辑器
  （webview 收到 settings 消息后重算选项 / 主题 / 缩进 / 空格宽度）。
- 加了两条自动检查，防止以后再退化：
  - `npm run verify`：**每一个设置项都必须被 extension.js 读到**（漏读直接测试失败）；
  - `npm run check:webview`：改字号 16 → 22 后**量 DOM 确认编辑器真的变了**。

### 设置项

- `moge.tabSize` 默认改成 **4**；新增 `moge.followVSCodeIndent`（默认开）——
  缩进直接跟随 VS Code 自己的 `editor.tabSize` / `insertSpaces` / `detectIndentation`。
- 新增 `moge.spaceWidth`：**一个空格 = 0.5 个汉字**（用 `word-spacing` 强制补足，
  不依赖机器上有没有装半角空格字体），另一档 `latin` 跟随拉丁字体（更窄）。
- `moge.indentChars`（假段首缩进）标记为废弃。

## 0.1.0

- 首个版本：webview 里跑打过补丁的 Monaco，作为 .txt / .md 的自定义编辑器。
  满行两端对齐、居中正文列（可拖拽边缘）、打字机模式、独立配色主题、状态栏字数统计。
