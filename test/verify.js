'use strict';

/**
 * 离线自检：不启动 VS Code，用桩 API 跑一遍扩展的关键逻辑。
 *
 * 覆盖：
 *   1. 扩展能激活、能注册自定义编辑器
 *   2. webview 页面包含打补丁的 Monaco 资源与 CSP
 *   3. init 消息带着文档全文下发
 *   4. webview 改动 → 文档被最小替换更新（光标/撤销粒度不丢）
 *   5. 文档被外部改动 → 全文推回 webview
 *   6. 自己的写入不会被当成「外部改动」推回去（不回环）
 *   7. 最小替换算法与字数统计的口径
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

class WorkspaceEdit {
  constructor() {
    this.edits = [];
  }
  replace(uri, range, text) {
    this.edits.push({ uri, range, text });
  }
}

class FakeUri {
  constructor(fsPath) {
    this.fsPath = fsPath;
    this.path = fsPath;
  }
  toString() {
    /* 统一成正斜杠：HTML 里的资源路径与 URI 比较都用这个形式 */
    return this.fsPath.replace(/\\/g, '/');
  }
  static joinPath(base, ...parts) {
    return new FakeUri(path.join(base.fsPath, ...parts));
  }
  static file(p) {
    return new FakeUri(p);
  }
}

class FakeDocument {
  constructor(fsPath, text, eol) {
    this.uri = new FakeUri(fsPath);
    this.fsPath = fsPath;
    this.fileName = path.basename(fsPath);
    this.text = text;
    this.eol = eol || 1; /* 1 = LF, 2 = CRLF */
    this.version = 1;
  }
  getText() {
    return this.text;
  }
  positionAt(offset) {
    const before = this.text.slice(0, offset);
    const lines = before.split(/\r\n|\r|\n/);
    return new Position(lines.length, lines[lines.length - 1].length);
  }
  offsetAt(pos) {
    const lines = this.text.split(/\r\n|\r|\n/);
    let offset = 0;
    for (let i = 0; i < pos.line - 1 && i < lines.length; i++) {
      offset += lines[i].length + (this.eol === 2 ? 2 : 1);
    }
    return offset + pos.character;
  }
}

const listeners = {
  docChange: [],
  docClose: [],
  config: [],
  theme: [],
  selection: [],
};

const configStore = {
  moge: {
    justify: true,
    fontFamily: 'serif',
    fontSize: 16,
    lineHeight: 1.85,
    indentChars: 2,
    typewriter: false,
    theme: 'vscode',
    language: 'plaintext',
    wordWrap: true,
    wordBreak: 'normal',
    tabSize: 2,
    showWhitespace: 'selection',
    guides: false,
    columnSelection: false,
    bracketPairColorization: false,
    trimAutoWhitespace: true,
    insertFinalNewline: false,
  },
  workbench: { editorAssociations: {} },
};

const statusBarItems = [];
const registeredCommands = new Map();
const registeredCustomEditors = [];

/*
 * 标签页桩：
 *   __tabs —— 打开着的标签 [{ input: { viewType, uri } }]，viewType 为空 = 原生编辑器
 *   __activeTabIndex —— 当前激活的是哪个
 *   __closedTabs —— 被关掉的标签（测试用来断言「旧标签被关掉了」）
 *   __executed —— 调过的命令（'vscode.openWith' 等）
 */
function stubTab(viewType, uriString) {
  return {
    input: {
      viewType: viewType || undefined,
      uri: { toString: () => uriString || '' },
    },
  };
}

function stubTabGroup() {
  return {
    tabs: vscodeStub.__tabs,
    get activeTab() {
      const i = vscodeStub.__activeTabIndex;
      if (i >= 0 && i < vscodeStub.__tabs.length) return vscodeStub.__tabs[i];
      return vscodeStub.__tabs[vscodeStub.__tabs.length - 1] || null;
    },
    close(tab) {
      const i = vscodeStub.__tabs.indexOf(tab);
      if (i < 0) return Promise.resolve(false);
      vscodeStub.__tabs.splice(i, 1);
      vscodeStub.__closedTabs.push(tab);
      return Promise.resolve(true);
    },
  };
}

