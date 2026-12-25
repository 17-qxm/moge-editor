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
  const vsDetect = vs.get('detectIndentation');
  const indent = follow
    ? {
        tabSize: vsTabSize === 2 || vsTabSize === 4 || vsTabSize === 8 ? vsTabSize : 4,
        insertSpaces: vsInsertSpaces === false ? false : true,
        detectIndentation: vsDetect === true,
      }
    : {
        tabSize: Number(get('tabSize', 4)) || 4,
        insertSpaces: get('insertSpaces', true) !== false,
        detectIndentation: !!get('detectIndentation', false),
      };
  return {
    justify: !!get('justify', true),
    fontFamily: get('fontFamily', 'serif'),
    fontSize: Number(get('fontSize', 16)),
    lineHeight: Number(get('lineHeight', 1.85)),
    mouseWheelZoom: get('mouseWheelZoom', true) !== false,
    zoomSyncToVSCode: !!get('zoomSyncToVSCode', false),
    indentChars: Number(get('indentChars', 2)),
    dailyGoal: Number(get('dailyGoal', 0)),
    spaceWidth: get('spaceWidth', 'half'),
    markdown: get('markdown', true) !== false,
    typewriter: !!get('typewriter', false),
    tabSize: indent.tabSize,
    insertSpaces: indent.insertSpaces,
    detectIndentation: indent.detectIndentation,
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
    language: get('language', 'plaintext'),
    wordWrap: !!get('wordWrap', true),
    wordBreak: get('wordBreak', 'normal'),
    showWhitespace: get('showWhitespace', 'selection'),
    guides: !!get('guides', false),
    columnSelection: !!get('columnSelection', false),
    bracketPairColorization: !!get('bracketPairColorization', false),
    trimAutoWhitespace: !!get('trimAutoWhitespace', true),
    insertFinalNewline: !!get('insertFinalNewline', false),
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
 */
function computeMinimalEdit(oldText, newText) {
  if (oldText === newText) return null;
  const max = Math.min(oldText.length, newText.length);
  let start = 0;
  while (start < max && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
  let endOld = oldText.length;
  let endNew = newText.length;
  while (endOld > start && endNew > start && oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)) {
    endOld--;
    endNew--;
  }
  return { startOffset: start, endOffset: endOld, text: newText.slice(start, endNew) };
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
 * 今日新增字数：按「文件 × 日期」记在扩展的全局状态里。
 * 只累计净增加（删字不倒扣）—— 和网页版「今日新增」的口径一致。
 */
function addDailyWords(context, uri, delta) {
  if (!delta || delta <= 0 || !context) return 0;
  const key = `moge-daily:${todayKey()}:${uri.toString()}`;
  const store = context.globalState;
  const current = Number(store.get(key) || 0) + delta;
  void store.update(key, current);
  return current;
}

function readDailyWords(context, uri) {
  if (!context || !uri) return 0;
  const key = `moge-daily:${todayKey()}:${uri.toString()}`;
  return Number(context.globalState.get(key) || 0);
}
/** 文本统计（口径与网页版一致：汉字逐字 + 英文/数字按词） */
function computeStats(text) {
  const t = String(text || '');
  const lines = t ? t.split(/\r\n|\r|\n/) : [];
  return {
    words: CountWords.countNetWords(t),
    chars: t.length,
    charsNoSpace: t.replace(/\s/g, '').length,
    lines: lines.length,
    paragraphs: lines.filter((l) => l.trim()).length,
  };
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
  /* 扫描器放在 lib/ 下（和 Node 侧共用一份），webview 直接引它 */
  const mdScanUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'lib', 'markdown.js'));
  const mdViewUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'markdown-view.js'));
  const n = nonce();
  const csp = [
    "default-src 'none'",
    /* 放行远程图片：markdown 文档里的图片 URL 由文档内容决定 */
    `img-src ${webview.cspSource} data: https: http:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource} data:`,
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
<script nonce="${n}" src="${countUri}"></script>
<script nonce="${n}" src="${mdScanUri}"></script>
<script nonce="${n}" src="${mdViewUri}"></script>
<script nonce="${n}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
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
    this.disposables = [];
    this.selection = null;
    this.stats = computeStats(document.getText());
    this.lastWords = null;
    this.spaceRatio = null;

    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    panel.onDidChangeViewState(
      (e) => {
        if (e.webviewPanel.active) Manager.active = this;
      },
      null,
      this.disposables
    );

    const sub = vscode.workspace.onDidChangeTextDocument(
      (e) => {
        if (e.document === this.document) this.onDocumentChanged();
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
      settings: readSettings(),
      themeKind: currentThemeKind(),
      baseUri: this.baseUri(),
    });
  }

  postDocText(text) {
    this.post({
      type: 'docText',
      text,
      eol: this.document.eol,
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
        this.post({
          type: 'init',
          text: this.document.getText(),
          eol: this.document.eol,
          settings: readSettings(),
          themeKind: currentThemeKind(),
          baseUri: this.baseUri(),
        });
        break;
      case 'edit':
        await this.applyText(String(msg.text == null ? '' : msg.text));
        break;
      case 'openSettings':
        /* 左上角设置按钮：跳到 VS Code 的设置页并过滤到墨阁 */
        await vscode.commands.executeCommand('workbench.action.openSettings', 'moge');
        break;
      case 'stats':
        this.stats = msg.stats || this.stats;
        if (msg.selection !== undefined) this.selection = msg.selection || null;
        /* 今日新增：只累计净增加 */
        const words = msg.stats && Number(msg.stats.words);
        if (typeof words === 'number' && !Number.isNaN(words)) {
          if (this.lastWords === null) this.lastWords = words;
          else if (words > this.lastWords) {
            addDailyWords(Manager.context, this.document.uri, words - this.lastWords);
          }
          this.lastWords = words;
        }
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
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'moge');
        break;
      case 'setSetting': {
        /* 面板里改了设置 → 写回 VS Code 用户设置（配置变化会推回 webview） */
        const key = SETTING_KEY_MAP[msg.key] || msg.key;
        if (!key) break;
        let value = msg.value;
        if (key === 'indentChars' || key === 'fontSize' || key === 'dailyGoal') {
          value = Math.max(0, Number(value) || 0);
        }
        await updateSetting(key, value);
        break;
      }
      default:
        break;
    }
  }

  /** webview 改动了内容 → 写回文档 */
  async applyText(newText) {
    const cur = this.document.getText();
    if (cur === newText) return;
    const edit = computeMinimalEdit(cur, newText);
    if (!edit) return;
    const range = new vscode.Range(
      this.document.positionAt(edit.startOffset),
      this.document.positionAt(edit.endOffset)
    );
    const wsEdit = new vscode.WorkspaceEdit();
    wsEdit.replace(this.document.uri, range, edit.text);
    // 先认领这次写入：文档变更事件回来时靠它判断「这是我自己写的」
    this.appliedQueue.push(newText);
    let ok = false;
    try {
      ok = await vscode.workspace.applyEdit(wsEdit);
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      const i = this.appliedQueue.indexOf(newText);
      if (i >= 0) this.appliedQueue.splice(i, 1);
      this.postDocText(this.document.getText());
    }
    this.scheduleStats();
  }

  /** 统计整份文档开销不小，合并到 400ms 一次（webview 也会自己报一份） */
  scheduleStats() {
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      this.stats = computeStats(this.document.getText());
      Manager.refreshStatus();
    }, 400);
  }

  /** 文档被改动 → 判断是自己写的还是外部改的 */
  onDocumentChanged() {
    const cur = this.document.getText();
    const idx = this.appliedQueue.indexOf(cur);
    if (idx >= 0) {
      this.appliedQueue.splice(0, idx + 1);
    } else {
      // 外部改动（撤销 / 另一个编辑器 / Git 操作）：把全文推回 webview
      this.appliedQueue.length = 0;
      this.postDocText(cur);
    }
    this.scheduleStats();
  }
}

