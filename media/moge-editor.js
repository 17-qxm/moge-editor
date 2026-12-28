/*!
 * moge-editor.js —— 墨阁编辑器（webview 侧）
 *
 * 干的事：
 *   1. 加载「打过补丁的」Monaco（public/vendor/monaco/monaco.esm.js 的同款产物）
 *      —— 补丁带来的 `justifyWrappedLines` 选项就是原生满行两端对齐的开关；
 *   2. 按写作向的口径拼编辑器选项（自动换行、续行不缩进、中文标点分词、
 *      不自动配对引号括号、宋体、行高 1.85 ……）；
 *   3. 与扩展主进程双向同步：本地改动 → 报全文；外部改动 → 收全文；
 *   4. 打字机模式、段首缩进、字数统计。
 *
 * 注意：Monaco 的 ESM 产物只在 AMD 环境里才会挂 globalThis.monaco，
 * 这里没有 AMD loader，所以一律用 ESM 的具名导入。
 */

const vscode = acquireVsCodeApi();

/*
 * 字体栈：
 *   half —— 中文优先。CJK 字体里的半角空格正好是 0.5 个汉字宽（中文排版习惯）。
 *   latin —— 拉丁字体优先，空格用拉丁字体的宽度（更窄）。
 */
const FONT_STACK =
  '"Songti SC","Source Han Serif SC","Noto Serif CJK SC","STSong",SimSun,Georgia,serif';
const FONT_STACK_SANS =
  '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
const FONT_STACK_LATIN =
  'Georgia,"Times New Roman","Segoe UI",-apple-system,"Songti SC","Source Han Serif SC","Noto Serif CJK SC",SimSun,serif';
const FONT_STACK_LATIN_SANS =
  'Consolas,"SF Mono",Menlo,"Segoe UI",-apple-system,"PingFang SC","Microsoft YaHei",sans-serif';

/**
 * 实测「一个空格 = 几个汉字宽」（量真实渲染宽度，含 word-spacing 的影响）。
 * 用一个隐藏的 span 量：' ' 的宽度 ÷ '中' 的宽度。
 */
function measureRenderedSpaceRatio(host) {
  try {
    const line = document.querySelector('.monaco-editor .view-line');
    const cs = line ? getComputedStyle(line) : getComputedStyle(document.body);
    const probe = document.createElement('span');
    probe.style.cssText =
      'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;' +
      'font-family:' + cs.fontFamily + ';font-size:' + cs.fontSize + ';';
    (host || document.body).appendChild(probe);
    probe.textContent = '中';
    const cjk = probe.getBoundingClientRect().width;
    probe.textContent = ' ';
    const space = probe.getBoundingClientRect().width;
    probe.remove();
    if (!cjk) return null;
    return Math.round((space / cjk) * 100) / 100;
  } catch (_) {
    return null;
  }
}

/* 一个空格 = 0.5 个汉字（中文排版习惯） */
const SPACE_TARGET = 0.5;

/**
 * 把空格宽度强制成 0.5 个汉字。
 *
 * 字体是「半角空格正好 0.5em」的 CJK 字体时，天然就对；
 * 但机器上缺这类字体时（浏览器退回比例字距的拉丁字体），空格只有 0.25em 左右。
 * 这时用 CSS 的 `word-spacing` 补足差值 —— 它作用在空格字符上，
 * 而 Monaco 的光标 / 选区位置是量 DOM 得到的，所以补完位置依旧准。
 */
function applySpaceWidth() {
  const host = /** @type {HTMLElement | null} */ (document.querySelector('.moge-editor-host'));
  if (!host) return null;
  const mode = (settings && settings.spaceWidth) || 'half';
  if (mode !== 'half') {
    host.style.wordSpacing = '';
    return measureRenderedSpaceRatio(host);
  }
  host.style.wordSpacing = '0px';
  const current = measureRenderedSpaceRatio(host);
  if (current === null) return null;
  const size = parseFloat(getComputedStyle(host).fontSize) || 16;
  const delta = (SPACE_TARGET - current) * size;
  host.style.wordSpacing = delta.toFixed(2) + 'px';
  const ratio = measureRenderedSpaceRatio(host);
  if (ratio !== null) spaceRatio = ratio;
  return ratio;
}

let editor = null;
let model = null;
/*
 * 富文本粘贴 → Markdown 的转换函数（lib/paste-md.js）。
 *
 * ⚠️ 加载方式：走 **<script src>** 引入、挂到全局（`globalThis.PasteMd`）——
 *   和 lib/markdown.js、lib/count-words.js 完全一样。
 *
 * 为什么不能用别的方式：
 *   · `import('../lib/paste-md.js')` —— 这个文件是 CommonJS 写法
 *     （`module.exports = {...}`），在 ESM 模块里 `module` 未定义
 *     （实测 ReferenceError: module is not defined）；
 *   · `fetch` + `new Function(...)` —— CSP 的 script-src 只有
 *     `<cspSource> 'nonce-…'`，**没有 'unsafe-eval'**，会被浏览器拦掉；
 *   · 动态插 <script> 也一样要 nonce，而且异步时序不可控。
 *
 * 所以：扩展主进程（extension.js 的 editorHtml）和测试页（test/harness.js）
 * 都用普通 <script src=".../lib/paste-md.js"> 引入它。
 * 加载失败时功能不可用，但不影响正常粘贴。
 */
const pasteMd = (() => {
  try {
    const g = globalThis.PasteMd;
    if (g && typeof g.htmlToMarkdown === 'function') {
      return {
        htmlToMarkdown: g.htmlToMarkdown,
        shouldConvert: typeof g.shouldConvert === 'function' ? g.shouldConvert : null,
      };
    }
  } catch (_) {
    /* globalThis.PasteMd 不存在 */
  }
  return null;
})();
if (!pasteMd) {
  try {
    console.warn('[moge] paste-md 未加载（lib/paste-md.js 没有作为 <script> 引入），粘贴富文本将保持纯文本');
  } catch (_) {
    /* console 不可用就算了 */
  }
}
let settings = null;
let themeKind = 'dark';
let suppress = false; /* 程序化写模型时抑制回传 */
let statsTimer = null;
/* 当前会话的 epoch（随 init 下发）；init 完成前是 null，此时不向主进程发 edit */
let currentEpoch = null;
/*
 * init 之前模型不存在的本地编辑：先记成全文快照，等 createEditor 后作为
 * 「本地优先」内容对账合并（重载后用户先打的字不能被旧 init 覆盖）。
 * 用 lastKnownText 保存收到 init 之前的 webview 视角最新编辑器文本。
 */
let lastKnownText = null;

/* --------------------------------------------------------------- Monaco */

const WORKER_URL = new URL('./monaco/editor.worker.js', import.meta.url).href;

globalThis.MonacoEnvironment = {
  getWorkerUrl: () => WORKER_URL,
};

const monaco = await import('./monaco/monaco.esm.js');

/* 打包产物在模块末尾会覆盖 MonacoEnvironment（写死了网页端的路径），这里改回来 */
globalThis.MonacoEnvironment = {
  getWorkerUrl: () => WORKER_URL,
};

/*
 * EndOfLineSequence 在 Monaco 里是 const enum，编译期就被内联掉了，
 * ESM 产物上没有顶层导出 —— 只有 monaco.editor 上才拿得到。
 * 兜底值与 Monaco 源码一致：LF = 0，CRLF = 1。
 */
const EOL_SEQ = (monaco.editor && monaco.editor.EndOfLineSequence) || { LF: 0, CRLF: 1 };
/* 调试 / 自检用的把手：拿 Monaco 的 tokenize */
globalThis.__mogeTokenize = (text, langId) => monaco.editor.tokenize(text, langId);

/* VS Code 自带的语言定义（Monarch 语法高亮数据）—— 可选加载，失败不影响编辑器 */
let codeLangs = null;
try {
  codeLangs = await import('./monaco/monaco-langs.js');
} catch (_) {
  codeLangs = null;
}

let codeLanguagesRegistered = false;

/** 把内置的语言定义注册进 Monaco（只注册我们打包了的那一批） */
function registerCodeLanguages() {
  if (codeLanguagesRegistered || !codeLangs) return;
  codeLanguagesRegistered = true;
  for (const id of codeLangs.languageIds || []) {
    const conf = codeLangs[id + '_conf'];
    const lang = codeLangs[id + '_lang'];
    if (!conf || !lang) continue;
    try {
      monaco.languages.register({ id });
      monaco.languages.setLanguageConfiguration(id, conf);
      monaco.languages.setMonarchTokensProvider(id, lang);
    } catch (_) {
      /* 单个语言失败不影响别的 */
    }
  }
}

/* ---------------------------------------------------------------- 主题 */

/*
 * 编辑器主题独立于 VS Code：模式（暗黑 / 亮色 / 跟随）+ 配色预设 + 单项覆盖。
 * 键名 -> Monaco 的颜色 id。
 */
const COLOR_IDS = {
  bg: 'editor.background',
  fg: 'editor.foreground',
  cursor: 'editorCursor.foreground',
  selection: 'editor.selectionBackground',
  inactiveSelection: 'editor.inactiveSelectionBackground',
  lineHighlight: 'editor.lineHighlightBackground',
  gutter: 'editorLineNumber.foreground',
  gutterBg: 'editorGutter.background',
  whitespace: 'editorWhitespace.foreground',
  widgetBg: 'editorWidget.background',
  widgetBorder: 'editorWidget.border',
  findMatch: 'editor.findMatchBackground',
  selectionHighlight: 'editor.selectionHighlightBackground',
};

