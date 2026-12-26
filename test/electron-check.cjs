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
const { startServer, MEASURE, PROBE, PROBE_SETTINGS, PROBE_DRAG, PROBE_PANEL, PROBE_INDENT, PROBE_INDENT_TXT, PROBE_ZOOM, PROBE_PANEL_POS, PROBE_MARKDOWN, PROBE_MARKDOWN_SET, PROBE_REVEAL_IN, PROBE_REVEAL_OUT, PROBE_REVEAL_HEAD, PROBE_REVEAL_READ, PROBE_TYPEWRITER, PROBE_CODEBLOCK, PROBE_EDITLOGIC, PROBE_JUSTIFY_MD, PROBE_BADGE, PROBE_REVEAL_SPAN } = require('./harness.js');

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

      /* 「居中」不算行号那块：文字区中心 == 视口中心 */
      const gutter = await win.webContents.executeJavaScript(
        "(() => { const e=window.__mogeEditor; const li=e.getLayoutInfo(); const fr=document.querySelector('.moge-frame').getBoundingClientRect();" +
        " return { contentLeft: li.contentLeft, diff: Math.round((fr.left + li.contentLeft + fr.right) / 2 - window.innerWidth / 2) }; })()"
      );
      if (Math.abs(gutter.diff) > 2) fail('文字区没有对中（行号未剔除）: ' + JSON.stringify(gutter));

      /* markdown 渲染后，满行两端对齐仍然生效（被拉伸的行右边缘齐平） */
      const jm = await win.webContents.executeJavaScript(PROBE_JUSTIFY_MD);
      if (!jm || jm.just < 2) fail('markdown 渲染后没有两端对齐: ' + JSON.stringify(jm));
      else if (Math.max(...jm.rights) - Math.min(...jm.rights) > 2) {
        fail('markdown 渲染后两端对齐没对齐: ' + JSON.stringify(jm));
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
