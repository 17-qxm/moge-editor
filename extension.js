'use strict';

/**
 * 墨阁编辑器 —— VS Code 扩展主进程。
 *
 * 设计原则：**不自带编辑器内核**。
 * VS Code 自己的编辑器就是 Monaco，扩展只做三件事：
 *   1. 把 VS Code 原生设置调成「写作向」（写进语言级设置：[markdown] / [plaintext]）；
 *   2. 提供原生 API 能做的写作功能（打字机模式、字数统计、清除段首空格……）；
 *   3. 附带两套配色主题（墨阁白昼 / 墨阁黑夜）。
 *
 * 零依赖：除了自己的 lib/count-words.js（字数算法），不引入任何包。
 */

const vscode = require('vscode');
const CountWords = require('./lib/count-words.js');

const SECTION = 'moge';

/* 写作排版会作用到的语言 */
const WRITING_LANGUAGES = ['markdown', 'plaintext'];

const FONT_STACK =
  '"Songti SC","Source Han Serif SC","Noto Serif CJK SC","STSong",SimSun,Georgia,serif';
const FONT_STACK_SANS =
  '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';

/**
 * 写作排版：一组 VS Code 原生设置。
 * 全部是「编辑器本身」就有的选项 —— 所以在 VS Code 里也能随时手动改。
 */
function buildWritingProfile() {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  const fontFamily = cfg.get('fontFamily') === 'sans' ? FONT_STACK_SANS : FONT_STACK;
  const fontSize = Number(cfg.get('fontSize')) || 16;
  const lineHeight = Number(cfg.get('lineHeight')) || 1.85;
  return {
    /* 自动换行：续行不额外缩进，左右边界都齐平 */
    'editor.wordWrap': 'on',
    'editor.wrappingIndent': 'none',
    'editor.wrappingStrategy': 'advanced',
    /* 中文标点算作词的一部分（ASCII 分词集并上中文标点） */
    'editor.wordSeparators':
      '，。！？；：、（）【】《》〈〉“”‘’…—～,.;:!\'"()[]{}<>|\\/@#$%^&*-+=~`',
    /* 中文里手打「」比自动配对更准 */
    'editor.autoClosingQuotes': 'never',
    'editor.autoClosingBrackets': 'never',
    'editor.autoSurround': 'never',
    'editor.matchBrackets': 'never',
    'editor.bracketPairColorization.enabled': false,
    'editor.unicodeHighlight.ambiguousCharacters': false,
    'editor.unicodeHighlight.invisibleCharacters': true,
    'editor.wordBreak': 'normal',
    /* 极简外观 */
    'editor.minimap.enabled': false,
    'editor.glyphMargin': false,
    'editor.overviewRulerLanes': 0,
    'editor.hideCursorInOverviewRuler': true,
    'editor.occurrencesHighlight': 'off',
    'editor.selectionHighlight': false,
    'editor.renderLineHighlight': 'line',
    'editor.guides.indentation': false,
    'editor.stickyScroll.enabled': true,
    'editor.renderWhitespace': 'selection',
    'editor.renderFinalNewline': 'dimmed',
    'editor.scrollbar.size': 10,
    'editor.scrollBeyondLastLine': false,
    'editor.mouseWheelZoom': false,
    'editor.smoothScrolling': true,
    'editor.cursorBlinking': 'smooth',
    'editor.cursorSmoothCaretAnimation': 'on',
    'editor.padding.top': 20,
    'editor.padding.bottom': 40,
    /* 不打扰 */
    'editor.quickSuggestions.other': false,
    'editor.quickSuggestions.comments': false,
    'editor.quickSuggestions.strings': false,
    'editor.suggestOnTriggerCharacters': false,
    'editor.parameterHints.enabled': false,
    'editor.inlineSuggest.enabled': false,
    'editor.hover.enabled': false,
    'editor.inlayHints.enabled': 'off',
    'editor.codeLens': false,
    'editor.links': false,
    'editor.linkedEditing': false,
    'editor.formatOnPaste': false,
    'editor.formatOnType': false,
    /* 排版 */
    'editor.fontFamily': fontFamily,
    'editor.fontSize': fontSize,
    'editor.lineHeight': Math.round(fontSize * lineHeight),
    /* 缩进：走 VS Code 原生机制 */
    'editor.tabSize': Number(cfg.get('tabSize')) || 4,
    'editor.insertSpaces': cfg.get('insertSpaces') !== false,
    'editor.detectIndentation': cfg.get('detectIndentation') === true,
  };
}