/* 四套配色预设，每套给亮 / 暗两份 */
const PALETTES = {
  /* 墨阁：纯白 / 纯黑 */
  moge: {
    light: {
      bg: '#ffffff', fg: '#1f1f1f', cursor: '#1f1f1f',
      selection: '#d6d6d6', inactiveSelection: '#e9e9e9', selectionHighlight: '#f0f0f0',
      lineHighlight: '#f7f7f7', gutter: '#6b6b6b', gutterBg: '#ffffff',
      whitespace: '#e3e3e3', widgetBg: '#ffffff', widgetBorder: '#dcdcdc',
      findMatch: '#a8ac94',
    },
    dark: {
      bg: '#0d0d0d', fg: '#dcdcdc', cursor: '#dcdcdc',
      selection: '#3a3a3a', inactiveSelection: '#2a2a2a', selectionHighlight: '#1e1e1e',
      lineHighlight: '#161616', gutter: '#898989', gutterBg: '#0d0d0d',
      whitespace: '#2a2a2a', widgetBg: '#202020', widgetBorder: '#3a3a3a',
      findMatch: '#515c6a',
    },
  },
  /* 羊皮纸：暖白 / 深褐 */
  paper: {
    light: {
      bg: '#f7f2e7', fg: '#2f2a22', cursor: '#8a5a2b',
      selection: '#e3dac4', inactiveSelection: '#efe9db', selectionHighlight: '#ece3cf',
      lineHighlight: '#efe8d8', gutter: '#a2957c', gutterBg: '#f7f2e7',
      whitespace: '#ded5c1', widgetBg: '#fbf7ee', widgetBorder: '#ddd2ba',
      findMatch: '#e0c98a',
    },
    dark: {
      bg: '#221f1a', fg: '#e6ddcb', cursor: '#d8b26a',
      selection: '#3b352b', inactiveSelection: '#2c2822', selectionHighlight: '#2a2620',
      lineHighlight: '#2a2620', gutter: '#7d7364', gutterBg: '#221f1a',
      whitespace: '#332e26', widgetBg: '#2a2620', widgetBorder: '#3d372e',
      findMatch: '#6b5a2e',
    },
  },
  /* 水墨：中性高对比 */
  ink: {
    light: {
      bg: '#fbfbfa', fg: '#16181a', cursor: '#16181a',
      selection: '#dcdfe3', inactiveSelection: '#eceef0', selectionHighlight: '#e8eaec',
      lineHighlight: '#f2f3f4', gutter: '#8a8f98', gutterBg: '#fbfbfa',
      whitespace: '#e8eaec', widgetBg: '#ffffff', widgetBorder: '#d8dade',
      findMatch: '#c3cbd4',
    },
    dark: {
      bg: '#17181a', fg: '#e8eaec', cursor: '#e8eaec',
      selection: '#34383d', inactiveSelection: '#24272a', selectionHighlight: '#202326',
      lineHighlight: '#1e2023', gutter: '#767b83', gutterBg: '#17181a',
      whitespace: '#26292d', widgetBg: '#1e2023', widgetBorder: '#33373c',
      findMatch: '#3c434b',
    },
  },
  /* 黑白：极简 */
  mono: {
    light: {
      bg: '#ffffff', fg: '#000000', cursor: '#000000',
      selection: '#cccccc', inactiveSelection: '#e6e6e6', selectionHighlight: '#f0f0f0',
      lineHighlight: '#f5f5f5', gutter: '#909090', gutterBg: '#ffffff',
      whitespace: '#dcdcdc', widgetBg: '#ffffff', widgetBorder: '#bdbdbd',
      findMatch: '#a0a0a0',
    },
    dark: {
      bg: '#000000', fg: '#ffffff', cursor: '#ffffff',
      selection: '#3a3a3a', inactiveSelection: '#242424', selectionHighlight: '#1a1a1a',
      lineHighlight: '#101010', gutter: '#7a7a7a', gutterBg: '#000000',
      whitespace: '#2a2a2a', widgetBg: '#0d0d0d', widgetBorder: '#3a3a3a',
      findMatch: '#4a4a4a',
    },
  },
};

/**
 * Monaco 的主题颜色**只认 hex**（#rgb / #rrggbb / #rrggbbaa）。
 * 喂给它 transparent 或 rgba()，它会解析失败并回退成刺眼的红 —— 所以这里统一转成 hex。
 */
function toHexColor(value, fallback) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return fallback;
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) {
    const h = m[1];
    return ('#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2]).toLowerCase();
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (m) return ('#' + m[1] + (m[2] || '')).toLowerCase();
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s);
  if (m) {
    const hex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    const alpha =
      m[4] === undefined ? 'ff' : hex(Math.round(parseFloat(m[4]) * 255));
    return ('#' + hex(+m[1]) + hex(+m[2]) + hex(+m[3]) + alpha).toLowerCase();
  }
  return fallback;
}

/**
 * 「跟随 VS Code」时，直接读 VS Code 注入的 CSS 变量取配色。
 *
 * VS Code 不给扩展 API 读主题颜色，但 webview 里那些 --vscode-* 变量是活的 ——
 * 换主题它们就变，拿到它们就能让编辑器跟整个 VS Code **一模一样**，
 * 而不是只跟着明暗走（Monaco 自带的 vs / vs-dark 和 VS Code 的主题并不一样）。
 */
function vscodeThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  const raw = (name) => cs.getPropertyValue(name);
  const bg = toHexColor(raw('--vscode-editor-background'), '#ffffff');
  const fg = toHexColor(raw('--vscode-editor-foreground'), '#1f1f1f');
  return {
    bg,
    fg,
    cursor: toHexColor(raw('--vscode-editorCursor-foreground'), fg),
    selection: toHexColor(raw('--vscode-editor-selectionBackground'), '#264f78'),
    /* 没有就退回背景色（不能用 transparent：Monaco 解析不了） */
    inactiveSelection: toHexColor(raw('--vscode-editor-inactiveSelectionBackground'), bg),
    lineHighlight: toHexColor(raw('--vscode-editor-lineHighlightBackground'), bg),
    gutter: toHexColor(raw('--vscode-editorLineNumber-foreground'), '#888888'),
    gutterBg: toHexColor(raw('--vscode-editorGutter-background'), bg),
    whitespace: toHexColor(raw('--vscode-editorWhitespace-foreground'), '#bbbbbb'),
    widgetBg: toHexColor(raw('--vscode-editorWidget-background'), bg),
    widgetBorder: toHexColor(raw('--vscode-editorWidget-border'), '#cccccc'),
  };
}

/** 背景是深色还是浅色（决定用 vs 还是 vs-dark 打底） */
function isDarkColor(c) {
  const s = String(c || '').trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(s);
  if (m) {
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return (r * 299 + g * 587 + b * 114) / 1000 < 128;
  }
  const m3 = /^#?([0-9a-f]{3})$/i.exec(s);
  if (m3) {
    const hex = m3[1];
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    return (r * 299 + g * 587 + b * 114) / 1000 < 128;
  }
  /* rgba 等写法：白色系（0,0,0 起步）当作浅色 */
  const mr = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s);
  if (mr) {
    const r = +mr[1];
    const g = +mr[2];
    const b = +mr[3];
    return (r * 299 + g * 587 + b * 114) / 1000 < 128;
  }
  return false;
}

/** 应用主题（设置变化 / VS Code 换主题都会重算一次） */
function applyTheme() {
  if (!editor) return;
  const mode = (settings && settings.themeMode) || 'vscode';
  const paletteName = (settings && settings.themePalette) || 'moge';
  let base;
  let colors;

  if (paletteName === 'vscode') {
    /*
     * 配色也跟随 VS Code：完全采用它当前的配色
     * （背景、前景、选区、当前行、行号、空白符、浮层全都跟 VS Code 同一套值）。
     * 这一档下「明暗」那一栏对它无效 —— 跟的就是 VS Code 现在的样子。
     */
    const vc = vscodeThemeColors();
    base = isDarkColor(vc.bg) ? 'vs-dark' : 'vs';
    colors = vc;
  } else {
    /*
     * 配色预设（墨阁 / 羊皮纸 / 水墨 / 黑白）始终生效。
     * 「明暗」那一栏决定用预设的哪一份：
     *   · 跟随 VS Code —— 按 VS Code 当前是深是浅来选
     *   · 暗黑 / 亮色 —— 直接用对应的那一份
     * 以前「跟随 VS Code」会把配色预设整个盖掉（切羊皮纸没反应），
     * 现在两件事是分开的：明暗跟着 VS Code，配色照用户选的来。
     */
    const dark =
      mode === 'dark'
        ? true
        : mode === 'light'
          ? false
          : isDarkColor(vscodeThemeColors().bg);
    base = dark ? 'vs-dark' : 'vs';
    const palette = PALETTES[paletteName] || PALETTES.moge;
    colors = Object.assign({}, palette[dark ? 'dark' : 'light'] || palette.dark);
  }

  /* 颜色 id 映射 */
  const map = {};
  for (const key of Object.keys(COLOR_IDS)) {
    if (colors[key]) map[COLOR_IDS[key]] = colors[key];
  }
  /* 用户单项覆盖（也要转成 hex，Monaco 不认别的写法） */
  const custom = (settings && settings.themeColors) || {};
  for (const key of Object.keys(custom)) {
    const value = String(custom[key] || '').trim();
    if (value && COLOR_IDS[key]) {
      map[COLOR_IDS[key]] = toHexColor(value, map[COLOR_IDS[key]] || '#000000');
    }
  }

  monaco.editor.defineTheme('moge-user', {
    base,
    inherit: true,
    rules: [],
    colors: map,
  });
  monaco.editor.setTheme('moge-user');
  /* 给 CSS 用：深色主题要换一套代码高亮颜色 */
  try {
    if (isDarkColor(map['editor.background'] || '#ffffff')) {
      document.documentElement.setAttribute('data-moge-dark', '1');
    } else {
      document.documentElement.removeAttribute('data-moge-dark');
    }
  } catch (_) {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------- 编辑器选项 */

function buildOptions() {
  const s = settings;
  return {
    value: '',
    theme: 'moge-user',
    automaticLayout: true,
    contextmenu: true,

    /* 中文写作：宋体族 + 1.85 倍行高 */
    fontFamily: (() => {
      const serif = s.fontFamily !== 'sans';
      if (s.spaceWidth === 'latin') {
        return serif ? FONT_STACK_LATIN : FONT_STACK_LATIN_SANS;
      }
      return serif ? FONT_STACK : FONT_STACK_SANS;
    })(),
    fontSize: effectiveFontSize(),
    lineHeight: Math.round(effectiveFontSize() * (Number(s.lineHeight) || 1.85)),
    fontLigatures: false,

    /* 自动换行 + 续行不缩进，保证左右边界都齐平 */
    wordWrap: s.wordWrap ? 'on' : 'off',
    wrappingIndent: 'none',
    wrappingStrategy: 'advanced',
    /* 默认 ASCII 分词集 **并上** 中文标点（只加中文会把英文分词退化掉） */
    wordSeparators: '，。！？；：、（）【】《》〈〉“”‘’…—～,.;:!\'"()[]{}<>|\\/@#$%^&*-+=~`',

    /* 两端对齐：只有打过补丁的 Monaco 才认识这个选项 */
    justifyWrappedLines: !!s.justify,

    /* 极简外观 */
    minimap: { enabled: false },
    glyphMargin: false,
    lineNumbers: 'on',
    lineNumberMinChars: 3,
    renderLineHighlight: 'line',
    renderWhitespace: s.showWhitespace || 'selection',
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    occurrencesHighlight: 'off',
    selectionHighlight: false,
    stickyScroll: { enabled: false },
    rulers: [],
    folding: true,
    showFoldingControls: 'mouseover',

    /* 中文写作：不要英文引号 / 括号自动配对，也不要「选中文字按引号自动包裹」 */
    autoClosingBrackets: 'never',
    autoClosingQuotes: 'never',
    autoSurround: 'never',
    matchBrackets: 'never',
    autoIndent: 'none',
    /*
     * Unicode 高亮：只查「看不见的字符」。
     *
     * · ambiguousCharacters 关掉 —— 中文标点（，。！？）本身是全角，
     *   跟半角字母「长得像」不是问题，标出来只会满屏白框；
     * · invisibleCharacters 留着 —— 零宽空格、ZWSP 这类真会坑人；
     * · U+3000 全角空格豁免 —— 扩展自己在 .txt 段首 Tab 时会插它
     *   （见 registerTabAction），自己插的东西不该被自己报警。
     *
     * 注：实测当前打包的 editor.worker.js **不含** unicodeHighlighter 的编排模块，
     * 所以这套高亮在墨阁里其实还没生效（上述配置是为将来 worker 补齐后准备的）。
     * U+3000 也不在 monaco 的不可见字符表里（它有实际宽度），本来就不会被标。
     */
    unicodeHighlight: {
      ambiguousCharacters: false,
      invisibleCharacters: true,
      allowedCharacters: { '　': true },
    },
    wordBreak: s.wordBreak || 'normal',

    /* 纯文本：不打扰 */
    quickSuggestions: false,
    suggestOnTriggerCharacters: false,
    parameterHints: { enabled: false },
    inlineSuggest: { enabled: false },
    wordBasedSuggestions: 'off',
    formatOnPaste: false,
    formatOnType: false,
    /* 链接：Ctrl + 点击用系统浏览器打开（见 registerMarkdownLinks） */
    links: true,
    /*
     * 关掉 Monaco 的 EditContext（Chromium 的 EditContext API）。默认是开的：
     * 那样输入走 editContext.js 的 paste 路径（同样会 fire onWillPaste），
     * 但我们的 onDidPaste 预期是 textarea 路径（onDidPaste 的 clipboardEvent 只有
     * textarea 路径会带）。关掉后统一走 textarea 路径，行为更可控、各版本一致。
     */
    editContext: false,
    codeLens: false,
    inlayHints: { enabled: 'off' },
    hover: { enabled: false },
    unusualLineTerminators: 'prompt',
    renderFinalNewline: 'dimmed',

    /* 基础 */
    /* 缩进用 Monaco 的原生机制：Tab 键插空格还是制表符、宽度多少 */
    tabSize: Number(s.tabSize) || 4,
    insertSpaces: s.insertSpaces !== false,
    useTabStops: true,
    /* 打字机模式要能让最后一行也居中 -> 允许滚过末行 */
    scrollBeyondLastLine: !!s.typewriter,
    smoothScrolling: true,
    /* Ctrl + 滚轮缩放我们自己实现（见 registerWheelZoom），关掉 Monaco 自带的那套 */
    mouseWheelZoom: false,
    cursorBlinking: 'smooth',
    cursorSmoothCaretAnimation: 'on',
    cursorSurroundingLines: 3,
    /* 顶部留出一条空带给右上角的设置按钮 */
    padding: { top: 34, bottom: 40 },
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
    fixedOverflowWidgets: true,
    accessibilitySupport: 'auto',
  };
}

/* --------------------------------------------------------------- 缩进 */

/* 实测出来的「一个空格 = 几个汉字宽」（applySpaceWidth 会更新） */
let spaceRatio = null;

/* 最近一次 markdown 扫描结果（统计可见文本时用） */
let markdownScan = null;

/* 上一次 refreshMarkdown 时的光标偏移（光标没动就不用重算） */
let lastMarkdownCaretOffset = -1;

/*
 * 当前文档所在目录的 webview URI（主进程 init 消息里给的）。
 * markdown 里的相对图片路径（![](img/a.png)）靠它解析成完整地址。
 */
let docBaseUri = '';

/* Ctrl + 滚轮的缩放倍率（1 = 100%），按文件记住 */
let zoomFactor = 1;

/** 缩放后的实际字号 */
function effectiveFontSize() {
  const base = Number(settings && settings.fontSize) || 16;
  return Math.max(8, Math.min(96, Math.round(base * zoomFactor)));
}

/**
 * Ctrl / ⌘ + 滚轮缩放文字。
 *
 * 没有用 Monaco 自带的 `mouseWheelZoom`：它改的是全局的 EditorZoom，
 * 既存不住、也跟 VS Code 对不上。这里自己来 ——
 *   · 倍率按文件存在 webview state 里（跟正文列宽度一样）；
 *   · 可以选择同步到 VS Code 的 editor.fontSize（moge.zoomSyncToVSCode）。
 */
function registerWheelZoom(host) {
  host.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (!settings || settings.mouseWheelZoom === false) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = zoomFactor * (e.deltaY > 0 ? 0.9 : 1.1);
      zoomFactor = Math.max(0.5, Math.min(3, Math.round(factor * 100) / 100));
      if (editor) editor.updateOptions(buildOptions());
      writeState({ columnWidth, zoomFactor });
      vscode.postMessage({ type: 'zoom', factor: zoomFactor, fontSize: effectiveFontSize() });
    },
    { passive: false, capture: true }
  );
}