const vscodeStub = {
  Position,
  Range,
  WorkspaceEdit,
  Uri: FakeUri,
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  MarkdownString: class MarkdownString {
    constructor(value) {
      this.value = value;
    }
  },
  workspace: {
    getConfiguration(section) {
      return {
        get(key, fallback) {
          const bag = configStore[section] || {};
          return bag[key] === undefined ? fallback : bag[key];
        },
        update(key, value) {
          const bag = configStore[section] || (configStore[section] = {});
          bag[key] = value;
          return Promise.resolve();
        },
      };
    },
    onDidChangeTextDocument(fn) {
      listeners.docChange.push(fn);
      return { dispose() {} };
    },
    onDidCloseTextDocument(fn) {
      listeners.docClose.push(fn);
      return { dispose() {} };
    },
    onDidChangeConfiguration(fn) {
      listeners.config.push(fn);
      return { dispose() {} };
    },
    applyEdit(wsEdit) {
      const edit = wsEdit.edits[0];
      if (!edit) return Promise.resolve(true);
      const doc = docs.get(edit.uri.fsPath);
      if (!doc) return Promise.resolve(false);
      const start = doc.offsetAt(edit.range.start);
      const end = doc.offsetAt(edit.range.end);
      doc.text = doc.text.slice(0, start) + edit.text + doc.text.slice(end);
      doc.version++;
      for (const fn of listeners.docChange) fn({ document: doc, contentChanges: [] });
      return Promise.resolve(true);
    },
  },
  window: {
    activeColorTheme: { kind: 2 },
    /* 活动文本编辑器（原生编辑器）—— 测试里用 __activeTextEditor 设 */
    get activeTextEditor() {
      return vscodeStub.__activeTextEditor || undefined;
    },
    /*
     * 标签页：
     *   __tabs —— [{ input: { viewType, uri } }]，viewType 为空表示原生编辑器
     *   桩里 tabGroups.activeTabGroup 是「当前组」，close() 会把标签从 __tabs 里摘掉
     */
    tabGroups: {
      get activeTabGroup() {
        return stubTabGroup();
      },
      get all() {
        return [stubTabGroup()];
      },
      show(group, tab) {
        vscodeStub.__shown = { group, tab };
        return Promise.resolve();
      },
      onDidChangeTabs: () => ({ dispose() {} }),
    },
    registerCustomEditorProvider(viewType, provider, options) {
      registeredCustomEditors.push({ viewType, provider, options });
      return { dispose() {} };
    },
    createStatusBarItem(alignment, priority) {
      const item = {
        alignment,
        priority,
        text: '',
        tooltip: '',
        command: undefined,
        shown: false,
        show() {
          this.shown = true;
        },
        hide() {
          this.shown = false;
        },
        dispose() {},
      };
      statusBarItems.push(item);
      return item;
    },
    registerCommand(id, fn) {
      registeredCommands.set(id, fn);
      return { dispose() {} };
    },
    onDidChangeActiveColorTheme(fn) {
      listeners.theme.push(fn);
      return { dispose() {} };
    },
    onDidChangeTextEditorSelection(fn) {
      listeners.selection.push(fn);
      return { dispose() {} };
    },
    showInformationMessage(msg) {
      return Promise.resolve(undefined);
    },
    setStatusBarMessage(msg) {
      return { dispose() {} };
    },
    createWebviewPanel() {
      return {
        webview: { html: '', postMessage() {} },
        onDidDispose() {},
        dispose() {},
      };
    },
  },
  commands: {
    registerCommand(id, fn) {
      registeredCommands.set(id, fn);
      return { dispose() {} };
    },
    /*
     * 模拟 VS Code 的命令：
     *   'vscode.openWith' —— 新开一个标签（这正是我们要「就地替换」掉的那个行为）
     */
    executeCommand(id, ...args) {
      vscodeStub.__executed.push({ id, args });
      if (id === 'vscode.openWith') {
        const uri = args[0];
        const viewType = args[1];
        const tab = stubTab(viewType, uri && uri.toString ? uri.toString() : String(uri));
        vscodeStub.__tabs.push(tab);
        vscodeStub.__activeTabIndex = vscodeStub.__tabs.length - 1;
        return Promise.resolve();
      }
      return Promise.resolve(undefined);
    },
  },
  /* 桩的内部状态（测试直接改这些） */
  __tabs: [],
  __activeTabIndex: -1,
  __closedTabs: [],
  __executed: [],
  __activeTextEditor: undefined,
  __shown: undefined,
};

