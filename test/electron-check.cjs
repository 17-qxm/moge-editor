'use strict';

/**
 * electron-check.cjs —— 用 Electron（真 Chromium）跑一遍 webview 侧的代码。
 *
 * 验的是三件在真浏览器里才算数的事：
 *   1. 打过补丁的 Monaco 能以 ESM 方式加载（产物只在有 AMD loader 时才挂全局）
 *   2. `justifyWrappedLines` 被 Monaco 认（不认识就只是「未知配置项」告警）
 *   3. 满行真的被拉齐到右边界（补丁作用在 DOM 上，得量 DOM）
 *   4. 输入会通过 edit 消息报给主进程
 *
 * 用法：
 *   & ..\..\node_modules\electron\dist\electron.exe test\electron-check.cjs [--shot <png>]
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
const { startServer, MEASURE, PROBE, PROBE_SETTINGS, PROBE_DRAG, PROBE_PANEL, PROBE_INDENT, PROBE_INDENT_TXT, PROBE_ZOOM, PROBE_PANEL_POS, PROBE_MARKDOWN, PROBE_MARKDOWN_SET, PROBE_REVEAL_IN, PROBE_REVEAL_OUT, PROBE_REVEAL_HEAD, PROBE_REVEAL_READ, PROBE_TYPEWRITER, PROBE_CODEBLOCK, PROBE_EDITLOGIC, PROBE_JUSTIFY_MD, PROBE_JUSTIFY_CASE, PROBE_BOLD_JUSTIFY, PROBE_BADGE, PROBE_REVEAL_SPAN } = require('./harness.js');

/** #rrggbb -> rgb(r, g, b) */
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

const EXT = path.join(__dirname, '..');

const shotIndex = process.argv.indexOf('--shot');
const shotPath = shotIndex > 0 ? process.argv[shotIndex + 1] : null;

let failed = false;
const fail = (msg) => {
  failed = true;
  console.error('  ✗ ' + msg);
};

app.commandLine.appendSwitch('no-sandbox');