/**
 * 把缩放倍率复位成 1（调试 / 自动化用）。
 *
 * 缩放倍率存在 **webview state** 里，settings 消息不会重置它 ——
 * 自动化测试里「缩放」那一步之后如果不复位，后面的检查都会在放大后的字号下跑，
 * 会出现「莫名其妙」的对齐偏差。跟 __mogeRefreshMarkdown 一样暴露成全局。
 */
function resetZoom() {
  zoomFactor = 1;
  if (editor) editor.updateOptions(buildOptions());
  writeState({ columnWidth, zoomFactor });
}

/**
 * 把缩进设置同步给模型（Monaco 的 tabSize / insertSpaces 存在**模型**上，
 * 只改编辑器选项不够 —— 改了要重新告诉模型）。
 */
function applyIndentation() {
  if (!model || !settings) return;
  try {
    model.updateOptions({
      tabSize: Number(settings.tabSize) || 4,
      insertSpaces: settings.insertSpaces !== false,
    });
  } catch (_) {
    /* 模型还没准备好就算了 */
  }
}

/**
 * 「段首缩进」按**汉字**算，不是按空格数算。
 * 一个汉字宽 = 1，空格宽 = spaceRatio，所以要缩进 N 个汉字需要
 * round(N / spaceRatio) 个空格 —— 这样不管字体怎么变，缩进都是 N 个汉字。
 */
function indentSpacesFor(chars) {
  const n = Number(chars) || 0;
  if (!n) return 0;
  const ratio = spaceRatio && spaceRatio > 0.05 ? spaceRatio : 0.5;
  return Math.max(1, Math.round(n / ratio));
}

/**
 * 接管 Tab 键。
 *
 * **`.md`（Markdown 文件）**
 *   · 光标在**普通段落的段首** → 什么都不做。
 *     以前是插入 4 个空格 —— 按 CommonMark，空行之后缩进 4 格的内容是
 *     「缩进代码块」，GitHub 会把整段显示成代码，而你在这里看不出来。
 *     段首缩进现在改成**显示级**的（CSS text-indent，不写进文件）。
 *   · 光标在**列表项里** → 调整层级（Tab 缩进一级、Shift+Tab 提一级）。
 *   · 其它位置 → 走 Monaco 原生的 insertTab。
 *
 * **`.txt`（纯文本）**
 *   · 段首按 Tab → 插入 N 个**全角空格**（U+3000）。
 *     以前是按实测的空格宽度换算成半角空格 —— 换个字体写出来的文件就不一样。
 *
 * addAction 注册的键绑定权重是 1000，比内置命令（100）高，所以能接管 ✓。
 */
function registerTabAction() {
  if (!editor) return;
  editor.addAction({
    id: 'moge.insertIndent',
    label: '插入段首缩进',
    keybindings: [monaco.KeyCode.Tab],
    precondition: '!editorHasSelection',
    run: (ed) => {
      const sel = ed.getSelection();
      const m = ed.getModel();
      if (!sel || !m || !sel.isEmpty()) {
        /* Monaco 原生的 Tab 命令 id 就是 'tab'（'editor.action.insertTab' 不存在） */
        ed.trigger('moge', 'tab', null);
        return;
      }
      const pos = sel.getPosition();
      const before = m.getLineContent(pos.lineNumber).slice(0, pos.column - 1);
      const indentChars = Number(settings && settings.indentChars) || 0;
      /* 不在段首 → Monaco 原生 */
      if (before.length > 0) {
        ed.trigger('moge', 'tab', null);
        return;
      }

      if (markdownEnabled()) {
        const info = describeLineAt(m, pos);
        if (info && info.type === 'list') {
          shiftListLevel(ed, m, pos, +1);
          return;
        }
        /* 普通段落：段首按 Tab 不写进文件（段首缩进是显示级的） */
        return;
      }

      /* 纯文本：固定插入 N 个全角空格（不测字体） */
      if (!indentChars) {
        ed.trigger('moge', 'tab', null);
        return;
      }
      ed.executeEdits('moge-indent', [
        {
          range: new monaco.Range(pos.lineNumber, 1, pos.lineNumber, pos.column),
          text: '\u3000'.repeat(indentChars),
        },
      ]);
      ed.focus();
    },
  });

  /* 列表项里 Shift+Tab：提一级 */
  editor.addAction({
    id: 'moge.outdentList',
    label: '列表项降一级',
    keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.Tab],
    precondition: '!editorHasSelection',
    run: (ed) => {
      const sel = ed.getSelection();
      const m = ed.getModel();
      if (!sel || !m || !sel.isEmpty()) return;
      const pos = sel.getPosition();
      if (!markdownEnabled()) return;
      const info = describeLineAt(m, pos);
      if (!info || info.type !== 'list') {
        ed.trigger('moge', 'tab', null);
        return;
      }
      shiftListLevel(ed, m, pos, -1);
    },
  });
}

/** 光标所在那一行的结构信息（扫描器给的；没有扫描器就返回 null） */
function describeLineAt(model, pos) {
  const api = globalThis.Markdown;
  if (!api || typeof api.describeOffset !== 'function' || !model) return null;
  try {
    return api.describeOffset(model.getValue(), model.getOffsetAt(pos));
  } catch (_) {
    return null;
  }
}

/**
 * 列表项调整层级：一级 = 2 个空格（和扫描器里的层级算法一致）。
 * 只改这一行的行首缩进（子项跟着一起挪会更复杂，先不动）。
 */
function shiftListLevel(ed, model, pos, delta) {
  const line = model.getLineContent(pos.lineNumber);
  const indent = (/^[ \t]*/.exec(line) || [''])[0].length;
  const step = 2;
  let next;
  if (delta > 0) {
    next = ' '.repeat(step) + line;
  } else {
    const remove = Math.min(step, indent);
    next = line.slice(remove);
  }
  ed.executeEdits('moge-list-indent', [
    {
      range: new monaco.Range(pos.lineNumber, 1, pos.lineNumber, pos.column + indent),
      text: next.slice(0, next.length - (line.length - indent)),
    },
  ]);
  /* 光标跟着往后（缩进）/ 往前（提级）挪 */
  const shift = delta > 0 ? step : -Math.min(step, indent);
  ed.setPosition({ lineNumber: pos.lineNumber, column: Math.max(1, pos.column + shift) });
  ed.focus();
}

/* ------------------------------------------------------------ Markdown */

/**
 * 要不要做 markdown 渲染？
 *
 * 两个条件都要满足：
 *   · 用户没关掉（moge.markdown）
 *   · **这个文件是 markdown**（主进程按 document.languageId 判断后下发 isMarkdown）
 *
 * .txt 原样显示 —— 以前成对的 `*`、`~~` 会被藏掉、行首 `#` 会自动补空格，
 * 那是「所见非所得」。想在 .txt 里写 markdown，
 * 用 VS Code 自带的 files.associations 把 .txt 关联到 markdown 就行。
 */
function markdownEnabled() {
  if (!settings) return false;
  if (settings.markdown === false) return false;
  return settings.isMarkdown !== false;
}

/**
 * 显示级段首缩进的宽度（CSS text-indent）。
 * 用「汉字」为单位（和 moge.indentChars 一致）：2 个汉字 = 2em。
 */
function indentDisplaySize() {
  const chars = Number(settings && settings.indentChars) || 2;
  return chars + 'em';
}

