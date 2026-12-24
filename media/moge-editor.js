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
let spaceCanvas = null;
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
  const host = document.querySelector('.moge-editor-host');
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
  return measureRenderedSpaceRatio(host);
}

let editor = null;
let model = null;
let settings = null;
let themeKind = 'dark';
let suppress = false; /* 程序化写模型时抑制回传 */
let statsTimer = null;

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

/** 模式：跟随 VS Code / 强制暗黑 / 强制亮色 */
function resolveMode() {
  const mode = (settings && settings.themeMode) || 'vscode';
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return themeKind === 'light' ? 'light' : 'dark';
}

/** 拼出最终的颜色表：预设 + 用户单项覆盖 */
function buildThemeColors() {
  const mode = resolveMode();
  const paletteName = (settings && settings.themePalette) || 'moge';
  const palette = PALETTES[paletteName] || PALETTES.moge;
  const base = palette[mode] || palette.dark;
  const colors = {};
  for (const key of Object.keys(COLOR_IDS)) {
    if (base[key]) colors[COLOR_IDS[key]] = base[key];
  }
  /* 用户覆盖（空字符串 = 不用预设） */
  const custom = (settings && settings.themeColors) || {};
  for (const key of Object.keys(custom)) {
    const value = String(custom[key] || '').trim();
    if (value && COLOR_IDS[key]) colors[COLOR_IDS[key]] = value;
  }
  return colors;
}

/** 应用主题（每次设置变化都重算一次） */
function applyTheme() {
  if (!editor) return;
  const colors = buildThemeColors();
  monaco.editor.defineTheme('moge-user', {
    base: resolveMode() === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [],
    colors,
  });
  monaco.editor.setTheme('moge-user');
}

/* ------------------------------------------------------------- 编辑器选项 */

function buildOptions() {
  const s = settings;
  const size = Number(s.fontSize) || 16;
  const serif = s.fontFamily !== 'sans';
  return {
    value: '',
    language: s.language || 'plaintext',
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
    fontSize: size,
    lineHeight: Math.round(size * (Number(s.lineHeight) || 1.85)),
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
    columnSelection: !!s.columnSelection,
    rulers: [],
    folding: true,
    showFoldingControls: 'mouseover',

    /* 中文写作：不要英文引号 / 括号自动配对，也不要「选中文字按引号自动包裹」 */
    autoClosingBrackets: 'never',
    autoClosingQuotes: 'never',
    autoSurround: 'never',
    matchBrackets: 'never',
    autoIndent: 'none',
    bracketPairColorization: { enabled: !!s.bracketPairColorization },
    unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: true },
    wordBreak: s.wordBreak || 'normal',

    /* 纯文本：不打扰 */
    quickSuggestions: false,
    suggestOnTriggerCharacters: false,
    parameterHints: { enabled: false },
    inlineSuggest: { enabled: false },
    wordBasedSuggestions: 'off',
    formatOnPaste: false,
    formatOnType: false,
    links: false,
    codeLens: false,
    inlayHints: { enabled: 'off' },
    hover: { enabled: false },
    unusualLineTerminators: 'prompt',
    renderFinalNewline: 'dimmed',

    /* 基础 */
    /* 缩进用 Monaco 的原生机制：Tab 键插空格还是制表符、宽度多少、要不要自动探测 */
    tabSize: Number(s.tabSize) || 2,
    insertSpaces: s.insertSpaces !== false,
    detectIndentation: !!s.detectIndentation,
    useTabStops: true,
    guides: {
      indentation: !!s.guides,
      bracketPairs: false,
      highlightActiveIndentation: !!s.guides,
    },
    trimAutoWhitespace: !!s.trimAutoWhitespace,
    insertFinalNewline: !!s.insertFinalNewline,
    scrollBeyondLastLine: false,
    smoothScrolling: true,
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

/**
 * 把缩进设置同步给模型（Monaco 的 tabSize / insertSpaces 存在模型上，
 * 只改编辑器选项不够 —— 改了要重新告诉模型）。
 */
function applyIndentation() {
  if (!model || !settings) return;
  try {
    model.updateOptions({
      tabSize: Number(settings.tabSize) || 2,
      insertSpaces: settings.insertSpaces !== false,
    });
  } catch (_) {
    /* 模型还没准备好就算了 */
  }
}

/* --------------------------------------------------------------- 打字机 */

/** 打字机模式：让光标所在行停在视窗靠上位置 */
function centerCursor() {
  if (!editor) return;
  const pos = editor.getPosition();
  if (!pos) return;
  const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight) || 24;
  const visible = editor.getVisibleRanges()[0];
  if (!visible) return;
  const visibleLines = visible.endLineNumber - visible.startLineNumber + 1;
  const target = editor.getTopForLineNumber(pos.lineNumber) - visibleLines * lineHeight * 0.35;
  editor.setScrollTop(Math.max(0, target));
}

