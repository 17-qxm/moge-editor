'use strict';

/**
 * 墨阁编辑器 —— VS Code 扩展主进程。
 *
 * 只做「编辑器」这一件事：把仓库里打过补丁的 Monaco（原生满行两端对齐）
 * 做成 VS Code 的自定义编辑器，供 .txt / .md 使用。
 * 小说 / 章节管理一概不做。
 *
 * 职责划分：
 *   extension.js（本文件）  —— 文档 ⇄ webview 的双向同步、命令、状态栏字数
 *   media/moge-editor.js    —— webview 里加载 Monaco、拼写作向的编辑器选项
 *   media/moge-editor.css   —— webview 外壳样式
 */

const vscode = require('vscode');
const path = require('path');
const CountWords = require('./lib/count-words.js');
const Markdown = require('./lib/markdown.js');
const WordStats = require('./lib/word-stats.js');
const {
  isEmptyContentChange,
  computeMinimalEditForDocument,
  normalizeEol,
  createSerialQueue,
} = require('./lib/sync-protocol.js');

const VIEW_TYPE = 'moge.editor';
const SECTION = 'moge';

/* 面板里的控件名 → VS Code 设置项名 */
const SETTING_KEY_MAP = {
  themeMode: 'theme.mode',
  themePalette: 'theme.palette',
};

/* ------------------------------------------------------------------ 设置 */

/** 读取 moge.* 配置（webview 与主进程共用同一份口径） */
function readSettings() {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  const get = (key, fallback) => {
    const v = cfg.get(key);
    return v === undefined || v === null ? fallback : v;
  };
  /*
   * 缩进：默认跟着 VS Code 自己的 editor.* 走（这样插件里的手感
   * 和旁边的原生编辑器一致）；关掉「跟随」才用 moge.tabSize 等。
   */
  const follow = get('followVSCodeIndent', true) !== false;
  const vs = vscode.workspace.getConfiguration('editor');
  const vsTabSize = Number(vs.get('tabSize'));
  const vsInsertSpaces = vs.get('insertSpaces');
  const indent = follow
    ? {
        tabSize: vsTabSize === 2 || vsTabSize === 4 || vsTabSize === 8 ? vsTabSize : 4,
        insertSpaces: vsInsertSpaces === false ? false : true,
      }
    : {
        tabSize: Number(get('tabSize', 4)) || 4,
        insertSpaces: get('insertSpaces', true) !== false,
      };
  return {
    justify: !!get('justify', true),
    fontFamily: get('fontFamily', 'serif'),
    fontSize: Number(get('fontSize', 16)),
    lineHeight: Number(get('lineHeight', 1.85)),
    mouseWheelZoom: get('mouseWheelZoom', true) !== false,
    zoomSyncToVSCode: !!get('zoomSyncToVSCode', false),
    indentChars: Number(get('indentChars', 2)),
    indentDisplay: !!get('indentDisplay', false),
    dailyGoal: Number(get('dailyGoal', 0)),
    spaceWidth: get('spaceWidth', 'half'),
    markdown: get('markdown', true) !== false,
    typewriter: !!get('typewriter', false),
    tabSize: indent.tabSize,
    insertSpaces: indent.insertSpaces,
    followVSCodeIndent: follow,
    themeMode: get('theme.mode', 'vscode'),
    themePalette: get('theme.palette', 'moge'),
    themeColors: {
      bg: String(get('theme.background', '') || ''),
      fg: String(get('theme.foreground', '') || ''),
      cursor: String(get('theme.cursor', '') || ''),
      selection: String(get('theme.selection', '') || ''),
      lineHighlight: String(get('theme.lineHighlight', '') || ''),
      gutter: String(get('theme.gutter', '') || ''),
      whitespace: String(get('theme.whitespace', '') || ''),
      widgetBg: String(get('theme.widgetBackground', '') || ''),
      widgetBorder: String(get('theme.widgetBorder', '') || ''),
    },
    wordWrap: !!get('wordWrap', true),
    wordBreak: get('wordBreak', 'normal'),
    showWhitespace: get('showWhitespace', 'selection'),
    contentWidth: Number(get('contentWidth', 780)),
  };
}

/** 写回一项全局配置（用户设置） */
function updateSetting(key, value) {
  return vscode.workspace
    .getConfiguration(SECTION)
    .update(key, value, vscode.ConfigurationTarget.Global);
}

/* -------------------------------------------------------------- 文本工具 */

/**
 * 求 old → new 的最小替换（公共前后缀裁剪）。
 * 返回 { startOffset, endOffset, text }，偏移都是 UTF-16 码元，和 VS Code 一致。
 *
 * 实现放在 lib/sync-protocol.js 里（那边有单测），
 * 这里只是转发，免得两份实现走偏。
 */
function computeMinimalEdit(oldText, newText) {
  return computeMinimalEditForDocument(oldText, newText);
}

/** 数字加千分位 */
function formatNumber(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('zh-CN');
}