/**
 * 安排一次 Markdown 重新渲染（**合并同一批的多次触发**）。
 *
 * 为什么需要合并：
 *   一次按键会触发**两个**事件 ——
 *     · `model.onDidChangeContent`（内容变了）
 *     · `editor.onDidChangeCursorSelection`（光标也跟着动了）
 *   而 refreshMarkdown 是 O(全文) 的（scan + 全量装饰 + 全量 tokenize）。
 *   实测（10k / 50k / 100k 字的中文文档，一次按键）：
 *     两遍全跑 → 10.85 / 50.95 / 122.35 ms
 *     合并成一遍 → 约一半
 *
 * 为什么用**微任务**而不是 requestAnimationFrame：
 *   rAF 在**隐藏窗口**里不触发（Electron 的后台标签页会节流），
 *   自动化测试就跑不到 —— 微任务没有这个问题。
 *
 * ⚠️ 「内容变了」那条路径**不走这里** —— 它是同步渲染的：
 *   用户敲完字要立刻看到排版，探针也依赖「setValue 之后马上量」能拿到新装饰。
 *   只有「光标动了」（为了更新「露源码」范围）才需要合并。
 */
let markdownRefreshScheduled = false;
function scheduleMarkdownRefresh() {
  if (markdownRefreshScheduled) return;
  markdownRefreshScheduled = true;
  Promise.resolve().then(() => {
    markdownRefreshScheduled = false;
    try {
      refreshMarkdown();
    } catch (e) {
      /* 页面正在卸载 / 编辑器已销毁 —— 忽略 */
      if (globalThis.console && console.warn) console.warn('[moge] refreshMarkdown 失败', e);
    }
  });
}

/**
 * Markdown 实时渲染（像 Typora 那样）：
 * 扫一遍文本，把「标题 / 粗体 / 行内代码 / 引用 …」翻译成 Monaco 装饰，
 * 语法标记用 .moge-md-hide 藏起来，看起来就是排好版的稿子。
 *
 * 扫描器 lib/markdown.js 与 Node 侧共用一份（webview 里以普通脚本引入）。
 */
function refreshMarkdown() {
  if (!model || !editor) return;
  const api = globalThis.Markdown;
  const view = globalThis.MarkdownView;
  if (!api || !view) return;
  try {
    if (!markdownEnabled()) {
      view.applyMarkdown(editor, model, { blocks: [], inlines: [] }, {
        fontSize: effectiveFontSize(),
        lineHeight: 24,
        indentDisplay: false,
      });
      applyCodeHighlight(null);
      return;
    }
    const text = model.getValue();
    const scan = api.scan(text);
    const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight) || 24;
    /* 光标偏移：光标所在的那个块要露出 markdown 源码（Typora 式编辑） */
    const pos = editor.getPosition ? editor.getPosition() : null;
    const caretOffset = pos && model.getOffsetAt ? model.getOffsetAt(pos) : -1;
    lastMarkdownCaretOffset = caretOffset;
    view.applyMarkdown(editor, model, scan, {
      fontSize: effectiveFontSize(),
      lineHeight,
      caretOffset,
      baseUri: docBaseUri,
      /*
       * 显示级的段首缩进（issue #4）：
       * 段首缩进不再写进文件（按 CommonMark，缩进 4 格会被当成代码块），
       * 改用 CSS text-indent 显示。默认关闭。
       */
      indentDisplay: !!settings.indentDisplay,
      indentSize: indentDisplaySize(),
    });
    markdownScan = scan;
    applyCodeHighlight(scan);
    applyMathRendering(scan, caretOffset);
  } catch (e) {
    /* 渲染失败不影响编辑 */
    console.warn('[moge] markdown 渲染失败：', e);
  }
}

/**
 * 数学公式的渲染（KaTeX）。
 *
 * 公式的 HTML 走 **viewZone**（Monaco 的 decoration 只能注入单行纯文本，
 * 装不下 KaTeX 的 HTML），细节见 media/math-view.js。
 *
 * 这里是**异步**的：KaTeX 按需加载 + 挂载后才知道渲染高度。
 * 加载失败会降级（公式显示成源码，不白屏）。
 */
function applyMathRendering(scan, caretOffset) {
  const view = globalThis.MathView;
  if (!view || typeof view.applyMath !== 'function') return;
  try {
    const p = view.applyMath(editor, model, scan, {
      caretOffset,
      fontSize: effectiveFontSize(),
      lineHeight: editor.getOption(monaco.editor.EditorOption.lineHeight) || 24,
    });
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        /* applyMath 内部已经处理过降级 */
      });
    }
  } catch (e) {
    /* 公式渲染失败不影响别的功能 */
  }
}

/* ------------------------------------------------------- 代码块语法高亮 */

/* 围栏里写的语言名 → Monaco 语言 id（我们打包了的那批） */
const CODE_LANG_ALIAS = {
  js: 'javascript', javascript: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', typescript: 'typescript', tsx: 'typescript',
  py: 'python', python: 'python', py3: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell',
  ps1: 'powershell', powershell: 'powershell',
  bat: 'bat', cmd: 'bat', batch: 'bat',
  c: 'cpp', 'c++': 'cpp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp',
  cs: 'csharp', csharp: 'csharp', 'c#': 'csharp',
  java: 'java', go: 'go', golang: 'go', rs: 'rust', rust: 'rust',
  yml: 'yaml', yaml: 'yaml', sql: 'sql', mysql: 'sql', pgsql: 'sql',
  php: 'php', rb: 'ruby', ruby: 'ruby', lua: 'lua', dockerfile: 'dockerfile', docker: 'dockerfile',
  ini: 'ini', toml: 'ini', conf: 'ini', css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', xml: 'xml', svg: 'xml', vue: 'html',
};

let codeHighlightIds = [];

function resolveCodeLang(info) {
  if (!info) return null;
  const first = String(info).trim().split(/\s+/)[0].toLowerCase();
  const id = CODE_LANG_ALIAS[first] || first;
  if (!codeLangs) return null;
  if (!(codeLangs.languageIds || []).includes(id)) return null;
  return id;
}

/**
 * 代码块语法高亮：用 Monaco 的 tokenize + Monarch 语言定义，
 * 把每个 token 的范围加一个 `moge-md-syn-<类型>` 的 inline class（颜色在 markdown.css）。
 */
function applyCodeHighlight(scan) {
  if (!model || !editor) return;
  let decos = [];
  let synSeq = 0;
  try {
    if (scan && Array.isArray(scan.blocks)) {
      for (const b of scan.blocks) {
        if (!b || b.type !== 'code') continue;
        const lang = resolveCodeLang(b.info);
        if (!lang) continue;
        const lastLine = model.getPositionAt(Math.min(b.end, model.getValueLength())).lineNumber;
        /* 只 tokenize 围栏里的正文行 —— 围栏（```js）要是也放进去，JS 会把 ``` 当模板字符串开头 */
        let fromLn = b.line;
        let toLn = lastLine;
        if (/^\s*(```|~~~)/.test(model.getLineContent(fromLn))) fromLn++;
        if (toLn >= fromLn && /^\s*(```|~~~)/.test(model.getLineContent(toLn))) toLn--;
        if (toLn < fromLn) continue;
        const texts = [];
        for (let ln = fromLn; ln <= toLn; ln++) texts.push(model.getLineContent(ln));
        const toks = monaco.editor.tokenize(texts.join('\n'), lang);
        for (let k = 0; k < texts.length; k++) {
          const lineText = texts[k];
          const arr = toks[k] || [];
          const ln = fromLn + k;
          for (let i = 0; i < arr.length; i++) {
            const from = arr[i].offset;
            const to = i + 1 < arr.length ? arr[i + 1].offset : lineText.length;
            const type = String(arr[i].type || '').split('.')[0];
            if (!type || from >= to) continue;
            if (type === 'source' || type === '') continue;
            decos.push({
              range: {
                startLineNumber: ln,
                startColumn: from + 1,
                endLineNumber: ln,
                endColumn: to + 1,
              },
              options: {
                inlineClassName: 'moge-md-syn moge-md-syn-' + type,
                inlineClassNameAffectsLetterSpacing: false,
                /* description 要唯一（markdown-view 的 describe 也是这么干的） */
                description: 'moge-md-syn-' + type + '#' + synSeq++,
              },
            });
          }
        }
      }
    }
  } catch (e) {
    globalThis.__mogeSynErr = String((e && e.stack) || e);
    decos = [];
  }
  try {
    codeHighlightIds = model.deltaDecorations(codeHighlightIds, decos) || [];
    globalThis.__mogeSynN = decos.length;
  } catch (_) {
    codeHighlightIds = [];
  }
}

/* ---------------------------------------------------------- Markdown 链接 */

let markdownLinksRegistered = false;

/**
 * Ctrl + 点击 markdown 链接打开。
 * Monaco 的 links 功能要两样东西：
 *   · LinkProvider —— 告诉它哪些范围是链接（从扫描结果里拿 [文字](地址)）
 *   · LinkOpener   —— 真的去打开（把 url 发给扩展主进程，走 vscode.env.openExternal）
 */
function registerMarkdownLinks() {
  if (markdownLinksRegistered) return;
  markdownLinksRegistered = true;
  const provider = {
    provideLinks(model) {
      try {
        const scan = globalThis.Markdown ? globalThis.Markdown.scan(model.getValue()) : null;
        if (!scan || !Array.isArray(scan.inlines)) return { links: [] };
        const links = [];
        for (const inl of scan.inlines) {
          if (inl.type !== 'link' || !inl.url) continue;
          const ps = model.getPositionAt(inl.start);
          const pe = model.getPositionAt(inl.end);
          links.push({
            range: {
              startLineNumber: ps.lineNumber,
              startColumn: ps.column,
              endLineNumber: pe.lineNumber,
              endColumn: pe.column,
            },
            url: inl.url,
            tooltip: 'Ctrl + 点击打开：' + inl.url,
          });
        }
        return { links };
      } catch (_) {
        return { links: [] };
      }
    },
  };
  monaco.languages.registerLinkProvider('plaintext', provider);
  monaco.languages.registerLinkProvider('markdown', provider);
  monaco.editor.registerLinkOpener({
    open(resource) {
      const url = resource && resource.toString ? resource.toString() : String(resource);
      vscode.postMessage({ type: 'openLink', url });
      return true;
    },
  });
}

/* ---------------------------------------------------------- Markdown 编辑 */

/* ------------------------------------------------------- 富文本粘贴 → Markdown */

let pasteMdRegistered = false;

/** 当前光标（选区起点）是否在围栏代码块里（代码块里粘贴要保持原样） */
function positionInCodeBlock(pos) {
  if (!pos || !model || !markdownScan || !Array.isArray(markdownScan.blocks)) return false;
  try {
    const off = model.getOffsetAt(pos);
    for (const b of markdownScan.blocks) {
      if (b.type === 'code' && off >= b.start && off <= b.end) return true;
    }
  } catch (_) {
    /* 位置换算失败：当不在代码块里 */
  }
  return false;
}

/** 当前光标是否在表格里（表格里粘贴 HTML 表格会破坏结构，保持原样） */
function positionInTable(pos) {
  if (!pos || !model || !markdownScan || !Array.isArray(markdownScan.blocks)) return false;
  try {
    const off = model.getOffsetAt(pos);
    for (const b of markdownScan.blocks) {
      if (b.type === 'table' && off >= b.start && off <= b.end) return true;
    }
  } catch (_) {
    /* 同 positionInCodeBlock */
  }
  return false;
}

