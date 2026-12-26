'use strict';

/**
 * harness.js —— 模拟 webview 的测试页面（浏览器检查与 Electron 检查共用）。
 *
 * 页面刻意跟 VS Code 的 webview 保持一致：
 *   · 同样的 ESM 模块脚本（media/moge-editor.js）
 *   · 同样的 acquireVsCodeApi 桩
 *   · 同样的 init 消息
 * 这样在浏览器里量到的 DOM，跟 VS Code 里看到的就是同一套东西。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
};

/** 用来触发折行的长段落（和真实稿件一样：段落之间空一行） */
const SAMPLE = [
  '雾从江面上浮起来的时候，船老大正把最后一卷缆绳收进舱里，灯焰在风里歪向一边，照亮一排湿漉漉的舷窗。',
  '',
  '「还走吗？」有人问。',
  '',
  '他没有回答，只是把煤油灯举高了些；从这里往南，是没有航线的江面，江水把一切都推向下游，只有记忆逆流而上。',
].join('\n');

const SETTINGS = {
  justify: true,
  fontFamily: 'serif',
  fontSize: 16,
  lineHeight: 1.85,
  indentChars: 2,
  tabSize: 4,
  insertSpaces: true,
  followVSCodeIndent: false,
  spaceWidth: process.env.MOGE_SPACE_WIDTH || 'half',
  markdown: true,
  isMarkdown: true,
  typewriter: false,
  themeMode: process.env.MOGE_THEME_MODE || 'vscode',
  themePalette: process.env.MOGE_THEME_PALETTE || 'moge',
  themeColors: process.env.MOGE_THEME_BG ? { bg: process.env.MOGE_THEME_BG } : {},
  wordWrap: true,
  wordBreak: 'normal',
  showWhitespace: 'selection',
  contentWidth: 780,
};

const HARNESS_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: https: http:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self' blob:;" />
<link rel="stylesheet" href="/media/monaco/monaco.esm.css" />
<link rel="stylesheet" href="/media/moge-editor.css" />
<link rel="stylesheet" href="/media/markdown.css" />
<title>墨阁编辑器 · 模拟 webview</title>
</head>
<body>
<div id="moge-host" class="moge-host"></div>
<script>
  window.__messages = [];
  window.__consoleErrors = [];
  window.__sendInit = function () {
    window.postMessage({
      type: 'init',
      text: ${JSON.stringify(SAMPLE)},
      eol: 1,
      themeKind: ${JSON.stringify(process.env.MOGE_THEME_KIND || 'light')},
      settings: ${JSON.stringify(SETTINGS)},
    }, '*');
  };
  window.acquireVsCodeApi = function () {
    return {
      postMessage: function (msg) {
        window.__messages.push(msg);
        /*
         * 跟真实 VS Code 一样：webview 侧说「ready」了才下发 init。
         * webview 模块是顶层 await import()（要加载几 MB 的 monaco），
         * 它的 message 监听器注册得比 window load 晚 ——
         * 按固定时间发 init 会把消息丢掉，编辑器就永远建不起来。
         */
        if (msg && msg.type === 'ready' && !window.__initSent) {
          window.__initSent = true;
          window.__sendInit();
        }
      },
      getState: function () { return {}; },
      setState: function () {},
    };
  };
  window.addEventListener('error', function (e) { window.__consoleErrors.push(String(e.message)); });
  window.__mogeSettings = ${JSON.stringify(SETTINGS)};
</script>
<script src="/media/count-words.js"></script>
<script src="/lib/markdown.js"></script>
<script src="/media/markdown-view.js"></script>
<script type="module" src="/media/moge-editor.js"></script>
<script>
  /* 兜底：万一 ready 没来（老页面），30 秒后也发一次 init */
  window.addEventListener('load', function () {
    setTimeout(function () {
      if (!window.__initSent) {
        window.__initSent = true;
        window.__sendInit();
      }
    }, 30000);
  });