/* 把 require('vscode') 换成桩 */
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.call(this, request, parent, isMain);
};

/* --------------------------------------------------------------- 测试体 */

const docs = new Map();

function makePanel() {
  const posted = [];
  const handlers = [];
  const panel = {
    posted,
    active: true,
    webview: {
      options: {},
      html: '',
      postMessage(msg) {
        posted.push(msg);
        return Promise.resolve(true);
      },
      onDidReceiveMessage(fn) {
        handlers.push(fn);
        return { dispose() {} };
      },
      asWebviewUri(uri) {
        return new FakeUri('https://webview/' + uri.fsPath);
      },
      cspSource: 'https://webview',
    },
    onDidChangeViewState(fn) {
      panel.stateHandler = fn;
      return { dispose() {} };
    },
    onDidDispose(fn) {
      panel.disposeHandler = fn;
      return { dispose() {} };
    },
    /* 从 webview 侧发消息进来 */
    receive(msg) {
      for (const fn of handlers) fn(msg);
    },
  };
  return panel;
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const EXT = path.join(__dirname, '..');
const extension = require(path.join(EXT, 'extension.js'));
const { computeMinimalEdit, computeStats } = extension._internal;

test('扩展能激活并注册自定义编辑器', async () => {
  const context = {
    subscriptions: [],
    extensionUri: new FakeUri(EXT),
    /* 「今日新增字数」存在全局状态里 */
    globalState: {
      get: () => undefined,
      update: () => Promise.resolve(),
    },
  };
  extension.activate(context);
  assert.strictEqual(registeredCustomEditors.length, 1, '应注册一个自定义编辑器');
  assert.strictEqual(registeredCustomEditors[0].viewType, 'moge.editor');
  assert.ok(context.subscriptions.length > 0, '应有若干订阅');
});

test('页面里挂了打补丁的 Monaco 与 CSP', async () => {
  const doc = new FakeDocument(path.join(EXT, 'a.md'), '# 标题\n正文\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });

  assert.ok(panel.webview.html.includes('moge-editor.js'), '应引用 webview 脚本');
  assert.ok(panel.webview.html.includes('monaco/monaco.esm.css'), '应引用 Monaco 样式');
  assert.ok(panel.webview.html.includes('Content-Security-Policy'), '必须有 CSP');
  assert.ok(/script-src[^;]*nonce-/.test(panel.webview.html), 'script-src 必须带 nonce');
  assert.ok(/worker-src[^;]*blob:/.test(panel.webview.html), 'worker-src 必须允许 blob:');
  const roots = panel.webview.options.localResourceRoots.map((u) => u.fsPath);
  assert.ok(
    roots.indexOf(path.join(EXT, 'media')) >= 0,
    '本地资源根要有 media/（编辑器资源）'
  );
  assert.ok(roots.indexOf(EXT) >= 0, '本地资源根要有扩展根目录（lib/ 下的扫描器要用）');
  assert.ok(
    roots.indexOf(EXT) >= 0 && roots.indexOf(path.dirname(doc.fsPath)) >= 0,
    '本地资源根要有文档所在目录（markdown 里相对路径的图片要靠它加载）'
  );
  /* CSP 必须放行远程图片 */
  assert.ok(/img-src[^;]*https:/.test(panel.webview.html), 'img-src 必须放行 https（远程图片）');
});

test('init 消息带着文档全文', async () => {
  const doc = new FakeDocument(path.join(EXT, 'b.txt'), '第一段\n第二段\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });

  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');
  assert.ok(init, '应收到 init');
  assert.strictEqual(init.text, '第一段\n第二段\n');
  assert.strictEqual(init.settings.justify, true, '默认开满行两端对齐');
  assert.ok(init.settings.fontFamily);
});

test('webview 改动 → 文档被更新，且只改差异部分', async () => {
  const doc = new FakeDocument(path.join(EXT, 'c.txt'), '你好世界\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });

  await panel.receive({ type: 'edit', text: '你好世\n' });
  await new Promise((r) => setTimeout(r, 10));

  assert.strictEqual(doc.getText(), '你好世\n', '文档内容应与 webview 一致');
});

test('自己的写入不会被当成外部改动推回去（不回环）', async () => {
  const doc = new FakeDocument(path.join(EXT, 'd.txt'), 'abc\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const before = panel.posted.length;

  await panel.receive({ type: 'edit', text: 'abcd\n' });
  await new Promise((r) => setTimeout(r, 10));

  const after = panel.posted.slice(before).filter((m) => m.type === 'docText');
  assert.strictEqual(after.length, 0, '自己的写入不该触发 docText 回推');
});

test('外部改动 → 全文推回 webview', async () => {
  const doc = new FakeDocument(path.join(EXT, 'e.txt'), 'abc\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const before = panel.posted.length;

  doc.text = 'abc（外部改动）\n';
  for (const fn of listeners.docChange) fn({ document: doc, contentChanges: [] });

  const pushed = panel.posted.slice(before).filter((m) => m.type === 'docText');
  assert.strictEqual(pushed.length, 1, '外部改动应推回一次');
  assert.strictEqual(pushed[0].text, 'abc（外部改动）\n');
});

test('最小替换算法', () => {
  assert.strictEqual(computeMinimalEdit('abc', 'abc'), null);
  const e1 = computeMinimalEdit('hello world', 'hello brave world');
  assert.strictEqual(e1.startOffset, 6);
  assert.strictEqual(e1.endOffset, 6);
  assert.strictEqual(e1.text, 'brave ');

  const e2 = computeMinimalEdit('abcdef', 'abXdef');
  assert.strictEqual(e2.startOffset, 2);
  assert.strictEqual(e2.endOffset, 3);
  assert.strictEqual(e2.text, 'X');

  const e3 = computeMinimalEdit('abc', '');
  assert.strictEqual(e3.startOffset, 0);
  assert.strictEqual(e3.endOffset, 3);
  assert.strictEqual(e3.text, '');
});

test('每个设置项都真的被读到了', () => {
  const fs = require('fs');
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8'));
  const src = fs.readFileSync(path.join(EXT, 'extension.js'), 'utf8');
  const keys = Object.keys(pkg.contributes.configuration.properties);
  for (const key of keys) {
    const name = key.replace(/^moge\./, '');
    /* 段首缩进已废弃，故意不读 */
    if (name === 'indentChars') continue;
    assert.ok(
      src.includes("get('" + name + "'"),
      '设置项 ' + key + ' 没有被 extension.js 读取（改了也不会生效）'
    );
  }
});

test('点状态栏 → 发通知（不是弹页面）', async () => {
  const doc = new FakeDocument(path.join(EXT, 'stats.md'), '一行\n两行\n三行\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  panel.receive({ type: 'stats', stats: { words: 7, chars: 9, paragraphs: 3, lines: 3 } });

  const shown = [];
  const original = vscodeStub.window.showInformationMessage;
  vscodeStub.window.showInformationMessage = (msg) => {
    shown.push(msg);
    return Promise.resolve(undefined);
  };
  vscodeStub.__tabs = [stubTab('moge.editor', doc.uri.toString())];
  vscodeStub.__activeTabIndex = 0;
  try {
    await registeredCommands.get('moge.showStats')();
  } finally {
    vscodeStub.window.showInformationMessage = original;
  }
  assert.ok(shown.length === 1, '点状态栏没有发出通知');
  assert.ok(/7/.test(shown[0]), '通知里没有字数：' + shown[0]);
  assert.ok(/3/.test(shown[0]), '通知里没有段落数：' + shown[0]);
});

test('点标题栏图标 → 就地替换当前编辑器（不是新开一个）', async () => {
  /*
   * vscode.openWith 只会新开一个标签 —— 直接用它的话，
   * 同一个文件会同时开着「原生编辑器」和「墨阁编辑器」两个。
   * 所以要记住旧标签，开好新的之后把旧的关掉。
   */
  const doc = new FakeDocument(path.join(EXT, 'icon.md'), '内容\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });

  /* 场景：当前开着原生编辑器（viewType 为空） */
  const nativeTab = stubTab('', doc.uri.toString());
  vscodeStub.__tabs = [nativeTab];
  vscodeStub.__activeTabIndex = 0;
  vscodeStub.__closedTabs = [];
  vscodeStub.__executed = [];
  vscodeStub.__activeTextEditor = { document: doc };

  await registeredCommands.get('moge.openWithMoge')();

  const opened = vscodeStub.__executed.filter((c) => c.id === 'vscode.openWith');
  assert.strictEqual(opened.length, 1, '应该用墨阁打开当前文件');
  assert.strictEqual(
    vscodeStub.__tabs.length,
    1,
    '旧标签应该被关掉，不该留下两个编辑器：' + JSON.stringify(vscodeStub.__tabs.length)
  );
  assert.strictEqual(vscodeStub.__closedTabs.length, 1, '原来那个原生编辑器标签没被关掉');
  assert.strictEqual(vscodeStub.__closedTabs[0], nativeTab, '关掉的不是原来那个标签');
  assert.strictEqual(
    vscodeStub.__tabs[0].input.viewType,
    'moge.editor',
    '剩下的应该是墨阁编辑器'
  );
});

test('点标题栏图标 → 已经开着墨阁时就切过去，不再新开', async () => {
  const doc = new FakeDocument(path.join(EXT, 'icon2.md'), '内容\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });

  /* 场景：原生编辑器 + 墨阁编辑器都开着这个文件 */
  const nativeTab = stubTab('', doc.uri.toString());
  const mogeTab = stubTab('moge.editor', doc.uri.toString());
  vscodeStub.__tabs = [nativeTab, mogeTab];
  vscodeStub.__activeTabIndex = 0;
  vscodeStub.__closedTabs = [];
  vscodeStub.__executed = [];
  vscodeStub.__activeTextEditor = { document: doc };

  await registeredCommands.get('moge.openWithMoge')();

  assert.strictEqual(
    vscodeStub.__executed.filter((c) => c.id === 'vscode.openWith').length,
    0,
    '已经有墨阁编辑器了，不该再 openWith 一次'
  );
  assert.ok(vscodeStub.__shown, '应该切到已有的墨阁编辑器');
  assert.strictEqual(vscodeStub.__shown.tab, mogeTab, '切过去的不是墨阁那个标签');
  assert.strictEqual(vscodeStub.__closedTabs.length, 1, '原来那个原生编辑器标签没被关掉');
});

test('字数统计口径：汉字逐字 + 英文按词', () => {
  const s = computeStats('他说：「你好，世界。」\nhello world 3.14\n');
  assert.ok(s.words > 0);
  assert.strictEqual(s.paragraphs, 2);
  assert.strictEqual(s.lines, 3);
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
      console.error('    ' + (err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err));
    }
  }
  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
})();