/**
 * 注册「粘贴富文本 → Markdown」。
 *
 * 为什么用 `editor.onWillPaste` 而不是 `onDidPaste`：
 *   · Monaco 的 `onDidPaste` 事件只带 `{ range, languageId, clipboardEvent? }`，
 *     而且是在默认粘贴**已经写进模型之后**才触发 —— 那时纯文本已经落进文档，
 *     再替换会有闪烁、破坏撤销栈、让同步协议多一轮回传；
 *   · `onWillPaste`（扩展 API，d.ts 未收录，但本扩展的 Monaco 产物里有）在
 *     默认处理**之前**触发，带 `clipboardData.getData('text/html')` /
 *     `text/plain` 和 `setHandled()`；调用 `setHandled()` 会 preventDefault +
 *     stopImmediatePropagation，然后我们自己和默认粘贴一样调用
 *     `editor.trigger('keyboard', 'paste', { text })` —— 唯一的区别是文本换成
 *     了转换后的 Markdown。这样落在模型里的就是「转换结果」，撤销栈只多一步，
 *     `onDidChangeContent` 也只会看到最终内容。
 *   · 这里要的是「先判断、再决定要不要接」，所以不能用 `onDidChangeContent`
 *     事后替换（会触发两轮同步）。
 *
 * 规则（详见 lib/paste-md.js 的 shouldConvert）：
 *   · 没开 markdown 渲染（.txt 等）→ 不转换；
 *   · 光标在代码块 / 表格里 → 不转换；
 *   · 只有纯文本、没有 text/html → 不转换；
 *   · 纯文本本身已是 Markdown 源码（如 `**加粗**`）→ 不转换；
 *   · HTML 只有包装标签（div / span / p）→ 不转换；
 *   · 按住 Ctrl（Windows/Linux）或 Cmd（macOS）粘贴 → 强制保持原样；
 *   · 设置里 `pasteMarkdown: 'never'` → 不转换。
 */
function registerPasteMarkdown() {
  if (pasteMdRegistered || !editor) return;
  pasteMdRegistered = true;

  /** 把剪贴板数据读成 { html, text }；拿不到就返回 null */
  const readClipboard = (e) => {
    const cd = e && e.clipboardData;
    if (!cd || typeof cd.getData !== 'function') return null;
    try {
      return {
        html: String(cd.getData('text/html') || ''),
        text: String(cd.getData('text/plain') || ''),
      };
    } catch (_) {
      return null;
    }
  };

  /** 设置里的开关：默认 auto；'never' 关闭；'force' 只要剪贴板有 HTML 就转 */
  const pasteMode = () => {
    const s = settings && settings.pasteMarkdown;
    return s === 'never' || s === 'force' ? s : 'auto';
  };

  editor.onWillPaste((e) => {
    /* 记录「这次粘贴是否已经由我们接管」——外层 finally 里据此兜底 */
    let handledByUs = false;
    try {
      /* ── 1. 什么情况下不接 ───────────────────────────── */
      if (suppress) return; /* 程序化写模型期间不处理 */
      if (!pasteMd || typeof pasteMd.htmlToMarkdown !== 'function') return;
      if (pasteMode() === 'never') return;
      /* 只有 markdown 文档才把富文本转成 Markdown；.txt 等保持原样 */
      if (editor.getModel() !== model || !markdownEnabled()) return;

      const clip = readClipboard(e);
      if (!clip) return;
      /* 纯文本里完全没有 HTML：没什么可转的 */
      if (!clip.html.trim()) return;

      /* 按住 Ctrl / Cmd 粘贴 = 「按原样粘贴」的逃生口 */
      const be = e.browserEvent || {};
      if (be.ctrlKey || be.metaKey) return;

      const sel = editor.getSelection();
      const pos = sel && sel.getPosition ? sel.getPosition() : null;
      /* 代码块 / 表格里粘贴：不转换 */
      if (positionInCodeBlock(pos) || positionInTable(pos)) return;

      const force = pasteMode() === 'force';
      /* shouldConvert 拿不到时退回保守判定：有明显富文本标签才转 */
      const should =
        typeof pasteMd.shouldConvert === 'function'
          ? pasteMd.shouldConvert(
              { html: clip.html, text: clip.text },
              { force: force, mode: force ? 'convert' : 'auto' }
            )
          : force || /<\s*\/?\s*(strong|b|em|i|ul|ol|h[1-6]|table|blockquote|pre|code|a|img|del|s|strike|hr|br)\b/i.test(clip.html);
      if (!should) return;

      /* ── 2. 转换 ─────────────────────────────────────── */
      const md = pasteMd.htmlToMarkdown(clip.html);
      if (typeof md !== 'string' || md.trim() === '') return;
      /* 转换结果和剪贴板纯文本一模一样：没必要接管（交给默认粘贴） */
      if (md === clip.text) return;

      /* ── 3. 接管：阻止默认粘贴，用自己的文本走同一个 paste 通道 ── */
      e.setHandled();
      handledByUs = true;

      editor.trigger('keyboard', 'paste', {
        text: md,
        pasteOnNewLine: false,
        multicursorText: null,
        isBlock: false,
      });
    } catch (_) {
      /*
       * 任何异常都静默落回默认粘贴 —— 在 setHandled() 之前出错，默认粘贴会
       * 照常进行；已经 setHandled() 的话（默认行为已被阻止），补一次纯文本
       * 粘贴，避免「按了 Ctrl+V 但什么都没贴进来」。
       */
      try {
        if (handledByUs) {
          const clip2 = readClipboard(e);
          editor.trigger('keyboard', 'paste', { text: (clip2 && clip2.text) || '' });
        }
      } catch (__) {
        /* 兜底也失败：不再抛，避免影响编辑器 */
      }
    }
  });
}

let markdownEditingRegistered = false;

/** 光标是否在围栏代码块里（代码块里不该自动配对反引号） */
function markdownInCodeBlock(offset) {
  if (!markdownScan || !Array.isArray(markdownScan.blocks)) return false;
  for (const b of markdownScan.blocks) {
    if (b.type === 'code' && offset >= b.start && offset <= b.end) return true;
  }
  return false;
}

/**
 * Markdown 的小编辑逻辑（像 Typora 那样）：
 *   · 打一个反引号 → 自动补成一对 `` `` ``，光标在中间 → 直接写行内代码
 *   · 打 [ → 自动补 ]；光标前已有 ] 时再打 ] 就跳过
 *   · 代码块里不配对（反引号照常单个输入）
 */