</script>
</body>
</html>`;

/** 起一个静态服务：把扩展目录当根，页面从 /__harness 取 */
function startServer(extRoot) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/__harness') {
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(HARNESS_HTML);
        return;
      }
      const file = path.join(extRoot, url.pathname.replace(/^\/+/, ''));
      if (!file.startsWith(extRoot) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** 在页面里跑的测量脚本 */
const MEASURE = `(() => {
  const lines = Array.from(document.querySelectorAll('.monaco-editor .view-line'));
  const info = lines.map((el) => {
    const cs = getComputedStyle(el);
    const rects = Array.from(el.querySelectorAll('span')).map((s) => s.getBoundingClientRect());
    const right = rects.length ? Math.max(...rects.map((r) => r.right)) : 0;
    return {
      text: (el.textContent || '').slice(0, 12),
      letterSpacing: cs.letterSpacing,
      width: Math.round(el.getBoundingClientRect().width),
      contentRight: Math.round(right),
    };
  });
  const editorEl = document.querySelector('.monaco-editor');
  const wrap = document.querySelector('.monaco-editor .view-lines');
  const msgs = window.__messages || [];
  return {
    lineCount: lines.length,
    lines: info,
    editorWidth: editorEl ? Math.round(editorEl.getBoundingClientRect().width) : 0,
    contentWidth: wrap ? Math.round(wrap.getBoundingClientRect().width) : 0,
    fontFamily: lines.length ? getComputedStyle(lines[0]).fontFamily : '',
    lineHeight: lines.length ? getComputedStyle(lines[0]).lineHeight : '',
    indentDecorations: document.querySelectorAll('.moge-paragraph-indent').length,
    messages: msgs.map((m) => m.type),
    /* 字数现在由扩展侧算，webview 只报选区 */
    selections: msgs.filter((m) => m.type === 'selection').map((m) => m.selection),
    pageErrors: window.__consoleErrors || [],
    /* getOption 只认选项对象 / 数字 id，配置项要问 getRawOptions */
    justifyOption: window.__mogeEditor ? window.__mogeEditor.getRawOptions().justifyWrappedLines : null,
    settingsButton: !!document.querySelector('.moge-toolbar-btn'),
    /* 当前行高亮的底色（Monaco 解析不了非 hex 的颜色时会回退成刺眼的红） */
    currentLineBg: (() => {
      const el = document.querySelector('.current-line');
      return el ? getComputedStyle(el).backgroundColor : null;
    })(),
    /* 段首缩进（注入文本那套）应该已经没了 */
    fakeIndentDecorations: document.querySelectorAll('.moge-paragraph-indent').length,
    /* 原生缩进设置 */
    indent: (() => {
      const ed = window.__mogeEditor;
      if (!ed) return null;
      const raw = ed.getRawOptions();
      const m = ed.getModel();
      return {
        tabSize: raw.tabSize,
        insertSpaces: raw.insertSpaces,
        modelTabSize: m ? m.getOptions().tabSize : null,
        modelInsertSpaces: m ? m.getOptions().insertSpaces : null,
      };
    })(),
    /* 实测：一个空格等于几个汉字宽（量真实渲染宽度） */
    spaceRatio: (() => {
      const line = document.querySelector('.monaco-editor .view-line');
      const host = document.querySelector('.moge-editor-host');
      if (!line || !host) return null;
      const cs = getComputedStyle(line);
      const probe = document.createElement('span');
      probe.style.cssText =
        'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;' +
        'font-family:' + cs.fontFamily + ';font-size:' + cs.fontSize + ';';
      host.appendChild(probe);
      probe.textContent = '中';
      const cjk = probe.getBoundingClientRect().width;
      probe.textContent = ' ';
      const sp = probe.getBoundingClientRect().width;
      probe.remove();
      return cjk ? Math.round((sp / cjk) * 100) / 100 : null;
    })(),
    editorBg: (() => {
      const el = document.querySelector('.monaco-editor');
      return el ? getComputedStyle(el).backgroundColor : null;
    })(),
  };
})()`;

/** 在页面里模拟一次输入 */
const PROBE = `(() => {
  const editor = window.__mogeEditor;
  if (!editor) return null;
  editor.executeEdits('probe', [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '测试' }]);
  const msgs = window.__messages || [];
  const edits = msgs.filter((m) => m.type === 'edit');
  return edits.length ? edits[edits.length - 1].text : null;
})()`;

/** 点面板里的「在 VS Code 设置里打开」 */
const PROBE_SETTINGS = `(() => {
  const link = document.querySelector('.moge-panel-link');
  if (!link) return null;
  link.click();
  const msgs = window.__messages || [];
  return msgs.length ? msgs[msgs.length - 1].type : null;
})()`;

/** 拖右边的把手，把正文列拉宽 120px */
const PROBE_DRAG = `(() => {
  const handle = document.querySelector('.moge-handle-right');
  const frame = document.querySelector('.moge-frame');
  if (!handle || !frame) return null;
  const before = frame.getBoundingClientRect().width;
  const r = handle.getBoundingClientRect();
  const x = r.x + r.width / 2;
  const y = r.y + 120;
  handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y }));
  window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x + 120, clientY: y }));
  window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x + 120, clientY: y }));
  return { before: Math.round(before), after: Math.round(frame.getBoundingClientRect().width) };
})()`;

/** 右上角的小面板：存在、圆角、能展开 */
const PROBE_PANEL = `(() => {
  const panel = document.querySelector('.moge-panel');
  const btn = document.querySelector('.moge-toolbar-btn');
  if (!panel || !btn) return null;
  const cs = getComputedStyle(panel);
  const before = panel.classList.contains('moge-panel-open');
  /* 量最终状态：先关掉过渡 */
  panel.style.transition = 'none';
  if (btn) btn.style.transition = 'none';
  btn.click();
  const after = panel.classList.contains('moge-panel-open');
  const rect = panel.getBoundingClientRect();
  const result = {
    borderRadius: cs.borderRadius,
    opened: after,
    wasOpen: before,
    width: Math.round(rect.width),
    controls: panel.querySelectorAll('[data-key]').length,
    stats: panel.querySelectorAll('[data-stat]').length,
    iconFaded: btn ? getComputedStyle(btn).opacity : null,
    toolbarOpen: document.querySelector('.moge-toolbar').classList.contains('moge-toolbar-open'),
    switchCount: panel.querySelectorAll('.moge-switch').length,
    switchRadius: (() => {
      const sw = panel.querySelector('.moge-switch');
      return sw ? getComputedStyle(sw).borderRadius : null;
    })(),
  };
  btn.click(); /* 收回去 */
  panel.style.transition = '';
  if (btn) btn.style.transition = '';
  return result;
})()`;

/**
 * Tab 的行为（分文件类型）：
 *   · Markdown —— 普通段落段首按 Tab **不写进文件**（段首缩进改成显示级的，
 *     因为按 CommonMark 缩进 4 格会被当成代码块）；列表项里按 Tab 调层级。
 *   · 纯文本 —— 段首按 Tab 插入 N 个**全角空格**（U+3000）。
 */
const PROBE_INDENT = `(() => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  const m = ed.getModel();
  const action = ed.getAction('moge.insertIndent');
  if (!action) return { action: false };
  m.setValue('段落第一行\\n第二段');
  ed.setPosition({ lineNumber: 1, column: 1 });
  action.run();
  const afterStart = m.getLineContent(1);
  /* 光标不在段首时 → 走原生 insertTab */
  ed.setPosition({ lineNumber: 2, column: 3 });
  action.run();
  return { action: true, afterStart, second: m.getLineContent(2) };
})()`;

/** 纯文本（.txt）里 Tab 插全角空格 */
const PROBE_INDENT_TXT = `(async () => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  const m = ed.getModel();
  const action = ed.getAction('moge.insertIndent');
  if (!action) return { action: false };
  /* 切成纯文本模式（isMarkdown = false）—— 消息是异步的，要等它生效 */
  window.postMessage({
    type: 'settings',
    settings: Object.assign({}, window.__mogeSettings, { isMarkdown: false }),
    themeKind: 'light',
  }, '*');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if (!window.__mogeSettings.isMarkdown) break;
  }
  await sleep(200);
  m.setValue('段落第一行');
  ed.setPosition({ lineNumber: 1, column: 1 });
  action.run();
  const line = m.getLineContent(1);
  return { action: true, line, fullWidth: (line.match(/^\\u3000+/) || [''])[0].length };
})()`;

/** Ctrl + 滚轮缩放 */
const PROBE_ZOOM = `(() => {
  const ed = window.__mogeEditor;
  const host = document.getElementById('moge-host');
  if (!ed || !host) return null;
  const before = getComputedStyle(document.querySelector('.monaco-editor .view-line')).fontSize;
  host.dispatchEvent(new WheelEvent('wheel', {
    deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true,
  }));
  const after = getComputedStyle(document.querySelector('.monaco-editor .view-line')).fontSize;
  return { before, after };
})()`;

/** 面板是不是落在正文列右边的空档里 */
const PROBE_PANEL_POS = `(() => {
  const panel = document.querySelector('.moge-panel');
  const frame = document.querySelector('.moge-frame');
  if (!panel || !frame) return null;
  const p = panel.getBoundingClientRect();
  const f = frame.getBoundingClientRect();
  return {
    panelRight: Math.round(p.right),
    frameRight: Math.round(f.right),
    windowRight: Math.round(window.innerWidth),
    inGutter: p.right >= f.right - 2,
  };
})()`;

/** Markdown 实时渲染：先塞一段 markdown 进去（渲染是异步的，测量要等下一轮） */
const PROBE_MARKDOWN_SET = `(() => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  const m = ed.getModel();
  const BT = String.fromCharCode(96);   /* 反引号，避开模板字符串里的转义 */
  m.setValue([
    '# 大标题',
    '',
    '这是一段 **加粗** 和 *斜体* 的文字，还有 ' + BT + '行内代码' + BT + '。',
    '',
    '> 一句引用',
    '',
    '- 列表项一',
    '- 列表项二',
  ].join('\\n'));
  if (window.__mogeRefreshMarkdown) window.__mogeRefreshMarkdown();
  /* 触发一次重绘（隐藏窗口里渲染是懒的） */
  ed.layout();
  return true;
})()`;

/** 再量：标题 / 粗体 / 隐藏标记有没有真的生效 */
const PROBE_MARKDOWN = `(() => {
  const hidden = Array.from(document.querySelectorAll('.monaco-editor .moge-md-hide'));
  const h1 = document.querySelector('.monaco-editor .moge-md-h1');
  const bold = document.querySelector('.monaco-editor .moge-md-bold');
  const quote = document.querySelector('.monaco-editor .moge-md-quote');
  const list = document.querySelector('.monaco-editor .moge-md-list');
  const code = document.querySelector('.monaco-editor .moge-md-code');
  return {
    hiddenCount: hidden.length,
    hiddenText: hidden.map((el) => el.textContent).join('').slice(0, 40),
    allHidden: hidden.every((el) => getComputedStyle(el).display === 'none'),
    hasH1: !!h1,
    h1Size: h1 ? getComputedStyle(h1).fontSize : null,
    hasBold: !!bold,
    hasQuote: !!quote,
    hasList: !!list,
    hasCode: !!code,
  };
})()`;

/** Typora 式编辑：把光标放进**行内语法块**里 → 这个块应该露出 markdown 源码
 *  （第 3 行是「这是一段 **加粗** 和 *斜体* …」，第 9 列正好落在「加粗」里） */
const PROBE_REVEAL_IN = `(() => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  ed.setPosition({ lineNumber: 3, column: 9 });
  return true;
})()`;

/** 把光标移到空行 → 这块不再是「正在编辑的块」，标记重新藏起来 */
const PROBE_REVEAL_OUT = `(() => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  ed.setPosition({ lineNumber: 2, column: 1 });
  return true;
})()`;

/** 把光标移到标题行 → 标题的 '#' 应该露出来 */
const PROBE_REVEAL_HEAD = `(() => {
  const ed = window.__mogeEditor;
  if (!ed) return null;
  ed.setPosition({ lineNumber: 1, column: 3 });
  return true;
})()`;

/** 读当前可见文本：.moge-md-hide 是 display:none，innerText 里就没有它们 */
const PROBE_REVEAL_READ = `(() => {
  const v = document.querySelector('.monaco-editor .view-lines');
  const txt = v ? v.innerText : '';
  return {
    hasRawBold: txt.indexOf('**加粗**') >= 0,
    hasRawHash: txt.indexOf('#') >= 0,
    hiddenCount: document.querySelectorAll('.monaco-editor .moge-md-hide').length,
    sample: txt.slice(0, 90),
  };
})()`;

/** 打字机模式：打开 → 光标居中；编辑 → 相对位置不变；手动滚 → 用新位置当锚点 */
const PROBE_TYPEWRITER = `(async () => {
  const e = window.__mogeEditor;
  const m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  m.setValue(Array.from({ length: 200 }, (_, i) => '第 ' + i + ' 行').join('\\n'));
  window.postMessage({ type: 'settings', settings: Object.assign({}, window.__mogeSettings, { typewriter: true }), themeKind: 'light' }, '*');
  await sleep(400);
  e.setPosition({ lineNumber: 100, column: 1 });
  await sleep(300);
  const li = e.getLayoutInfo();
  const lh = e.getRawOptions().lineHeight || 30;
  const rel1 = e.getTopForLineNumber(100) - e.getScrollTop();
  const centered = Math.abs(rel1 - (li.height - lh) / 2) <= 3;
  e.setScrollTop(e.getScrollTop() + 120);
  await sleep(300);
  const relAfterScroll = e.getTopForLineNumber(100) - e.getScrollTop();
  e.setPosition({ lineNumber: 101, column: 1 });
  await sleep(300);
  const rel2 = e.getTopForLineNumber(101) - e.getScrollTop();
  const stays = Math.abs(rel2 - relAfterScroll) <= 2;
  return { centered, rel1, half: (li.height - lh) / 2, relAfterScroll, rel2, stays };
})()`;

/** 围栏代码块：整行底色 class（.moge-md-codeblock-line）+ 首尾圆角 + 等宽字体 */
const PROBE_CODEBLOCK = `(async () => {
  const e = window.__mogeEditor; const m = e.getModel(); const BT = String.fromCharCode(96);
  m.setValue(['# 标题','','正文一段。','', BT+BT+BT+'js', 'const a = 1;', 'console.log(a);', '}', BT+BT+BT, '', '结尾段落。'].join('\\n'));
  window.__mogeRefreshMarkdown(); e.layout();
  await new Promise((r) => setTimeout(r, 1000));
  const lines = document.querySelectorAll('.moge-md-codeblock-line');
  const first = document.querySelector('.moge-md-codeblock-first');
  const last = document.querySelector('.moge-md-codeblock-last');
  const span = document.querySelector('.moge-md-codeblock');
  return {
    count: lines.length,
    hasFirst: !!first,
    hasLast: !!last,
    radius: first ? getComputedStyle(first).borderTopLeftRadius : null,
    font: span ? getComputedStyle(span).fontFamily.slice(0, 30) : null,
    bg: first ? getComputedStyle(first).backgroundColor : null,
    syn: document.querySelectorAll('.monaco-editor .moge-md-syn').length,
    langLabel: document.querySelector('.moge-md-codeblock-lang') ? document.querySelector('.moge-md-codeblock-lang').textContent : null,
  };
})()`;

/** 反引号自动配对：光标处打一个 ` → 变成 ``，光标在中间；links 打开 */
const PROBE_EDITLOGIC = `(() => {
  const e = window.__mogeEditor, m = e.getModel();
  m.setValue('abc');
  e.setPosition({ lineNumber: 1, column: 4 });
  const a = e.getAction('moge.mdBackquotePair');
  if (!a) return null;
  a.run();
  return { text: m.getValue(), column: e.getPosition().column, links: e.getRawOptions().links };
})()`;

