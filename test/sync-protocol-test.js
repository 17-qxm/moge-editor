'use strict';

/**
 * sync-protocol-test.js —— 同步协议模块的自测
 *
 * 纯 Node，不依赖任何测试框架（断言也是自己写的）。
 * 用法：node test/sync-protocol-test.js
 *   全部通过 → 退出码 0
 *   有失败   → 退出码 1
 */

const {
  isRealTextChange,
  isEmptyContentChange,
  computeMinimalEdit,
  normalizeEol,
  fromLf,
  computeMinimalEditForDocument,
  applyIncrementalChange,
  applyIncrementalChanges,
  createSerialQueue,
  createPauseBatcher,
} = require('../lib/sync-protocol.js');

/* ------------------------------------------------------- 迷你断言 */

let failed = 0;
const failures = [];

function fail(msg) {
  failed++;
  failures.push(msg);
  return false;
}

function ok(value, msg) {
  if (value) return true;
  return fail((msg || '期望为真') + '，实际 ' + JSON.stringify(value));
}

function eq(actual, expected, msg) {
  if (actual === expected) return true;
  return fail((msg || '') + ' 期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
}

function deepEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) return true;
  return fail((msg || '') + ' 期望 ' + b + '，实际 ' + a);
}

/* ------------------------------------------------------- 测试框架 */

const tests = [];
function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------ 用例 */

test('空 contentChanges 事件被识别出来（保存时的未保存标记变化）', () => {
  // 保存时 VS Code 会额外触发一次 onDidChangeTextDocument，contentChanges 为空
  const emptyEvent = { document: { uri: 'x' }, contentChanges: [] };
  eq(isEmptyContentChange(emptyEvent), true, '空事件应被识别');
  eq(isRealTextChange(emptyEvent), false, '空事件不是真的文本改动');

  const realEvent = { document: { uri: 'x' }, contentChanges: [{ text: 'a' }] };
  eq(isEmptyContentChange(realEvent), false, '有内容变更时不是空事件');
  eq(isRealTextChange(realEvent), true, '有内容变更时是真改动');

  // 异常输入也不能炸
  eq(isRealTextChange(null), false);
  eq(isRealTextChange({}), false);
  eq(isEmptyContentChange(undefined), true);
});

test('computeMinimalEdit：无变化返回 null', () => {
  eq(computeMinimalEdit('abc', 'abc'), null, '相同文本没有编辑');
  eq(computeMinimalEdit('', ''), null, '空文本也没有编辑');
});

test('computeMinimalEdit：插入', () => {
  const e = computeMinimalEdit('hello world', 'hello brave world');
  deepEq(e, { startOffset: 6, endOffset: 6, text: 'brave ' }, '插入 brave ');
});

test('computeMinimalEdit：删除', () => {
  const e = computeMinimalEdit('abcdef', 'abdef');
  deepEq(e, { startOffset: 2, endOffset: 3, text: '' }, '删掉 c');
});

test('computeMinimalEdit：替换', () => {
  const e = computeMinimalEdit('abcdef', 'abXdef');
  deepEq(e, { startOffset: 2, endOffset: 3, text: 'X' }, 'c 换成 X');
});

test('computeMinimalEdit：全量替换', () => {
  const e = computeMinimalEdit('abc', 'xyz');
  deepEq(e, { startOffset: 0, endOffset: 3, text: 'xyz' }, '整体换掉');
  const e2 = computeMinimalEdit('abc', '');
  deepEq(e2, { startOffset: 0, endOffset: 3, text: '' }, '清空全文');
  const e3 = computeMinimalEdit('', 'abc');
  deepEq(e3, { startOffset: 0, endOffset: 0, text: 'abc' }, '空→有');
});

test('computeMinimalEdit：公共前后缀裁剪（含中文，按 UTF-16 码元）', () => {
  const e = computeMinimalEdit('前缀内容后缀', '前缀改后缀');
  deepEq(e, { startOffset: 2, endOffset: 4, text: '改' }, '只替换中间一个字');
});

