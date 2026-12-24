# 任务说明：右上角「设置按钮」与「设置面板」要长成一个东西

> 这份说明是交给实现者的自包含任务书。看完就能直接动手，不需要再问背景。

---

## 1. 背景

这是「墨阁编辑器」VS Code 扩展的 **webview 侧界面**（Monaco 编辑器跑在一个 webview 里）。

- 仓库：`D:\code\writer\vscode-extension`
- 相关文件：
  - `media/moge-editor.js` —— webview 逻辑（`createToolbar()` 在 706 行附近，`buildPanel()` 在 850 行附近）
  - `media/moge-editor.css` —— webview 样式（`.moge-toolbar` / `.moge-toolbar-btn` / `.moge-panel` 在 63–140 行）
- webview 里还有一个 `.moge-frame`（居中正文列，780px）和 `.moge-handle`（左右拖拽把手），**本次不要动它们**。

右上角那颗「墨阁」图标按钮，点一下会展开设置面板（`.moge-panel`），再点一下收回。

---

## 2. 用户要什么（原文）

> 「那个编辑器里面的设置小按钮 能不能让它更大一些，有一点违和，
> 然后就是让这个按钮和边缘和这个卡片的边缘是一个，懂吗」

拆成两条硬需求：

1. **按钮更大**（现在 36×32 仍嫌小 / 与正文比例不协调 —— "违和"）。
2. **按钮和卡片的边缘是「一个」**：展开时，那颗按钮和卡片**看起来是同一个形状的两部分**，
   不是「一个方块压在另一个方块上」。

用户口述的验收感受是：**看不出按钮是后加的一个独立控件，而是卡片右上角本来就有的一块**。

---

## 3. 现在的实现（事实，别猜）

DOM（`createToolbar` 里）：

```html
<div class="moge-toolbar">          <!-- 零尺寸定位锚点：position:absolute; top:4px; right:12px; width:0; height:0 -->
  <button class="moge-toolbar-btn">…钢笔字形 SVG…</button>   <!-- position:absolute; top:0; right:0; 36×32 -->
  <div class="moge-panel">          <!-- position:absolute; top:0; right:0; width:244px -->
    <div class="moge-panel-head">…标题「墨阁」…</div>
    <div class="moge-panel-body">…一堆开关/下拉…</div>
  </div>
</div>
```

开关逻辑：`btn.click()` → `panel.classList.toggle('moge-panel-open')` + `bar.classList.toggle('moge-toolbar-open', open)`。

关键 CSS 数值：

| 元素 | 现在 |
| --- | --- |
| `.moge-toolbar` | 零尺寸锚点，`top:4px; right:12px` |
| `.moge-toolbar-btn` | `top:0; right:0; 36×32; border-radius:8px; border:1px solid transparent;` |
| `.moge-toolbar-open .moge-toolbar-btn` | `top:-1px; right:-1px; border-radius:11px 0 0 0; background:var(--vscode-editorWidget-background)` |
| `.moge-panel` | `top:0; right:0; width:244px; border:1px solid var(--vscode-panel-border); border-radius:12px; background:var(--vscode-editorWidget-background); box-shadow:0 12px 34px rgba(0,0,0,.26), 0 0 0 1px rgba(128,128,128,.16)` |
| `.moge-panel`（收起态） | `opacity:0; transform:scale(0.14); transform-origin:top right; visibility:hidden` |

实测对齐：按钮 `right=1075 / top=3`，卡片 `right=1074 / top=4`（1px 差，用来盖住边框）。

---

## 4. 为什么现在还是「两个东西」

这是**上一版没解决的问题**，务必绕开：

1. **卡片的描边还在按钮下面绕了一圈**。卡片用 `border` 属性画外框，
   按钮只是「盖」在角上（靠 `top/right:-1px`），卡片自己的那 1px 边框线仍然从按钮底下穿过去 →
   视觉上永远有接缝。
2. **两者的圆角对不上**：卡片 12px、按钮 11px，且按钮只圆了右上角，
   卡片那个被切掉的角并没有真的「消失」。
3. **底色可能不一致**：卡片用 `--vscode-editorWidget-background`，
   按钮展开态也用同一个变量 ✓，但 VS Code 某些主题里
   `--vscode-editorWidget-background` 与 `--vscode-editor-background` 不同，
   按钮那块就会是一块异色。
4. **按钮高度和卡片头部高度对不上**（32px vs 头部 ~34px），
   按钮的底边会在头部里留下一道错位。
5. **展开态按钮 hover 会变色**（`.moge-toolbar-open .moge-toolbar-btn:hover`），
   鼠标一放上去那块就「裂开」。

---

## 5. 目标效果（示意）

```
收起态（就一颗按钮）            展开态（一个整体）

        ┌──────┐                ┌────────────────────────┐
        │  ✒   │                │ 墨阁                  ✒│  ← 按钮是卡片右上角的一块
        └──────┘                ├────────────────────────┤
                                 │ 满行两端对齐      ( ● ) │
                                 │ 打字机模式        ( ○ ) │
                                 └────────────────────────┘
                                   ↑ 外轮廓连续、看不出接缝
```

要点：

- 展开态下，按钮**和卡片共享同一条外轮廓**（顶部那条线、右侧那条线、左上/左下圆角连续）；
- 按钮区域**没有多余的描边穿过**；
- 按钮底色与卡片完全一致（同一个 CSS 变量），鼠标悬停时也不会变色脱离；
- 按钮与卡片的**边界只有一条**，不是两条。