/* ----------------------------------------------------------------- 统计 */

function countWords(text) {
  const api = globalThis.CountWords;
  if (api && typeof api.countNetWords === 'function') return api.countNetWords(text);
  return (String(text || '').match(/[㐀-䶿一-鿿]/g) || []).length;
}

function computeStats(text) {
  const t = String(text || '');
  const lines = t ? t.split(/\r\n|\r|\n/) : [];
  return {
    words: countWords(t),
    chars: t.length,
    charsNoSpace: t.replace(/\s/g, '').length,
    lines: lines.length,
    paragraphs: lines.filter((l) => l.trim()).length,
  };
}

function pushStats() {
  if (statsTimer) clearTimeout(statsTimer);
  statsTimer = setTimeout(() => {
    statsTimer = null;
    if (!model) return;
    const sel = editor ? editor.getSelection() : null;
    const selText = sel && !sel.isEmpty() ? model.getValueInRange(sel) : '';
    vscode.postMessage({
      type: 'stats',
      stats: computeStats(model.getValue()),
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

/** 把文档的文本写进模型（外部改动时走这条路） */
function setModelText(text, eol) {
  if (!model) return;
  const seq = eol === 2 ? EOL_SEQ.CRLF : EOL_SEQ.LF;
  suppress = true;
  try {
    if (model.getEOL() !== seq) model.setEOL(seq);
    if (model.getValue() !== text) model.setValue(text);
  } finally {
    suppress = false;
  }
  pushStats();
}

/** 本地改动 → 报全文给主进程 */
function pushEdit() {
  if (!model) return;
  vscode.postMessage({ type: 'edit', text: model.getValue() });
}

/* --------------------------------------------------------------- 工具条 */

/** 左上角的设置按钮（点一下跳到 VS Code 的「墨阁编辑器」设置页） */
function createToolbar(frame) {
  const bar = document.createElement('div');
  bar.className = 'moge-toolbar';
  const btn = document.createElement('button');
  btn.className = 'moge-toolbar-btn';
  btn.title = '墨阁编辑器设置';
  btn.setAttribute('aria-label', '墨阁编辑器设置');
  /*
   * 「调节滑杆」图标：三条轨道 + 三个滑块。
   * 全部用 currentColor，跟着 VS Code 主题走 —— 浅色主题是近黑，深色主题是浅灰。
   */
  btn.innerHTML = [
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none">',
    '<g stroke="currentColor" stroke-width="1.3" stroke-linecap="round">',
    '<path d="M1.7 4h3.2"/>',
    '<path d="M8 4h6.3"/>',
    '<path d="M1.7 8h7.2"/>',
    '<path d="M11.3 8h3"/>',
    '<path d="M1.7 12h2.3"/>',
    '<path d="M6.6 12h7.7"/>',
    '</g>',
    '<g fill="currentColor">',
    '<circle cx="6.4" cy="4" r="2"/>',
    '<circle cx="10.4" cy="8" r="2"/>',
    '<circle cx="5.4" cy="12" r="2"/>',
    '</g>',
    '</svg>',
  ].join('');
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });
  bar.appendChild(btn);
  frame.appendChild(bar);
}

/* ------------------------------------------------------- 居中正文列 + 把手 */

const DEFAULT_WIDTH = 780;
const MIN_WIDTH = 420;
const MAX_WIDTH = 1240;

let frame = null;
let columnWidth = DEFAULT_WIDTH;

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
  const right = document.createElement('div');
  right.className = 'moge-handle moge-handle-right';
  right.title = '拖拽调整正文列宽度（双击复位）';

  const editorHost = document.createElement('div');
  editorHost.className = 'moge-editor-host';
  editorHost.id = 'moge-editor';

  frame.appendChild(left);
  frame.appendChild(editorHost);
  frame.appendChild(right);
  host.appendChild(frame);

  /* 宽度：先看记住的，再看设置里的 */
  const saved = readState();
  const configured = Number(settings && settings.contentWidth) || 0;
  columnWidth = saved && saved.columnWidth ? saved.columnWidth : configured || DEFAULT_WIDTH;
  applyColumnWidth(columnWidth);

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

  return editorHost;
}

function applyColumnWidth(px) {
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(px)));
  columnWidth = max;
  if (frame) frame.style.width = max + 'px';
}