test('增量改动：应用后文本正确', () => {
  eq(applyIncrementalChange('hello world', { startOffset: 6, deleteCount: 0, text: 'brave ' }), 'hello brave world', '纯插入');
  eq(applyIncrementalChange('abcdef', { startOffset: 2, deleteCount: 1, text: 'X' }), 'abXdef', '替换');
  eq(applyIncrementalChange('abcdef', { startOffset: 2, deleteCount: 2, text: '' }), 'abef', '删除');
  eq(applyIncrementalChange('abcdef', { startOffset: 0, deleteCount: 6, text: '' }), '', '清空');
  // endOffset 形式
  eq(applyIncrementalChange('abcdef', { startOffset: 2, endOffset: 4, text: 'ZZ' }), 'abZZef', 'endOffset 形式');
  // 越界要夹紧，不能炸
  eq(applyIncrementalChange('abc', { startOffset: 99, deleteCount: 5, text: 'x' }), 'abcx', '越界夹紧');
  eq(applyIncrementalChange('abc', { startOffset: -3, deleteCount: 1, text: 'x' }), 'xbc', '负偏移夹紧');
});

test('增量改动：多段按偏移从后往前应用', () => {
  const out = applyIncrementalChanges('abcdef', [
    { startOffset: 0, deleteCount: 1, text: 'A' },
    { startOffset: 5, deleteCount: 1, text: 'F' },
  ]);
  eq(out, 'AbcdeF', '两段都应用上了');
});

test('串行队列：慢往返（200ms）下连续提交 5 次，最终文本是最后一次的', async () => {
  const applied = [];
  const q = createSerialQueue({
    latency: 200,
    apply: async (text) => {
      applied.push(text);
    },
  });
  for (let i = 1; i <= 5; i++) {
    q.submit('v' + i);
  }
  await q.flush();
  eq(applied[applied.length - 1], 'v5', '最终应用的是最后一份');
  ok(applied.length < 5, '中间的中间态不应该逐个应用，实际应用了 ' + applied.length + ' 次');
  eq(q.hasPending(), false, '刷完后没有待处理的了');
});

test('串行队列：同一时刻只有一个在飞', async () => {
  let inflight = 0;
  let maxInflight = 0;
  const q = createSerialQueue({
    latency: 20,
    apply: async () => {
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      await sleep(10);
      inflight--;
    },
  });
  q.submit('a');
  q.submit('b');
  q.submit('c');
  await q.flush();
  eq(maxInflight, 1, '同时最多只有一个 apply 在跑');
  eq(inflight, 0, '结束时没有在跑的');
});

test('串行队列：等待期间只保留最新的一份', async () => {
  const applied = [];
  const q = createSerialQueue({
    latency: 50,
    apply: async (text) => {
      applied.push(text);
    },
  });
  q.submit('first');
  await sleep(10); // first 已在飞
  q.submit('second');
  q.submit('third');
  q.submit('fourth');
  await q.flush();
  eq(applied.length, 2, '只应用了「在飞的那份」和「最后一份」');
  eq(applied[0], 'first');
  eq(applied[1], 'fourth');
});

test('串行队列：hasPending 能看出还有没有待处理', async () => {
  const q = createSerialQueue({
    latency: 30,
    apply: async () => {
      await sleep(5);
    },
  });
  eq(q.hasPending(), false, '一开始没有待处理');
  q.submit('x');
  eq(q.hasPending(), true, '提交后有待处理');
  await q.flush();
  eq(q.hasPending(), false, 'flush 之后没有待处理');
});

test('串行队列：flush 会把待处理的写出去并等待完成', async () => {
  const applied = [];
  const q = createSerialQueue({
    latency: 30,
    apply: async (text) => {
      applied.push(text);
    },
  });
  q.submit('pending-1');
  await q.flush();
  deepEq(applied, ['pending-1'], 'flush 之后待处理的确实写出去了');
  eq(q.isIdle(), true, 'flush 之后队列空闲');
});

test('串行队列：apply 抛错不会卡死队列', async () => {
  const q = createSerialQueue({
    apply: async () => {
      throw new Error('boom');
    },
  });
  q.submit('x');
  await q.flush();
  ok(q.error() instanceof Error, '错误被记录下来');
  eq(q.hasPending(), false, '出错后队列不卡');
});

test('串行队列：flush 等到 in-flight 的 apply 真正结束（同步早退也不提前 resolve）', async () => {
  const applied = [];
  let finished = 0;
  const q = createSerialQueue({
    latency: 60,
    apply: async (text) => {
      applied.push(text);
      /* 模拟 extension.js：cur === newText 时同步早退，不等待 */
      if (text === 'same') return;
      finished++;
    },
  });
  q.submit('same');
  await q.flush();
  eq(finished, 0, '早退的 apply 不应写入');
  eq(applied.length, 1, 'apply 被调用一次');
  eq(q.hasPending(), false, 'flush 后没有待处理的');
  eq(q.isIdle(), true, 'flush 后真正空闲');
});