/* --------------------------------------------------------------- 管理器 */

class Manager {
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
    const today = readDailyWords(Manager.context, s.document.uri);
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
  const input = tab && tab.input;
  if (!input || input.viewType !== VIEW_TYPE) return null;
  const uri = input.uri ? input.uri.toString() : '';
  for (const s of Manager.sessions) {
    if (s.document.uri.toString() === uri) return s;
  }
  return Manager.active;
}

/**
 * 找一个已经用「指定编辑器类型」打开某个文件的标签。
 *
 * TabInputCustom 带 viewType，所以能判断某个标签是不是我们的编辑器
 * （TabInputText 没有 viewType，天然就区分开了）。
 *
 * @returns {{group: object, tab: object}|null}
 */
function findTabByUri(uri, viewType) {
  const groups = vscode.window.tabGroups;
  if (!groups || !Array.isArray(groups.all)) return null;
  const target = uri ? uri.toString() : '';
  for (const group of groups.all) {
    const tabs = (group && group.tabs) || [];
    for (const tab of tabs) {
      const input = tab && tab.input;
      if (!input || input.viewType !== viewType) continue;
      const u = input.uri ? input.uri.toString() : '';
      if (u && u === target) return { group, tab };
    }
  }
  return null;
}

/* --------------------------------------------------------------- Provider */