/** markdown 渲染后，满行两端对齐仍在（跨行段落左右齐边） */
const PROBE_JUSTIFY_MD = `(async () => {
  const e = window.__mogeEditor; const m = e.getModel();
  m.setValue('这一段**加粗的中文**文字用来测试，在 Markdown 渲染之后两端对齐还能不能好好工作，我们再多写很多很多字来确保这一行会折到第二行，继续补字继续补字直到超过一行为止。');
  window.__mogeRefreshMarkdown(); e.layout();
  await new Promise((r) => setTimeout(r, 600));
  const lines = [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => {
    const sp = [...l.querySelectorAll('span')].map((s) => s.getBoundingClientRect());
    return {
      ls: getComputedStyle(l).letterSpacing,
      right: Math.round(Math.max(...sp.map((r) => r.right))),
    };
  });
  const just = lines.filter((x) => parseFloat(x.ls) > 0);
  return { total: lines.length, just: just.length, rights: just.map((x) => x.right) };
})()`;

/*
 * 徽章行：真实文件 D:\code\AstrBot\docs\zh\deploy\when-deployed.md 第 14 行
 *   AstrBot 主仓库：[![wakatime](...svg)](https://wakatime.com/badge/user/...)
 * 曾经的 bug：扫描器把内层图片的 ']' 当成外层链接的结束符，
 * 于是外层的 '](href)' 裸露成明文，渲染成 4 行。
 * 这里量的是「可见文本」：裸露的 ']' / '(https://' 都不该出现，
 * 外层链接地址也不该出现，但 alt 文字（wakatime）应该在。
 */
