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
  /*
   * 会话 epoch：主进程真实实现会生成一个随机值（extension.js 的 nonce()），
   * 随 init 下发给 webview；webview 只认带当前 epoch 的 edit。
   * 测试桩要模拟这个 —— 不带 epoch 的话 webview 不会外发任何 edit
   * （pushEdit 里有一句「没有 currentEpoch 就 return」）。
   */
  window.__epoch = 'test-epoch-' + Math.random().toString(36).slice(2, 10);
  window.__sendInit = function () {
    window.postMessage({
      type: 'init',
      epoch: window.__epoch,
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
<script src="/lib/paste-md.js"></script>
<script src="/media/markdown-view.js"></script>
<script type="module" src="/media/math-view.js"></script>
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
      const rootAbs = path.resolve(extRoot);
      const file = path.resolve(rootAbs, url.pathname.replace(/^\/+/, ''));
      if (path.relative(rootAbs, file).startsWith('..') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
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
    /* 等「当前设置」真的变成 .txt 模式（webview 把它存在 __mogeCurrentSettings） */
    const cur = window.__mogeCurrentSettings || window.__mogeSettings;
    if (cur && cur.isMarkdown === false) break;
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

/**
 * 加粗行的两端对齐 + 正文列布局（两个回归点）：
 *
 * 1. **加粗的行也要两端对齐**。
 *    monaco 是按 400 字重算换行点的，但加粗的拉丁字母每字宽 0.3px 左右
 *    （Songti 没有真粗体，浏览器合成的会略微变宽），渲染出来比 monaco 估的宽 ——
 *    整行溢出正文列，末尾的字被裁掉，两端对齐也失效。
 *    这里用真实文件（EULA.md）的那段带加粗的文字来量。
 *
 * 2. **行号不占正文列**：行号挂在正文列左边的空白里，
 *    正文列的宽度就是你拖出来的那个数，右边因此多出一份空白。
 */
const PROBE_BOLD_JUSTIFY = `(async () => {
  const e = window.__mogeEditor; const m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const li = e.getLayoutInfo();
  const target = li.contentWidth - li.verticalScrollbarWidth;
  /* 正文列的右边界（内容区左边是行号） */
  const frame = document.querySelector('.moge-frame');
  const fr = frame ? frame.getBoundingClientRect() : null;
  const textRight = fr ? fr.left + li.contentLeft + target : 0;

  const read = () => {
    const lines = [...document.querySelectorAll('.monaco-editor .view-line')];
    const rows = [];
    for (const l of lines) {
      const inner = l.firstElementChild || l;
      const ir = inner.getBoundingClientRect();
      const cs = getComputedStyle(l);
      let n = 0;
      const walk = (node) => {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3) n += Array.from(c.nodeValue || '').length;
          else if (c.nodeType === 1) {
            if (getComputedStyle(c).display === 'none') continue;
            walk(c);
          }
        }
      };
      walk(inner);
      if (!n) continue;
      rows.push({
        txt: (l.innerText || '').replace(/\\u00a0/g, ' '),
        ls: cs.letterSpacing,
        n: n,
        right: Math.round(ir.right * 100) / 100,
        width: Math.round(ir.width * 100) / 100,
        overflow: Math.round((ir.right - textRight) * 100) / 100,
        bold: !!l.querySelector('.moge-md-bold'),
      });
    }
    return rows;
  };

  /* 真实文件里那段：开头是加粗的英文，中间有加粗的中文 */
  const TEXT = 'AstrBot 是一个遵循 **GNU Affero General Public License v3（AGPLv3）** 协议发布的**免费开源软件项目。**\\n\\n* 截至目前，AstrBot 项目未开展任何形式的商业化服务，AstrBot 团队也未通过本项目向用户提供任何收费服务。若您因使用 AstrBot 被要求付费，请务必提高警惕，谨防诈骗行为。';
  m.setValue(TEXT);
  window.__mogeRefreshMarkdown();
  e.layout();
  await sleep(800);

  /* 拖窄正文列，让加粗段落折行（折行后那行才需要拉伸） */
  const h = document.querySelector('.moge-handle-right');
  let dragged = false;
  if (h) {
    const r = h.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + 200;
    h.dispatchEvent(new MouseEvent('mousedown', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: x - 300, clientY: y, bubbles: true, cancelable: true, buttons: 1 }));
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: x - 300, clientY: y, bubbles: true, cancelable: true, buttons: 1 }));
    dragged = true;
    /* 等重新折行完成：隐藏窗口里 DOM 更新是懒的，要轮询 */
    let last = -1;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      e.layout();
      const w = e.getLayoutInfo().contentWidth;
      if (w === last && w < 700) break;
      last = w;
    }
    await sleep(400);
  }

  const li2 = e.getLayoutInfo();
  const target2 = li2.contentWidth - li2.verticalScrollbarWidth;
  const frame2 = document.querySelector('.moge-frame');
  const fr2 = frame2 ? frame2.getBoundingClientRect() : null;
  const textRight2 = fr2 ? fr2.left + li2.contentLeft + target2 : 0;
  const rows = [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => {
    const inner = l.firstElementChild || l;
    const ir = inner.getBoundingClientRect();
    const cs = getComputedStyle(l);
    let n = 0;
    const walk = (node) => {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) n += Array.from(c.nodeValue || '').length;
        else if (c.nodeType === 1) {
          if (getComputedStyle(c).display === 'none') continue;
          walk(c);
        }
      }
    };
    walk(inner);
    return {
      txt: (l.innerText || '').replace(/\\u00a0/g, ' '),
      ls: cs.letterSpacing,
      n: n,
      right: Math.round(ir.right * 100) / 100,
      width: Math.round(ir.width * 100) / 100,
      overflow: Math.round((ir.right - textRight2) * 100) / 100,
      bold: !!l.querySelector('.moge-md-bold'),
    };
  }).filter((r) => r.n > 0);

  /* 行号的位置（在正文列左边） */
  const nums = [...document.querySelectorAll('.monaco-editor .line-numbers')];
  const nr = nums.length ? nums[nums.length - 1].getBoundingClientRect() : null;
  const firstRow = rows[0];
  const textLeft = firstRow && fr2 ? fr2.left + li2.contentLeft : 0;

  return {
    dragged: dragged,
    contentWidth: li2.contentWidth,
    contentLeft: li2.contentLeft,
    target: target2,
    textRight: textRight2,
    rows: rows,
    /* 溢出正文列右边界的行（末尾的字会被裁掉） */
    overflowing: rows.filter((r) => r.overflow > 1),
    /* 加粗且被拉伸的行（ls 为负 = 被压回来；为正 = 被拉开） */
    boldRows: rows.filter((r) => r.bold),
    /* 满行（宽度撑满正文列）的右边缘 —— 应该落在正文列右边界上。
     * 用「满行」而不是「被拉伸的行」：markdown 加粗的行是**压回**型的
     * （负字距），只算拉伸行就把它漏掉了。 */
    fullRights: rows
      .filter((r) => r.width >= target2 - 5)
      .map((r) => r.right),
    /* 被拉伸的行的右边缘（正字距）—— 它们之间也应该彼此齐平 */
    justifiedRights: rows
      .filter((r) => {
        const v = parseFloat(r.ls);
        return Number.isFinite(v) && v > 0;
      })
      .map((r) => r.right),
    numberRight: nr ? Math.round(nr.right) : null,
    textLeft: Math.round(textLeft),
    /* 右边留白 vs 左边留白（左边留白从行号那一块的起点算） */
    rightMargin: Math.round(window.innerWidth - textRight2),
    leftMargin: Math.round(fr2 ? fr2.left : textLeft),
  };
})()`;

/**
 * 通用探针：按 `window.__mogeCase` 描述的场景，量加粗行的两端对齐 + 正文列布局。
 *
 * `window.__mogeCase = { label, text, settings }`
 *   · label    —— 场景名（回显用）
 *   · text     —— 要塞进编辑器的 markdown 原文
 *   · settings —— 要覆盖的设置（会跟 window.__mogeSettings 合并后 postMessage 过去）
 *
 * 返回值里有：
 *   · rows        —— 每个可见行：文字 / 字距 / 左右边缘 / 相对正文列右边界溢出量
 *   · justified   —— 被拉伸（字距 ≠ 0）的行：它们的右边缘应该彼此齐平
 *   · overflowing —— 溢出正文列右边界（末尾会被裁掉）的行
 *   · textLeft / textRight —— 正文列（文字区）的左右边界
 *   · numberRight —— 行号的右边缘（应当 ≤ textLeft，即挂在正文列左边的空白里）
 *   · rightMargin / leftMargin —— 正文列右 / 左边各留了多少空白
 */
const PROBE_JUSTIFY_CASE = `(async () => {
  const c = window.__mogeCase || {};
  const e = window.__mogeEditor;
  const m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  if (c.settings) {
    window.postMessage({
      type: 'settings',
      settings: Object.assign({}, window.__mogeSettings, c.settings),
      themeKind: 'light',
    }, '*');
    await sleep(700);
  }

  m.setValue(String(c.text || ''));
  /*
   * 把光标挪到**文档末尾**。
   *
   * 为什么：Typora 式编辑里，光标落在某个行内块里时，那个块的标记会**露出来**
   * （hideInline 在 revealInline 时直接 return）—— 这是**正确行为**。
   * 而 setValue 之后光标在 (1,1)，如果文本以两个星号开头，光标就在加粗块里，
   * 标记会露出来，量到的宽度也就多出那两个星号 —— 干扰「加粗行溢出」的测量。
   */
  try {
    const lastLine = m.getLineCount();
    e.setPosition({ lineNumber: lastLine, column: m.getLineMaxColumn(lastLine) });
  } catch (_) {
    /* 忽略 */
  }
  if (window.__mogeRefreshMarkdown) window.__mogeRefreshMarkdown();
  e.layout();

  /*
   * 溢出参照系：**必须**用正文列的右边界，不能用 .view-lines 的右缘。
   *
   * monaco 里 view-lines 的宽度 = max(contentWidth, 最宽行宽)，
   * 而真正的正文列右边界 = 框左 + 行号宽 + contentWidth - 滚动条宽。
   * 两者至少差一个滚动条宽（≈10px），而且某行真的溢出时
   * view-lines 会跟着变宽 —— 溢出量自己把自己抹平，
   * 最该抓住的「加粗行溢出」恰恰是最难被抓到的那种。
   */
  const li = e.getLayoutInfo();
  const frameEl = document.querySelector('.moge-frame');
  const fr0 = frameEl ? frameEl.getBoundingClientRect() : null;
  const colRight = fr0 ? fr0.left + li.contentLeft + li.contentWidth - li.verticalScrollbarWidth : 0;

  const measure = () => {
    const vl = document.querySelector('.monaco-editor .view-lines');
    const vlr = vl ? vl.getBoundingClientRect() : null;
    const rows = [];
    for (const l of document.querySelectorAll('.monaco-editor .view-line')) {
      const inner = l.firstElementChild || l;
      const ir = inner.getBoundingClientRect();
      const cs = getComputedStyle(l);
      let n = 0;
      const walk = (node) => {
        for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
          if (ch.nodeType === 3) n += Array.from(ch.nodeValue || '').length;
          else if (ch.nodeType === 1) {
            if (getComputedStyle(ch).display === 'none') continue;
            walk(ch);
          }
        }
      };
      walk(inner);
      if (!n) continue;
      const boldRuns = [...l.querySelectorAll('.moge-md-bold')].map((s) => {
        const sr = s.getBoundingClientRect();
        return {
          text: (s.textContent || '').slice(0, 24),
          width: Math.round(sr.width * 100) / 100,
          chars: Array.from(s.textContent || '').length,
          /* 字号不能写死：缩放测试会把字号改掉（18px） */
          fontSize: parseFloat(getComputedStyle(s).fontSize) || 0,
        };
      });
      /*
       * 「不该参与两端对齐」的行：代码块 / 标题 / 分隔线（见 monaco-patch.js 的
       * mogeLineIsExcluded）。它们右边界口径不同 —— 不做通用断言，
       * 由专门场景单独验「字距为 normal 且不溢出」。
       */
      const excluded =
        !!l.querySelector('.moge-md-codeblock, .moge-md-heading, .moge-md-rule') ||
        l.classList.contains('moge-md-codeblock-line');
      /*
       * 行装不装得下：自然宽度（字距归零）比正文列宽。
       * 列表/引用/表格里有 inline padding（0.4em / 0.8em）的行，
       * 被折行挤下来的满行天然就比列宽多那几个像素 —— 那是排版本来的样子，
       * 不是溢出。真正该判「溢出」的是「装不下还被硬塞进来」的行：
       * 自然宽度 ≤ 列宽（或包含 indent 后仍 ≤ 列宽），却因为对齐没做好而越界。
       */
      const lsNum = parseFloat(cs.letterSpacing) || 0;
      let natural = ir.width;
      if (Number.isFinite(lsNum) && lsNum !== 0) {
        let vis = 0;
        const walk2 = (node) => {
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
            if (ch.nodeType === 3) vis += (ch.nodeValue || '').replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').length;
            else if (ch.nodeType === 1) {
              if (getComputedStyle(ch).display === 'none') continue;
              if (ch.classList && ch.classList.contains('mtkz')) continue;
              walk2(ch);
            }
          }
        };
        walk2(inner);
        natural = ir.width - lsNum * vis;
      }
      rows.push({
        txt: (l.innerText || '').replace(/\\u00a0/g, ' ').slice(0, 30),
        ls: cs.letterSpacing,
        n: n,
        left: Math.round(ir.left * 100) / 100,
        right: Math.round(ir.right * 100) / 100,
        width: Math.round(ir.width * 100) / 100,
        overflow: Math.round((ir.right - colRight) * 100) / 100,
        bold: boldRuns.length > 0,
        punct: !!l.querySelector('.moge-justify-punctuation'),
        boldRuns: boldRuns,
        excluded: excluded,
        natural: Math.round(natural * 100) / 100,
        flag: l.getAttribute('data-moge-overflow'),
        /* 行级 / 文字级 class（诊断 & 断言用） */
        lineCls: l.className || '',
        codeblock: !!(l.classList.contains('moge-md-codeblock-line') || l.querySelector('.moge-md-codeblock')),
        heading: !!(l.querySelector('.moge-md-heading') || l.querySelector('.moge-md-h1, .moge-md-h2, .moge-md-h3, .moge-md-h4, .moge-md-h5, .moge-md-h6')),
        /* 段首文字左缘（用于验缩进确实生效）：首字符 Range 的左缘 */
        inkLeft: (() => {
          let first = null;
          const walk3 = (node) => {
            for (let ch = node.firstChild; ch && !first; ch = ch.nextSibling) {
              if (ch.nodeType === 3) {
                const v = ch.nodeValue || '';
                if (v.trim()) first = ch;
              } else if (ch.nodeType === 1) {
                if (getComputedStyle(ch).display === 'none') continue;
                walk3(ch);
              }
            }
          };
          walk3(inner);
          if (!first) return null;
          try {
            const rg = document.createRange();
            const v = first.nodeValue || '';
            let s = 0;
            while (s < v.length && /\\s/.test(v.charAt(s))) s++;
            rg.setStart(first, s);
            rg.setEnd(first, Math.min(v.length, s + 1));
            const rr = rg.getClientRects();
            return rr.length ? Math.round(rr[0].left * 100) / 100 : null;
          } catch (e) {
            return null;
          }
        })(),
        lineLeft: Math.round(l.getBoundingClientRect().left * 100) / 100,
      });
    }
    return {
      rows: rows,
      vlLeft: vlr ? vlr.left : 0,
      vlRight: vlr ? vlr.right : 0,
    };
  };

  /*
   * 隐藏窗口里 DOM 更新是懒的：轮询到稳定为止。
   *
   * 但**光靠「连续两次相同」不够** —— monaco 还没重绘时，
   * 量到的仍然是上一个场景的 DOM，连续两次采样一模一样 → 立刻 break。
   * 所以还要要求「签名相对第一次采样发生过变化」。
   */
  let cur = null;
  let sig = '';
  let prevSig = '';
  let firstSig = null;
  for (let i = 0; i < 70; i++) {
    await sleep(200);
    e.layout();
    cur = measure();
    sig = cur.rows.map((r) => r.txt + '@' + r.right + '#' + r.ls).join('|');
    if (firstSig === null) firstSig = sig;
    if (sig !== firstSig && sig === prevSig) break;
    prevSig = sig;
  }

  const rows = cur.rows;
  const frame = document.querySelector('.moge-frame');
  const fr = frame ? frame.getBoundingClientRect() : null;
  /* 正文列右边界 = 框右 - 垂直滚动条宽 */
  const textRight = fr ? fr.right - li.verticalScrollbarWidth : cur.vlRight;
  const textLeft = fr ? fr.left + li.contentLeft : cur.vlLeft;
  const textWidth = textRight - textLeft;
  const nums = [...document.querySelectorAll('.monaco-editor .line-numbers')];
  const nr = nums.length ? nums[nums.length - 1].getBoundingClientRect() : null;
  /*
   * 分清三种行：
   *   · 被**拉伸**（正字距）—— 本来不够宽，两端对齐把它撑到列边界
   *   · 被**压回**（负字距）—— 本来超宽（markdown 加粗、monaco 度量偏差），
   *     压回列边界，保证末尾不被裁
   *   · 段落末行 / 短行 —— 不拉伸也不压
   *
   * 关键：**拉伸行和压回行的右边缘都应该正好落在列边界上**。
   * 所以「齐平」这件事该拿「满行」（宽度 ≈ 列宽的行）来比，
   * 而不是只比被拉伸的行 —— 加粗行是压回型的，比拉伸行更能暴露问题。
   */
  const stretched = rows.filter((r) => {
    const v = parseFloat(r.ls);
    return Number.isFinite(v) && v > 0;
  });
  const compressed = rows.filter((r) => {
    const v = parseFloat(r.ls);
    return Number.isFinite(v) && v < 0;
  });
  /* 满行 = 宽度已经撑满正文列的行（段落末行/短行不算） */
  const full = rows.filter((r) => !r.excluded && r.width >= textWidth - 5);

  return {
    label: c.label || '',
    rows: rows,
    justified: stretched.map((r) => ({
      txt: r.txt,
      ls: r.ls,
      right: r.right,
      overflow: r.overflow,
      bold: r.bold,
    })),
    justifiedRights: stretched.map((r) => r.right),
    compressedRights: compressed.map((r) => r.right),
    compressed: compressed.map((r) => ({
      txt: r.txt,
      ls: r.ls,
      right: r.right,
      overflow: r.overflow,
    })),
    /* 满行的右边缘 —— 拉伸的和压回的都算，它们都该落在列边界上 */
    fullRights: full.map((r) => r.right),
    fullCount: full.length,
    /*
     * 「装不下」之外的真溢出：
     *   · 排除行（代码块/标题/分隔线）不参与 —— 口径不同，由专门场景验；
     *   · 自然宽度 ≤ 列宽的行，却还是越过了列边界 → 对齐没兜住，末尾会被裁；
     *   · 自然宽度 > 列宽的行（列表/引用的 inline padding）只有溢出超过 2px 才算
     *     （1px 以内是行级区块/对齐的舍入，排版本就这样）。
     */
    overflowing: rows.filter((r) => {
      if (r.excluded) return false;
      const over = r.overflow;
      if (over <= 1) return false;
      if (typeof r.natural !== 'number') return true;
      if (r.natural <= textWidth + 0.5) return true;
      return over > 2;
    }),
    punctRows: rows.filter((r) => r.punct),
    textLeft: Math.round(textLeft),
    textRight: Math.round(textRight),
    textWidth: Math.round(textWidth),
    vlLeft: Math.round(cur.vlLeft),
    vlRight: Math.round(cur.vlRight),
    /* 参照系自检用：view-lines 的右缘应当≈正文列右缘（差值就是滚动条宽） */
    refGap: Math.round((cur.vlRight - textRight) * 100) / 100,
    contentWidth: li.contentWidth,
    contentLeft: li.contentLeft,
    vsw: li.verticalScrollbarWidth,
    frame: fr
      ? { left: Math.round(fr.left), right: Math.round(fr.right), width: Math.round(fr.width) }
      : null,
    numberRight: nr ? Math.round(nr.right) : null,
    numberLeft: nr ? Math.round(nr.left) : null,
    windowWidth: window.innerWidth,
    rightMargin: Math.round(window.innerWidth - textRight),
    leftMargin: fr ? Math.round(fr.left) : 0,
  };
})()`;

/**
 * markdown 渲染后，满行两端对齐仍在（跨行段落左右齐边）。
 *
 * 注意两件事：
 *   1. **只要有 1 行被拉伸**就算通过 —— 段落最后一行本来就不拉伸，
 *      文本够长时未必能凑出第 2 个满行，别把期望写成 2。
 *   2. 右边缘要用**正文列右边界**做参照（框右 - 滚动条宽），
 *      不能用「各 span 右缘的最大值」—— 那只是墨迹的右缘，
 *      句末标点的悬挂留白会让它比列边界短好几个像素。
 */
const PROBE_JUSTIFY_MD = `(async () => {
  const e = window.__mogeEditor; const m = e.getModel();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  m.setValue('这一段**加粗的中文**文字用来测试，在 Markdown 渲染之后两端对齐还能不能好好工作，我们再多写很多很多字来确保这一行会折到第二行，继续补字继续补字直到超过一行为止。');
  /*
   * 顺序很重要：**先 layout（让 monaco 重新折行），再刷 markdown**。
   * 反过来的话，刷的时候量到的是旧折行位置。
   */
  e.layout();
  window.__mogeRefreshMarkdown();
  /*
   * 等字距真的被设上。
   *
   * ⚠️ 轮询里**不能**再调 e.layout() ——
   * layout 会让 monaco 重写 .view-line 的 inline style，**把我们刚设的
   * letter-spacing 清掉**，于是量到的是刚被清空的字距（永远对不齐）。
   *
   * ⚠️ 判断「有没有字距」不能用 parseFloat(x) !== 0 ——
   * parseFloat('normal') 是 NaN，而 NaN !== 0 为真，
   * 会让「还没对齐」的状态被误判成「已对齐」而立刻退出循环。
   */
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const ls = [...document.querySelectorAll('.monaco-editor .view-line')].map(
      (l) => getComputedStyle(l).letterSpacing
    );
    const hasSpacing = ls.some((x) => {
      const v = parseFloat(x);
      return Number.isFinite(v) && v !== 0;
    });
    if (ls.length >= 2 && hasSpacing) break;
  }
  const li = e.getLayoutInfo();
  const fr = document.querySelector('.moge-frame').getBoundingClientRect();
  const colRight = fr.left + li.contentLeft + li.contentWidth - li.verticalScrollbarWidth;
  const lines = [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => {
    const inner = l.firstElementChild || l;
    const ir = inner.getBoundingClientRect();
    return {
      ls: getComputedStyle(l).letterSpacing,
      right: Math.round(ir.right * 100) / 100,
      width: Math.round(ir.width * 100) / 100,
      overflow: Math.round((ir.right - colRight) * 100) / 100,
      textIndent: getComputedStyle(inner).textIndent,
    };
  });
  const just = lines.filter((x) => {
    const v = parseFloat(x.ls);
    return Number.isFinite(v) && v > 0;
  });
  return {
    total: lines.length,
    just: just.length,
    rights: just.map((x) => x.right),
    colRight: Math.round(colRight),
    overflowing: lines.filter((x) => x.overflow > 1),
    /* 诊断现场：出问题时能看出是谁的锅 */
    diag: {
      lines: lines,
      frame: { left: Math.round(fr.left), right: Math.round(fr.right), width: Math.round(fr.width) },
      contentWidth: li.contentWidth,
      contentLeft: li.contentLeft,
      vsw: li.verticalScrollbarWidth,
      /* 注意：settings 是 webview 模块里的变量，executeJavaScript 拿不到，
         所以这里只用 editor 的公开选项。 */
      justifyWrappedLines: e.getRawOptions ? e.getRawOptions().justifyWrappedLines : null,
      fontSize: e.getRawOptions ? e.getRawOptions().fontSize : null,
      lineHeight: e.getRawOptions ? e.getRawOptions().lineHeight : null,
      windowWidth: window.innerWidth,
    },
  };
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
  PROBE_JUSTIFY_CASE,
  PROBE_BOLD_JUSTIFY,
  PROBE_BADGE,
  PROBE_REVEAL_SPAN,
};
