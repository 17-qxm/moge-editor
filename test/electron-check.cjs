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
const { startServer, MEASURE, PROBE, PROBE_SETTINGS, PROBE_DRAG } = require('./harness.js');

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
            统计: m.stats[m.stats.length - 1] || null,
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
      if (!m.messages.includes('stats')) fail('webview 没有发出 stats');
      if (m.justifyOption !== true) fail('Monaco 没认出 justifyWrappedLines 选项（值=' + m.justifyOption + '）');
      if (!/Songti|Source Han|SimSun|serif/i.test(m.fontFamily)) fail('字体不是衬线族: ' + m.fontFamily);

      const unknown = consoleErrors.find((t) => /Unknown configuration option/i.test(t));
      if (unknown) fail('Monaco 不认识这个配置项: ' + unknown);

      /* 模拟输入 */
      const edited = await win.webContents.executeJavaScript(PROBE);
      await new Promise((r) => setTimeout(r, 400));
      if (!edited || !edited.startsWith('测试')) fail('输入之后没有发出正确的 edit 消息: ' + edited);

      /* 左上角的设置按钮 */
      if (!m.settingsButton) fail('左上角没有设置按钮');
      const settingsMsg = await win.webContents.executeJavaScript(PROBE_SETTINGS);
      if (settingsMsg !== 'openSettings') fail('点设置按钮没有发出 openSettings 消息: ' + settingsMsg);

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

      if (shotPath) {
        fs.mkdirSync(path.dirname(shotPath), { recursive: true });
        const img = await win.webContents.capturePage();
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