const BADGE_TEXT =
  'AstrBot 主仓库：[![wakatime](https://wakatime.com/badge/user/915e5316-99c6-4563-a483-ef186cf000c9/project/018e705a-a1a7-409a-a849-3013485e6c8e.svg)]' +
  '(https://wakatime.com/badge/user/915e5316-99c6-4563-a483-ef186cf000c9/project/018e705a-a1a7-409a-a849-3013485e6c8e)';

/** 外层链接的地址（没有 .svg 后缀的那一条） */
const BADGE_OUTER_URL =
  'https://wakatime.com/badge/user/915e5316-99c6-4563-a483-ef186cf000c9/project/018e705a-a1a7-409a-a849-3013485e6c8e';

/** 量徽章行的渲染结果（可见文本里不能有裸露的语法） */
const PROBE_BADGE = `(async () => {
  const e = window.__mogeEditor;
  if (!e) return null;
  const m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  m.setValue(${JSON.stringify(BADGE_TEXT)});
  if (window.__mogeRefreshMarkdown) window.__mogeRefreshMarkdown();
  e.layout();
  const read = () => {
    const lines = [...document.querySelectorAll('.monaco-editor .view-line')]
      .map((l) => (l.innerText || '').replace(/\\u00a0/g, ' '));
    const text = lines.join('\\n');
    const imgAlts = [...document.querySelectorAll('.monaco-editor img')]
      .map((im) => im.getAttribute('alt') || '');
    /*
     * 图片是用「注入一个零宽 span + ::after 伪元素」画出来的，
     * 所以没有 <img> 元素，要去看 .moge-md-img 的 ::after。
     *   · 加载成功：::after 的 background-image 指向图片地址
     *   · 加载失败：::after 换成「🖼 + alt 文字」的占位
     */
    const imgEls = [...document.querySelectorAll('.monaco-editor .moge-md-img')];
    const imgBg = imgEls.map((el) => getComputedStyle(el, '::after').backgroundImage || '');
    const imgContent = imgEls.map((el) => getComputedStyle(el, '::after').content || '');
    return {
      lines: lines,
      text: text,
      lineCount: lines.length,
      hasBareBracket: text.indexOf(']') >= 0,
      hasBareLink: text.indexOf('](') >= 0,
      hasBareUrl: text.indexOf('(https://') >= 0,
      hasOuterUrl: text.indexOf(${JSON.stringify(BADGE_OUTER_URL)}) >= 0,
      hasAltText: text.indexOf('wakatime') >= 0,
      imgAlts: imgAlts,
      hasImgAlt: imgAlts.some((a) => a.indexOf('wakatime') >= 0),
      imgCount: imgEls.length,
      imgBg: imgBg,
      imgContent: imgContent,
      /* 图片画出来了（成功或失败占位都算） */
      hasImgBox: imgEls.length > 0,
      hasBadgeImg: imgBg.some((b) => b.indexOf('wakatime.com') >= 0),
      hasImgPlaceholder: imgContent.some((c) => c.indexOf('wakatime') >= 0),
    };
  };
  /* 隐藏窗口里 DOM 更新是懒的：轮询到内容稳定为止（不要固定 sleep） */
  let cur = null;
  let prev = null;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    cur = read();
    if (cur.lineCount > 0 && prev && prev.text === cur.text) break;
    prev = cur;
  }
  return cur;
})()`;