function registerMarkdownEditing() {
  if (markdownEditingRegistered || !editor) return;
  markdownEditingRegistered = true;
  const K = monaco.KeyCode;

  /*
   * 行首打 '#' → 自动补成 '# '（井号 + 空格）。
   *
   * 为什么要这个：Markdown 的标题记号是「井号 + 空格」，
   * '#标题'（没有空格）在 CommonMark 里根本不算标题 ——
   * 少了空格，编辑器和 GitHub 上的渲染就对不上了。
   *
   * 连着打 '#' 想写成 '## ' 时也能正常打出来：
   * 已经打过 '#' 的行会继续补成 '## '、'### '……（空格跟着往后挪）。
   */
  editor.onKeyDown((e) => {
    const ev = e.browserEvent;
    if (!ev || ev.key !== '#') return;
    if (!markdownEnabled()) return;
    const m = editor.getModel();
    const sel = editor.getSelection();
    if (!m || !sel || !sel.isEmpty()) return;
    const pos = sel.getPosition();
    const off = m.getOffsetAt(pos);
    if (markdownInCodeBlock(off)) return;

    const line = m.getLineContent(pos.lineNumber);
    const before = line.slice(0, pos.column - 1);
    const after = line.slice(pos.column - 1);
    /* 只在「这一行到现在为止只有井号和空白」时补 */
    if (!/^[#\s]*$/.test(before)) return;
    if (!/^\s*$/.test(after)) return;

    const n = (before.match(/#/g) || []).length;
    if (n >= 6) return; /* 六个井号就是最深的标题了，再多就不是标题 */
    const text = '#'.repeat(n + 1) + ' ';
    /* 把光标前面那串 '#' 一起换掉（补空格时要把旧空格收回来） */
    const startOffset = m.getOffsetAt(pos) - before.length;
    const from = m.getPositionAt(startOffset);
    const range = new monaco.Range(from.lineNumber, from.column, pos.lineNumber, pos.column);
    editor.executeEdits('moge-md-heading', [{ range: range, text: text }]);
    const end = m.getPositionAt(startOffset + text.length);
    editor.setSelection(new monaco.Selection(end.lineNumber, end.column, end.lineNumber, end.column));
    ev.preventDefault();
  });

  editor.addAction({
    id: 'moge.mdBackquotePair',
    label: 'Markdown：反引号自动配对',
    keybindings: [K.Backquote],
    run: (ed) => {
      const m = ed.getModel();
      const sel = ed.getSelection();
      if (!m || !sel) return;
      if (!markdownEnabled()) {
        ed.executeEdits('moge-md-pair', [{ range: sel, text: '`' }]);
        return;
      }
      if (!sel.isEmpty()) {
        const txt = m.getValueInRange(sel);
        ed.executeEdits('moge-md-pair', [{ range: sel, text: '`' + txt + '`' }]);
        return;
      }
      const pos = sel.getPosition();
      const off = m.getOffsetAt(pos);
      if (markdownInCodeBlock(off)) {
        ed.executeEdits('moge-md-pair', [{ range: sel, text: '`' }]);
        return;
      }
      const line = m.getLineContent(pos.lineNumber);
      const next = line.charAt(pos.column - 1);
      if (next === '`') {
        /* 前面已经有配好的反引号 → 直接跳过 */
        ed.setPosition({ lineNumber: pos.lineNumber, column: pos.column + 1 });
        return;
      }
      ed.executeEdits('moge-md-pair', [{ range: sel, text: '``' }]);
      ed.setSelection(new monaco.Selection(pos.lineNumber, pos.column + 1, pos.lineNumber, pos.column + 1));
    },
  });

  editor.addAction({
    id: 'moge.mdBracketPair',
    label: 'Markdown：方括号自动配对',
    keybindings: [K.BracketLeft],
    run: (ed) => {
      const m = ed.getModel();
      const sel = ed.getSelection();
      if (!m || !sel) return;
      if (markdownEnabled() && sel.isEmpty()) {
        const pos = sel.getPosition();
        ed.executeEdits('moge-md-pair', [{ range: sel, text: '[]' }]);
        ed.setSelection(new monaco.Selection(pos.lineNumber, pos.column + 1, pos.lineNumber, pos.column + 1));
        return;
      }
      ed.executeEdits('moge-md-pair', [{ range: sel, text: '[' }]);
    },
  });

  editor.addAction({
    id: 'moge.mdBracketRightSkip',
    label: 'Markdown：跳过方括号右括号',
    keybindings: [K.BracketRight],
    run: (ed) => {
      const m = ed.getModel();
      const sel = ed.getSelection();
      if (!m || !sel) return;
      if (markdownEnabled() && sel.isEmpty()) {
        const pos = sel.getPosition();
        const line = m.getLineContent(pos.lineNumber);
        if (line.charAt(pos.column - 1) === ']') {
          ed.setPosition({ lineNumber: pos.lineNumber, column: pos.column + 1 });
          return;
        }
      }
      ed.executeEdits('moge-md-pair', [{ range: sel, text: ']' }]);
    },
  });
}

/* --------------------------------------------------------------- 打字机 */

/*
 * 打字机模式：光标在视窗里的「上下相对位置」是固定的。
 *   · 打开（或在设置里打开）时：光标行放到视窗正中；
 *   · 之后编辑（光标上下移动）时：这个相对位置不变，scrollTop 跟着走；
 *   · 用户自己滚了一下：以滚动后光标所在的位置为新的「相对位置」，接着固定它。
 *
 * 锚点 typewriterAnchor = 光标行顶到视口顶的距离（px）。
 */
let typewriterAnchor = null;
let typewriterApplying = false;

function typewriterMetrics() {
  const li = editor && editor.getLayoutInfo ? editor.getLayoutInfo() : null;
  const lineHeight =
    (li && li.lineHeight) || (editor.getOption(monaco.editor.EditorOption.lineHeight) || 24);
  return { height: li ? li.height : 0, lineHeight };
}

/** 把光标行滚到锚点位置（锚点为空时默认正中） */
function typewriterFollow() {
  if (!editor) return;
  const pos = editor.getPosition();
  if (!pos) return;
  const m = typewriterMetrics();
  if (!m.height) return;
  const anchor = typewriterAnchor == null ? (m.height - m.lineHeight) / 2 : typewriterAnchor;
  const target = editor.getTopForLineNumber(pos.lineNumber) - anchor;
  typewriterApplying = true;
  try {
    editor.setScrollTop(Math.max(0, target));
  } finally {
    typewriterApplying = false;
  }
}

/** 打开打字机模式：锚点设为正中 → 光标上下位置到中间 */
function typewriterCenter() {
  const m = typewriterMetrics();
  typewriterAnchor = (m.height - m.lineHeight) / 2;
  typewriterFollow();
}

/* ----------------------------------------------------------------- 统计 */

function countWords(text) {
  const api = globalThis.CountWords;
  if (api && typeof api.countNetWords === 'function') return api.countNetWords(text);
  return (String(text || '').match(/[㐀-䶿一-鿿]/g) || []).length;
}

function pushStats() {
  if (statsTimer) clearTimeout(statsTimer);
  statsTimer = setTimeout(() => {
    statsTimer = null;
    if (!model) return;
    const sel = editor ? editor.getSelection() : null;
    const selText = sel && !sel.isEmpty() ? model.getValueInRange(sel) : '';
    /*
     * **字数由扩展侧算**（那边持有真正的 VS Code 文档）。
     * webview 只报选区 —— 两边各算各的会让状态栏的数字来回变
     * （webview 去掉链接地址、扩展侧用原文），也和面板对不上。
     */
    vscode.postMessage({
      type: 'selection',
      selection: selText
        ? { words: countWords(selText), chars: selText.length }
        : null,
    });
    /* 顺带报一下实测的空格宽度（一个空格 = 几个汉字） */
    const ratio = applySpaceWidth();
    if (ratio !== null) vscode.postMessage({ type: 'space', ratio });
  }, 150);
}

/* --------------------------------------------------------------- 同步 */

/**
 * 把文档文本写进模型（外部改动时走这条路）。
 *
 * 不再用 model.setValue(全文)：那会清空 Monaco 的撤销栈、光标跳回 1:1、
 * 滚动归零。改为先算最小替换、用 pushEditOperations 应用增量，并保存/恢复
 * 选区与滚动位置；内容与 EOL 都没变时直接返回，绝不打扰编辑状态。
 */
function setModelText(text, eol) {
  if (!model) {
    lastKnownText = String(text || '').replace(/\r\n?/g, '\n');
    return;
  }
  const target = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const cur = model.getValue();
  const seq = eol === 2 ? EOL_SEQ.CRLF : EOL_SEQ.LF;
  const needEol = model.getEOL() !== seq;
  if (cur === target && !needEol) return;

  /* 内容一致但仍编辑过（例如模型没有变更事件）时，仅对齐 EOL */
  if (cur === target && needEol) {
    suppress = true;
    try {
      model.setEOL(seq);
    } finally {
      suppress = false;
    }
    lastKnownText = target;
    pushStats();
    return;
  }

  /*
   * 保存选区与滚动位置。deltaDecorations 更新后 Monaco 会自动移动光标，
   * 但外部整篇替换若用 setValue 会把选区重置到文首；增量应用则平滑得多。
   */
  const selections = editor && editor.getSelections ? editor.getSelections() : null;
  const scrollTop = editor ? editor.getScrollTop() : null;
  /* 先把旧选区折算成字符偏移（替换前），再统一映射到替换后的文本上 */
  const oldSelectionOffsets =
    selections && selections.length
      ? selections.map((s) => ({
          start: model.getOffsetAt(s.getStartPosition()),
          end: model.getOffsetAt(s.getEndPosition()),
        }))
      : null;

  suppress = true;
  let start = 0;
  let endOld = cur.length;
  let endNew = target.length;
  try {
    if (needEol) model.setEOL(seq);
    const max = Math.min(cur.length, target.length);
    while (start < max && cur.charCodeAt(start) === target.charCodeAt(start)) start++;
    while (endOld > start && endNew > start && cur.charCodeAt(endOld - 1) === target.charCodeAt(endNew - 1)) {
      endOld--;
      endNew--;
    }
    /* 纯增量的最小替换；保留 Monaco 自己的撤销栈，外部改动也成为一个可撤销步骤 */
    const startPos = model.getPositionAt(start);
    const endPos = model.getPositionAt(endOld);
    /*
     * pushEditOperations 会走 Monaco 的撤销栈：外部改动（原生编辑器 Ctrl+Z
     * 一次、自动格式化）仍是一个可撤销步骤，但同一个栈里其他历史不会丢；
     * 应用后按下方映射恢复选区与滚动位置（而不是整篇 setValue 打回 1:1）。
     * 只有纯增量、且没有外部删除时才会落到这里；确实要「重置栈」的场景
     * （例如新会话 init）在 createEditor 中另外处理。
     */
    model.pushEditOperations(
      [],
      [
        {
          range: {
            startLineNumber: startPos.lineNumber,
            startColumn: startPos.column,
            endLineNumber: endPos.lineNumber,
            endColumn: endPos.column,
          },
          text: target.slice(start, endNew),
        },
      ],
      () => null
    );
    /* 替换后统一按字符偏移恢复选区（见下方），避免引用替换前的旧位置 */
  } finally {
    suppress = false;
  }
  /*
   * 光标与滚动位置恢复：
   *   · 替换区间在选区之前且不改选区 → 原选区不动
   *   · 替换发生在前文 → 选区随内容后移（偏移保留）
   *   · 替换正好落在选区内 → 夹到替换后的有效末端
   * 用换行符偏移重新折算成 Monaco 位置，避免整篇 setValue 把光标打回 1:1。
   */
  try {
    const delta = target.length - cur.length;
    const mapOffset = (off) => {
      if (off <= start) return off;
      if (off >= endOld) return Math.max(start, Math.min(target.length, off + delta));
      return start;
    };
    if (editor && oldSelectionOffsets) {
      const mapped = oldSelectionOffsets.map((s) => {
        const a = model.getPositionAt(mapOffset(s.start));
        const b = model.getPositionAt(mapOffset(s.end));
        return {
          selectionStartLineNumber: a.lineNumber,
          selectionStartColumn: a.column,
          positionLineNumber: b.lineNumber,
          positionColumn: b.column,
        };
      });
      editor.setSelections(mapped);
    }
    if (typeof scrollTop === 'number' && editor) editor.setScrollTop(scrollTop);
  } catch (_) {
    /* 恢复失败不影响文本同步 */
  }
  lastKnownText = target;
  pushStats();
}

/**
 * 本地改动 → 报全文给主进程。
 * init 完成前绝不外发（否则可能是旧会话的编辑；等 init 后由 createEditor
 * 的缓冲对账一次性补发）。text 是 Monaco 的 LF 规范化全文。
 */
function pushEdit() {
  if (!model) return;
  const text = model.getValue();
  lastKnownText = text;
  if (!currentEpoch) return;
  vscode.postMessage({ type: 'edit', epoch: currentEpoch, text });
}

/* --------------------------------------------------------------- 工具条 */

/**
 * 右上角的工具条（按钮 + 小面板）。
 *
 * 位置：挂在**窗口**的右上角（不是正文列上）——
 * 正文列是居中定宽的，两边本来就留着一道空档，
 * 面板正好展开到右边那道空档里，不压住正文。
 */
function createToolbar(host) {
  const bar = document.createElement('div');
  bar.className = 'moge-toolbar';

  const btn = document.createElement('button');
  btn.className = 'moge-toolbar-btn';
  btn.title = '墨阁编辑器设置';
  btn.setAttribute('aria-label', '墨阁编辑器设置');
  btn.setAttribute('aria-expanded', 'false');
  /* 墨阁的字形：文字行 + 钢笔（和扩展图标同一个来源：public/favicon.svg） */
  btn.innerHTML = [
    '<svg viewBox="9 10 47 33" width="24" height="17" fill="currentColor" aria-hidden="true">',
    '<rect x="11" y="17" width="27" height="4.6" rx="2.3" opacity=".95"/>',
    '<rect x="11" y="28" width="27" height="4.6" rx="2.3" opacity=".75"/>',
    '<rect x="11" y="39" width="16" height="4.6" rx="2.3" opacity=".55"/>',
    '<path d="M50.4 11.8a4 4 0 0 1 0 5.6L32.4 35.4l-7.6 2 2-7.6 18-18a4 4 0 0 1 5.6 0z"/>',
    '</svg>',
  ].join('');

  const panel = buildPanel();
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', () => {
    const open = panel.classList.toggle('moge-panel-open');
    /* 面板展开时按钮留在卡片右上角，点它收回 */
    bar.classList.toggle('moge-toolbar-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  bar.appendChild(btn);
  bar.appendChild(panel);
  host.appendChild(bar);
}

/** 面板里的控件：值变化 → 告诉主进程去改设置 */
function panelSet(key, value) {
  vscode.postMessage({ type: 'setSetting', key, value });
}

/** 右上角的小面板 */
function buildPanel() {
  const panel = document.createElement('div');
  panel.className = 'moge-panel';

  const head = document.createElement('div');
  head.className = 'moge-panel-head';
  head.innerHTML = '<span class="moge-panel-title">墨阁</span>';
  /* 收起不用单独按钮：面板右上角那颗图标就是「缩回小按钮」的开关 */
  head.title = '点右上角的图标可以缩回小按钮';

  const body = document.createElement('div');
  body.className = 'moge-panel-body';

  /* 分组小标题 */
  const section = (title) => {
    const h = document.createElement('div');
    h.className = 'moge-panel-section';
    h.textContent = title;
    body.appendChild(h);
  };

  /* 开关类：胶囊开关（不是方框） */
  const rowToggle = (label, key) => {
    const row = document.createElement('div');
    row.className = 'moge-row';
    const span = document.createElement('span');
    span.className = 'moge-row-label';
    span.textContent = label;
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'moge-switch';
    sw.dataset.key = key;
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    sw.setAttribute('aria-label', label);
    const knob = document.createElement('span');
    sw.appendChild(knob);
    sw.addEventListener('click', () => {
      const on = sw.getAttribute('aria-checked') === 'true';
      sw.setAttribute('aria-checked', on ? 'false' : 'true');
      panelSet(key, !on);
    });
    row.appendChild(span);
    row.appendChild(sw);
    return row;
  };

  /* 下拉类 */
  const rowSelect = (label, key, options) => {
    const row = document.createElement('div');
    row.className = 'moge-row';
    const span = document.createElement('span');
    span.className = 'moge-row-label';
    span.textContent = label;
    const select = document.createElement('select');
    select.dataset.key = key;
    for (const [value, text] of options) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => panelSet(key, select.value));
    row.appendChild(span);
    row.appendChild(select);
    return row;
  };

  section('编辑');
  body.appendChild(rowToggle('满行两端对齐', 'justify'));
  body.appendChild(rowToggle('打字机模式', 'typewriter'));
  body.appendChild(rowToggle('Markdown 渲染', 'markdown'));
  body.appendChild(
    rowSelect('段首缩进', 'indentChars', [
      ['0', '无'],
      ['2', '2 个汉字'],
      ['4', '4 个汉字'],
    ])
  );
  /* 显示级段首缩进：只影响显示，不写进文件 */
  body.appendChild(rowToggle('段首缩进（仅显示）', 'indentDisplay'));
  body.appendChild(
    rowSelect('缩进宽度', 'tabSize', [
      ['2', '2 个空格'],
      ['4', '4 个空格'],
      ['8', '8 个空格'],
    ])
  );

  section('外观');
  body.appendChild(
    rowSelect('明暗', 'themeMode', [
      ['vscode', '跟随 VS Code'],
      ['dark', '暗黑'],
      ['light', '亮色'],
    ])
  );
  body.appendChild(
    rowSelect('配色', 'themePalette', [
      ['vscode', '跟随 VS Code'],
      ['moge', '墨阁'],
      ['paper', '羊皮纸'],
      ['ink', '水墨'],
      ['mono', '黑白'],
    ])
  );

  /* 字号步进 */
  const rowFont = document.createElement('div');
  rowFont.className = 'moge-row';
  const fontLabel = document.createElement('span');
  fontLabel.className = 'moge-row-label';
  fontLabel.textContent = '字号';
  const stepper = document.createElement('span');
  stepper.className = 'moge-stepper';
  const down = document.createElement('button');
  down.textContent = '−';
  down.title = '缩小字号';
  down.addEventListener('click', () => panelSet('fontSize', Math.max(12, (Number(settings.fontSize) || 16) - 1)));
  const value = document.createElement('b');
  value.dataset.key = 'fontSize';
  const zoomTag = document.createElement('i');
  zoomTag.className = 'moge-zoom-tag';
  zoomTag.dataset.zoom = '1';
  const up = document.createElement('button');
  up.textContent = '+';
  up.title = '放大字号';
  up.addEventListener('click', () => panelSet('fontSize', Math.min(32, (Number(settings.fontSize) || 16) + 1)));
  stepper.appendChild(down);
  stepper.appendChild(value);
  stepper.appendChild(zoomTag);
  stepper.appendChild(up);
  rowFont.appendChild(fontLabel);
  rowFont.appendChild(stepper);
  body.appendChild(rowFont);

  body.appendChild(
    rowSelect('空格宽度', 'spaceWidth', [
      ['half', '0.5 汉字'],
      ['latin', '跟随字体'],
    ])
  );

  section('统计');
  /* 每日目标 */
  const rowGoal = document.createElement('div');
  rowGoal.className = 'moge-row';
  const goalLabel = document.createElement('span');
  goalLabel.className = 'moge-row-label';
  goalLabel.textContent = '每日目标';
  const goal = document.createElement('input');
  goal.type = 'number';
  goal.min = '0';
  goal.step = '100';
  goal.dataset.key = 'dailyGoal';
  goal.addEventListener('change', () => panelSet('dailyGoal', Math.max(0, Number(goal.value) || 0)));
  rowGoal.appendChild(goalLabel);
  rowGoal.appendChild(goal);
  body.appendChild(rowGoal);

  /* 字数一览：两行两列，标签在上、数字在下 */
  const stats = document.createElement('div');
  stats.className = 'moge-panel-stats';
  for (const [key, label] of [
    ['words', '字数'],
    ['chars', '字符'],
    ['paragraphs', '段落'],
    ['lines', '行数'],
  ]) {
    const cell = document.createElement('div');
    cell.className = 'moge-stat';
    cell.innerHTML = '<span>' + label + '</span><b data-stat="' + key + '">0</b>';
    stats.appendChild(cell);
  }
  body.appendChild(stats);

  /* 去 VS Code 设置 */
  const link = document.createElement('button');
  link.className = 'moge-panel-link';
  link.textContent = '在 VS Code 设置里打开 →';
  link.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
  body.appendChild(link);

  panel.appendChild(head);
  panel.appendChild(body);
  return panel;
}

/** 把设置与统计同步到面板上的控件 */
function syncPanel() {
  if (!settings) return;
  const panel = /** @type {HTMLElement | null} */ (document.querySelector('.moge-panel'));
  if (!panel) return;
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('[data-key]'))) {
    const key = el.dataset.key;
    let v = settings[key];
    if (key === 'indentChars' || key === 'fontSize' || key === 'dailyGoal') v = Number(v) || 0;
    if (el.classList.contains('moge-switch')) {
      /* 胶囊开关 */
      el.setAttribute('aria-checked', v ? 'true' : 'false');
    } else if (el.tagName === 'SELECT' || el.tagName === 'INPUT') {
      const input = /** @type {HTMLInputElement | HTMLSelectElement} */ (el);
      if (String(input.value) !== String(v)) input.value = String(v);
    } else el.textContent = String(v);
  }
  /* 缩放倍率（Ctrl + 滚轮） */
  const zoomTag = /** @type {HTMLElement | null} */ (panel.querySelector('[data-zoom]'));
  if (zoomTag) {
    const factor = zoomFactor || 1;
    zoomTag.textContent = factor === 1 ? '' : '×' + factor.toFixed(1);
    zoomTag.style.display = factor === 1 ? 'none' : '';
  }
}

/** 把字数同步到面板 */
function syncPanelStats(stats) {
  if (!stats) return;
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-stat]'))) {
    const v = stats[el.dataset.stat];
    if (typeof v === 'number') el.textContent = v.toLocaleString('zh-CN');
  }
}