app.whenReady().then(async () => {
  const server = await startServer(EXT);
  const port = server.address().port;

  const win = new BrowserWindow({
    width: 1200,
    height: 700,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  const consoleErrors = [];
  win.webContents.on('console-message', (event) => {
    const level = event.level;
    const text = event.message;
    if (level === 'error' || level === 'warning') consoleErrors.push(text);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    fail('渲染进程崩溃: ' + JSON.stringify(details));
  });

  try {
    await win.loadURL('http://127.0.0.1:' + port + '/__harness');

    /* 等编辑器渲染出来 */
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      ready = await win.webContents.executeJavaScript(
        "!!document.querySelector('.monaco-editor .view-line')"
      );
      if (!ready) await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) {
      fail('编辑器没有渲染出来');
    } else {
      await new Promise((r) => setTimeout(r, 1200));
      const m = await win.webContents.executeJavaScript(MEASURE);

      console.log('\n=== 测量结果 ===');
      console.log(
        JSON.stringify(
          {
            行数: m.lineCount,
            被拉伸的行数: m.lines.filter((l) => (parseFloat(l.letterSpacing) || 0) > 0).length,
            编辑器宽度: m.editorWidth,
            正文字号行高: m.lineHeight,
            字体: m.fontFamily,
            段首缩进装饰数: m.indentDecorations,
            justifyWrappedLines: m.justifyOption,
            消息序列: m.messages,
            选区: m.selections[m.selections.length - 1] || null,
            各行: m.lines,
          },
          null,
          2
        )
      );

      /* 判定 */
      if (m.pageErrors && m.pageErrors.length) fail('页面异常: ' + m.pageErrors.join(' | '));
      if (!m.lineCount) fail('编辑器没有渲染出任何行');
      if (!m.lines.some((l) => (parseFloat(l.letterSpacing) || 0) > 0)) {
        fail('没有任何一行被拉伸 —— 两端对齐补丁没生效');
      }
      if (!m.messages.includes('ready')) fail('webview 没有发出 ready');
      if (!m.messages.includes('selection')) {
        fail('webview 没有发出 selection（选区由 webview 报，字数由扩展侧算）');
      }
      if (m.justifyOption !== true) fail('Monaco 没认出 justifyWrappedLines 选项（值=' + m.justifyOption + '）');
      if (!/Songti|Source Han|SimSun|serif/i.test(m.fontFamily)) fail('字体不是衬线族: ' + m.fontFamily);

      const unknown = consoleErrors.find((t) => /Unknown configuration option/i.test(t));
      if (unknown) fail('Monaco 不认识这个配置项: ' + unknown);

      /* 模拟输入 */
      const edited = await win.webContents.executeJavaScript(PROBE);
      await new Promise((r) => setTimeout(r, 400));
      if (!edited || !edited.startsWith('测试')) fail('输入之后没有发出正确的 edit 消息: ' + edited);

      /* 面板里的「在 VS Code 设置里打开」 */
      const settingsMsg = await win.webContents.executeJavaScript(PROBE_SETTINGS);
      if (settingsMsg !== 'openSettings') fail('面板里的设置入口没有发出 openSettings 消息: ' + settingsMsg);

      /* 改设置 → 编辑器必须真的跟着变（设置项「没法用」的回归测试） */
      const fontBefore = await win.webContents.executeJavaScript(
        "getComputedStyle(document.querySelector('.monaco-editor .view-line')).fontSize"
      );
      await win.webContents.executeJavaScript(
        "window.postMessage({type:'settings', settings:Object.assign({}, window.__mogeSettings, {fontSize: 22}), themeKind:'light'}, '*')"
      );
      await new Promise((r) => setTimeout(r, 600));
      const fontAfter = await win.webContents.executeJavaScript(
        "getComputedStyle(document.querySelector('.monaco-editor .view-line')).fontSize"
      );
      if (fontBefore === fontAfter) {
        fail('改了设置（字号 16 → 22）编辑器没跟着变：' + fontBefore + ' → ' + fontAfter);
      }
      /* 改回去 */
      await win.webContents.executeJavaScript(
        "window.postMessage({type:'settings', settings:window.__mogeSettings, themeKind:'light'}, '*')"
      );
      await new Promise((r) => setTimeout(r, 300));

      /* 收起态的按钮：要有一个看得见的边框 */
      const btnClosed = await win.webContents.executeJavaScript(
        "(function(){var b=document.querySelector('.moge-toolbar-btn'); if(!b) return null;" +
        " var s=getComputedStyle(b); return {bw:s.borderTopWidth, bc:s.borderTopColor, radius:s.borderTopLeftRadius};})()"
      );
      if (!btnClosed || btnClosed.bw === '0px' || /rgba\(0, 0, 0, 0\)/.test(btnClosed.bc)) {
        fail('收起态设置按钮没有边框: ' + JSON.stringify(btnClosed));
      }

      /* 右上角的小面板：圆角矩形、可展开、有常用开关和字数 */
      const panel = await win.webContents.executeJavaScript(PROBE_PANEL);
      if (!panel) fail('右上角没有小面板');
      else {
        if (!panel.opened) fail('点按钮面板没展开: ' + JSON.stringify(panel));
        if (!/px/.test(panel.borderRadius)) fail('面板不是圆角：' + panel.borderRadius);
        if (panel.controls < 5) fail('面板里的控件太少：' + panel.controls);
        if (panel.stats < 4) fail('面板里的字数项太少：' + panel.stats);
        /* 面板展开时图标要淡出（图标「长大变成」面板） */
        if (!panel.toolbarOpen) fail('展开时没给工具条加 moge-toolbar-open');
        if (panel.iconFaded !== null && Number(panel.iconFaded) < 0.6) {
          fail('展开后右上角那颗图标不见了（它要留着当「缩回去」的开关）：opacity=' + panel.iconFaded);
        }
        /* 开关要胶囊形 */
        if (!panel.switchCount) fail('面板里没有胶囊开关');
        const radius = parseFloat(panel.switchRadius) || 0;
        if (radius < 8) fail('开关不是胶囊形（圆角太小）：' + panel.switchRadius);
      }

      /*
       * Tab 的行为分文件类型：
       *   · Markdown —— 普通段落段首按 Tab **不写进文件**
       *     （段首缩进改成显示级的：按 CommonMark，缩进 4 格会被当成代码块）
       *   · 纯文本 —— 段首按 Tab 插入全角空格
       */
      const indent = await win.webContents.executeJavaScript(PROBE_INDENT);
      if (!indent || !indent.action) fail('没有接管 Tab 的动作');
      else {
        const spaces = (indent.afterStart.match(/^ +/) || [''])[0].length;
        if (spaces !== 0) {
          fail(
            'Markdown 段落段首按 Tab 不该写进文件（会变成缩进代码块），实际插了 ' +
              spaces +
              ' 个空格：' +
              JSON.stringify(indent.afterStart)
          );
        }
      }

      /* 纯文本：段首按 Tab 插入全角空格 */
      const indentTxt = await win.webContents.executeJavaScript(PROBE_INDENT_TXT);
      if (!indentTxt || !indentTxt.action) fail('测不了纯文本的 Tab 行为');
      else if (indentTxt.fullWidth !== 2) {
        fail(
          '纯文本段首缩进应是 2 个全角空格，实际 ' +
            indentTxt.fullWidth +
            ' 个：' +
            JSON.stringify(indentTxt.line)
        );
      }
      /* 切回 markdown 模式 */
      await win.webContents.executeJavaScript(
        "(() => { window.postMessage({ type: 'settings', settings: window.__mogeSettings, themeKind: 'light' }, '*'); })()"
      );
      await new Promise((r) => setTimeout(r, 400));

      /* Ctrl + 滚轮缩放 */
      const zoom = await win.webContents.executeJavaScript(PROBE_ZOOM);
      if (!zoom) fail('没有找到编辑器宿主，测不了缩放');
      else if (zoom.before === zoom.after) {
        fail('Ctrl + 滚轮没有改变字号：' + zoom.before + ' → ' + zoom.after);
      }
      /*
       * 缩放倍率存在 webview state 里，**settings 消息不会重置它**。
       * 不复位的话，后面的检查都会在放大后的字号下跑 ——
       * 表现为「莫名其妙」的对齐偏差（自然宽变大、字距压缩上限吸收不了）。
       */
      await win.webContents.executeJavaScript('window.__mogeResetZoom && window.__mogeResetZoom()');
      await new Promise((r) => setTimeout(r, 400));

      /*
       * 加粗行的两端对齐 + 正文列布局。
       *
       * 曾经的 bug：monaco 按 400 字重算换行点，加粗的拉丁字母每字宽 0.3px
       * （Songti 没有真粗体，浏览器合成的），渲染出来比 monaco 估的宽 ——
       * 整行溢出正文列，末尾的字被裁掉，两端对齐也失效。
       */
      const bold = await win.webContents.executeJavaScript(PROBE_BOLD_JUSTIFY);
      if (!bold) fail('测不了加粗行的两端对齐');
      else {
        console.log('\n=== 加粗行 / 正文列布局 ===');
        console.log(JSON.stringify(bold, null, 2));
        /*
         * 拖拽必须真的生效 —— 否则正文列还是 780 宽、文本不折行，
         * 后面的「溢出 / 齐平」检查全都作用在没有折行的文本上（静默退化）。
         */
        if (!bold.dragged) {
          fail('拖不动右边的把手（正文列没能变窄，测试会静默退化）');
        }
        if (bold.overflowing && bold.overflowing.length) {
          fail(
            '有行溢出正文列右边界（末尾的字会被裁掉）：' +
              JSON.stringify(bold.overflowing.map((r) => ({ txt: r.txt, over: r.overflow })))
          );
        }
        /*
         * 满行的右边缘都必须落在正文列的右边界上。
         *
         * 不用「行与行比齐平」：只有 1 行满行时那是空断言。
         * 「落在列边界上」在 1 行时也有意义，而且更强 ——
         * 两端对齐本来就是「把每一行撑到列边界」。
         */
        const full = bold.fullRights || [];
        if (full.length < 2) {
          fail('满行不足 2 行（对齐可能已经失效）：' + JSON.stringify(full));
        } else {
          for (const fr2 of full) {
            if (Math.abs(fr2 - bold.textRight) > 1.5) {
              fail(
                '满行的右边缘没落在正文列边界上（右 ' +
                  fr2 +
                  ' vs 列边界 ' +
                  bold.textRight +
                  '）：' +
                  JSON.stringify(full)
              );
            }
          }
        }
        /*
         * 行号要挂在正文列**左边**的空白里：
         *   · 行号的右边缘不能越过正文列的左边缘
         *   · 右边的留白要比左边多（多出来的正好是行号那一块）
         */
        if (bold.numberRight !== null && bold.numberRight > bold.textLeft + 1) {
          fail(
            '行号压在正文列上了（行号右边缘 ' +
              bold.numberRight +
              ' > 正文列左边缘 ' +
              bold.textLeft +
              '）'
          );
        }
        if (bold.rightMargin <= bold.leftMargin) {
          fail(
            '右边没有留白（右 ' +
              bold.rightMargin +
              ' vs 左 ' +
              bold.leftMargin +
              '）—— 行号那一块应该挪到左边的空白里'
          );
        }
      }

      /*
       * 加粗行 / 正文列布局的边界场景。
       *
       * 这些场景共用一个探针（PROBE_JUSTIFY_CASE），由 window.__mogeCase 驱动：
       * 每次换一段 markdown 原文 + 一组设置，然后量：
       *   · 每个可见行的右边缘（相对正文列右边界溢出多少 → 末尾会不会被裁）
       *   · 被拉伸（字距 ≠ 0）的满行，右边缘是否彼此齐平
       *   · 行号的右边缘是否 ≤ 正文列左边缘；右边留白是否比左边多
       */
      const runCase = async (label, text, settings) => {
        /*
         * 设置的合并必须在 **webview 侧**做 —— 主进程没有 window，
         * 而且 webview 才知道「当前」设置（window.__mogeSettings 会跟着
         * settings 消息一起更新）。
         *
         * ⚠️ 必须是**完整**的设置，不能只传要改的那几项 ——
         * webview 收到 settings 消息是**整体替换**（`settings = msg.settings`），
         * 少传一个键，那个键就变成 undefined。
         * 之前这里只传 `{contentWidth: 780}`，把 fontSize 等全丢了。
         */
        await win.webContents.executeJavaScript(
          'window.__mogeCase = { label: ' +
            JSON.stringify(label) +
            ', text: ' +
            JSON.stringify(text) +
            ', settings: Object.assign({}, window.__mogeSettings, { contentWidth: 780 }, ' +
            JSON.stringify(settings || {}) +
            ') }'
        );
        const r = await win.webContents.executeJavaScript(PROBE_JUSTIFY_CASE);
        console.log('\n=== 场景：' + label + ' ===');
        if (r) {
          console.log(
            JSON.stringify(
              {
                rows: r.rows.map((x) => ({
                  txt: x.txt,
                  ls: x.ls,
                  right: x.right,
                  over: x.overflow,
                  bold: x.bold,
                  width: x.width,
                })),
                justified: r.justifiedRights,
                overflow: r.overflowing.map((x) => ({ txt: x.txt, over: x.overflow })),
                punctRows: r.punctRows.length,
                textLeft: r.textLeft,
                textRight: r.textRight,
                frame: r.frame,
                numberRight: r.numberRight,
                leftMargin: r.leftMargin,
                rightMargin: r.rightMargin,
                windowWidth: r.windowWidth,
              },
              null,
              1
            )
          );
        }
        return r;
      };

      /**
       * 每个场景都要过的通用断言。
       *
       * opts:
       *   · full          = 满宽模式（正文列铺满窗口，没有「左边的空白」可挂行号）
       *   · narrow        = 窗口比正文列还窄（正文列被挤窄，不能要求 780 / 居中）
       *   · minFull       = 该场景至少要有几行满行（样本不足要判失败）
       *   · expectWidth   = 期望的正文列宽度（默认 780）
       */
      const checkCommon = (r, label, opts) => {
        const o = opts || {};
        if (!r) {
          fail(label + '：探针没有返回结果');
          return;
        }
        /*
         * 参照系自检：view-lines 的右缘应该正好比正文列右缘多一个滚动条宽。
         * 差太多说明探针量错了参照系 —— 那样「有没有溢出」这条断言就是空的。
         *
         * ⚠️ 但**有行溢出时这个检查没有意义**：view-lines 的宽度 =
         * max(contentWidth, 最宽行宽) —— 有行溢出去时它自己就变宽了，
         * 差值会大于滚动条宽。那是溢出的**后果**，不是参照系错了。
         */
        const hasOverflow = !!(r.overflowing && r.overflowing.length);
        if (!hasOverflow && typeof r.refGap === 'number' && Math.abs(r.refGap - (r.vsw || 0)) > 2) {
          fail(
            label +
              '：溢出参照系不对（view-lines 右缘 ' +
              r.vlRight +
              ' vs 正文列右缘 ' +
              r.textRight +
              '，差 ' +
              r.refGap +
              '，应该等于滚动条宽 ' +
              r.vsw +
              '）'
          );
        }
        if (r.overflowing && r.overflowing.length) {
          fail(
            label + '：有行溢出正文列右边界（末尾的字会被裁掉）：' +
              JSON.stringify(r.overflowing.map((x) => ({ txt: x.txt, over: x.overflow })))
          );
        }
        /*
         * 每条**满行**的右边缘都必须落在正文列的右边界上。
         *
         * 为什么不用「行与行之间比齐平」：
         *   · 只有 1 行满行时，「彼此齐平」是空断言（spread 恒为 0）
         *   · 「落在列边界上」在 1 行时也有意义，而且更强 ——
         *     两端对齐本来就是「把每一行撑到列边界」。
         *
         * 用「满行」（宽度已经撑满正文列的行）而不是「被拉伸的行」——
         * markdown 加粗的行是**压回**型的（负字距），只比拉伸行就漏掉了它。
         *
         * excluded 的行（代码块 / 标题 / 分隔线）不参与：它们的右边界口径
         * 跟正文列不一样（代码块带 padding、标题字号放大），不拉伸不压回，
         * 由专门场景单独验；列表 / 引用 / 表格的 inline padding 会让自然宽度
         * 天然略超列宽，满行右缘比列边界多 0~1px 属于正常排版。
         */
        const full = r.fullRights || [];
        const minFull = o.minFull === undefined ? 1 : o.minFull;
        if (full.length < minFull) {
          fail(
            label + '：满行不足 ' + minFull + ' 行（对齐可能已经失效）：' + JSON.stringify(full)
          );
        } else {
          for (const fr2 of full) {
            if (Math.abs(fr2 - r.textRight) > 1.5) {
              fail(
                label +
                  '：满行的右边缘没落在正文列边界上（右 ' +
                  fr2 +
                  ' vs 列边界 ' +
                  r.textRight +
                  '）：' +
                  JSON.stringify(full)
              );
            }
          }
        }
        /*
         * 正文列宽度 = 你拖出来的那个数（不含行号）。
         * 这才是「行号不占正文列」的直接证据 ——
         * 原来的断言「行号右缘 ≤ 正文列左缘」在任何 monaco 布局下都恒真。
         *
         * 满宽 / 窄窗口分支的正文列宽度由窗口决定，不适用这条。
         */
        if (!o.full && !o.narrow) {
          const expectWidth = o.expectWidth || 780;
          if (Math.abs(r.textWidth - expectWidth) > 3) {
            fail(
              label + '：正文列宽度不对（实测 ' + r.textWidth + '，期望 ' + expectWidth + '）'
            );
          }
          /* 正文列在窗口里居中 */
          const center = (r.textLeft + r.textRight) / 2;
          if (Math.abs(center - r.windowWidth / 2) > 3) {
            fail(
              label +
                '：正文列没有居中（中心 ' +
                Math.round(center) +
                ' vs 窗口中心 ' +
                Math.round(r.windowWidth / 2) +
                '）'
            );
          }
        }
        /* 行号挂在正文列左边的空白里 */
        if (r.numberRight !== null && r.numberRight > r.textLeft + 1) {
          fail(
            label + '：行号压在正文列上（行号右边缘 ' + r.numberRight + ' > 正文列左边缘 ' + r.textLeft + '）'
          );
        }
        /* 右边留白比左边多（行号那一块挪到左边空白里）—— 满宽/窄窗口不适用 */
        if (!o.full && !o.narrow && r.rightMargin <= r.leftMargin) {
          fail(
            label + '：右边没有留白（右 ' + r.rightMargin + ' vs 左 ' + r.leftMargin + '）'
          );
        }
      };

      /* 1) 整行都是加粗（中文）：加粗占比 100% 的极端情况 */
      {
        const label = '整行加粗（中文）';
        const text =
          '**' +
          '这是一整段全部加粗的中文文字，用来测试加粗占比百分之百的时候两端对齐还能不能正常工作。'.repeat(
            3
          ) +
          '**';
        const r = await runCase(label, text);
        checkCommon(r, label, { minFull: 2 });
        if (r) {
          if (r.rows.length < 2) fail(label + '：没有折行（只有 ' + r.rows.length + ' 行）');
          if (!r.rows.every((x) => x.bold)) {
            fail(label + '：不是每一行都在加粗：' + JSON.stringify(r.rows.map((x) => x.bold)));
          }
        }
      }

      /* 2) 整行都是加粗（拉丁字母）：合成的粗体每字宽 0.3px 左右，最容易溢出 */
      {
        const label = '整行加粗（拉丁字母）';
        /*
         * 注意：** 的闭合定界符前面不能有空格 ——
         * 「**bold text **」按 CommonMark 不是合法的加粗（闭合定界符必须是
         * 右贴着的），扫描器会正确地不把它当加粗。这里曾经写成
         * 「...column **」（重复 5 次，每次都以空格结尾），
         * 于是整段压根没被解析成加粗，断言「不是每一行都在加粗」是必然红。
         */
        const text =
          '**' +
          'bold latin words here to force the paragraph to wrap over several lines in the column.'.repeat(
            5
          ) +
          '**';
        const r = await runCase(label, text);
        checkCommon(r, label, { minFull: 2 });
        if (r) {
          if (r.rows.length < 2) fail(label + '：没有折行（只有 ' + r.rows.length + ' 行）');
          if (!r.rows.every((x) => x.bold)) {
            fail(label + '：不是每一行都在加粗：' + JSON.stringify(r.rows.map((x) => x.bold)));
          }
        }
      }

      /* 3) 中文加粗：CJK 加粗不变宽（16.000px/字），应该完全没有问题 */
      {
        const label = '中文加粗内嵌';
        const text =
          '前段普通文字用来把这一行填满一些，**中文加粗**，然后继续写普通文字直到这一行必须折行为止，' +
          '再写一些更多的中文内容确保后面还有内容继续排下去直到段落结束。';
        const r = await runCase(label, text);
        checkCommon(r, label, { minFull: 1 });
        if (r) {
          /* 找到「中文加粗」这个加粗片段，量它每字多少 px */
          let found = 0;
          for (const row of r.rows) {
            const ls = parseFloat(row.ls) || 0;
            for (const b of row.boldRuns || []) {
              if (!b.text || b.text.indexOf('中文加粗') < 0) continue;
              found++;
              /*
               * 期望宽度 = 每字字宽 + 字距。
               * 字宽按**实测字号**算（缩放测试把字号改成 18px 了，写死 16 会误判），
               * CJK 是全角 = 1em（16px 字号下 16px/字，18px 下 18px/字），
               * 加粗**不改变** CJK 的字宽（实测 400 与 700 都是 16px/字）。
               */
              const perChar = b.fontSize || 16;
              const expect = b.chars * (perChar + ls);
              if (Math.abs(b.width - expect) > 1.2) {
                fail(
                  label + '：中文加粗的宽度不对（实测 ' +
                    b.width +
                    'px / ' +
                    b.chars +
                    ' 字，字号 ' +
                    perChar +
                    'px，字距 ' +
                    row.ls +
                    '，期望约 ' +
                    Math.round(expect * 100) / 100 +
                    'px）'
                );
              }
            }
          }
          if (!found) fail(label + '：没找到「中文加粗」的加粗片段');
        }
      }

      /* 4) 行尾是句末标点：末字的「负字距补偿」跟「末行压回」可能打架 */
      {
        const label = '行尾句末标点';
        /* 先标定：纯中文一行能放多少字（用来让每行都刚好以「。」收尾） */
        const calib = await runCase(label + '（标定）', '汉'.repeat(300));
        let cap = 0;
        for (const row of calib.rows || []) if (row.n > cap) cap = row.n;
        if (!cap) {
          fail(label + '：标定失败（量不到一行能放多少字）');
        } else {
          /*
           * L = cap（不是 cap - 1）：
           * 一句的**可见**字数要正好等于一行的容量，句号才落在行尾 ——
           * 少一个的话句号后面还能塞下一个句子的头，行尾就不是标点了。
           * （加粗的句子也正好 L 个可见字：`**粗**` 的「粗」抵掉少的那一个。）
           */
          const L = Math.max(4, cap);
          const sentences = [];
          for (let i = 0; i < 10; i++) {
            const bold = i % 3 === 0;
            const body = '汉'.repeat(L - 1 - (bold ? 1 : 0));
            sentences.push((bold ? '**粗**' : '') + body + '。');
          }
          const r = await runCase(label, sentences.join(''));
          checkCommon(r, label, { minFull: 2 });
          if (r && !r.punctRows.length) {
            fail(label + '：没有一行触发「行尾标点」补偿（场景没覆盖到）');
          }
        }
      }

      /* 5) 段落末行只有一两个字（独立的短段） */
      {
        const label = '短行末行（独立短段）';
        const text =
          '这是用来测试末行压回逻辑的一个段落，文字内容需要足够多才能产生折行，' +
          '再补充一些文字让它多折几行出来测试一下效果，继续补充内容确保这一段足够长能够折成三四行出来。\n\n短。';
        const r = await runCase(label, text);
        checkCommon(r, label, { minFull: 1 });
        if (r) {
          const last = r.rows[r.rows.length - 1];
          if (!last || last.n > 4) {
            fail(label + '：最后一行不是短行：' + JSON.stringify(last && { txt: last.txt, n: last.n }));
          } else {
            if (last.width > r.textWidth * 0.5) {
              fail(label + '：短行被拉成满行了（宽 ' + last.width + '）');
            }
            const ls = parseFloat(last.ls);
            if (Number.isFinite(ls) && ls > 0) {
              fail(label + '：短行被拉伸了（字距 ' + last.ls + '）');
            }
          }
        }
      }

      /* 6) 折行段落的末行很短（末行只有 4 个字，而且是加粗的） */
      {
        const label = '短行末行（折行段落的末行）';
        const calib = await runCase(label + '（标定）', '汉'.repeat(300));
        let cap = 0;
        for (const row of calib.rows || []) if (row.n > cap) cap = row.n;
        if (!cap) {
          fail(label + '：标定失败（量不到一行能放多少字）');
        } else {
          /* 段首缩进 2 字 → 首行放 cap-2 字；再加 4 个字 → 末行只剩 4 个字 */
          const text = '汉'.repeat(Math.max(1, cap - 2)) + '**汉汉汉汉**';
          const r = await runCase(label, text);
          checkCommon(r, label, { minFull: 1 });
          if (r) {
            const last = r.rows[r.rows.length - 1];
            if (!last || last.n > 6) {
              fail(label + '：末行不是短行：' + JSON.stringify(last && { txt: last.txt, n: last.n }));
            } else {
              if (last.width > r.textWidth * 0.4) {
                fail(label + '：末行被拉宽了（宽 ' + last.width + '，正文列宽 ' + r.textWidth + '）');
              }
              const ls = parseFloat(last.ls);
              if (Number.isFinite(ls) && ls > 0) {
                fail(label + '：末行被拉伸了（字距 ' + last.ls + '）');
              }
            }
          }
        }
      }

      /* 7) 满宽模式（moge.contentWidth = 0）：布局分支不一样 */
      {
        const label = '满宽模式（contentWidth = 0）';
        /*
         * 文本必须**足够长**才会折行 —— 满宽时正文列 ≈ 窗口宽（约 1100px），
         * 63 个汉字（约 1000px）根本折不了行，「没有一行被拉伸」必然红。
         * 这里写 ~120 个汉字，确保至少折成 3 行。
         */
        const text =
          '**满宽模式下的正文列应该铺满整个窗口，行号照样挂在左边，加粗的行也要两端对齐而且末尾不能被裁掉，' +
          '所以这里写一段足够长的加粗文字来触发折行，确保它能折成至少三行，这样才能真正检验到对齐逻辑是否生效，' +
          '而不只是检验一下宽度而已。**';
        const r = await runCase(label, text, { contentWidth: 0 });
        checkCommon(r, label, { full: true, minFull: 1 });
        if (r) {
          if (r.frame && Math.abs(r.frame.width - r.windowWidth) > 2) {
            fail(label + '：编辑器框没有铺满窗口：' + JSON.stringify(r.frame));
          }
          if (r.rows.length < 2) {
            fail(label + '：没有折行（只有 ' + r.rows.length + ' 行）—— 文本太短，测不到对齐');
          }
        }
        /* 恢复定宽 */
        await win.webContents.executeJavaScript(
          "window.postMessage({type:'settings', settings:Object.assign({}, window.__mogeSettings, {contentWidth: 780}), themeKind:'light'}, '*')"
        );
        await new Promise((r) => setTimeout(r, 600));
      }

      /* 8) 窗口很窄（正文列比窗口还宽）：applyGutterShift 里 total > hostW 的分支 */
      {
        const label = '窄窗口（正文列比窗口还宽）';
        win.setSize(520, 700);
        await new Promise((r) => setTimeout(r, 1500));
        const text =
          '**窗口很窄的时候正文列比窗口还宽，编辑器框应该被夹在窗口里面，文字不能跑到窗口外面去，' +
          '而且加粗的行仍然要两端对齐。这一段要写得足够长才能折成好几行，否则测不到对齐逻辑。**';
        const r = await runCase(label, text);
        checkCommon(r, label, { narrow: true, minFull: 1 });
        if (r) {
          /*
           * 窗口不够宽时：编辑器框**铺满窗口**（left = 0），
           * 正文列会比设定的窄（monaco 按可用宽度折行），
           * 但框和文字都不能跑出窗口。
           */
          if (r.frame && r.frame.left < -1) {
            fail(
              label + '：编辑器框跑到窗口左边外面了（frame.left = ' + r.frame.left + '）'
            );
          }
          if (r.textLeft < 0) {
            fail(label + '：正文列左边缘跑到窗口外面了（textLeft = ' + r.textLeft + '）');
          }
          if (r.frame && r.frame.right > r.windowWidth + 1) {
            fail(label + '：编辑器框超出窗口右边缘：' + JSON.stringify(r.frame));
          }
          if (r.textRight > r.windowWidth + 1) {
            fail(label + '：正文列超出窗口右边缘：' + JSON.stringify(r.textRight));
          }
        }
        win.setSize(1200, 700);
        await new Promise((r) => setTimeout(r, 1500));
      }

      /* 9) 代码块不参与两端对齐（Bug 1 回归）
       *
       * 背景：_applyJustification 曾经对所有可见行一视同仁 ——
       * 代码块是等宽字体 + 行级 padding 14px，右边界口径是「正文列 - padding」，
       * 不是正文列。软折行挤下来的代码行被拉伸（字距 6.27px），整行超出列边界
       * 14px，字被挤开、被裁。
       *
       * 断言：
       *   · 代码块正文行的字距全部是 normal（不被拉伸 / 压缩）
       *   · 不溢出正文列边界（+14px 的 padding 会被抓出来）
       *   · 代码块里可以折行 —— 场景真的踩到了 continuesWithWrappedLine 的行
       *   · 同场景的普通段落仍被正常对齐（补丁没被一刀切废掉）
       */
      {
        const label = '代码块不参与两端对齐';
        const codeLine =
          'const someVeryLongVariableNameForTestingPurposes = computeSomethingWithAVeryLongExpression(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p);';
        /*
         * 普通段落要**够长**（超过正文列 780px）才会成为「被拉伸的满行」——
         * 不到一行的段落本来就不该被拉伸，断言「它被拉伸了」反而是错的。
         */
        const plainLine =
          '前面一段普通文字，用来确保对齐对普通段落还生效，不会被代码块的排除规则误伤，' +
          '所以这里要写得足够长，超过正文列的宽度才会被拉伸成满行，再补一些字确保它真的折行。';
        const text = plainLine + '\n\n```js\n' + codeLine + '\nconst x = 1;\n```\n\n后面一段文字';
        const r = await runCase(label, text, { indentDisplay: false, justify: true });
        if (!r) {
          fail(label + '：探针没有返回结果');
        } else {
          const codeRows = r.rows.filter((x) => x.excluded);
          const codeText = codeRows.filter((x) => (x.txt || '').indexOf('const') === 0 || (x.txt || '').indexOf('someVery') >= 0);
          const tail = r.rows.filter((x) => !x.excluded);
          if (codeText.length < 2) {
            fail(
              label +
                '：代码块场景没覆盖到（只有 ' +
                codeText.length +
                ' 行代码，可能没有折成多行）：' +
                JSON.stringify(codeRows.map((x) => ({ txt: x.txt, ls: x.ls })))
            );
          }
          for (const row of codeText) {
            const ls = parseFloat(row.ls);
            if (Number.isFinite(ls) && ls !== 0) {
              fail(
                label + '：代码块里的行被加了字距（应为 normal）：' + JSON.stringify({ txt: row.txt, ls: row.ls })
              );
            }
            if (row.flag === '1') {
              fail(label + '：代码块里的行被打了溢出标记：' + JSON.stringify({ txt: row.txt }));
            }
          }
          /*
           * 代码块**不参与对齐**，判据是「没有被拉伸成满行」。
           *
           * 注意：这里**不能**断言「代码块里的行不溢出正文列边界」——
           * 等宽代码本来就可能比正文列长（这一行 130 个字符 ≈ 1250px > 780px），
           * 溢出是**自然的**。当年的真 bug 是「被对齐拉伸后额外溢出 +14px
           * （代码块的 padding 没从目标宽度里扣掉）」。
           *
           * 所以判据改成：代码块行的右缘**不落在**列边界上
           *（落上去就说明它被拉伸成了满行），字距仍是 normal。
           */
          for (const row of codeRows) {
            if (Math.abs(row.right - r.textRight) <= 1) {
              fail(
                label +
                  '：代码块里的行被拉伸到了正文列边界（说明它参与了对齐）：' +
                  JSON.stringify({ txt: row.txt, right: row.right, colRight: r.textRight })
              );
            }
          }
          const stretched = tail.filter((x) => {
            const v = parseFloat(x.ls);
            return Number.isFinite(v) && v !== 0;
          });
          if (!stretched.length) {
            fail(
              label +
                '：普通段落没有一行被对齐（排除规则把整段都挡掉了？）：' +
                JSON.stringify(tail.map((x) => ({ txt: x.txt, ls: x.ls })))
            );
          }
        }
      }

      /* 10) 段首缩进 + 满行首行不溢出正文列（Bug 2 回归）
       *
       * Bug 2 的真相（实测）：text-indent 是加性常量，**计入**子 span 的
       * getBoundingClientRect().width（shrink-to-fit 的 max-content 是把
       * indent 算进去的），所以对齐补丁量到的就是含缩进的总宽 ——
       * 首行被压回列边界，不溢出。
       *
       * 断言：
       *   · 缩进开关生效（首行首字左缘相对行左缘右移）
       *   · 满行首行右缘正好落在列边界（右侧有 2 个字的空间，允许 4px）
       *   · 没有任何行越过列边界（首行含缩进后自然宽度是列宽 + 32px，
       *     若对齐不把它压回来，这里会抓到正溢出）
       *   · 同时开缩进 + 句末标点（末字 token）：不溢出
       */
      for (const indentChars of [2, 3]) {
        const label = '段首缩进（indentChars=' + indentChars + '）+ 满行首行';
        /*
         * 文本要真的折成多行：200 个「汉」在 780 列（约 47 字/行）下折成约 5 行；
         * 每 ~47 字后放一个句末标点，让其中一些行带 .moge-justify-punctuation token。
         */
        const chunks = [];
        for (let i = 0; i < 6; i++) chunks.push('汉'.repeat(i === 0 ? 45 : 44) + '。');
        const text = chunks.join('');
        const r = await runCase(label, text, { indentDisplay: true, indentChars: indentChars });
        if (!r) {
          fail(label + '：探针没有返回结果');
          continue;
        }
        const rs = r.rows;
        if (!rs.length) {
          fail(label + '：没有可见行');
          continue;
        }
        const first = rs[0];
        const second = rs[1];
        if (!second) {
          fail(label + '：只有一行（没折行），测不到续行：' + JSON.stringify(rs.map((x) => x.txt)));
          continue;
        }
        /*
         * 缩进真的生效了吗：首行的首字左缘应该比「行盒子左缘」右移
         * indentChars * 字宽（实测 16px 字号下 2em=32px、3em=48px）。
         * 容差：字号可能被缩放环境改成别的值 —— 用首行与续行首字左缘之差来比。
         */
        const shift = first.inkLeft - second.inkLeft;
        const expectShift = indentChars * 16;
        if (!(shift > expectShift - 4)) {
          fail(
            label +
              '：段首缩进没有生效（首行首字比续行只右移了 ' +
              shift +
              'px，期望约 ' +
              expectShift +
              'px）'
          );
        }
        if (first.overflow > 2) {
          fail(
            label +
              '：满行首行溢出了正文列（右 ' +
              first.right +
              ' vs 列边界 ' +
              r.textRight +
              '，溢出 ' +
              first.overflow +
              'px）—— text-indent 把行撑出去了'
          );
        }
        /* 首行右缘应该正好落在列边界上（被两端对齐压回/拉齐） */
        if (Math.abs(first.overflow) > 2) {
          fail(
            label +
              '：满行首行右缘没落在列边界（右 ' +
              first.right +
              ' vs ' +
              r.textRight +
              '，差 ' +
              first.overflow +
              'px）'
          );
        }
        /* 全部行都不该越过列边界 */
        const over = rs.filter((x) => !x.excluded && x.overflow > 2);
        if (over.length) {
          fail(
            label +
              '：有行溢出正文列：' +
              JSON.stringify(over.map((x) => ({ txt: x.txt, over: x.overflow })))
          );
        }
        /* 句末标点 token 那行不能因为负字距 + indent 打架而越界 */
        const punctOver = rs.filter((x) => x.punct && x.overflow > 1);
        if (punctOver.length) {
          fail(label + '：带行尾标点的行溢出了：' + JSON.stringify(punctOver.map((x) => ({ txt: x.txt, over: x.overflow }))));
        }
        /* 续行（第 2 行）是满行：必须被对齐到列边界（要么有非零字距，要么右缘正好在边界上） */
        if (second) {
          const ls2 = parseFloat(second.ls);
          if (!(Number.isFinite(ls2) && ls2 !== 0) && Math.abs(second.overflow) > 1.5) {
            fail(
              label + '：续行没被对齐到列边界：' + JSON.stringify({ ls: second.ls, over: second.overflow })
            );
          }
        }
      }

      /* 面板要落在正文列右边的空档里 */
      const pos = await win.webContents.executeJavaScript(PROBE_PANEL_POS);
      if (!pos) fail('测不到面板位置');
      else if (!pos.inGutter) {
        fail('面板压到正文列上了：' + JSON.stringify(pos));
      }

      /* Markdown 实时渲染（Typora 那样） */
      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 700));
      const md = await win.webContents.executeJavaScript(PROBE_MARKDOWN);
      if (!md) fail('测不了 markdown 渲染');
      else {
        if (!md.hasH1) {
          const diag = await win.webContents.executeJavaScript(
            "JSON.stringify({text: (window.__mogeEditor.getModel().getValue()||'').slice(0,60)," +
            " decos: (window.__mogeEditor.getModel().getAllDecorations()||[]).filter(function(d){return (d.options.description||'').indexOf('moge')===0;}).length," +
            " md: typeof globalThis.Markdown, view: typeof globalThis.MarkdownView," +
            " lines: document.querySelectorAll('.view-line').length," +
            " h: (window.__mogeEditor.getContainerDomNode()||{clientHeight:0}).clientHeight})"
          );
          fail('标题没有按 markdown 渲染 ' + diag);
        }
        if (!md.hasBold) fail('粗体没有按 markdown 渲染');
        if (!md.hasQuote) fail('引用没有按 markdown 渲染');
        if (!md.hasList) fail('列表没有按 markdown 渲染');
        if (!md.hasCode) fail('行内代码没有按 markdown 渲染');
        if (!md.hiddenCount) fail('语法标记没有被隐藏');
        if (!md.allHidden) fail('有语法标记没藏住');
        const size = parseFloat(md.h1Size) || 0;
        if (size < 16) fail('标题字号没放大：' + md.h1Size);
      }

      /* Typora 式编辑：光标进入的块要露出 markdown 源码（可编辑），移开又藏回去 */
      /* 隐藏窗口里 Monaco 的视图更新是懒的（deco 立即换，DOM 要等约 0.8s）——改成轮询 */
      const waitRevealRead = async (pred) => {
        let r = null;
        for (let i = 0; i < 40; i++) {
          r = await win.webContents.executeJavaScript(PROBE_REVEAL_READ);
          if (pred(r)) return r;
          await new Promise((s) => setTimeout(s, 100));
        }
        return r;
      };

      await win.webContents.executeJavaScript(PROBE_REVEAL_IN);
      const revealIn = await waitRevealRead((r) => r && r.hasRawBold);
      if (!revealIn.hasRawBold) {
        fail('光标进入段落块后没有露出 **加粗** 源码: ' + JSON.stringify(revealIn));
      }

      await win.webContents.executeJavaScript(PROBE_REVEAL_OUT);
      const revealOut = await waitRevealRead((r) => r && !r.hasRawBold);
      if (revealOut.hasRawBold) {
        fail('光标移开后没有把 **加粗** 藏回去: ' + JSON.stringify(revealOut));
      }

      await win.webContents.executeJavaScript(PROBE_REVEAL_HEAD);
      const revealHead = await waitRevealRead((r) => r && r.hasRawHash);
      if (!revealHead.hasRawHash) {
        fail('光标进入标题行后没有露出 # 源码: ' + JSON.stringify(revealHead));
      }

      await win.webContents.executeJavaScript(PROBE_REVEAL_OUT);
      await waitRevealRead((r) => r && !r.hasRawBold && !r.hasRawHash);

      /* 三行连着的 ** 块：光标在哪行，只露那一行的 **（不是整块一起变） */
      await win.webContents.executeJavaScript(
        "(() => { const m=window.__mogeEditor.getModel(); m.setValue('**第一行**\\n**第二行**\\n**第三行**'); window.__mogeRefreshMarkdown(); window.__mogeEditor.setPosition({lineNumber:2,column:3}); })()"
      );
      const read3 = () =>
        win.webContents.executeJavaScript(
          "JSON.stringify([...document.querySelectorAll('.monaco-editor .view-line')].slice(0,3).map((l)=>l.innerText))"
        );
      let three = '[]';
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        three = await read3();
        if (three.includes('**第二行**')) break;
      }
      const t3 = JSON.parse(three);
      if (!(t3[1] === '**第二行**' && t3[0] === '第一行' && t3[2] === '第三行')) {
        fail('多行 ** 块：光标在第 2 行时不是只露这一行的源码: ' + three);
      }

      await win.webContents.executeJavaScript("window.__mogeEditor.setPosition({lineNumber:1,column:2})");
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        three = await read3();
        if (three.includes('**第一行**')) break;
      }
      const t3b = JSON.parse(three);
      if (!(t3b[0] === '**第一行**' && t3b[1] === '第二行' && t3b[2] === '第三行')) {
        fail('多行 ** 块：光标移到第 1 行后只有第 1 行露源码: ' + three);
      }

      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 300));

      /*
       * Typora 式编辑（span 级）：光标在哪个语法块里就只露那个块。
       *   · 三行各有一对 ** → 点哪行只露哪行
       *   · 同一行两个 **   → 光标在第一个里就只露第一个（第二个照常渲染）
       */
      const rs = await win.webContents.executeJavaScript(PROBE_REVEAL_SPAN);
      if (!rs) fail('没有拿到 span 级露源码的探针结果');
      else {
        if (rs.a2[1] !== '**第二行**' || rs.a2[0] !== '第一行' || rs.a2[2] !== '第三行') {
          fail('光标在第 2 行时不是只露这一行: ' + JSON.stringify(rs.a2));
        }
        if (rs.a3[2] !== '**第三行**' || rs.a3[0] !== '第一行' || rs.a3[1] !== '第二行') {
          fail('光标在第 3 行时不是只露这一行: ' + JSON.stringify(rs.a3));
        }
        if (rs.a1[0] !== '**第一行**' || rs.a1[1] !== '第二行' || rs.a1[2] !== '第三行') {
          fail('光标在第 1 行时不是只露这一行: ' + JSON.stringify(rs.a1));
        }
        if (rs.c1 !== '**粗** 中间 粗2') {
          fail('同一行两个 **：光标在第一个里却露了别的: ' + JSON.stringify(rs.c1));
        }
        if (rs.c2 !== '粗 中间 **粗2**') {
          fail('同一行两个 **：光标移到第二个却没换过来: ' + JSON.stringify(rs.c2));
        }
      }

      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 300));

      /* 围栏代码块：整行底色（.moge-md-codeblock-line）、首尾圆角、等宽字体 */
      const cb = await win.webContents.executeJavaScript(PROBE_CODEBLOCK);
      if (!cb || cb.count < 5) fail('围栏代码块没有整行样式的行: ' + JSON.stringify(cb));
      else {
        if (!cb.hasFirst || !cb.hasLast) fail('代码块缺首/尾圆角行: ' + JSON.stringify(cb));
        if (!cb.radius || cb.radius === '0px') fail('代码块首行没有圆角: ' + JSON.stringify(cb));
        if (!/Consolas|monospace/i.test(cb.font || '')) fail('代码块没有等宽字体: ' + JSON.stringify(cb));
        if (!cb.syn) fail('代码块没有语法高亮 token: ' + JSON.stringify(cb));
        if (cb.langLabel !== 'js') fail('代码块没有显示语言标签: ' + JSON.stringify(cb));
      }

      /* 编辑逻辑：打一个反引号 → 自动补成一对（光标在中间）；links 打开 */
      const el = await win.webContents.executeJavaScript(PROBE_EDITLOGIC);
      if (!el) fail('没有反引号自动配对的 action');
      else {
        if (el.text !== 'abc``') fail('反引号没有自动配对: ' + JSON.stringify(el));
        if (el.column !== 5) fail('反引号配对后光标不在中间: ' + JSON.stringify(el));
        if (el.links !== true) fail('links 选项没打开（Ctrl+点击链接）: ' + JSON.stringify(el));
      }

      /*
       * 正文列要真正居中：
       * 文字区是 [框左 + 行号宽, 框右 - 滚动条宽]，它的中心应该 == 视口中心。
       * （行号那一块挂在正文列**左边**的空白里，不占正文列的宽度。）
       */
      const gutter = await win.webContents.executeJavaScript(
        "(() => { const e=window.__mogeEditor; const li=e.getLayoutInfo(); const fr=document.querySelector('.moge-frame').getBoundingClientRect();" +
        " const left = fr.left + li.contentLeft; const right = fr.right - li.verticalScrollbarWidth;" +
        " return { contentLeft: li.contentLeft, vsw: li.verticalScrollbarWidth," +
        " diff: Math.round((left + right) / 2 - window.innerWidth / 2) }; })()"
      );
      if (Math.abs(gutter.diff) > 2) fail('正文列没有对中: ' + JSON.stringify(gutter));

      /*
       * markdown 渲染后，满行两端对齐仍然生效（被拉伸的行右边缘齐平）。
       *
       * 注意：只要**有 1 行**被拉伸就算生效 —— 段落最后一行本来就不拉伸，
       * 文本够短时未必凑得出第 2 个满行（正文列现在是真正的 780 宽，
       * 这一段文本恰好只折成 2 行）。
       *
       * 先把设置恢复到初始状态：前面的场景改过 indentDisplay / indentChars，
       * 段首缩进会让首行自然宽变大（text-indent 不改变盒子宽，但字距压缩
       * 的上限吸收不了那么多）→ 表现为「莫名其妙」的对齐偏差。
       */
      await win.webContents.executeJavaScript(
        "window.postMessage({ type: 'settings', settings: Object.assign({}, window.__mogeSettings, { contentWidth: 780, indentDisplay: false }), themeKind: 'light' }, '*')"
      );
      await new Promise((r) => setTimeout(r, 600));
      const jm = await win.webContents.executeJavaScript(PROBE_JUSTIFY_MD);
      if (!jm || jm.just < 1) {
        fail('markdown 渲染后没有两端对齐: ' + JSON.stringify(jm));
        if (jm && jm.diag) console.log('现场：' + JSON.stringify(jm.diag, null, 1));
      } else if (Math.max(...jm.rights) - Math.min(...jm.rights) > 2) {
        fail('markdown 渲染后两端对齐没对齐: ' + JSON.stringify(jm));
      } else if (jm.overflowing && jm.overflowing.length) {
        fail('markdown 渲染后有行溢出正文列: ' + JSON.stringify(jm.overflowing));
      }

      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 300));

      /*
       * 徽章行（真实文件 when-deployed.md 第 14 行）：
       *   AstrBot 主仓库：[![wakatime](...svg)](https://wakatime.com/badge/user/...)
       * 曾经的 bug：内层图片的 ']' 被当成外层链接的结束符，
       * 于是外层的 '](href)' 裸露成明文，渲染成 4 行。
       * 断言：可见文本里不能有裸露的语法，也不能有链接地址；
       *       徽章本身要画成一个**图片**（图片是伪元素画的，
       *       加载成功时 background-image 指向徽章地址，
       *       加载失败时是「🖼 + alt」的占位 —— 两种都算画出来了）。
       */
      const badge = await win.webContents.executeJavaScript(PROBE_BADGE);
      if (!badge) fail('测不了徽章行渲染');
      else {
        console.log('\n=== 徽章行 ===');
        console.log(JSON.stringify(badge, null, 2));
        if (badge.hasBareBracket) {
          fail('徽章行渲染出裸露的 "]": ' + JSON.stringify(badge.lines));
        }
        if (badge.hasBareLink) {
          fail('徽章行渲染出裸露的 "](": ' + JSON.stringify(badge.lines));
        }
        if (badge.hasBareUrl) {
          fail('徽章行渲染出裸露的 "(https://": ' + JSON.stringify(badge.lines));
        }
        if (badge.hasOuterUrl) {
          fail('徽章行的外层链接地址裸露在可见文本里: ' + JSON.stringify(badge.lines));
        }
        if (!badge.hasImgBox) {
          fail('徽章行没有画出图片: ' + JSON.stringify(badge));
        } else if (!badge.hasBadgeImg && !badge.hasImgPlaceholder) {
          fail('徽章图片既不是徽章地址也不是失败占位: ' + JSON.stringify(badge.imgBg));
        }
      }

      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 300));

      /* 主题颜色必须是 hex：Monaco 解析不了 transparent / rgba()，会回退成刺眼的红 */
      if (m.currentLineBg && /rgb\(255,\s*0,\s*0\)/.test(m.currentLineBg)) {
        fail('当前行高亮变成了红色（主题颜色不是 hex）：' + m.currentLineBg);
      }

      /* 居中正文列 + 可拖拽边缘 */
      const drag = await win.webContents.executeJavaScript(PROBE_DRAG);
      if (!drag) fail('没有找到正文列的拖拽把手');
      else if (drag.after !== drag.before + 120) {
        fail('拖拽把手没有改变正文列宽度: ' + JSON.stringify(drag));
      }

      /* 原生缩进：段首缩进（注入文本）应该已经移除，空格 / Tab 走 Monaco 原生 */
      if (m.fakeIndentDecorations !== 0) {
        fail('段首缩进装饰还在（应为 0）：' + m.fakeIndentDecorations);
      }
      if (!m.indent || m.indent.tabSize !== 4 || m.indent.insertSpaces !== true) {
        fail('原生缩进设置没生效（应为 4 空格）: ' + JSON.stringify(m.indent));
      }
      if (!m.indent || m.indent.modelTabSize !== 4 || m.indent.modelInsertSpaces !== true) {
        fail('模型上的缩进设置没同步: ' + JSON.stringify(m.indent));
      }

      /* 空格宽度：half 模式下应该是 0.5 个汉字 */
      const spaceMode = process.env.MOGE_SPACE_WIDTH || 'half';
      if (spaceMode === 'half') {
        if (!m.spaceRatio || m.spaceRatio < 0.45 || m.spaceRatio > 0.55) {
          fail('空格宽度不是 0.5 个汉字: ' + m.spaceRatio);
        }
      }

      /* 主题：预设背景色 / 用户自定义背景色 */
      const customBg = process.env.MOGE_THEME_BG;
      const palette = process.env.MOGE_THEME_PALETTE || 'moge';
      const mode =
        process.env.MOGE_THEME_MODE ||
        ((process.env.MOGE_THEME_KIND || 'light') === 'light' ? 'light' : 'dark');
      const PALETTE_BG = {
        moge: { light: 'rgb(255, 255, 255)', dark: 'rgb(13, 13, 13)' },
        paper: { light: 'rgb(247, 242, 231)', dark: 'rgb(34, 31, 26)' },
        ink: { light: 'rgb(251, 251, 250)', dark: 'rgb(23, 24, 26)' },
        mono: { light: 'rgb(255, 255, 255)', dark: 'rgb(0, 0, 0)' },
      };
      const expected = customBg
        ? hexToRgb(customBg)
        : (PALETTE_BG[palette] || PALETTE_BG.moge)[mode];
      if (m.editorBg !== expected) {
        fail(
          '编辑器背景色不对（配色 ' + palette + ' / ' + mode + '），期望 ' +
            expected + '，实际 ' + m.editorBg
        );
      }

      /* 截图前通过真实按钮展开：panel 与 toolbar 的展开态必须保持同步。 */
      await win.webContents.executeJavaScript(
        "(function(){var p=document.querySelector('.moge-panel'); var b=document.querySelector('.moge-toolbar-btn');" +
        " if(p && b && !p.classList.contains('moge-panel-open')) b.click();})()"
      );
      /* 隐藏窗口里 CSS transition 很慢：轮询到 opacity=1（完全展开）再量 */
      const panelVisualExpr =
        "(function(){var p=document.querySelector('.moge-panel'); var b=document.querySelector('.moge-toolbar-btn');" +
        " var h=document.querySelector('.moge-panel-head'); if(!p||!b||!h) return null;" +
        " var pr=p.getBoundingClientRect(), br=b.getBoundingClientRect(), ps=getComputedStyle(p), bs=getComputedStyle(b);" +
        " return {open:p.classList.contains('moge-panel-open'), toolbarOpen:b.parentElement.classList.contains('moge-toolbar-open')," +
        " panel:{top:pr.top,right:pr.right,width:pr.width,visibility:ps.visibility,opacity:ps.opacity,background:ps.backgroundColor}," +
        " button:{top:br.top,right:br.right,width:br.width,height:br.height,background:bs.backgroundColor," +
        "   boxShadow:bs.boxShadow,borderTopColor:bs.borderTopColor,borderTopRightRadius:bs.borderTopRightRadius}," +
        " headHeight:h.getBoundingClientRect().height};})()";
      let panelVisual = null;
      for (let i = 0; i < 50; i++) {
        panelVisual = await win.webContents.executeJavaScript(panelVisualExpr);
        if (panelVisual && panelVisual.open && panelVisual.panel.opacity === '1') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      console.log('\n=== 面板视觉几何 ===');
      console.log(JSON.stringify(panelVisual, null, 2));
      if (!panelVisual || !panelVisual.open || !panelVisual.toolbarOpen) fail('截图前面板没有完整展开');
      else {
        if (Math.abs(panelVisual.panel.top - panelVisual.button.top) > 1 ||
            Math.abs(panelVisual.panel.right - panelVisual.button.right) > 1) {
          fail('按钮与面板右上角没有对齐: ' + JSON.stringify(panelVisual));
        }
        if (panelVisual.button.width < 38 || panelVisual.button.height < 34) {
          fail('展开态按钮尺寸不足 38×34: ' + JSON.stringify(panelVisual.button));
        }
        if (Math.abs(panelVisual.headHeight - panelVisual.button.height) > 1) {
          fail('按钮底边与面板头部没有对齐: ' + JSON.stringify(panelVisual));
        }
        /* 展开态按钮必须是「卡片头部的一份子」：没有自己的底色 / 描边（否则又是两个方块） */
        if (panelVisual.button.background !== 'rgba(0, 0, 0, 0)') {
          fail('展开态按钮还带着自己的底色: ' + JSON.stringify(panelVisual.button));
        }
        if (panelVisual.button.boxShadow !== 'none') {
          fail('展开态按钮还带着自己的描边: ' + JSON.stringify(panelVisual.button));
        }
        if (!/rgba\(0, 0, 0, 0\)/.test(panelVisual.button.borderTopColor)) {
          fail('展开态按钮还留着自己的边框: ' + JSON.stringify(panelVisual.button));
        }
        if (panelVisual.button.borderTopRightRadius !== '12px') {
          fail('展开态按钮右上角圆角没和卡片对齐（应为 12px）: ' + JSON.stringify(panelVisual.button));
        }
      }

      /* 打字机模式：打开 → 光标居中；编辑 → 相对位置不变；手动滚 → 用新位置当锚点 */
      const tw = await win.webContents.executeJavaScript(PROBE_TYPEWRITER);
      if (!tw || !tw.centered) fail('打字机模式：打开后光标没有到垂直中间: ' + JSON.stringify(tw));
      if (!tw || !tw.stays) fail('打字机模式：编辑后相对位置变了: ' + JSON.stringify(tw));

      /* 恢复普通设置 + 原样本文本，再截图 */
      await win.webContents.executeJavaScript(
        "window.postMessage({type:'settings', settings:window.__mogeSettings, themeKind:'light'}, '*');"
      );
      await win.webContents.executeJavaScript(PROBE_MARKDOWN_SET);
      await new Promise((r) => setTimeout(r, 400));

      if (shotPath) {
        /* 隐藏窗口的合成帧有滞后（约 2 秒）：反复截，直到两帧一致再落盘 */
        fs.mkdirSync(path.dirname(shotPath), { recursive: true });
        let img = null;
        let prevLen = -1;
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 400));
          img = await win.webContents.capturePage();
          const len = img.toPNG().length;
          if (len === prevLen) break;
          prevLen = len;
        }
        fs.writeFileSync(shotPath, img.toPNG());
        console.log('\n[info] 截图: ' + shotPath);
      }
    }

    if (consoleErrors.length) {
      console.log('\n=== 控制台告警 / 错误 ===');
      for (const t of consoleErrors) console.log('  ' + t);
    }
  } catch (err) {
    fail(String(err && err.stack ? err.stack : err));
  } finally {
    server.close();
    console.log('');
    if (failed) {
      console.error('[FAIL] webview 侧检查未通过');
      app.exit(1);
    } else {
      console.log('[OK] webview 侧全部通过：补丁版 Monaco 正常加载、满行两端对齐生效、消息同步正常');
      app.exit(0);
    }
  }
});