function readState() {
  try {
    const s = vscode.getState();
    return s && typeof s === 'object' ? s : null;
  } catch (_) {
    return null;
  }
}

function writeState(state) {
  try {
    vscode.setState(state);
  } catch (_) {
    /* 忽略 */
  }
}

/* --------------------------------------------------------------- 创建 */

function createEditor(text, eol) {
  const host = document.getElementById('moge-host');
  const editorHost = createFrame(host);
  createToolbar(frame);
  model = monaco.editor.createModel(
    String(text || ''),
    settings.language || 'plaintext',
    monaco.Uri.parse('moge://document/' + Date.now().toString(36))
  );
  const seq = eol === 2 ? EOL_SEQ.CRLF : EOL_SEQ.LF;
  model.setEOL(seq);
  if (model.getValue() !== String(text || '')) model.setValue(String(text || ''));

  editor = monaco.editor.create(editorHost, buildOptions());
  editor.setModel(model);
  /*
   * 新建的 model 默认「整篇都被选中」（Monaco 的初始 selection 就是全文范围）。
   * 在 VS Code 里这意味着：光标一打字就会把整篇替换掉 —— 必须把选区收到开头。
   */
  editor.setSelection(new monaco.Selection(1, 1, 1, 1));
  editor.setPosition({ lineNumber: 1, column: 1 });
  editor.revealPositionInCenterIfOutsideViewport({ lineNumber: 1, column: 1 });
  applyIndentation();
  applySpaceWidth();
  /* 调试 / 自动化用的把手（浏览器控制台里可以直接摸到编辑器） */
  globalThis.__mogeEditor = editor;

  model.onDidChangeContent(() => {
    if (suppress) return;
    pushEdit();
    pushStats();
  });

  editor.onDidChangeCursorSelection(() => {
    if (settings && settings.typewriter) centerCursor();
    pushStats();
  });

  pushStats();
}

/* --------------------------------------------------------------- 消息 */

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'init': {
      settings = msg.settings || settings;
      themeKind = msg.themeKind || themeKind;
      createEditor(msg.text || '', msg.eol);
      applyTheme();
      break;
    }
    case 'docText': {
      if (!editor) {
        settings = settings || msg.settings;
        break;
      }
      setModelText(msg.text || '', msg.eol);
      break;
    }
    case 'settings': {
      settings = msg.settings || settings;
      themeKind = msg.themeKind || themeKind;
      if (!editor) break;
      editor.updateOptions(buildOptions());
      applyIndentation();
      applySpaceWidth();
      applyTheme();
      if (settings.typewriter) centerCursor();
      break;
    }
    default:
      break;
  }
});

/* 告诉主进程：webview 侧准备好了，可以下发初始文本 */
vscode.postMessage({ type: 'ready' });
