'use strict';

/**
 * markdown-test.js —— Markdown 扫描器的自测
 *
 * 纯 Node，不依赖任何测试框架（断言也是自己写的）。
 * 用法：node test/markdown-test.js
 *   全部通过 → 退出码 0
 *   有失败   → 退出码 1
 */

const { scan, lineMarkers } = require('../lib/markdown.js');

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

/* ------------------------------------------------------------ 用例 */

test('空输入返回空结果', () => {
  const r = scan('');
  deepEq(r.blocks, [], 'blocks 应为空');
  deepEq(r.inlines, [], 'inlines 应为空');
  deepEq(scan('\n\n\n').blocks, [], '只有空行也没有块');
});

test('标题：六个层级、marker 是井号加空格', () => {
  const text = '# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6\n';
  const r = scan(text);
  eq(r.blocks.length, 6, '应有六个标题块');
  eq(r.inlines.length, 0, '标题里没有行内语法');
  for (let i = 0; i < 6; i++) {
    const b = r.blocks[i];
    const hashes = '#'.repeat(i + 1);
    const title = 'h' + (i + 1);
    const at = text.indexOf(hashes + ' ' + title);
    eq(b.type, 'heading', '第 ' + (i + 1) + ' 个块是标题');
    eq(b.level, i + 1, '第 ' + (i + 1) + ' 个块的层级');
    eq(b.line, i + 1, '第 ' + (i + 1) + ' 个块的行号');
    eq(b.start, at, '第 ' + (i + 1) + ' 个块的起始偏移');
    eq(b.end, at + hashes.length + 1 + title.length, '第 ' + (i + 1) + ' 个块的结束偏移');
    eq(b.marker.start, at, 'marker 起点是井号');
    eq(b.marker.end, at + hashes.length + 1, 'marker 终点是井号加空格');
  }
});

test('标题：行首最多 3 个空格也算标题，七个井号不算', () => {
  const r = scan('   ### 三级\n');
  eq(r.blocks.length, 1, '只有一个块');
  eq(r.blocks[0].type, 'heading', '是标题');
  eq(r.blocks[0].level, 3, '层级是 3');
  eq(r.blocks[0].marker.start, 3, 'marker 从井号开始');
  eq(r.blocks[0].marker.end, 7, 'marker 是 "### "');

  const r2 = scan('####### 七个\n');
  eq(r2.blocks[0].type, 'paragraph', '七个井号不算标题');
});

test('围栏代码块：语言、整体成块、内部不识别行内语法', () => {
  const text = '```js\nconst a = **bold**;\n```\n';
  const r = scan(text);
  eq(r.blocks.length, 1, '只有一个块');
  const b = r.blocks[0];
  eq(b.type, 'code', '是代码块');
  eq(b.info, 'js', '语言是 js');
  eq(b.line, 1, '行号');
  eq(b.start, 0, '起始偏移');
  eq(b.end, text.indexOf('```', 5) + 3, '结束偏移在闭围栏末尾');
  eq(b.marker.start, 0, 'marker 起点');
  eq(b.marker.end, 5, 'marker 是开围栏那一行');
  eq(r.inlines.length, 0, '代码块里一个字都不能当行内语法');
});

test('围栏代码块：波浪号、没闭合', () => {
  const r = scan('~~~python\nx = 1\n');
  eq(r.blocks.length, 1, '只有一个块');
  eq(r.blocks[0].type, 'code', '是代码块');
  eq(r.blocks[0].info, 'python', '语言是 python');
  eq(r.blocks[0].end, 15, '没闭合就一直到文末最后一个非空行');

  const r2 = scan('```\n**粗**\n');
  eq(r2.inlines.length, 0, '没闭合的围栏里也不识别行内语法');
});

test('代码块前后的普通文本照常识别行内语法', () => {
  const r = scan('**粗**\n\n```\n**也是粗**\n```\n\n*斜*\n');
  eq(r.inlines.length, 2, '只有代码块外面那两处');
  eq(r.inlines[0].type, 'bold', '第一处是粗体');
  eq(r.inlines[1].type, 'italic', '第二处是斜体');
});

test('引用：嵌套引用只算一个块', () => {
  const text = '> 外层\n> > 内层\n>  回来\n';
  const r = scan(text);
  eq(r.blocks.length, 1, '连续的引用行合成一个块');
  const b = r.blocks[0];
  eq(b.type, 'quote', '是引用');
  eq(b.start, 0, '起始偏移');
  eq(b.end, text.length - 1, '结束偏移在最后一行末尾');
  eq(b.marker.start, 0, 'marker 起点');
  eq(b.marker.end, 2, 'marker 是大于号加空格');
});