/* -------------------------------------------------------------- 统计 */

/** 数字加千分位 */
function formatNumber(n) {
  return (Number(n) || 0).toLocaleString('zh-CN');
}

/** 今天的日期键 */
function todayKey() {
  const d = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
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

/* -------------------------------------------------------------- 管理器 */

class Manager {
  static init(context) {
    Manager.context = context;
    Manager.stats = computeStats('');
    Manager.selection = null;
    Manager.today = 0;
    Manager.lastWords = null;
    Manager.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    Manager.status.command = 'moge.showStats';
    Manager.refreshStatus();
  }

  static get config() {
    return vscode.workspace.getConfiguration(SECTION);
  }

  /** 今日新增字数：按「文件 × 日期」记在全局状态里，只累计净增加 */
  static addDaily(uri, delta) {
    if (!delta || delta <= 0) return;
    const key = `moge-daily:${todayKey()}:${uri.toString()}`;
    const current = Number(Manager.context.globalState.get(key) || 0) + delta;
    void Manager.context.globalState.update(key, current);
    Manager.today = current;
  }

  static readDaily(uri) {
    const key = `moge-daily:${todayKey()}:${uri.toString()}`;
    Manager.today = Number(Manager.context.globalState.get(key) || 0);
    return Manager.today;
  }

  /** 状态栏：字数 / 选区 / 今日进度 */
  static refreshStatus() {
    if (!Manager.status) return;
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      Manager.status.hide();
      return;
    }
    const stats = Manager.stats;
    const goal = Number(Manager.config.get('dailyGoal')) || 0;

    let text = `$(pencil) ${formatNumber(stats.words)} 字`;
    if (Manager.selection && Manager.selection.words) {
      text += ` · 选 ${formatNumber(Manager.selection.words)}`;
    }
    if (goal) {
      const percent = Math.min(100, Math.round((Manager.today / goal) * 100));
      text += ` · 今日 ${formatNumber(Manager.today)}/${formatNumber(goal)}`;
      Manager.status.text = text;
      Manager.status.backgroundColor =
        Manager.today >= goal
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;
    } else {
      Manager.status.text = text;
      Manager.status.backgroundColor = undefined;
    }

    const rows = [
      `**${editor.document.fileName || ''}**`,
      '',
      `- 字数（净字）：${formatNumber(stats.words)}`,
      `- 字符数：${formatNumber(stats.chars)}`,
      `- 段落数：${formatNumber(stats.paragraphs)}`,
      `- 行数：${formatNumber(stats.lines)}`,
    ];
    if (Manager.selection && Manager.selection.words) {
      rows.push(`- 选中：${formatNumber(Manager.selection.words)} 字`);
    }
    if (Manager.today) rows.push(`- 今日新增：+${formatNumber(Manager.today)} 字`);
    if (goal) rows.push(`- 每日目标：${formatNumber(goal)} 字（${Math.min(100, Math.round((Manager.today / goal) * 100))}%）`);
    Manager.status.tooltip = new vscode.MarkdownString(rows.join('\n'));
    Manager.status.show();
  }

  /** 重新统计当前文件（内容变化时调用） */
  static refreshStats() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      Manager.stats = computeStats('');
      Manager.refreshStatus();
      return;
    }
    const stats = computeStats(editor.document.getText());
    if (Manager.lastWords === null) {
      Manager.lastWords = stats.words;
    } else if (stats.words > Manager.lastWords) {
      Manager.addDaily(editor.document.uri, stats.words - Manager.lastWords);
    }
    Manager.lastWords = stats.words;
    Manager.stats = stats;
    Manager.readDaily(editor.document.uri);
    Manager.refreshStatus();
  }

  static refreshSelection() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      Manager.selection = null;
    } else {
      const text = editor.document.getText(editor.selection);
      Manager.selection = { words: CountWords.countNetWords(text), chars: text.length };
    }
    Manager.refreshStatus();
  }
}