test('串行队列：pending 被新 submit 覆盖后最终仍只保证最新一份', async () => {
  const applied = [];
  /** @type {Array<(value?: unknown) => void>} */
  const releasers = [];
  const blocker = new Promise((r) => {
    releasers.push(r);
  });
  const q = createSerialQueue({
    apply: async (text) => {
      applied.push(text);
      if (text === 'A') await blocker;
    },
  });
  q.submit('A');
  await sleep(0);
  q.submit('AB');
  q.submit('A');
  releasers.forEach((fn) => fn());
  await q.flush();
  eq(applied[applied.length - 1], 'A', '最终文本是最新提交的 A');
  ok(applied.length < 3, '等待期间的中间态可被合并');
  eq(q.hasPending(), false, 'flush 后空闲');
});

test('CRLF：normalizeEol/fromLf 往返与最小替换', () => {
  eq(normalizeEol('a\r\nb\r\n'), 'a\nb\n', 'CRLF 归一化到 LF');
  eq(fromLf('a\nb\n', 2), 'a\r\nb\r\n', 'LF 按 CRLF 还原');
  const doc = '第一行\r\n第二行\r\n第三行\r\n';
  const incoming = '第一行\n第二行改\n第三行\n';
  const edit = computeMinimalEditForDocument(doc, incoming, 2);
  ok(edit, 'CRLF 文档的一次编辑应产生最小替换');
  eq(edit.startOffset > 0, true, '替换不应从文首开始（不是整篇替换）');
  const before = doc.slice(0, edit.startOffset) + edit.text + doc.slice(edit.endOffset);
  eq(before, '第一行\r\n第二行改\r\n第三行\r\n', '写回后保留 CRLF 且只改目标字符');
  eq(normalizeEol(before), normalizeEol(incoming), '两端 LF 归一化文本一致');
});

test('停顿检测：300ms 内的连续改动合并成一批', () => {
  let t = 1000;
  const b = createPauseBatcher({ thresholdMs: 300, now: () => t });
  b.push('a');
  t += 50;
  const r2 = b.push('b');
  eq(r2.newBatch, false, '50ms 后还在同一批');
  t += 200;
  const r3 = b.push('c');
  eq(r3.newBatch, false, '250ms 后还在同一批');
  t += 400; // 距上次改动 400ms > 300ms
  const r4 = b.push('d');
  eq(r4.newBatch, true, '超过 300ms 开新一批');
});

test('停顿检测：能查询这一批攒了多久、攒了多少字', () => {
  let t = 1000;
  const b = createPauseBatcher({ thresholdMs: 300, now: () => t });
  b.push('ab');
  t += 100;
  b.push('cde');
  t += 50;
  const info = b.getBatch();
  eq(info.chars, 5, '攒了 5 个字符');
  eq(info.count, 2, '攒了 2 次改动');
  eq(info.ageMs, 150, '这一批从第一次改动起 150ms');
  eq(info.idleMs, 50, '距上次改动 50ms');
  eq(b.isSettled(), false, '还没停顿够');
  t += 400;
  eq(b.isSettled(), true, '停顿够了，可以提交成一次 applyEdit');
  const done = b.commit();
  eq(done.chars, 5, '提交时记录了这一批的字数');
  eq(b.getBatch(), null, '提交后没有当前批次了');
});

test('停顿检测：分批统计', () => {
  let t = 0;
  const b = createPauseBatcher({ thresholdMs: 300, now: () => t });
  b.push('a');
  t += 400;
  b.push('b');
  t += 400;
  b.push('c');
  eq(b.batchCount(), 3, '开了 3 批');
});

/* ------------------------------------------------------------ 跑一遍 */

let passed = 0;
let pendingTests = tests.slice();
let index = 0;

async function run() {
  while (index < pendingTests.length) {
    const t = pendingTests[index++];
    const mark = failures.length;
    try {
      await t.fn();
    } catch (err) {
      fail('抛异常：' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : err));
    }
    if (failures.length === mark) {
      passed++;
      console.log('  ✓ ' + t.name);
    } else {
      console.error('  ✗ ' + t.name);
      for (const f of failures.slice(mark)) {
        console.error('      ' + f);
      }
    }
  }

  console.log('');
  if (failed === 0) {
    console.log('全部通过（' + passed + ' 项）');
    process.exit(0);
  }
  console.error(failed + ' 项断言失败');
  process.exit(1);
}

run();