test('列表：无序、有序各自成块', () => {
  const text = '- 甲\n- 乙\n\n1. 一\n2. 二\n';
  const r = scan(text);
  eq(r.blocks.length, 2, '无序一个块、有序一个块');
  eq(r.blocks[0].type, 'list', '第一个是列表');
  eq(r.blocks[0].ordered, false, '第一个是无序');
  eq(r.blocks[0].start, 0, '起始偏移');
  eq(r.blocks[0].end, text.indexOf('\n\n'), '结束在最后一项末尾');
  eq(r.blocks[0].marker.start, 0, 'marker 起点');
  eq(r.blocks[0].marker.end, 2, 'marker 是 "- "');
  eq(r.blocks[1].type, 'list', '第二个是列表');
  eq(r.blocks[1].ordered, true, '第二个是有序');
  eq(r.blocks[1].marker.start, text.indexOf('1. '), 'marker 起点');
  eq(r.blocks[1].marker.end, text.indexOf('1. ') + 3, 'marker 是 "1. "');
});

test('列表：星号和加号也算列表项', () => {
  const r = scan('* 甲\n+ 乙\n');
  eq(r.blocks.length, 1, '连续的列表行合成一个块');
  eq(r.blocks[0].type, 'list', '是列表');
  eq(r.blocks[0].ordered, false, '无序');
});

test('分隔线：三个减号、星号、下划线', () => {
  const r = scan('---\n\n***\n\n___\n');
  eq(r.blocks.length, 3, '三行分隔线');
  for (let i = 0; i < 3; i++) {
    eq(r.blocks[i].type, 'rule', '第 ' + (i + 1) + ' 个是分隔线');
  }
});

test('表格：表头加分隔行算一个块', () => {
  const text = '| a | b |\n| --- | --- |\n| 1 | 2 |\n';
  const r = scan(text);
  eq(r.blocks.length, 1, '只有一个块');
  const b = r.blocks[0];
  eq(b.type, 'table', '是表格');
  eq(b.start, 0, '起始偏移');
  eq(b.end, text.length - 1, '结束在表格最后一行末尾');
  eq(b.marker.start, text.indexOf('| --- | --- |'), 'marker 是分隔行');
  eq(b.marker.end, text.indexOf('| --- | --- |') + 13, 'marker 终点');
});

test('表格：没有分隔行就不算表格', () => {
  const r = scan('| a | b |\n| 1 | 2 |\n');
  eq(r.blocks.length, 1, '合成一个块');
  eq(r.blocks[0].type, 'paragraph', '按段落处理');
});

test('行内：粗体、斜体、删除线、行内代码、链接、图片', () => {
  const text = '**粗** *斜* ~~删~~ `码` [链](http://a) ![图](i.png)\n';
  const r = scan(text);
  eq(r.inlines.length, 6, '六处行内语法');
  deepEq(
    r.inlines.map((x) => x.type),
    ['bold', 'italic', 'strike', 'code', 'link', 'image'],
    '类型顺序'
  );

  const bold = r.inlines[0];
  eq(bold.start, text.indexOf('粗'), '粗体内容起点');
  eq(bold.end, text.indexOf('粗') + 1, '粗体内容终点');
  eq(bold.markerStart, text.indexOf('**'), '粗体 marker 起点');
  eq(bold.markerEnd, text.indexOf('**') + 5, '粗体 marker 是整段语法');

  const strike = r.inlines[2];
  eq(strike.markerStart, text.indexOf('~~'), '删除线 marker 起点');
  eq(strike.markerEnd, text.indexOf('~~') + 5, '删除线 marker 终点');

  const code = r.inlines[3];
  eq(code.start, text.indexOf('码'), '行内代码内容起点');
  eq(code.end, code.start + 1, '行内代码内容终点');
  eq(code.markerStart, text.indexOf('`'), '行内代码 marker 起点');
  eq(code.markerEnd, code.markerStart + 3, '行内代码 marker 终点');

  const link = r.inlines[4];
  eq(link.url, 'http://a', '链接地址');
  eq(link.start, text.indexOf('链'), '链接文字起点');
  eq(link.end, link.start + 1, '链接文字终点');
  eq(link.markerStart, text.indexOf('['), '链接 marker 起点');
  eq(link.markerEnd, text.indexOf(')') + 1, '链接 marker 是整段语法');

  const image = r.inlines[5];
  eq(image.url, 'i.png', '图片地址');
  eq(image.start, text.indexOf('图'), '图片文字起点');
  eq(image.markerStart, text.indexOf('!'), '图片 marker 从感叹号开始');
  eq(image.markerEnd, text.lastIndexOf(')') + 1, '图片 marker 到右括号结束');
});

test('行内：双下划线是粗体、单下划线是斜体', () => {
  const r = scan('__粗__ _斜_\n');
  eq(r.inlines.length, 2, '两处');
  eq(r.inlines[0].type, 'bold', '双下划线是粗体');
  eq(r.inlines[1].type, 'italic', '单下划线是斜体');
});

