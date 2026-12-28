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
  constructor(fsPath, text, eol, languageId) {
    this.uri = new FakeUri(fsPath);
    this.fsPath = fsPath;
    this.fileName = path.basename(fsPath);
    this.text = text;
    this.eol = eol || 1; /* 1 = LF, 2 = CRLF */
    this.version = 1;
    /* 语言（决定要不要做 markdown 渲染）：.md → markdown，其它 → plaintext */
    this.languageId =
      languageId || (/\.md$/i.test(fsPath) ? 'markdown' : 'plaintext');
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
  willSave: [],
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
    /*
     * 真实的 vscode.TabGroup **没有** close() 方法 ——
     * 关闭标签要用 vscode.window.tabGroups.close(tab, preserveFocus)。
     * 这里刻意不实现 TabGroup.close，避免桩把「用错 API」这种错误掩盖掉。
     */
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
    onWillSaveTextDocument(fn) {
      listeners.willSave.push(fn);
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
      const next = doc.text.slice(0, start) + edit.text + doc.text.slice(end);
      /* 真实的文本改动**总是**带 contentChanges（空的那次是「未保存状态变了」） */
      const changes = [{ text: edit.text, rangeOffset: start, rangeLength: end - start }];
      vscodeStub.__applyCalls.push({ start, end, text: edit.text });
      /* 可以人为加延迟，模拟慢往返（Remote SSH 下可能超过击键间隔） */
      const delay = vscodeStub.__applyDelay || 0;
      return new Promise((resolve) => {
        setTimeout(() => {
          doc.text = next;
          doc.version++;
          for (const fn of listeners.docChange) fn({ document: doc, contentChanges: changes });
          resolve(true);
        }, delay);
      });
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
     *
     * 真实的 vscode API：
     *   TabGroups.all            —— 所有分组
     *   TabGroups.activeTabGroup —— 当前分组
     *   TabGroups.close(tab, preserveFocus) —— 关标签（TabGroup 自己没有 close）
     *   TabGroups **没有** show() —— 所以桩里也不实现它
     */
    tabGroups: {
      get activeTabGroup() {
        return stubTabGroup();
      },
      get all() {
        return [stubTabGroup()];
      },
      close(tab) {
        const i = vscodeStub.__tabs.indexOf(tab);
        if (i < 0) return Promise.resolve(false);
        vscodeStub.__tabs.splice(i, 1);
        vscodeStub.__closedTabs.push(tab);
        return Promise.resolve(true);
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
     *   'vscode.openWith' —— 用指定的编辑器类型打开。
     *   真实的 VS Code 在「同一分组里已经有这个资源 + 同样的 viewType」时会**复用**
     *   （reveal）那个已开的编辑器，而不是再开一个 —— 桩里照这个行为模拟。
     */
    executeCommand(id, ...args) {
      vscodeStub.__executed.push({ id, args });
      if (id === 'vscode.openWith') {
        const uri = args[0];
        const viewType = args[1];
        const uriString = uri && uri.toString ? uri.toString() : String(uri);
        const existing = vscodeStub.__tabs.find(
          (t) => t.input.viewType === viewType && t.input.uri.toString() === uriString
        );
        if (existing) {
          vscodeStub.__activeTabIndex = vscodeStub.__tabs.indexOf(existing);
        } else {
          const tab = stubTab(viewType, uriString);
          vscodeStub.__tabs.push(tab);
          vscodeStub.__activeTabIndex = vscodeStub.__tabs.length - 1;
        }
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
  __applyCalls: [],
  __applyDelay: 0,
};

/* 把 require('vscode') 换成桩 */
const ModuleAny = /** @type {any} */ (Module);
const originalLoad = ModuleAny._load;
ModuleAny._load = function (request, parent, isMain) {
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
  const init = panel.posted.find((m) => m.type === 'init');

  await panel.receive({ type: 'edit', epoch: init.epoch, text: '你好世\n' });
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
  const init = panel.posted.find((m) => m.type === 'init');
  const before = panel.posted.length;

  await panel.receive({ type: 'edit', epoch: init.epoch, text: 'abcd\n' });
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
  /* 真实的外部改动是有 contentChanges 的（空的那次是「未保存状态变了」） */
  for (const fn of listeners.docChange) {
    fn({
      document: doc,
      contentChanges: [{ text: '（外部改动）', rangeOffset: 3, rangeLength: 0 }],
    });
  }

  const pushed = panel.posted.slice(before).filter((m) => m.type === 'docText');
  assert.strictEqual(pushed.length, 1, '外部改动应推回一次');
  assert.strictEqual(pushed[0].text, 'abc（外部改动）\n');
});

test('空 contentChanges（保存时的状态变化）→ 不推回，别覆盖用户刚敲的字', async () => {
  /*
   * 文档的「未保存」状态变化时 VS Code 会额外触发一次 onDidChangeTextDocument，
   * 但 contentChanges 是空的（保存时、保存后敲第一个字时各有一次）。
   * 要是把它当成外部改动，就会把旧文本推回 webview，
   * 覆盖掉用户刚敲的字、光标跳到文首 —— 所以必须忽略。
   */
  const doc = new FakeDocument(path.join(EXT, 'empty.txt'), 'abc\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const before = panel.posted.length;

  /* 保存：文档内容没变，只是「未保存」标记变了 */
  for (const fn of listeners.docChange) fn({ document: doc, contentChanges: [] });

  const pushed = panel.posted.slice(before).filter((m) => m.type === 'docText');
  assert.strictEqual(pushed.length, 0, '空事件不该把文本推回 webview');
});

test('连续输入时写入是串行的（慢往返下也不丢字）', async () => {
  /*
   * issue #1 的验收：人为给 applyEdit 加 200ms 延迟，连续输入后两侧文本一致。
   * 以前 applyText 没有排队，第二次改动会基于**旧文档**算差异，
   * VS Code 发现版本不符会拒绝它 → 失败分支把旧文本推回 webview → 丢字。
   * 现在写入是串行的，等待期间只保留最新的一份文本。
   */
  const doc = new FakeDocument(path.join(EXT, 'slow.txt'), '');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');

  vscodeStub.__applyDelay = 200;
  vscodeStub.__applyCalls = [];
  try {
    /* 连着敲 5 下，不等前一次写完 */
    for (let i = 1; i <= 5; i++) {
      panel.receive({ type: 'edit', epoch: init.epoch, text: '字'.repeat(i) });
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 600));

    assert.strictEqual(doc.text, '字'.repeat(5), '最终文本应该是最后一次输入');
    /*
     * 串行的意思是：等待期间的中间态被合并了，
     * 所以 applyEdit 的次数应该远少于 5 次。
     */
    assert.ok(
      vscodeStub.__applyCalls.length <= 3,
      '等待期间的改动应该被合并，实际写了 ' + vscodeStub.__applyCalls.length + ' 次'
    );
  } finally {
    vscodeStub.__applyDelay = 0;
  }
});

test('保存前会把待写入的内容刷进文档（最后几个字不丢）', async () => {
  /*
   * issue #1 的验收：输入后立刻保存，最后几个字也写入文件。
   * 写入是串行的、慢的，所以保存时必须先把队列里的东西冲掉。
   */
  const doc = new FakeDocument(path.join(EXT, 'save.txt'), '');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');

  vscodeStub.__applyDelay = 200;
  try {
    panel.receive({ type: 'edit', epoch: init.epoch, text: '最后几个字' });
    await new Promise((r) => setTimeout(r, 30));
    /* 还没落盘（往返要 200ms） */
    assert.notStrictEqual(doc.text, '最后几个字', '这时候应该还没写进去（前提成立）');

    /* 保存：触发 onWillSaveTextDocument，它返回的 Promise 会被 VS Code 等 */
    const waits = listeners.willSave.map((fn) => fn({ document: doc }));
    await Promise.all(waits);

    assert.strictEqual(doc.text, '最后几个字', '保存前应该把待写入的内容刷进文档');
  } finally {
    vscodeStub.__applyDelay = 0;
  }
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
  /* webview 只报选区了；字数一律由扩展侧从文档算 */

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
  /* 文档是「一行\n两行\n三行\n」→ 6 个字、3 个段落 */
  assert.ok(/6/.test(shown[0]), '通知里没有字数：' + shown[0]);
  assert.ok(/3/.test(shown[0]), '通知里没有段落数：' + shown[0]);
});

test('点标题栏图标 → 就地替换当前编辑器（不是新开一个）', async () => {
  /*
   * vscode.openWith 只会新开一个标签 —— 直接用它的话，
   * 同一个文件会同时开着「原生编辑器」和「墨阁编辑器」两个。
   * 所以要记住旧标签，开好新的之后用 tabGroups.close() 把旧的关掉。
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

test('点标题栏图标 → 已经开着墨阁时就复用那个，不再新开', async () => {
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

  const opened = vscodeStub.__executed.filter((c) => c.id === 'vscode.openWith');
  assert.strictEqual(opened.length, 1, '应该复用已开的墨阁编辑器（而不是完全不动）');
  assert.strictEqual(
    vscodeStub.__tabs.filter((t) => t.input.viewType === 'moge.editor').length,
    1,
    '墨阁编辑器不该多出来一个'
  );
  assert.strictEqual(vscodeStub.__tabs.length, 1, '原生编辑器应该被关掉，只剩一个墨阁标签');
  assert.strictEqual(vscodeStub.__closedTabs[0], nativeTab, '关掉的不是原生那个标签');
});

test('点标题栏图标 → 当前已经是墨阁编辑器时不动', async () => {
  const doc = new FakeDocument(path.join(EXT, 'icon3.md'), '内容\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });

  const mogeTab = stubTab('moge.editor', doc.uri.toString());
  vscodeStub.__tabs = [mogeTab];
  vscodeStub.__activeTabIndex = 0;
  vscodeStub.__closedTabs = [];
  vscodeStub.__executed = [];
  /* 自定义编辑器里 activeTextEditor 是 undefined */
  vscodeStub.__activeTextEditor = undefined;

  await registeredCommands.get('moge.openWithMoge')();

  assert.strictEqual(
    vscodeStub.__executed.filter((c) => c.id === 'vscode.openWith').length,
    0,
    '已经在墨阁里了，不该再 openWith'
  );
  assert.strictEqual(vscodeStub.__tabs.length, 1, '不该关掉自己的标签');
});

test('字数统计口径：汉字逐字 + 英文按词', () => {
  const s = computeStats('他说：「你好，世界。」\nhello world 3.14\n');
  assert.ok(s.words > 0);
  assert.strictEqual(s.paragraphs, 2);
  assert.strictEqual(s.lines, 3);
});

test('CRLF 文档 + 一次编辑 → 产生最小替换，并保持 CRLF', async () => {
  const doc = new FakeDocument(path.join(EXT, 'crlf.txt'), '第一行\r\n第二行\r\n第三行\r\n', 2);
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');
  assert.strictEqual(init.text, '第一行\n第二行\n第三行\n', 'init 文本按 LF 下发');

  vscodeStub.__applyCalls = [];
  await panel.receive({ type: 'edit', epoch: init.epoch, text: '第一行\n第二行改\n第三行\n' });
  await new Promise((r) => setTimeout(r, 10));

  assert.strictEqual(vscodeStub.__applyCalls.length, 1, '产生一次 applyEdit');
  const call = vscodeStub.__applyCalls[0];
  assert.ok(call.start > 0 && call.end - call.start <= 2, '只替换目标字符，不能整篇替换：' + JSON.stringify(call));
  assert.ok(!call.text.includes('\n'), '替换文本不应带换行符');
  assert.strictEqual(doc.text, '第一行\r\n第二行改\r\n第三行\r\n', '文档保留 CRLF，只改目标');
});

test('epoch 门禁：旧会话的 edit 被丢弃，initAck 携带缓冲的本地编辑对账', async () => {
  const doc = new FakeDocument(path.join(EXT, 'epoch.txt'), '原文\n');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const first = panel.posted.filter((m) => m.type === 'init').pop();
  assert.ok(first && first.epoch, 'init 应带 epoch');

  /* 旧 epoch 的迟到 edit 不能写入 */
  panel.receive({ type: 'edit', epoch: 'old-epoch', text: '旧脚本的迟到文本' });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(doc.text, '原文\n', '旧 epoch 的 edit 被丢弃');

  /* 重载：再次 ready，再收到 init；新 webview 在 init 前缓冲了本地编辑 */
  panel.receive({ type: 'ready' });
  const second = panel.posted.filter((m) => m.type === 'init').pop();
  assert.ok(second && second.epoch, '第二次 init 也应带 epoch');
  panel.receive({ type: 'initAck', epoch: second.epoch, text: '本地先打的字\n' });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(doc.text, '本地先打的字\n', 'initAck 的本地编辑应覆盖/对账进文档');

  /* 对账：init 后文档被外部改，会重新推全文 */
  const before = panel.posted.length;
  doc.text = '外部改动\n';
  for (const fn of listeners.docChange) {
    fn({ document: doc, contentChanges: [{ text: '外部改动\n', rangeOffset: 0, rangeLength: 0 }] });
  }
  const pushed = panel.posted.slice(before).filter((m) => m.type === 'docText');
  assert.strictEqual(pushed.length, 1, '外部改动应推一次 docText');
  assert.strictEqual(pushed[0].text, '外部改动\n');
  assert.strictEqual(pushed[0].epoch, second.epoch, 'docText 带当前 epoch');

  /* initAck 不带 text 时，若与 lastSentText 不一致会补推一次 */
  panel.receive({ type: 'ready' });
  const third = panel.posted.filter((m) => m.type === 'init').pop();
  const beforeAck = panel.posted.length;
  doc.text = 'init 之后的外部改动\n';
  panel.receive({ type: 'initAck', epoch: third.epoch });
  await new Promise((r) => setTimeout(r, 10));
  const afterAck = panel.posted.slice(beforeAck).filter((m) => m.type === 'docText');
  assert.strictEqual(afterAck.length, 1, 'initAck 对账发现文档变了应补推 docText');
  assert.strictEqual(afterAck[0].text, 'init 之后的外部改动\n');
});

test('flush 在同步早退 + 撤销后重打时不会卡死或丢最终文本（慢往返）', async () => {
  const doc = new FakeDocument(path.join(EXT, 'abort.txt'), '');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');

  vscodeStub.__applyDelay = 120;
  try {
    /* A → B → A：第一次在飞，第二次排队，第三次也排队并覆盖前一个排队项 */
    panel.receive({ type: 'edit', epoch: init.epoch, text: 'A' });
    await new Promise((r) => setTimeout(r, 20));
    panel.receive({ type: 'edit', epoch: init.epoch, text: 'AB' });
    panel.receive({ type: 'edit', epoch: init.epoch, text: 'A' });

    const waits = listeners.willSave.map((fn) => fn({ document: doc }));
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('flush 超时（可能卡在已早退的 in-flight）')), 800)
    );
    await Promise.race([Promise.all(waits), timeout]);
    assert.strictEqual(doc.text, 'A', 'flush 结束后文档应为最终文本 A');
  } finally {
    vscodeStub.__applyDelay = 0;
  }
});

test('输入后回退 AB → A：最终文档是最新提交 A（中间态可被合并）', async () => {
  const doc = new FakeDocument(path.join(EXT, 'undo.txt'), '');
  docs.set(doc.fsPath, doc);
  const panel = makePanel();
  const provider = registeredCustomEditors[0].provider;
  await provider.resolveCustomTextEditor(doc, panel, { isCancellationRequested: false });
  panel.receive({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');
  vscodeStub.__applyDelay = 60;
  try {
    panel.receive({ type: 'edit', epoch: init.epoch, text: 'AB' });
    panel.receive({ type: 'edit', epoch: init.epoch, text: 'A' });
    await new Promise((r) => setTimeout(r, 180));
    assert.strictEqual(doc.text, 'A', '最终文本必须是最后提交的 A，不能停在被覆盖的 AB');
  } finally {
    vscodeStub.__applyDelay = 0;
  }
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