/** Typora 式编辑：光标在哪个语法块里，就只露那个块（其它行 / 其它块不动） */
const PROBE_REVEAL_SPAN = `(async () => {
  const e = window.__mogeEditor, m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const lines = () =>
    [...document.querySelectorAll('.monaco-editor .view-line')]
      .slice(0, 3)
      .map((l) => l.innerText.replace(/ /g, ' '));
  const put = async (text, line, col, expect) => {
    m.setValue(text);
    window.__mogeRefreshMarkdown();
    await sleep(400);
    e.setPosition({ lineNumber: line, column: col });
    /* DOM 更新是懒的（隐藏窗口里可能要一秒多）—— 轮询到期望值为止 */
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const ls = lines();
      if (!expect || ls.join('|') === expect.join('|')) return ls;
    }
    return lines();
  };

  /* A: 三行各有一对 ** —— 点哪行只露哪行 */
  const three = '**第一行**\\n**第二行**\\n**第三行**';
  const a2 = await put(three, 2, 3, ['第一行', '**第二行**', '第三行']);
  const a3 = await put(three, 3, 3, ['第一行', '第二行', '**第三行**']);
  const a1 = await put(three, 1, 3, ['**第一行**', '第二行', '第三行']);

  /* C: 同一行两个 ** —— 光标在第一个里就只露第一个 */
  const c1 = (await put('**粗** 中间 **粗2**', 1, 3, ['**粗** 中间 粗2']))[0];
  const c2 = (await put('**粗** 中间 **粗2**', 1, 12, ['粗 中间 **粗2**']))[0];

  return { a1: a1, a2: a2, a3: a3, c1: c1, c2: c2 };
})()`;

module.exports = {
  SAMPLE,
  SETTINGS,
  HARNESS_HTML,
  startServer,
  MEASURE,
  PROBE,
  PROBE_SETTINGS,
  PROBE_DRAG,
  PROBE_PANEL,
  PROBE_INDENT,
  PROBE_INDENT_TXT,
  PROBE_ZOOM,
  PROBE_PANEL_POS,
  PROBE_MARKDOWN,
  PROBE_MARKDOWN_SET,
  PROBE_REVEAL_IN,
  PROBE_REVEAL_OUT,
  PROBE_REVEAL_HEAD,
  PROBE_REVEAL_READ,
  PROBE_TYPEWRITER,
  PROBE_CODEBLOCK,
  PROBE_EDITLOGIC,
  PROBE_JUSTIFY_MD,
  PROBE_BADGE,
  PROBE_REVEAL_SPAN,
};