/** 今天的日期键 */
function todayKey() {
  const d = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 文本统计（口径与网页版一致：汉字逐字 + 英文/数字按词）。
 *
 * **字数只有一个口径**：先把链接地址之类的语法尾巴去掉再数
 * （WordStats.visibleText），webview 侧也用同一份算法 ——
 * 以前两边各算各的（webview 去掉地址、扩展侧用原文），
 * 状态栏的数字会来回变，也和面板对不上。
 */
function computeStats(text) {
  const t = String(text || '');
  const lines = t ? t.split(/\r\n|\r|\n/) : [];
  return {
    words: WordStats.countWords(t),
    chars: t.length,
    charsNoSpace: t.replace(/\s/g, '').length,
    lines: lines.length,
    paragraphs: lines.filter((l) => l.trim()).length,
  };
}

/**
 * 记一次「今日新增」。
 *
 * 按**净增**算：每个文件记录当天首次打开时的字数，当前字数减去它就是这个文件的净增；
 * 各文件的净增相加是当天的总净增，为负时按 0 显示。
 * 这样撤销、重复开标签都不会虚增（以前删 1000 字再撤销会得到 +1000）。
 *
 * 状态按天存（每天一个 globalState 键），不再「每文件每天一个键」。
 */
function addDailyWords(context, uri, currentWords) {
  if (!context || !uri) return { delta: 0, gain: 0, total: 0 };
  const r = WordStats.recordFile(
    context.globalState,
    WordStats.dayKey(),
    uri.toString(),
    Number(currentWords) || 0
  );
  return { delta: r.delta, gain: r.gain, total: r.total };
}

function readDailyWords(context, uri) {
  if (!context || !uri) return 0;
  return WordStats.readFileGain(context.globalState, WordStats.dayKey(), uri.toString());
}

/** 当天所有文件的净增之和（状态栏上的「今日新增」用这个） */
function readDailyGain(context) {
  if (!context) return 0;
  return WordStats.readDailyGain(context.globalState, WordStats.dayKey());
}

/* ------------------------------------------------------------ webview 页 */

function nonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/** 自定义编辑器的页面 */
function editorHtml(webview, extensionUri) {
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'moge-editor.js'));
  const countUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'count-words.js'));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'moge-editor.css'));
  const monacoCssUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'monaco', 'monaco.esm.css'));
  const mdCssUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'markdown.css'));
  /* KaTeX 运行时（media/vendor/katex/）不在页面里静态引用 —— 由 media/katex-loader.js
     按需动态加载。这里只把浏览器可访问的绝对地址交给页面，供加载器用。 */
  const katexBaseUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'vendor', 'katex'));
  const katexBaseHref = katexBaseUri.toString().replace(/\/+$/, '') + '/';
  /* 页面 CSP 里 font-src 要放行 KaTeX 字体的来源。真实 VS Code webview 里
     asWebviewUri 给出的就是 cspSource 那个源；万一它给的是别的源（比如本地端口），
     把那个 origin 也加进去，免得字体被 CSP 拦掉。 */
  const katexFontOrigin = (() => {
    try {
      return new URL(katexBaseHref).origin;
    } catch (_) {
      return '';
    }
  })();
  const katexFontSource =
    katexFontOrigin && katexFontOrigin !== 'null' && katexFontOrigin !== webview.cspSource
      ? katexFontOrigin
      : '';
  /* 扫描器放在 lib/ 下（和 Node 侧共用一份），webview 直接引它 */
  const mdScanUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'lib', 'markdown.js'));
  const mdViewUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'markdown-view.js'));
  /*
   * 数学公式的渲染层（media/math-view.js）。
   * 用 `<script type="module">` 引入 —— 它内部要 `import('./katex-loader.js')`
   * 做 KaTeX 的按需加载。
   */
  const mathViewUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'math-view.js'));
  /* 富文本粘贴 → Markdown 的转换器（lib/paste-md.js）。
     跟 markdown.js 一样是「双模式」文件（CommonJS + <script> 全局），
     所以用普通 <script src> 引入 —— ESM import 会因为 `module` 未定义而失败，
     fetch + new Function 又会被 CSP 的 script-src（没有 unsafe-eval）拦掉。 */
  const pasteMdUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'lib', 'paste-md.js'));
  const n = nonce();
  const csp = [
    "default-src 'none'",
    /* 放行远程图片：markdown 文档里的图片 URL 由文档内容决定 */
    `img-src ${webview.cspSource} data: https: http:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    /* 放行 KaTeX 字体的来源：通常就是 webview.cspSource；katexFontSource 只在
       asWebviewUri 给出别的源时才非空。 */
    `font-src ${katexFontSource ? `${webview.cspSource} ${katexFontSource}` : webview.cspSource} data:`,
    `script-src ${webview.cspSource} 'nonce-${n}'`,
    `worker-src ${webview.cspSource} blob:`,
    `connect-src ${webview.cspSource} blob:`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${monacoCssUri}" />
<link rel="stylesheet" href="${styleUri}" />
<link rel="stylesheet" href="${mdCssUri}" />
<title>墨阁编辑器</title>
</head>
<body>
<div id="moge-host" class="moge-host"></div>
<script nonce="${n}">window.__MOGE_KATEX_BASE__ = ${JSON.stringify(katexBaseHref)};</script>
<script nonce="${n}" src="${countUri}"></script>
<script nonce="${n}" src="${mdScanUri}"></script>
<script nonce="${n}" src="${mdViewUri}"></script>
<script nonce="${n}" src="${pasteMdUri}"></script>
<script nonce="${n}" type="module" src="${mathViewUri}"></script>
<script nonce="${n}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
}

/* ------------------------------------------------------------ 图片与路径 */

/**
 * 文档所在目录（Uri）。
 *
 * markdown 里写的相对路径图片（`![](img/a.png)`）要靠它解析，
 * 所以必须是「文档真实所在的文件夹」。
 * 非 file 协议（untitled 新建未保存、git 虚拟文档等）拿不到目录 → 返回 null。
 */
function documentDirectory(uri) {
  if (!uri) return null;
  const scheme = uri.scheme;
  if (scheme && scheme !== 'file') return null;
  try {
    return vscode.Uri.joinPath(uri, '..');
  } catch (_) {
    return null;
  }
}

/* --------------------------------------------------------------- 会话类 */

/**
 * 一个自定义编辑器实例 = 一个文档 + 一个 webview。
 * 同步策略：
 *   · webview → 文档：webview 报全文，主进程算出最小替换后 applyEdit（保住光标与撤销粒度）
 *   · 文档 → webview：文档被外部改动时（撤销、另开编辑器改、Git 冲突）把全文推回 webview
 *   · 自己刚写进去的内容靠 appliedQueue 认领，避免「推回去 → 又被推出来」的回环
 */
class EditorSession {
  constructor(extensionUri, document, panel) {
    this.extensionUri = extensionUri;
    this.document = document;
    this.panel = panel;
    this.appliedQueue = [];
    /* 串行写入队列（实现在 lib/sync-protocol.js）：同时只有一个在飞，等待期只留最新一份 */
    this.queue = createSerialQueue({
      apply: (text) => this.applyTextNow(text),
    });
    this.disposables = [];
    this.selection = null;
    this.stats = computeStats(document.getText());
    this.lastWords = null;
    this.spaceRatio = null;
    /*
     * 会话 epoch：主进程生成一个随机值，随 init 下发给当前 webview。
     * webview 重载后旧脚本可能在卸载前把 edit 延迟到新 ready 之后才送达；
     * 只认当前 epoch 的 edit，旧 epoch 的直接丢弃，避免把旧文本盖到新会话上。
     */
    this.epoch = nonce();
    this.ready = false;
    /* 当前 webview 是否已经收到 init（用于对账与状态判断） */
    this.lastSentText = null;

    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    panel.onDidChangeViewState(
      (e) => {
        if (e.webviewPanel.active) {
          Manager.active = this;
        } else {
          /*
           * 编辑器失去焦点 —— 把还没落盘的字先写进文档，
           * 否则切走再切回来可能看到旧内容。
           */
          void this.flushPending();
        }
      },
      null,
      this.disposables
    );

    /*
     * 保存前把待写入的内容刷出去 ——
     * 否则「输入完立刻保存」会漏掉最后几个字。
     */
    const willSave = vscode.workspace.onWillSaveTextDocument(
      (e) => {
        if (e.document !== this.document) return;
        return this.flushPending();
      },
      null,
      this.disposables
    );
    this.disposables.push(willSave);

    const sub = vscode.workspace.onDidChangeTextDocument(
      (e) => {
        if (e.document !== this.document) return;
        /*
         * 文档的「未保存」状态变化时，VS Code 也会触发一次这个事件，
         * 但 contentChanges 是空的（保存时、保存后敲第一个字时各有一次）。
         *
         * 要是把它当成外部改动，就会把旧文本推回 webview ——
         * 用户刚敲的字会被旧文本覆盖，光标还会跳到文首。
         * 所以空事件直接忽略。
         */
        if (!e.contentChanges || isEmptyContentChange(e)) return;
        this.onDocumentChanged();
      },
      null,
      this.disposables
    );
    this.disposables.push(sub);

    const closeSub = vscode.workspace.onDidCloseTextDocument((d) => {
      if (d === this.document) this.dispose();
    });
    this.disposables.push(closeSub);
  }

  dispose() {
    if (this.statsTimer) {
      clearTimeout(this.statsTimer);
      this.statsTimer = null;
    }
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch (_) {
        /* 忽略 */
      }
    }
    this.disposables = [];
    Manager.sessions.delete(this);
    if (Manager.active === this) {
      Manager.active = null;
      Manager.refreshStatus();
    }
  }

  post(message) {
    this.panel.webview.postMessage(message);
  }

  postSettings() {
    this.post({
      type: 'settings',
      settings: this.webviewSettings(),
      themeKind: currentThemeKind(),
      baseUri: this.baseUri(),
    });
  }

  /**
   * 下发给 webview 的设置。
   *
   * 多带一个 `isMarkdown`：**只有 Markdown 文件才做 markdown 渲染**
   * （.txt 原样显示）。判断依据是文档的语言（document.languageId），
   * 所以想在 .txt 里写 markdown，用 VS Code 自带的 files.associations 指定就行。
   */
  webviewSettings() {
    const s = readSettings();
    s.isMarkdown = this.isMarkdown();
    return s;
  }

  /** 这个文档是不是 Markdown（按 VS Code 的语言判断） */
  isMarkdown() {
    const id = this.document && this.document.languageId;
    return id === 'markdown';
  }

  postDocText(text) {
    this.post({
      type: 'docText',
      /* 必须是 LF 规范化文本：Monaco 的 getValue() 返回 LF；主进程 getText() 带 CRLF */
      text: normalizeEol(text),
      eol: this.document.eol,
      epoch: this.epoch,
      selection: this.selection,
      baseUri: this.baseUri(),
    });
  }

  /**
   * 文档所在目录的 webview URI（webview 用 `new URL(rel, baseUri)` 解析相对图片路径）。
   * 拿不到目录时给空字符串，webview 侧会退化成不解析相对路径。
   */
  baseUri() {
    const dir = documentDirectory(this.document.uri);
    if (!dir) return '';
    try {
      return this.panel.webview.asWebviewUri(dir).toString();
    } catch (_) {
      return '';
    }
  }

  async onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        /*
         * 每次 ready 都下发当前文档真实文本（LF）。同一个 EditorSession 下
         * webview 重载时沿用同一个 epoch，旧脚本在重载前的迟到 edit 属于同一
         * 次编辑历史，仍可安全写入；新会话由 webview 侧缓冲 + initAck 对账。
         */
        this.ready = true;
        this.lastSentText = normalizeEol(this.document.getText());
        this.post({
          type: 'init',
          text: this.lastSentText,
          eol: this.document.eol,
          epoch: this.epoch,
          settings: this.webviewSettings(),
          themeKind: currentThemeKind(),
          baseUri: this.baseUri(),
        });
        break;
      case 'initAck':
        /*
         * webview 初始化完成（含它在 init 前缓冲的本地编辑）。只认当前 epoch。
         * 若缓冲里有编辑，那就把它当作一份最新全文写进文档；否则做一次对账：
         * 万一 init 之后文档又被外部改过，重新推一份全文给 webview。
         */
        if (msg.epoch !== this.epoch) break;
        if (typeof msg.text === 'string') {
          await this.applyText(msg.text);
        } else {
          const now = normalizeEol(this.document.getText());
          if (now !== this.lastSentText) this.postDocText(now);
        }
        break;
      case 'edit':
        /* 只接受带当前会话 epoch 的 edit；旧会话的迟到消息丢弃 */
        if (msg.epoch !== this.epoch) break;
        await this.applyText(String(msg.text == null ? '' : msg.text));
        break;
      case 'openSettings':
        /* 左上角设置按钮：跳到 VS Code 的设置页并过滤到墨阁 */
        await vscode.commands.executeCommand('workbench.action.openSettings', 'moge');
        break;
      case 'selection':
        /* webview 只报选区；字数一律由扩展侧算 */
        if (msg.selection !== undefined) this.selection = msg.selection || null;
        Manager.refreshStatus();
        break;
      case 'space':
        this.spaceRatio = typeof msg.ratio === 'number' ? msg.ratio : null;
        Manager.refreshStatus();
        break;
      case 'zoom': {
        /* Ctrl + 滚轮缩放：可选同步到 VS Code 的 editor.fontSize（「跟随 VS Code」） */
        this.zoomFactor = typeof msg.factor === 'number' ? msg.factor : 1;
        this.zoomFontSize = Number(msg.fontSize) || 0;
        if (readSettings().zoomSyncToVSCode && this.zoomFontSize) {
          await vscode.workspace
            .getConfiguration('editor')
            .update('fontSize', this.zoomFontSize, vscode.ConfigurationTarget.Global);
        }
        Manager.refreshStatus();
        break;
      }
      case 'openLink': {
        /* webview 里 Ctrl + 点击 markdown 链接 → 用系统浏览器打开 */
        const url = String(msg.url || '');
        if (/^(https?:|mailto:)/i.test(url)) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
        break;
      }
      case 'setSetting': {
        /* 面板里改了设置 → 写回 VS Code 用户设置（配置变化会推回 webview） */
        const key = SETTING_KEY_MAP[msg.key] || msg.key;
        if (!key) break;
        let value = msg.value;
        if (key === 'indentChars' || key === 'fontSize' || key === 'dailyGoal') {
          value = Math.max(0, Number(value) || 0);
        }
        /*
         * 手动选了缩进宽度，就不再「跟随 VS Code」了 ——
         * 否则面板写进去的值会被 VS Code 的 editor.tabSize 盖掉，
         * 看起来就是「点了没反应」。
         */
        if (key === 'tabSize' || key === 'insertSpaces') {
          await updateSetting('followVSCodeIndent', false);
        }
        await updateSetting(key, value);
        break;
      }
      default:
        break;
    }
  }

  /**
   * webview 改动了内容 → 写回文档。
   *
   * **串行执行**：一次 applyEdit 往返期间来的新改动，只保留**最新的一份**。
   * 以前是每次改动都立刻算差异写回去 —— 第二次改动会基于**旧文档**算，
   * VS Code 发现版本不符会拒绝它，失败分支又把旧文本推回 webview，
   * 用户刚敲的字就没了（本地不容易碰到，Remote SSH 下往返时间可能超过击键间隔）。
   *
   * 队列实现在 lib/sync-protocol.js（那边有单测）。
   */
  applyText(newText) {
    return this.queue.submit(String(newText == null ? '' : newText));
  }

  /** 等所有待写入的内容都进文档（保存前 / 编辑器失去焦点时用） */
  flushPending() {
    return this.queue.flush();
  }

  /** 真正写一次文档 */
  async applyTextNow(newText) {
    const raw = this.document.getText();
    const curLf = normalizeEol(raw);
    const incomingLf = normalizeEol(newText);
    /*
     * 两边先统一到 LF 再比较/算 diff：webview 的 Monaco 给的是 LF 规范化文本，
     * 而 document.getText() 返回文档真实 EOL（CRLF 文件带 \r\n）。直接比较会在
     * 第一个 \r 处断掉、把一次按键变成整篇替换，还可能把 \r\n 改成 \n。
     */
    if (curLf === incomingLf) return;
    const edit = computeMinimalEditForDocument(raw, incomingLf, this.document.eol);
    if (!edit) return;
    const range = new vscode.Range(
      this.document.positionAt(edit.startOffset),
      this.document.positionAt(edit.endOffset)
    );
    const wsEdit = new vscode.WorkspaceEdit();
    wsEdit.replace(this.document.uri, range, edit.text);
    // 先认领这次写入：文档变更事件回来时靠它判断「这是我自己写的」
    /* 认领时存 LF 规范化文本（文档事件里 getText() 会带真实 EOL） */
    this.appliedQueue.push(incomingLf);
    let ok = false;
    try {
      ok = await vscode.workspace.applyEdit(wsEdit);
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      const i = this.appliedQueue.indexOf(incomingLf);
      if (i >= 0) this.appliedQueue.splice(i, 1);
      this.postDocText(this.document.getText());
    } else {
      /*
       * 文档事件可能在 applyEdit 返回前就已触发，onDocumentChanged 已更新
       * lastSentText；这里再按最终文本对一次账，保证 webview 看到的是最新文。
       */
      const finalLf = normalizeEol(this.document.getText());
      if (this.lastSentText !== null && finalLf !== this.lastSentText) {
        this.postDocText(finalLf);
      }
      this.lastSentText = finalLf;
    }
    this.scheduleStats();
  }

  /** 统计整份文档开销不小，合并到 400ms 一次（字数只有这一处算） */
  scheduleStats() {
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      this.stats = computeStats(this.document.getText());
      /*
       * 记一次「今日新增」：按净增算（当天首次打开时的字数做基准），
       * 所以撤销、重复开标签都不会虚增。
       */
      addDailyWords(Manager.context, this.document.uri, this.stats.words);
      /* 把算好的字数发回 webview —— 面板显示用它（两边只有一份口径） */
      this.post({ type: 'stats', stats: this.stats });
      Manager.refreshStatus();
    }, 400);
  }

  /** 文档被改动 → 判断是自己写的还是外部改的 */
  onDocumentChanged() {
    const cur = this.document.getText();
    /* 认领队列和推回 webview 都使用 LF 规范化文本；文档 getText() 带真实 EOL */
    const curLf = normalizeEol(cur);
    const idx = this.appliedQueue.indexOf(curLf);
    if (idx >= 0) {
      this.appliedQueue.splice(0, idx + 1);
      /*
       * 自己写入触发的文档事件：不要立刻推回 webview —— 文档事件可能先于
       * applyEdit 的 Promise 返回，此时 webview 已经持有这份文本；推回会
       * 把「自己写的」误判成外部改动（并打断 commit 节奏）。
       */
      this.lastSentText = curLf;
      this.scheduleStats();
      return;
    }
    // 外部改动（撤销 / 另一个编辑器 / Git 操作）：把全文推回 webview
    this.appliedQueue.length = 0;
    this.postDocText(curLf);
    this.lastSentText = curLf;
    this.scheduleStats();
  }
}

/* --------------------------------------------------------------- 管理器 */

class Manager {
  /*
   * 这些静态属性是在 init() 里动态挂上去的，但先显式声明一遍 ——
   * 否则类型检查会说「Property 'active' does not exist on type 'typeof Manager'」。
   */
  static active = null;
  static sessions = new Set();
  static context = null;
  static extensionUri = null;
  static status = null;

  static init(extensionUri, context) {
    Manager.extensionUri = extensionUri;
    Manager.context = context;
    Manager.sessions = new Set();
    Manager.active = null;

    Manager.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    Manager.status.command = 'moge.showStats';
    Manager.status.tooltip = '墨阁 · 字数统计';
    Manager.refreshStatus();
  }

  static refreshStatus() {
    if (!Manager.status) return;
    const s = activeMogeSession();
    if (!s) {
      Manager.status.hide();
      return;
    }
    const stats = s.stats || computeStats(s.document.getText());
    const sel = s.selection;
    /* 目标进度用**当天总数**（一章一个文件时，换一章进度不会归零） */
    const today = readDailyGain(Manager.context);
    /* 单个文件的数字放在悬浮提示里 */
    const fileToday = readDailyWords(Manager.context, s.document.uri);
    const space = s.spaceRatio;
    const indent = readSettings();
    const goal = Number(indent.dailyGoal) || 0;

    /*
     * 状态栏正文：字数 + 字符数（有选区补「选 N」，有目标补「今日 x/y」）
     * 例：✎ 1,234 字 · 2,345 字符 · 今日 320/1,000
     */
    let text = `$(pencil) ${formatNumber(stats.words)} 字 · ${formatNumber(stats.chars)} 字符`;
    if (sel && sel.words) text += ` · 选 ${formatNumber(sel.words)}`;
    if (goal) text += ` · 今日 ${formatNumber(today)}/${formatNumber(goal)}`;
    Manager.status.text = text;

    const rows = [
      `**${s.document.fileName || ''}**`,
      '',
      `- 字数（净字）：${formatNumber(stats.words)}`,
      `- 字符数：${formatNumber(stats.chars)}`,
      `- 段落数：${formatNumber(stats.paragraphs)}`,
      `- 行数：${formatNumber(stats.lines)}`,
    ];
    if (sel && sel.words) {
      rows.push(`- 选中：${formatNumber(sel.words)} 字 / ${formatNumber(sel.chars)} 字符`);
    }
    if (today) rows.push(`- 今日新增：+${formatNumber(today)} 字`);
    if (goal) {
      rows.push(`- 每日目标：${formatNumber(goal)} 字（${Math.min(100, Math.round((today / goal) * 100))}%）`);
    }
    if (space) rows.push(`- 空格宽度：${space} 个汉字`);
    if (s.zoomFactor && s.zoomFactor !== 1) {
      rows.push(`- 缩放：×${s.zoomFactor.toFixed(1)}（Ctrl + 滚轮）`);
    }
    rows.push(`- 缩进：${indent.tabSize} ${indent.insertSpaces ? '空格' : '制表符'}`);
    if (indent.followVSCodeIndent) rows.push('- 缩进设置：跟随 VS Code');
    if (indent.indentChars) {
      rows.push(`- 段首缩进：${indent.indentChars} 个汉字（Tab 在段首时插入）`);
    }
    rows.push('', '_口径：汉字逐字计 1，英文 / 数字按词计 1，标点与空白不计。_');

    Manager.status.tooltip = new vscode.MarkdownString(rows.join('\n'));
    Manager.status.show();
  }

  static dispose() {
    if (Manager.status) {
      Manager.status.dispose();
      Manager.status = null;
    }
  }
}

function currentThemeKind() {
  const kind = vscode.window.activeColorTheme && vscode.window.activeColorTheme.kind;
  // vscode.ColorThemeKind: Light = 1, Dark = 2, HighContrast = 3, HighContrastLight = 4
  return kind === 1 ? 'light' : kind === 2 ? 'dark' : 'hc';
}

/**
 * 当前活动标签是不是「墨阁编辑器」，以及是哪一个会话。
 *
 * 不能只看 Manager.active —— 那个只是「最近一次激活过的会话」，
 * 切到别的编辑器后它还在，点状态栏就会对着旧文件发通知（看着像没反应）。
 * 这里以活动标签为准：TabInputCustom 带 viewType，能判断是不是我们的编辑器。
 */
function activeMogeSession() {
  const groups = vscode.window.tabGroups;
  const tab = groups && groups.activeTabGroup && groups.activeTabGroup.activeTab;
  const input = tab && /** @type {vscode.TabInputCustom | undefined} */ (tab.input);
  if (!input || input.viewType !== VIEW_TYPE) return null;
  const uri = input.uri ? input.uri.toString() : '';
  for (const s of Manager.sessions) {
    if (s.document.uri.toString() === uri) return s;
  }
  return Manager.active;
}

/**
 * 找出所有「用指定编辑器类型打开某个文件」的标签。
 *
 * TabInputCustom 带 viewType，所以能判断某个标签是不是我们的编辑器
 * （TabInputText 没有 viewType，天然就区分开了）。
 *
 * @returns {Array<{group: object, tab: object}>}
 */
function findTabsByUri(uri, viewType) {
  const groups = vscode.window.tabGroups;
  if (!groups || !Array.isArray(groups.all)) return [];
  const target = uri ? uri.toString() : '';
  const out = [];
  for (const group of groups.all) {
    const tabs = (group && group.tabs) || [];
    for (const tab of tabs) {
      const input = tab && /** @type {vscode.TabInputCustom | undefined} */ (tab.input);
      if (!input || input.viewType !== viewType) continue;
      const u = input.uri ? input.uri.toString() : '';
      if (u && u === target) out.push({ group, tab });
    }
  }
  return out;
}

/* --------------------------------------------------------------- Provider */

class MogeEditorProvider {
  constructor(extensionUri) {
    this.extensionUri = extensionUri;
  }

  async resolveCustomTextEditor(document, webviewPanel, _token) {
    /*
     * 本地资源根：
     *   · media/       —— 编辑器资源（含 KaTeX：media/vendor/katex/）
     *   · 扩展根目录    —— lib/（扫描器和 Node 侧共用一份）
     *   · 文档所在目录  —— markdown 里相对路径的图片（![](img/a.png））要靠它加载，
     *                    不在白名单里 webview 会拒绝读本地文件
     *   · 工作区目录    —— 常见的 `../assets/a.png` 写法要靠它；
     *                    文件不在任何工作区里时就没有这一项
     */
    const roots = [
      vscode.Uri.joinPath(this.extensionUri, 'media'),
      this.extensionUri,
    ];
    /* KaTeX（media/vendor/katex/）：本来就被上面的 media/ 与扩展根目录覆盖，
       这里显式列出，以后调整白名单时不会误删公式字体。 */
    roots.push(vscode.Uri.joinPath(this.extensionUri, 'media', 'vendor', 'katex'));
    const docDir = documentDirectory(document.uri);
    if (docDir) {
      roots.push(docDir);
    }
    /* 文档所属的工作区（可能是多个） */
    const folder = vscode.workspace.getWorkspaceFolder
      ? vscode.workspace.getWorkspaceFolder(document.uri)
      : null;
    /* 统一成 Uri（WorkspaceFolder 上没有 fsPath，只有 .uri.fsPath） */
    const wsFolders = folder
      ? [folder.uri]
      : (vscode.workspace.workspaceFolders || []).map((f) => f.uri);
    for (const f of wsFolders) {
      if (!f) continue;
      const p = f.fsPath || String(f);
      if (p && !roots.some((r) => r.fsPath === p)) roots.push(f);
    }
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: roots,
    };
    webviewPanel.webview.html = editorHtml(webviewPanel.webview, this.extensionUri);

    const session = new EditorSession(this.extensionUri, document, webviewPanel);
    Manager.sessions.add(session);
    Manager.active = session;
    Manager.refreshStatus();

    webviewPanel.onDidDispose(() => session.dispose());
  }
}

/* ----------------------------------------------------------------- 命令 */

function registerCommands() {
  const cmd = (id, fn) => vscode.commands.registerCommand(id, fn);

  cmd('moge.toggleJustify', async () => {
    const cur = readSettings().justify;
    await updateSetting('justify', !cur);
    vscode.window.setStatusBarMessage(`墨阁：满行两端对齐 ${!cur ? '开' : '关'}`, 2000);
  });

  cmd('moge.toggleTypewriter', async () => {
    const cur = readSettings().typewriter;
    await updateSetting('typewriter', !cur);
    vscode.window.setStatusBarMessage(`墨阁：打字机模式 ${!cur ? '开' : '关'}`, 2000);
  });

  cmd('moge.cycleTheme', async () => {
    const order = ['vscode', 'dark', 'light'];
    const cur = readSettings().themeMode;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    await updateSetting('theme.mode', next);
    const label = { vscode: '跟随 VS Code', dark: '暗黑', light: '亮色' };
    vscode.window.setStatusBarMessage(`墨阁：主题模式 ${label[next]}`, 2000);
  });

  cmd('moge.cyclePalette', async () => {
    const order = ['vscode', 'moge', 'paper', 'ink', 'mono'];
    const cur = readSettings().themePalette;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    await updateSetting('theme.palette', next);
    const label = { vscode: '跟随 VS Code', moge: '墨阁', paper: '羊皮纸', ink: '水墨', mono: '黑白' };
    vscode.window.setStatusBarMessage(`墨阁：配色 ${label[next]}`, 2000);
  });

  cmd('moge.increaseFontSize', async () => {
    const size = readSettings().fontSize;
    await updateSetting('fontSize', Math.min(32, size + 1));
  });

  cmd('moge.decreaseFontSize', async () => {
    const size = readSettings().fontSize;
    await updateSetting('fontSize', Math.max(12, size - 1));
  });

  cmd('moge.stripLeadingSpaces', async () => {
    const session = Manager.active;
    if (!session) {
      vscode.window.showInformationMessage('墨阁：当前没有用墨阁编辑器打开的文件。');
      return;
    }
    const doc = session.document;
    const text = doc.getText();
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    /*
     * 只清**普通段落**的行首空白。
     *
     * 列表项和围栏代码块的缩进是有结构意义的，清掉就毁了；
     * 缩进代码块（空行之后缩进 4 格）更是 GitHub 上会整段变成代码的那种。
     * 扫描器 lib/markdown.js 能分出这些（scanLines().lines[].plain）。
     */
    const lines = Markdown.scanLines(text);
    const out = lines.lines.map((l) => {
      if (!l.plain || !l.indent) return l.content;
      return l.content.slice(l.indent);
    });
    /* scanLines 给的是「去掉行尾换行的内容」，要按原文的行数拼回去 */
    const stripped = out.join(eol);
    if (stripped === text) {
      vscode.window.setStatusBarMessage('墨阁：没有需要清除的段首空格', 2500);
      return;
    }
    const wsEdit = new vscode.WorkspaceEdit();
    wsEdit.replace(
      doc.uri,
      new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)),
      stripped
    );
    const ok = await vscode.workspace.applyEdit(wsEdit);
    vscode.window.setStatusBarMessage(
      ok ? '墨阁：已清除段首空格（列表与代码块的缩进保留）' : '墨阁：清除段首空格失败',
      2500
    );
  });

  cmd('moge.openWithMoge', async () => {
    /*
     * 用墨阁编辑器打开当前文件（编辑器标题栏右上角那颗按钮）。
     *
     * 注意：VS Code 的 `vscode.openWith` **只会新开一个标签**，不会替换当前那个 ——
     * 于是点一下图标，同一个文件就有了两个编辑器。
     * 这里改成「就地替换」：记住当前这个原生编辑器的标签，
     * 用墨阁打开之后把旧的关掉（`tabGroups.close(oldTab, true)`），焦点留在墨阁上。
     */
    const groups = vscode.window.tabGroups;
    const group = groups.activeTabGroup;
    const activeTab = group ? group.activeTab : null;
    const activeInput = activeTab
      ? /** @type {vscode.TabInputCustom | undefined} */ (activeTab.input)
      : null;

    /* 已经在墨阁编辑器里了 —— 没什么可切的 */
    if (activeInput && activeInput.viewType === VIEW_TYPE) {
      vscode.window.setStatusBarMessage('墨阁：当前已经是墨阁编辑器了。', 2000);
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('墨阁：当前没有打开的文本文件。');
      return;
    }
    const uri = editor.document.uri;

    /*
     * 已经开着墨阁编辑器的话，就在它那一组里 openWith ——
     * VS Code 会复用（reveal）那个已开的编辑器，而不是再开一个。
     * （要是它还是新开了一个，下面会把多余的关掉，保证只剩一个。）
     */
    const found = findTabsByUri(uri, VIEW_TYPE);
    if (found.length) {
      await vscode.commands.executeCommand(
        'vscode.openWith',
        uri,
        VIEW_TYPE,
        found[0].group.viewColumn
      );
    } else {
      await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    }

    /* 把原来那个原生编辑器的标签关掉 —— 这才是「就地替换」的关键 */
    if (activeTab) {
      await groups.close(activeTab, true);
    }

    /* 保证这个文件在墨阁里只剩一个标签（openWith 万一又开了一个） */
    const left = findTabsByUri(uri, VIEW_TYPE);
    for (let i = 1; i < left.length; i++) {
      await groups.close(left[i].tab, true);
    }
  });

  cmd('moge.toggleMarkdown', async () => {
    const cur = readSettings().markdown !== false;
    await updateSetting('markdown', !cur);
    vscode.window.setStatusBarMessage(
      `墨阁：Markdown ${!cur ? '渲染模式' : '源码模式'}`,
      2000
    );
  });

  cmd('moge.showStats', async () => {
    const session = activeMogeSession();
    if (!session) {
      vscode.window.showInformationMessage(
        '墨阁：当前活动的不是墨阁编辑器（用墨阁编辑器打开 .txt / .md 再点这里）。'
      );
      return;
    }
    /* 点状态栏 → 发一条通知（不弹页面） */
    const stats = session.stats || computeStats(session.document.getText());
    const goal = Number(readSettings().dailyGoal) || 0;
    const today = readDailyWords(Manager.context, session.document.uri);
    const name = session.document.fileName || '';
    const summary = [
      `字数 ${formatNumber(stats.words)}`,
      `字符 ${formatNumber(stats.chars)}`,
      `段落 ${formatNumber(stats.paragraphs)}`,
      `行 ${formatNumber(stats.lines)}`,
    ].join(' · ');
    const extra = [];
    if (session.selection && session.selection.words) {
      extra.push(`选中 ${formatNumber(session.selection.words)} 字`);
    }
    if (today) extra.push(`今日 +${formatNumber(today)} 字`);
    if (goal) {
      extra.push(
        `目标 ${formatNumber(goal)} 字（${Math.min(100, Math.round((today / goal) * 100))}%）`
      );
    }
    const copyText = [
      `${name}`,
      `字数 ${formatNumber(stats.words)}`,
      `字符 ${formatNumber(stats.chars)}`,
      `段落 ${formatNumber(stats.paragraphs)}`,
      `行数 ${formatNumber(stats.lines)}`,
      ...extra,
    ].join('\n');

    const choice = await vscode.window.showInformationMessage(
      `${name ? name + ' · ' : ''}${summary}${extra.length ? ' · ' + extra.join(' · ') : ''}`,
      '复制统计',
      '查看每日目标'
    );
    if (choice === '复制统计') {
      await vscode.env.clipboard.writeText(copyText);
      vscode.window.setStatusBarMessage('墨阁：统计已复制到剪贴板', 2000);
    } else if (choice === '查看每日目标') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'moge.dailyGoal');
    }
  });

  cmd('moge.setDefaultEditor', async () => {
    const cfg = vscode.workspace.getConfiguration('workbench');
    const current = cfg.get('editorAssociations') || {};
    const next = Object.assign({}, current, { '*.md': VIEW_TYPE, '*.txt': VIEW_TYPE });
    await cfg.update('editorAssociations', next, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(
      '墨阁：已把 .md / .txt 的默认编辑器设为「墨阁编辑器」。重新打开已打开的文件即可生效。'
    );
  });
}

/* --------------------------------------------------------------- activate */

function activate(context) {
  Manager.init(context.extensionUri, context);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new MogeEditorProvider(context.extensionUri), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      /*
       * 「跟随 VS Code 缩进」开着时，缩进用的是 VS Code 自己的 editor.* ——
       * 所以改了 editor.tabSize 也要刷新 webview（以前只认 moge.*，
       * 改了 VS Code 的缩进设置这边纹丝不动）。
       */
      if (!e.affectsConfiguration(SECTION) && !e.affectsConfiguration('editor')) return;
      for (const s of Manager.sessions) s.postSettings();
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveColorTheme(() => {
      for (const s of Manager.sessions) s.postSettings();
    })
  );

  context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(() => Manager.refreshStatus()));

  /* 活动标签变了 → 状态栏跟着换（只有墨阁编辑器打开时才显示） */
  if (vscode.window.tabGroups && vscode.window.tabGroups.onDidChangeTabs) {
    context.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(() => Manager.refreshStatus())
    );
  }

  registerCommands();

  context.subscriptions.push({ dispose: () => Manager.dispose() });
}

function deactivate() {
  Manager.dispose();
}

module.exports = {
  activate,
  deactivate,
  // 导出内部函数，便于离线自检
  _internal: { computeMinimalEdit, computeStats, readSettings, editorHtml },
};