/* ---------------------------------------------------------- 写作排版 */

/** 写一个语言级编辑器设置 */
function setEditorValue(languageId, fullKey, value) {
  const key = fullKey.startsWith('editor.') ? fullKey.slice('editor.'.length) : fullKey;
  return vscode.workspace
    .getConfiguration('editor', { languageId })
    .update(key, value, vscode.ConfigurationTarget.Workspace);
}

/** 套用写作排版 */
async function applyWritingProfile(languages) {
  const profile = buildWritingProfile();
  const langs = languages && languages.length ? languages : WRITING_LANGUAGES;
  for (const lang of langs) {
    for (const key of Object.keys(profile)) {
      await setEditorValue(lang, key, profile[key]);
    }
  }
}

/** 撤销写作排版（把语言级覆盖删掉，回到 VS Code 自己的设置） */
async function removeWritingProfile(languages) {
  const profile = buildWritingProfile();
  const langs = languages && languages.length ? languages : WRITING_LANGUAGES;
  for (const lang of langs) {
    for (const key of Object.keys(profile)) {
      await setEditorValue(lang, key, undefined);
    }
  }
}

/** 这个语言是不是写作对象 */
function isWritingLanguage(languageId) {
  return WRITING_LANGUAGES.includes(languageId);
}

/* ------------------------------------------------------------ 打字机 */

/** 打字机模式：让光标所在行停在视窗靠上位置 */
function centerCursor(editor) {
  if (!editor || !Manager.config.get('typewriter')) return;
  const pos = editor.selection.active;
  const visible = editor.visibleRanges[0];
  if (!visible) return;
  const visibleLines = visible.end.line - visible.start.line + 1;
  const offset = Math.max(0, Math.round(visibleLines * 0.35));
  const target = Math.max(visible.start.line, pos.line - offset);
  editor.revealRange(
    new vscode.Range(target, 1, target, 1),
    vscode.TextEditorRevealType.AtTop
  );
}

/* -------------------------------------------------------------- 命令 */