/* ------------------------------------------------------- 居中正文列 + 把手 */

const DEFAULT_WIDTH = 780;
const MIN_WIDTH = 420;
const MAX_WIDTH = 1240;

let frame = null;
let columnWidth = DEFAULT_WIDTH;
let handleLeft = null;
let handleRight = null;

/**
 * 正文列：居中定宽，左右各一条可拖拽的边缘（和网页版一样）。
 * 双击把手复位到默认宽度；宽度记在 webview 的 state 里（跟着这个文件走）。
 */
function createFrame(host) {
  host.innerHTML = '';
  frame = document.createElement('div');
  frame.className = 'moge-frame';

  const left = document.createElement('div');
  left.className = 'moge-handle moge-handle-left';
  left.title = '拖拽调整正文列宽度（双击复位）';
  handleLeft = left;
  const right = document.createElement('div');
  right.className = 'moge-handle moge-handle-right';
  right.title = '拖拽调整正文列宽度（双击复位）';
  handleRight = right;

  const editorHost = document.createElement('div');
  editorHost.className = 'moge-editor-host';
  editorHost.id = 'moge-editor';

  frame.appendChild(left);
  frame.appendChild(editorHost);
  frame.appendChild(right);
  host.appendChild(frame);

  /* 宽度：先看记住的，再看设置里的（设置 0 = 满宽） */
  const saved = readState();
  const configured = Number(settings && settings.contentWidth);
  columnWidth = saved && saved.columnWidth ? saved.columnWidth : configured;
  applyColumnWidth(columnWidth);
  /* 缩放倍率也是按文件记住的 */
  zoomFactor = saved && saved.zoomFactor ? saved.zoomFactor : 1;
  registerWheelZoom(host);

  let dragging = null;
  const onDown = (side) => (e) => {
    e.preventDefault();
    dragging = { side, startX: e.clientX, startWidth: columnWidth };
    document.body.classList.add('moge-resizing');
  };
  const onMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragging.startX;
    const next = dragging.side === 'left' ? dragging.startWidth - dx : dragging.startWidth + dx;
    applyColumnWidth(next);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = null;
    document.body.classList.remove('moge-resizing');
    writeState({ columnWidth });
  };
  for (const handle of [left, right]) {
    handle.addEventListener('mousedown', onDown(handle === left ? 'left' : 'right'));
    handle.addEventListener('dblclick', () => {
      applyColumnWidth(DEFAULT_WIDTH);
      writeState({ columnWidth: DEFAULT_WIDTH });
    });
  }
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('resize', () => applyGutterShift());

  return editorHost;
}

/**
 * 按设置里的 moge.contentWidth 重新应用正文列宽。
 *
 * 拖过边缘之后记住的宽度优先（那是用户拖出来的）；
 * 没拖过才用设置值。设置值为 0 = 满宽。
 */
function applyContentWidthSetting() {
  const saved = readState();
  if (saved && saved.columnWidth) {
    applyColumnWidth(saved.columnWidth);
    return;
  }
  const configured = Number(settings && settings.contentWidth);
  applyColumnWidth(Number.isFinite(configured) ? configured : DEFAULT_WIDTH);
}

/**
 * 设置正文列宽。
 *
 * `px` 是**正文列**的宽度（文字真正占的那一块），
 * 0 表示**满宽**（moge.contentWidth = 0）。
 */
function applyColumnWidth(px) {
  const n = Math.round(Number(px) || 0);
  if (n <= 0) {
    /* 满宽：不设上限，让它跟着窗口 */
    columnWidth = 0;
  } else {
    columnWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, n));
  }
  applyGutterShift();
  /*
   * 改了列宽要重新折行 —— 编辑器框的宽度变了，但 monaco 的 ResizeObserver
   * 在隐藏窗口里可能不触发，行的折行位置就会停在旧宽度上（看着像没生效）。
   */
  if (editor && typeof editor.layout === 'function') editor.layout();
}

/**
 * 排版：把「行号那一块」挪到正文列**左边**的空白里。
 *
 * 以前 Monaco 的编辑器框就是正文列的宽度，行号（contentLeft，约 71px）
 * 吃在列的左边 —— 于是：
 *   · 你拖出来的列宽其实**不含**行号，文字比列的左边缘右移了一大截；
 *   · 右边也就没有地方留白。
 *
 * 现在编辑器框比正文列宽出「行号 + 滚动条」：
 *   · 正文列的宽度 = 你拖出来的那个数（780 就是 780 宽的文字区）；
 *   · 行号挂在正文列左边的空白里；
 *   · 右边自然多出一份空白（滚动条那一块）；
 *   · 正文列在窗口里居中。
 */
