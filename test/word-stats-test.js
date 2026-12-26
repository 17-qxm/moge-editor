'use strict';

/**
 * word-stats-test.js —— 字数统计与「今日新增 / 每日目标」算法的自测
 *
 * 纯 Node，不依赖任何测试框架（断言也是自己写的）。
 * 用法：node test/word-stats-test.js
 *   全部通过 → 退出码 0
 *   有失败   → 退出码 1
 */

const {
  visibleText,
  countWords,
  dayKey,
  emptyDay,
  withFile,
  fileDelta,
  dailyDelta,
  dailyGain,
  totalWords,
  stateKey,
  staleKeys,
  loadDay,
  recordFile,
  readDailyGain,
  readFileGain,
  pruneOldDays,
  STATE_PREFIX,
} = require('../lib/word-stats.js');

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

/* ------------------------------------------------------------ 工具 */

/** 假的 globalState（Memento） */
function makeStore(initial) {
  const data = new Map();
  if (initial) for (const k of Object.keys(initial)) data.set(k, initial[k]);
  return {
    data: data,
    get(k) { return data.has(k) ? data.get(k) : undefined; },
    update(k, v) {
      if (v === undefined) data.delete(k);
      else data.set(k, v);
      return Promise.resolve();
    },
    keys() { return Array.from(data.keys()); },
  };
}

const URI_A = 'file:///w/第一章.md';
const URI_B = 'file:///w/第二章.md';

/* ------------------------------------------------------------ 用例 */

test('可见文本：链接地址被去掉，链接文字留下', () => {
  const text = '看这个 [示例网站](https://example.com/a/b?x=1) 不错';
  const scan = require('../lib/markdown.js').scan(text);
  const vis = visibleText(text, scan);
  ok(vis.indexOf('example.com') === -1, '链接地址不应出现在可见文本里：' + vis);
  ok(vis.indexOf('示例网站') !== -1, '链接文字应保留：' + vis);
  eq(countWords(text, scan), 9, '字数按「看这个 示例网站 不错」= 9 个汉字');
});

test('可见文本：图片的地址和 alt 一起算可见部分', () => {
  const text = '![图](i.png)';
  const scan = require('../lib/markdown.js').scan(text);
  const vis = visibleText(text, scan);
  ok(vis.indexOf('i.png') === -1, '图片地址不应出现：' + vis);
  eq(countWords(text, scan), 1, '图片 alt「图」算 1 个字');
});

test('可见文本：没有行内语法时原样返回', () => {
  eq(visibleText('普通文字', null), '普通文字', '没有 scan 时原样返回');
  eq(visibleText('普通文字', { inlines: [] }), '普通文字', '没有行内语法时原样返回');
  eq(countWords('普通文字', { inlines: [] }), 4, '四个字');
});

test('统一口径：链接地址不再被算进字数（扩展侧与面板一致）', () => {
  const withLink = '**粗体** [链接](https://a-very-long-domain-name.com/path)';
  const scan = require('../lib/markdown.js').scan(withLink);
  eq(countWords(withLink, scan), 4, '粗体 2 字 + 链接文字 2 字，地址不计');
});

test('每日状态：基准只在当天第一次遇到该文件时定下', () => {
  let day = emptyDay('2026-12-26');
  day = withFile(day, URI_A, 100);
  eq(fileDelta(day, URI_A), 0, '刚打开时净增为 0');
  day = withFile(day, URI_A, 150);
  eq(fileDelta(day, URI_A), 50, '加了 50 字');
  eq(dailyGain(day), 50, '当天总净增 50');
});

test('净增：删字再撤销不会虚增（基准不跟着下降）', () => {
  let day = emptyDay('2026-12-26');
  day = withFile(day, URI_A, 1000);
  /* 删掉 1000 字 */
  day = withFile(day, URI_A, 0);
  eq(fileDelta(day, URI_A), -1000, '删光后净增是 -1000');
  eq(dailyGain(day), 0, '负数显示为 0');
  /* 撤销 —— 字数回来了，但不该算成「新增 1000」 */
  day = withFile(day, URI_A, 1000);
  eq(fileDelta(day, URI_A), 0, '撤销后净增回到 0');
  eq(dailyGain(day), 0, '撤销后今日新增仍然是 0');
});

test('净增：多文件的净增相加', () => {
  let day = emptyDay('2026-12-26');
  day = withFile(day, URI_A, 200);
  day = withFile(day, URI_B, 300);
  day = withFile(day, URI_A, 250);
  day = withFile(day, URI_B, 260);
  eq(dailyDelta(day), 10, 'A +50、B -40，合计 +10');
  eq(dailyGain(day), 10, '显示 10');
  eq(totalWords(day), 510, '当天文件字数合计 510');
});

test('总和为负时按 0 显示', () => {
  let day = emptyDay('2026-12-26');
  day = withFile(day, URI_A, 100);
  day = withFile(day, URI_B, 100);
  day = withFile(day, URI_A, 80);
  day = withFile(day, URI_B, 90);
  eq(dailyDelta(day), -30, '合计是 -30');
  eq(dailyGain(day), 0, '显示 0');
});