class MogeEditorProvider {
  constructor(extensionUri) {
    this.extensionUri = extensionUri;
  }

  async resolveCustomTextEditor(document, webviewPanel, _token) {
    /*
     * 本地资源根：
     *   · media/       —— 编辑器资源
     *   · 扩展根目录    —— lib/（扫描器和 Node 侧共用一份）
     *   · 文档所在目录  —— markdown 里相对路径的图片（![](img/a.png））要靠它加载，
     *                    不在白名单里 webview 会拒绝读本地文件
     */
    const roots = [
      vscode.Uri.joinPath(this.extensionUri, 'media'),
      this.extensionUri,
    ];
    const docDir = documentDirectory(document.uri);
    if (docDir) {
      roots.push(docDir);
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
    /* 去掉每行行首的空白（半角空格 / 制表符 / 全角空格） */
    const stripped = text
      .split(/\r\n|\r|\n/)
      .map((line) => line.replace(/^[ \t\u3000]+/, ''))
      .join(eol);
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
      ok ? '墨阁：已清除段首空格' : '墨阁：清除段首空格失败',
      2500
    );
  });

  cmd('moge.openWithMoge', async () => {
    /*
     * 用墨阁编辑器打开当前文件（编辑器标题栏右上角那颗按钮）。
     *
     * 注意：VS Code 的 `vscode.openWith` **只会新开一个标签**，不会替换当前那个 ——
     * 于是点一下图标，同一个文件就有了两个编辑器。
     * 这里改成「就地替换」：先记住当前这个原生编辑器的标签，
     * 用墨阁打开之后把旧的关掉，焦点留在墨阁上。
     */
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('墨阁：当前没有打开的文本文件。');
      return;
    }
    const uri = editor.document.uri;

    /* 已经有一个墨阁编辑器开着这个文件了 → 直接切过去，别再开一个 */
    const found = findTabByUri(uri, VIEW_TYPE);
    if (found) {
      const cur = vscode.window.tabGroups.activeTabGroup;
      const oldTab = cur ? cur.activeTab : null;
      await vscode.window.tabGroups.show(found.group, found.tab);
      if (oldTab && oldTab !== found.tab && cur && typeof cur.close === 'function') {
        await cur.close(oldTab, true); /* preserveFocus：别把焦点从墨阁抢走 */
      }
      return;
    }

    const group = vscode.window.tabGroups.activeTabGroup;
    const oldTab = group ? group.activeTab : null;
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    if (!oldTab || !group || typeof group.close !== 'function') return;
    const now = vscode.window.tabGroups.activeTabGroup || group;
    const newTab = now ? now.activeTab : null;
    if (newTab && newTab !== oldTab) {
      await now.close(oldTab, true); /* 把原来那个原生编辑器关掉 */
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
      if (!e.affectsConfiguration(SECTION)) return;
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