function applyGutterShift() {
  if (!frame || !editor) return;
  const li = editor.getLayoutInfo ? editor.getLayoutInfo() : null;
  if (!li) return;
  const g = li.contentLeft || 0; /* 行号那一块的宽度 */
  const vsw = li.verticalScrollbarWidth || 0; /* 垂直滚动条 */
  const hostEl = frame.parentElement;
  const hostW = hostEl
    ? hostEl.getBoundingClientRect().width
    : window.innerWidth;

  if (columnWidth <= 0) {
    /* 满宽：正文区铺满整个窗口（行号照样在左边） */
    frame.style.width = '100%';
    frame.style.maxWidth = 'none';
    frame.style.left = '0px';
    frame.style.transform = 'none';
    positionHandles(g, 0);
    return;
  }

  /*
   * 编辑器框 = 正文列 + 行号 + 滚动条
   *
   * 窗口不够宽时（正文列比窗口还宽）：编辑器框**铺满窗口**，
   * 行号留在框内的左边，正文列会比设定的窄一点（monaco 按可用宽度折行）。
   *
   * 早先这里是把框宽夹到 hostW、却仍然按「居中」算 left，
   * 于是 left = 0 - 行号宽 ≈ -71px —— 编辑器框有 71px 跑到窗口外面，
   * 行号被切掉、右侧内容也看不见了。
   */
  let total = columnWidth + g + vsw;
  let left;
  if (total > hostW) {
    total = hostW;
    left = 0;
  } else {
    /* 正文列居中：文字左边缘 = (可用宽度 - 正文列宽) / 2 */
    const textLeft = Math.max(0, (hostW - columnWidth) / 2);
    left = textLeft - g;
  }
  frame.style.width = total + 'px';
  frame.style.maxWidth = 'none';
  frame.style.transform = 'none';
  frame.style.left = Math.round(left) + 'px';

  positionHandles(g, vsw);
}

/**
 * 拖拽把手贴在**正文列**的两条边上（不是编辑器框的边）。
 * g = 行号宽度，vsw = 滚动条宽度。
 */
function positionHandles(g, vsw) {
  if (handleLeft) handleLeft.style.left = Math.round(g - 5) + 'px';
  if (handleRight) handleRight.style.right = Math.round(vsw - 5) + 'px';
}

/** @returns {{columnWidth?: number, zoomFactor?: number} | null} */
function readState() {
  try {
    const s = vscode.getState();
    return s && typeof s === 'object' ? /** @type {{columnWidth?: number, zoomFactor?: number}} */ (s) : null;
  } catch (_) {
    return null;
  }
}

/**
 * 写回 webview 状态。
 *
 * **只更新传进来的字段**，其余保留 ——
 * 以前是整个状态覆盖（writeState({ columnWidth })），
 * 于是拖一次正文列宽就把缩放倍率弄丢了，重新加载后又回到 100%。
 */
function writeState(state) {
  try {
    const prev = readState() || {};
    vscode.setState(Object.assign({}, prev, state));
  } catch (_) {
    /* 忽略 */
  }
}

/* --------------------------------------------------------------- 创建 */

function createEditor(text, eol) {
  const host = document.getElementById('moge-host');
  const editorHost = createFrame(host);
  createToolbar(host);
  model = monaco.editor.createModel(
    String(text || ''),
    settings.language || 'plaintext',
    monaco.Uri.parse('moge://document/' + Date.now().toString(36))
  );
  const seq = eol === 2 ? EOL_SEQ.CRLF : EOL_SEQ.LF;
  model.setEOL(seq);
  if (model.getValue() !== String(text || '')) model.setValue(String(text || ''));

  /*
   * init 之前若有本地编辑（重载后用户先打的字），以本地文本为准对账：
   * 直接用本地文本替换模型内容并把这份全文发给主进程，旧 init 文本不会盖掉它。
   * 若没有缓冲编辑，lastKnownText 就是 init 文本，不需要额外处理。
   */
  const initText = String(text || '').replace(/\r\n?/g, '\n');
  const pendingLocal =
    lastKnownText !== null && lastKnownText !== initText ? lastKnownText : null;
  if (pendingLocal !== null) {
    suppress = true;
    try {
      model.setValue(pendingLocal);
    } finally {
      suppress = false;
    }
  }

  editor = monaco.editor.create(editorHost, buildOptions());
  editor.setModel(model);
  editor.onDidLayoutChange(applyGutterShift);
  applyGutterShift();
  /*
   * 新建的 model 默认「整篇都被选中」（Monaco 的初始 selection 就是全文范围）。
   * 在 VS Code 里这意味着：光标一打字就会把整篇替换掉 —— 必须把选区收到开头。
   */
  editor.setSelection(new monaco.Selection(1, 1, 1, 1));
  editor.setPosition({ lineNumber: 1, column: 1 });
  editor.revealPositionInCenterIfOutsideViewport({ lineNumber: 1, column: 1 });
  registerTabAction();
  registerMarkdownLinks();
  registerMarkdownEditing();
  registerPasteMarkdown();
  registerCodeLanguages();
  applyIndentation();
  applySpaceWidth();
  refreshMarkdown();
  syncPanel();
  /* 调试 / 自动化用的把手（浏览器控制台里可以直接摸到编辑器） */
  globalThis.__mogeEditor = editor;
  globalThis.__mogeRefreshMarkdown = refreshMarkdown;
  globalThis.__mogeResetZoom = resetZoom;

  /*
   * 「内容变了」→ **同步**刷新（用户敲完字要立刻看到排版）。
   * 「光标动了」→ 去抖刷新（只为更新「露源码」范围）。
   *
   * 一次按键里这两件事会连着来，内容那遍是同步的、已经算过「露源码」，
   * 所以光标那遍可以跳过 —— 否则 refreshMarkdown（O(全文)）要跑两遍，
   * 10k/50k/100k 字的中文文档实测 10.85 / 50.95 / 122.35 ms。
   *
   * justRendered 用来标记「刚同步渲染过」；它在下一个微任务复位 ——
   * monaco 的光标事件是在同一个同步调用栈里派发的，所以标志来得及生效。
   */
  let justRendered = false;
  model.onDidChangeContent(() => {
    if (suppress) return;
    refreshMarkdown();
    justRendered = true;
    Promise.resolve().then(() => {
      justRendered = false;
    });
    if (currentEpoch) pushEdit();
    else lastKnownText = model.getValue();
    pushStats();
  });

  editor.onDidChangeCursorSelection(() => {
    if (settings && settings.typewriter) typewriterFollow();
    /*
     * 光标动了 -> 重新算 markdown 的「露出源码」范围。
     * 以前只在「换行」时才算 —— 同一行里从一个 ** 走到另一个 **，
     * 露出来的源码不跟着变（点了没反应）。
     * 现在按「光标偏移」判断：落在哪个行内块里就露哪个。
     *
     * 光标偏移没变（只是选区变了）就不刷 —— 省掉拖选时的全量重算。
     * 注意 lastMarkdownCaretOffset 是**上次渲染时**的值，
     * 所以「内容变了」的那一次仍然会调度（那时 offset 还没更新）。
     */
    const p = editor.getPosition ? editor.getPosition() : null;
    const offset = p && model && model.getOffsetAt ? model.getOffsetAt(p) : -1;
    if (offset !== lastMarkdownCaretOffset && !justRendered) {
      scheduleMarkdownRefresh();
    }
    pushStats();
  });

  /* 用户自己滚了一下 → 把「光标在视窗里的位置」重新记成锚点，之后编辑就固定在这个高度 */
  editor.onDidScrollChange((e) => {
    if (!settings || !settings.typewriter) return;
    if (typewriterApplying) return;
    if (!e.scrollTopChanged) return;
    const pos = editor.getPosition();
    if (!pos) return;
    typewriterAnchor = editor.getTopForLineNumber(pos.lineNumber) - editor.getScrollTop();
  });

  if (settings && settings.typewriter) typewriterCenter();
  pushStats();
}

/* --------------------------------------------------------------- 消息 */

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'init': {
      currentEpoch = typeof msg.epoch === 'string' ? msg.epoch : currentEpoch;
      settings = msg.settings || settings;
      /* 「当前设置」另存一个全局（别动 window.__mogeSettings —— 那是测试页的基准） */
      try {
        globalThis.__mogeCurrentSettings = settings;
      } catch (_) {
        /* 忽略 */
      }
      themeKind = msg.themeKind || themeKind;
      /* 文档目录的 webview URI（相对图片路径靠它解析） */
      if (typeof msg.baseUri === 'string') docBaseUri = msg.baseUri;
      createEditor(msg.text || '', msg.eol);
      applyTheme();
      /*
       * init 完成 → 做一次对账。若 init 前缓冲了本地编辑，把最新全文作为
       * initAck 的 text 发出去；否则只带 epoch 回执，主进程会核对文档是否
       * 在 init 之后又被外部改过。
       */
      const buffered = model ? model.getValue() : null;
      const initText = String(msg.text || '').replace(/\r\n?/g, '\n');
      const differs = buffered !== null && buffered !== initText;
      vscode.postMessage({
        type: 'initAck',
        epoch: currentEpoch,
        text: differs ? buffered : undefined,
      });
      break;
    }
    case 'docText': {
      if (!editor) {
        settings = settings || msg.settings;
        /* init 之前到达的 docText 只作为缓冲视角，不覆盖后续 init 的本地优先对账 */
        if (lastKnownText === null && typeof msg.text === 'string') {
          lastKnownText = msg.text.replace(/\r\n?/g, '\n');
        }
        break;
      }
      /* 旧 epoch 的 docText 不允许覆盖当前模型 */
      if (typeof msg.epoch === 'string' && currentEpoch && msg.epoch !== currentEpoch) break;
      if (typeof msg.baseUri === 'string') docBaseUri = msg.baseUri;
      setModelText(msg.text || '', msg.eol);
      break;
    }
    case 'settings': {
      settings = msg.settings || settings;
      /*
       * 「当前设置」另存一个变量 —— **不要**动 window.__mogeSettings。
       *
       * window.__mogeSettings 是测试页（harness）的**基准设置**：
       * 自动化测试会用它把编辑器切回某个模式（比如从 .txt 切回 .md）。
       * 如果这里把「当前设置」写回去，那个基准就被污染了，
       * 切回去的 postMessage 会带着错误的值发出去 —— 表现为
       * 「后面所有 markdown 相关的检查全坏」（渲染不生效、配对不生效）。
       */
      try {
        globalThis.__mogeCurrentSettings = settings;
      } catch (_) {
        /* 忽略 */
      }
      themeKind = msg.themeKind || themeKind;
      if (typeof msg.baseUri === 'string') docBaseUri = msg.baseUri;
      if (!editor) break;
      editor.updateOptions(buildOptions());
      applyIndentation();
      applySpaceWidth();
      applyTheme();
      refreshMarkdown();
      /* 改了列宽设置要立刻生效（以前只在建编辑器时读一次） */
      applyContentWidthSetting();
      syncPanel();
      if (settings.typewriter) typewriterCenter();
      else typewriterAnchor = null;
      break;
    }
    case 'stats': {
      /* 扩展侧算好的字数（唯一口径）→ 面板显示 */
      if (msg.stats) syncPanelStats(msg.stats);
      break;
    }
    default:
      break;
  }
});

/*
 * 告诉主进程：webview 侧准备好了，可以下发初始文本。
 * init 之前的所有本地编辑都留在内存缓冲里（model 尚未创建），不会提前发出
 * 没有 epoch 的 edit；收到 init 后由 createEditor 对账并回 initAck。
 */
vscode.postMessage({ type: 'ready' });