---

## 6. 实现方案（三选一，推荐 A）

### 方案 A（推荐）：卡片不用 `border` 画外框，改用 `box-shadow` 画描边

把卡片的 1px 外框从 `border` 换成 `box-shadow: 0 0 0 1px <描边色>`（画在盒子**外侧**），
再把按钮做成卡片右上角的「挖角」：

```css
.moge-panel {
  border: none;                                  /* 外框交给 box-shadow */
  box-shadow: 0 12px 34px rgba(0,0,0,.26),
              0 0 0 1px var(--vscode-panel-border, rgba(128,128,128,.35));
  border-radius: 12px;
}
.moge-toolbar-open .moge-toolbar-btn {
  top: -1px; right: -1px;
  width: 44px; height: 36px;                    /* 和卡片头部一行齐平 */
  border: none;
  border-radius: 11px 0 0 0;                    /* 只有右上角圆角，和卡片圆角一致 */
  background: var(--vscode-editorWidget-background, #fff);
  box-shadow: 0 0 0 1px var(--vscode-panel-border, rgba(128,128,128,.35)); /* 把描边补回按钮这一段 */
}
```

关键点：按钮自己**补上那一段描边**（box-shadow），卡片不画 border → 两段描边首尾相接、没有交叠。

### 方案 B：按钮真的长在卡片头部里

把 `<button>` 移进 `.moge-panel-head`（header 用 flex：标题左、按钮右），
按钮与头部同一行同一底色 → 天然一体。代价：收起时的「缩放动画」会把按钮一起缩掉，
需要给按钮内部再套一层元素做反向缩放（`transform: scale(7)`）来保持字形大小，
或者干脆放弃 morph、改成淡入淡出。

### 方案 C：只做对齐，不改结构

保持两个盒子，但让按钮的**右边缘 = 卡片的右边缘**、**上边缘 = 卡片的上边缘**（用整数像素，不要 -1px 偏移），
按钮高度 = 卡片头部高度，圆角与卡片一致，并去掉按钮展开态的 hover 变色。
改动最小，但接缝只能「藏」不能「消」。

---

## 7. 硬性要求

1. **按钮要更大**：目标 ≥ 40×36（现在 36×32），字形同步放大（现在 21×15 → 约 24×17）。
   「违和」的根源是它和正文字号的比例失调 —— 别只放大按钮框，字形也要一起放大。
2. **不许破坏现有功能**（这些都有测试）：
   - 面板能展开 / 收起，收起态不可点（`pointer-events:none` + `visibility:hidden`）；
   - 右上角那颗按钮点一下能收回面板（`moge-toolbar-open` 的类名切换逻辑别改）；
   - 面板必须整体落在**正文列右边的空档**里，不压正文（`.moge-frame` 780px 居中，
     面板 244px，靠 `right:0` 挂在窗口右上角）；
   - 面板内容不受影响：编辑 / 外观 / 统计三组、胶囊开关、字数卡片。
3. **主题适配**：只能用 VS Code 的 CSS 变量（`--vscode-editorWidget-background`、
   `--vscode-panel-border`、`--vscode-icon-foreground`…），不要写死颜色；
   浅色 / 深色主题都要能看。
4. **动画保留**：展开仍是「从按钮那儿长大」（`transform-origin: top right` + `scale`），
   收起时缩到按钮大小（约 `scale(0.12~0.16)`）。
5. **不要碰** Monaco 相关代码（`buildOptions()`、`applyTheme()`、`applyIndentation()` 等），
   本次只改按钮 / 面板的样式与 DOM。

---

## 8. 验收标准（可测）

1. 展开态下，用脚本量：
   ```js
   const b = document.querySelector('.moge-toolbar-btn').getBoundingClientRect();
   const p = document.querySelector('.moge-panel').getBoundingClientRect();
   // 要求：b.right === p.right（或差 ≤ 1px 且按钮刻意盖住边框），b.top === p.top
   ```
2. 卡片外框上**按钮所在的那一段**不能出现两条重叠的线：截图放大右上角，
   轮廓应是**一条连续线**，不是「按钮的边 + 卡片的边」两条。
3. 按钮底色与卡片底色像素级一致（截图取样对比）。
4. 鼠标悬停在展开态按钮上，按钮**不变色**（或变化极轻微，不破坏一体感）。
5. 浅色 / 深色主题各截一张图，右上角都自然。
6. 现有测试全绿：
   ```bash
   cd D:\code\writer\vscode-extension
   node test/verify.js                    # 离线自检
   node scripts/run-electron-check.js     # 真浏览器检查
   ```
   （其中 `test/electron-check.cjs` 里有断言：面板能展开、控件数 ≥ 5、字数项 ≥ 4、
   开关必须是胶囊形、展开后右上角那颗图标不能消失、当前行高亮不能变红。）

---

## 9. 截图怎么出

仓库里已有现成的截图脚本（Electron + 真 Chromium）：

```bash
# 临时脚本：起一个窗口加载模拟 webview，点开按钮，截图
# 参考 test/electron-check.cjs 里 PROBE_PANEL 的写法
```

或者直接用 `test/electron-check.cjs --shot <路径>`，再手动点开面板。

截图要给人看时，**把面板展开着截**（收起态看不出问题）。