test('同一个文件开两个标签不会重复计数', () => {
  let day = emptyDay('2026-12-26');
  /* 标签一：打开 100 字 */
  day = withFile(day, URI_A, 100);
  /* 标签二：同一个文件，同样 100 字 —— 仍然只有一条记录 */
  day = withFile(day, URI_A, 100);
  eq(Object.keys(day.files).length, 1, '只有一个文件条目');
  eq(dailyGain(day), 0, '不会因为开两个标签而多算');
  /* 两个标签一起改到 130 */
  day = withFile(day, URI_A, 130);
  day = withFile(day, URI_A, 130);
  eq(dailyGain(day), 30, '净增只算一次：+30');
});

test('跨天自动重置：新的一天基准重算', () => {
  const store = makeStore();
  recordFile(store, '2026-12-26', URI_A, 100);
  recordFile(store, '2026-12-26', URI_A, 300);
  eq(readDailyGain(store, '2026-12-26'), 200, '26 号净增 200');
  /* 27 号第一次打开这个文件：基准 = 现在的字数 */
  recordFile(store, '2026-12-27', URI_A, 300);
  eq(readDailyGain(store, '2026-12-27'), 0, '新的一天从 0 开始');
  eq(readDailyGain(store, '2026-12-26'), 200, '26 号的数据仍然保留');
  recordFile(store, '2026-12-27', URI_A, 350);
  eq(readDailyGain(store, '2026-12-27'), 50, '27 号净增 50');
});

test('每天只用一个 globalState 键，不会每文件每天新增键', () => {
  const store = makeStore();
  const d = '2026-12-26';
  recordFile(store, d, URI_A, 10);
  recordFile(store, d, URI_B, 20);
  recordFile(store, d, URI_A, 30);
  recordFile(store, d, URI_B, 40);
  const keys = store.keys();
  eq(keys.length, 1, '只有一个键，实际 ' + JSON.stringify(keys));
  eq(keys[0], stateKey(d), '键就是当天的那个');
  ok(keys[0].indexOf(STATE_PREFIX) === 0, '键带前缀');
  eq(keys[0].indexOf(URI_A), -1, '键里不含文件 uri');
});

test('存盘的数据结构：{ date, files: { uri: { baseline, current } } }', () => {
  const store = makeStore();
  recordFile(store, '2026-12-26', URI_A, 100);
  recordFile(store, '2026-12-26', URI_A, 130);
  const raw = store.get(stateKey('2026-12-26'));
  eq(raw.date, '2026-12-26', '有日期');
  deepEq(Object.keys(raw.files), [URI_A], '只有当天碰过的文件');
  deepEq(raw.files[URI_A], { baseline: 100, current: 130 }, '基准 100、当前 130');
});

test('清理：只保留最近 N 天的键', () => {
  const store = makeStore();
  store.update(stateKey('2026-12-01'), { date: '2026-12-01', files: {} });
  store.update(stateKey('2026-12-20'), { date: '2026-12-20', files: {} });
  store.update(stateKey('2026-12-26'), { date: '2026-12-26', files: {} });
  store.update('moge-other-key', 1);
  const removed = pruneOldDays(store, 5, '2026-12-26');
  deepEq(removed, [stateKey('2026-12-01'), stateKey('2026-12-20')], '过期两天的键被删');
  ok(store.keys().indexOf(stateKey('2026-12-26')) !== -1, '当天的键留着');
  ok(store.keys().indexOf(stateKey('2026-12-20')) === -1, '超出保留天数的键被删');
  ok(store.keys().indexOf('moge-other-key') !== -1, '别的键不动');
});

test('清理：staleKeys 是纯函数，只认本模块的键', () => {
  const keys = ['moge-daily:2026-12-01', 'moge-daily:2026-12-26', 'moge-daily:xx', 'other:1'];
  deepEq(staleKeys(keys, ['2026-12-26']), ['moge-daily:2026-12-01'], '只有过期日期键会被挑出来');
});

test('readFileGain / readDailyGain：按 uri 读单个文件的净增', () => {
  const store = makeStore();
  recordFile(store, '2026-12-26', URI_A, 100);
  recordFile(store, '2026-12-26', URI_B, 100);
  recordFile(store, '2026-12-26', URI_A, 160);
  recordFile(store, '2026-12-26', URI_B, 120);
  eq(readFileGain(store, '2026-12-26', URI_A), 60, 'A 净增 60');
  eq(readFileGain(store, '2026-12-26', URI_B), 20, 'B 净增 20');
  eq(readDailyGain(store, '2026-12-26'), 80, '合计 80');
});

test('loadDay：没有记录的那天返回空的一天', () => {
  const store = makeStore();
  const day = loadDay(store, '2026-12-26');
  eq(day.date, '2026-12-26', '日期对');
  deepEq(day.files, {}, '没有文件');
  eq(dailyGain(day), 0, '净增 0');
});

test('dayKey：本地日期，零填充', () => {
  eq(dayKey(new Date(2026, 0, 5, 12, 0, 0)), '2026-01-05', '一月五日');
  eq(dayKey(new Date(2026, 11, 26, 23, 30, 0)), '2026-12-26', '十二月二十六日');
});

/* ------------------------------------------------------------ 跑一遍 */

let passed = 0;
for (const t of tests) {
  const mark = failures.length;
  try {
    t.fn();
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