test('行内：下划线在词内不算语法', () => {
  eq(scan('snake_case_name\n').inlines.length, 0, 'snake_case 不算斜体');
  eq(scan('_斜体_\n').inlines.length, 1, '独立的下划线是斜体');
});

test('行内：语法不能跨行', () => {
  /* CommonMark：强调可以跨软换行（行内代码 / 链接不行） */
  const b = scan('**粗\n体**\n').inlines[0];
  eq(scan('**粗\n体**\n').inlines.length, 1, '跨行的粗体算粗体');
  eq(b && b.type, 'bold', '跨行的粗体类型');
  eq(b && b.markerStart, 0, '跨行粗体的标记起点');
  eq(b && b.markerEnd, '**粗\n体**'.length, '跨行粗体的标记终点');
  eq(scan('`代码\n结束`\n').inlines.length, 0, '跨行的行内代码不算');
  eq(scan('[链\n接](http://a)\n').inlines.length, 0, '跨行的链接不算');
});

test('转义：反斜杠转义的字符不当语法', () => {
  const r = scan('\\*不是斜体\\* 而 \\`不是代码\\` 与 \\[不是链接\\]\n');
  eq(r.inlines.length, 0, '转义后没有行内语法');
  eq(r.blocks.length, 1, '整行还是一个段落');
});

test('未闭合的标记按普通文本处理', () => {
  eq(scan('**没闭合\n').inlines.length, 0, '没闭合的粗体');
  eq(scan('*没闭合\n').inlines.length, 0, '没闭合的斜体');
  eq(scan('~~没闭合\n').inlines.length, 0, '没闭合的删除线');
  eq(scan('`没闭合\n').inlines.length, 0, '没闭合的行内代码');
  eq(scan('[没闭合\n').inlines.length, 0, '没闭合的链接');
  eq(scan('![没闭合\n').inlines.length, 0, '没闭合的图片');
});

test('段落：连续非空行合成一个块，空行分开', () => {
  const text = '第一段\n第二段\n\n另一段\n';
  const r = scan(text);
  eq(r.blocks.length, 2, '两个段落');
  eq(r.blocks[0].type, 'paragraph', '第一个是段落');
  eq(r.blocks[0].start, 0, '起始偏移');
  eq(r.blocks[0].end, text.indexOf('\n\n'), '结束在第二行末尾');
  eq(r.blocks[1].type, 'paragraph', '第二个是段落');
  eq(r.blocks[1].start, text.indexOf('另'), '第二个段落的起点');
  eq(r.blocks[1].marker, null, '段落没有标记');
});

test('段落会被别的块开头打断', () => {
  const r = scan('文字\n# 标题\n');
  eq(r.blocks.length, 2, '段落 + 标题');
  eq(r.blocks[0].type, 'paragraph', '先是段落');
  eq(r.blocks[1].type, 'heading', '后是标题');
});

test('块覆盖全文：非空行的每个字符恰好属于一个块', () => {
  const text = [
    '# 标题',
    '',
    '段落 **粗体** 与 `代码`',
    '',
    '- 项一',
    '- 项二',
    '',
    '> 引用',
    '> > 嵌套',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '---',
    '',
    '结束',
    '',
  ].join('\n');
  const r = scan(text);

  const owner = new Array(text.length).fill(-1);
  for (let bi = 0; bi < r.blocks.length; bi++) {
    const b = r.blocks[bi];
    ok(b.start <= b.end, '块的起止顺序不对：' + bi);
    for (let i = b.start; i < b.end; i++) {
      if (owner[i] !== -1) {
        fail('第 ' + i + ' 个字符被两个块覆盖了');
        continue;
      }
      owner[i] = bi;
    }
  }

  const lines = text.split('\n');
  let at = 0;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (line.trim() !== '') {
      for (let i = 0; i < line.length; i++) {
        if (owner[at + i] === -1) {
          fail('第 ' + (li + 1) + ' 行第 ' + (i + 1) + ' 个字符（偏移 ' + (at + i) + '）没人管');
        }
      }
    }
    at += line.length + 1;
  }
});

test('附加导出 lineMarkers：给出每行要隐藏的标记', () => {
  deepEq(lineMarkers('- 项'), [{ start: 0, end: 2 }], '列表行');
  deepEq(lineMarkers('> 引用'), [{ start: 0, end: 2 }], '引用行');
  deepEq(lineMarkers('```js'), [{ start: 0, end: 5 }], '围栏行');
  deepEq(lineMarkers('```'), [{ start: 0, end: 3 }], '闭围栏行');
  deepEq(lineMarkers('普通文字'), [], '普通行没有标记');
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
