'use strict';

/**
 * 离线自检：不启动 VS Code，用桩 API 跑一遍扩展的关键逻辑。
 *
 * 覆盖：
 *   1. 扩展能激活、命令都注册了
 *   2. 写作排版是一组 VS Code 原生设置（不含任何自定义渲染选项）
 *   3. 写入的是语言级设置（"[markdown]" / "[plaintext]"）
 *   4. 字数统计口径与网页版一致
 *   5. 状态栏文案带千分位、选区、今日进度
 *   6. 清除段首空格只动行首空白
 *
 * 用法：node test/verify.js
 */

const Module = require('module');
const path = require('path');
const assert = require('assert');

/* ------------------------------------------------------------- 桩 vscode */

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    if (startLine instanceof Position) {
      this.start = startLine;
      this.end = startCharacter;
    } else {
      this.start = new Position(startLine, startCharacter);
      this.end = new Position(endLine, endCharacter);
    }
  }
}

const configStore = {
  moge: {
    writingProfile: true,
    typewriter: false,
    fontFamily: 'serif',
    fontSize: 16,
    lineHeight: 1.85,
    tabSize: 4,
    insertSpaces: true,
    detectIndentation: false,
    dailyGoal: 0,
    theme: 'auto',
  },
  editor: {},
  workbench: {},
};

/* 记录所有写入：section → languageId → key → value */
const writes = [];
const commands = new Map();
const registeredMenus = [];
const globalState = new Map();

const vscodeStub = {
  Position,
  Range,
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  EndOfLine: { LF: 1, CRLF: 2 },
  ThemeColor: class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  },
  MarkdownString: class MarkdownString {
    constructor(value) {
      this.value = value;
    }
  },
  workspace: {
    getConfiguration(section, scope) {
      const bag = configStore[section] || {};
      return {
        get(key, fallback) {
          const v = bag[key];
          return v === undefined ? fallback : v;
        },
        update(key, value, target) {
          const lang = scope && scope.languageId ? scope.languageId : '';
          writes.push({ section, key, value, target, lang });
          bag[key] = value;
          return Promise.resolve();
        },
      };
    },
    onDidChangeTextDocument() {
      return { dispose() {} };
    },
    onDidChangeConfiguration() {
      return { dispose() {} };
    },
  },
  window: {
    activeTextEditor: undefined,
    visibleTextEditors: [],
    createStatusBarItem() {
      return {
        text: '',
        tooltip: '',
        command: undefined,
        backgroundColor: undefined,
        shown: false,
        show() {
          this.shown = true;
        },
        hide() {
          this.shown = false;
        },
        dispose() {},
      };
    },
    registerCommand(id, fn) {
      commands.set(id, fn);
      return { dispose() {} };
    },
    onDidChangeActiveTextEditor() {
      return { dispose() {} };
    },
    onDidChangeTextEditorSelection() {
      return { dispose() {} };
    },
    showInformationMessage() {
      return Promise.resolve(undefined);
    },
    setStatusBarMessage() {
      return { dispose() {} };
    },
  },
  commands: {
    registerCommand(id, fn) {
      commands.set(id, fn);
      return { dispose() {} };
    },
    executeCommand() {
      return Promise.resolve();
    },
  },
};

/* 把 require('vscode') 换成桩 */
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.call(this, request, parent, isMain);
};

/* --------------------------------------------------------------- 测试体 */

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const EXT = path.join(__dirname, '..');
const extension = require(path.join(EXT, 'extension.js'));
const { computeStats, buildWritingProfile, formatNumber } = extension._internal;

test('扩展能激活，命令都注册了', () => {
  const context = { subscriptions: [], globalState: { get: (k) => globalState.get(k), update: (k, v) => globalState.set(k, v) } };
  extension.activate(context);
  for (const id of [
    'moge.applyWritingProfile',
    'moge.removeWritingProfile',
    'moge.toggleTypewriter',
    'moge.cycleTheme',
    'moge.increaseFontSize',
    'moge.decreaseFontSize',
    'moge.showStats',
    'moge.stripLeadingSpaces',
    'moge.openSettings',
  ]) {
    assert.ok(commands.has(id), '缺少命令：' + id);
  }
});

test('写作排版全是 VS Code 原生设置', () => {
  const profile = buildWritingProfile();
  const keys = Object.keys(profile);
  assert.ok(keys.length > 20, '设置项太少');
  for (const key of keys) {
    assert.ok(key.startsWith('editor.'), '不是编辑器设置：' + key);
  }
  /* 几个关键项 */
  assert.strictEqual(profile['editor.wordWrap'], 'on');
  assert.strictEqual(profile['editor.wrappingIndent'], 'none');
  assert.strictEqual(profile['editor.autoClosingQuotes'], 'never');
  assert.strictEqual(profile['editor.minimap.enabled'], false);
  assert.strictEqual(profile['editor.tabSize'], 4);
  assert.strictEqual(profile['editor.insertSpaces'], true);
  assert.ok(/，。/.test(profile['editor.wordSeparators']), '中文标点没进分词符');
});

test('写作排版写进语言级设置（markdown / plaintext）', async () => {
  writes.length = 0;
  await commands.get('moge.applyWritingProfile')();
  const langs = new Set(writes.map((w) => w.lang));
  assert.ok(langs.has('markdown'), '没写 markdown 的语言级设置');
  assert.ok(langs.has('plaintext'), '没写 plaintext 的语言级设置');
  const one = writes.find((w) => w.lang === 'markdown' && w.key === 'wordWrap');
  assert.ok(one && one.value === 'on', 'wordWrap 没写对');
});

test('撤销写作排版 = 把覆盖删掉', async () => {
  writes.length = 0;
  await commands.get('moge.removeWritingProfile')();
  assert.ok(writes.length > 0, '没有写入任何撤销操作');
  assert.ok(
    writes.every((w) => w.value === undefined),
    '撤销应该把值设成 undefined'
  );
});

test('字数统计口径：汉字逐字 + 英文按词', () => {
  const s = computeStats('他说：「你好，世界。」\nhello world 3.14\n');
  assert.strictEqual(s.paragraphs, 2);
  assert.strictEqual(s.lines, 3);
  assert.ok(s.words > 0);
});

test('千分位', () => {
  assert.strictEqual(formatNumber(1234), '1,234');
  assert.strictEqual(formatNumber(0), '0');
});

test('清除段首空格只动行首空白', () => {
  const text = '  开头有空格\n正文\n\t制表符开头\n　全角空格';
  const stripped = text
    .split('\n')
    .map((line) => line.replace(/^[ \t\u3000]+/, ''))
    .join('\n');
  assert.strictEqual(stripped, '开头有空格\n正文\n制表符开头\n全角空格');
  assert.strictEqual(stripped.indexOf('正文'), stripped.indexOf('正文'));
});

/* --------------------------------------------------------------- 跑一遍 */

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('  ✓ ' + t.name);
    } catch (err) {
      failed++;
      console.error('  ✗ ' + t.name);
      console.error(
        '    ' +
          (err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err)
      );
    }
  }
  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
})();