function registerCommands() {
  const cmd = (id, fn) => vscode.commands.registerCommand(id, fn);

  cmd('moge.applyWritingProfile', async () => {
    await applyWritingProfile();
    vscode.window.showInformationMessage(
      '墨阁：已把写作排版套用到 .md / .txt（可在设置里逐项调整）。'
    );
  });

  cmd('moge.removeWritingProfile', async () => {
    await removeWritingProfile();
    vscode.window.showInformationMessage('墨阁：已撤销 .md / .txt 的写作排版。');
  });

  cmd('moge.toggleTypewriter', async () => {
    const cur = Manager.config.get('typewriter') === true;
    await Manager.config.update('typewriter', !cur, vscode.ConfigurationTarget.Global);
    vscode.window.setStatusBarMessage(`墨阁：打字机模式 ${!cur ? '开' : '关'}`, 2000);
    if (!cur) {
      const editor = vscode.window.activeTextEditor;
      if (editor) centerCursor(editor);
    }
  });

  cmd('moge.cycleTheme', async () => {
    const order = ['auto', '墨阁白昼', '墨阁黑夜'];
    const cur = Manager.config.get('theme') || 'auto';
    const next = order[(order.indexOf(cur) + 1) % order.length];
    await Manager.config.update('theme', next, vscode.ConfigurationTarget.Global);
    await vscode.workspace
      .getConfiguration('workbench')
      .update(
        'colorTheme',
        next === 'auto' ? undefined : next,
        vscode.ConfigurationTarget.Global
      );
    vscode.window.setStatusBarMessage(`墨阁：主题 ${next}`, 2000);
  });

  cmd('moge.increaseFontSize', async () => {
    const size = Number(Manager.config.get('fontSize')) || 16;
    await Manager.config.update('fontSize', Math.min(32, size + 1), vscode.ConfigurationTarget.Global);
    await applyWritingProfile();
  });

  cmd('moge.decreaseFontSize', async () => {
    const size = Number(Manager.config.get('fontSize')) || 16;
    await Manager.config.update('fontSize', Math.max(12, size - 1), vscode.ConfigurationTarget.Global);
    await applyWritingProfile();
  });

  cmd('moge.showStats', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('墨阁：当前没有打开的编辑器。');
      return;
    }
    const stats = computeStats(editor.document.getText());
    const goal = Number(Manager.config.get('dailyGoal')) || 0;
    const rows = [
      `**${editor.document.fileName || ''}**`,
      '',
      `- 字数（净字）：${formatNumber(stats.words)}`,
      `- 字符数：${formatNumber(stats.chars)}`,
      `- 段落数：${formatNumber(stats.paragraphs)}`,
      `- 行数：${formatNumber(stats.lines)}`,
    ];
    if (Manager.selection && Manager.selection.words) {
      rows.push(`- 选中：${formatNumber(Manager.selection.words)} 字`);
    }
    if (Manager.today) rows.push(`- 今日新增：+${formatNumber(Manager.today)} 字`);
    if (goal) rows.push(`- 每日目标：${formatNumber(goal)} 字`);
    rows.push('', '_口径：汉字逐字计 1，英文 / 数字按词计 1，标点与空白不计。_');
    vscode.window.showInformationMessage(rows.join('\n'));
  });

  cmd('moge.stripLeadingSpaces', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('墨阁：当前没有打开的编辑器。');
      return;
    }
    const doc = editor.document;
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const text = doc.getText();
    const stripped = text
      .split(/\r\n|\r|\n/)
      .map((line) => line.replace(/^[ \t\u3000]+/, ''))
      .join(eol);
    if (stripped === text) {
      vscode.window.setStatusBarMessage('墨阁：没有需要清除的段首空格', 2500);
      return;
    }
    const ok = await editor.edit((builder) => {
      builder.replace(
        new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)),
        stripped
      );
    });
    vscode.window.setStatusBarMessage(
      ok ? '墨阁：已清除段首空格' : '墨阁：清除段首空格失败',
      2500
    );
  });

  cmd('moge.openSettings', async () => {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'moge');
  });
}

/* ------------------------------------------------------------ activate */

function activate(context) {
  Manager.init(context);
  registerCommands();

  /* 内容变化 → 重算字数 */
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      const editor = vscode.window.activeTextEditor;
      if (editor && e.document === editor.document) Manager.refreshStats();
    })
  );

  /* 切换编辑器 / 选区变化 → 更新状态栏、打字机 */
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      Manager.lastWords = null;
      Manager.refreshStats();
      Manager.refreshSelection();
    })
  );
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!e.textEditor) return;
      Manager.refreshSelection();
      centerCursor(e.textEditor);
    })
  );

  /* 配置变了 → 字号 / 主题可能要跟着变 */
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) Manager.refreshStatus();
    })
  );

  /* 第一次打开 .md / .txt 时，问要不要套用写作排版 */
  let prompted = false;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (prompted || !editor) return;
      if (!isWritingLanguage(editor.document.languageId)) return;
      if (Manager.config.get('writingProfile') !== true) return;
      prompted = true;
      vscode.window
        .showInformationMessage(
          '墨阁：要不要把 .md / .txt 调成写作向排版（自动换行不缩进、中文标点分词、不自动配对引号）？',
          '应用',
          '不用'
        )
        .then((choice) => {
          if (choice === '应用') {
            void applyWritingProfile();
          } else if (choice === '不用') {
            void Manager.config.update(
              'writingProfile',
              false,
              vscode.ConfigurationTarget.Global
            );
          }
        });
    })
  );

  Manager.refreshStats();
}

function deactivate() {
  if (Manager.status) {
    Manager.status.dispose();
    Manager.status = null;
  }
}

module.exports = {
  activate,
  deactivate,
  // 导出内部函数，便于离线自检
  _internal: { computeStats, buildWritingProfile, formatNumber, WRITING_LANGUAGES },
};
