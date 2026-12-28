'use strict';

/**
 * markdown-test.js —— Markdown 扫描器的自测
 *
 * 纯 Node，不依赖任何测试框架（断言也是自己写的）。
 * 用法：node test/markdown-test.js
 *   全部通过 → 退出码 0
 *   有失败   → 退出码 1
 */

const { scan, lineMarkers, isPlainParagraph, scanLines, describeOffset } = require('../lib/markdown.js');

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

test('标题：井号后必须有空格，#标题 不算标题', () => {
  /*
   * CommonMark：井号后面必须是空格 / 制表符，或者行尾。
   * 所以 '#标题' 是普通文字 —— 这样标题记号永远是「井号 + 空格」，
   * 不会出现「只有一个井号」的记号。
   */
  const r = scan('#标题\n');
  eq(r.blocks.length, 1, '只有一个块');
  eq(r.blocks[0].type, 'paragraph', '#标题 不是标题，是普通段落');

  const r2 = scan('# 标题\n');
  eq(r2.blocks[0].type, 'heading', '有空格的是标题');
  eq(r2.blocks[0].marker.end - r2.blocks[0].marker.start, 2, '记号是「# 」两个字符');

  /* 制表符也算分隔 */
  const r3 = scan('#\t标题\n');
  eq(r3.blocks[0].type, 'heading', '制表符也算分隔');

  /* 行尾的井号（后面没东西）算标题，但记号只有井号 */
  const r4 = scan('#\n');
  eq(r4.blocks[0].type, 'heading', '光一个井号也算标题');
  eq(r4.blocks[0].marker.end - r4.blocks[0].marker.start, 1, '记号只有一个井号');

  /* 井号后面是别的字符一律不算标题 */
  eq(scan('##x\n').blocks[0].type, 'paragraph', '##x 不是标题');
  eq(scan('#-x\n').blocks[0].type, 'paragraph', '#-x 不是标题');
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
  deepEq(
    lineMarkers('> > 内层'),
    [{ start: 0, end: 2 }, { start: 2, end: 4 }],
    '嵌套引用逐层给：每层一个 >（含其后的空格）'
  );
  deepEq(
    lineMarkers('> > > 最深'),
    [{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 6 }],
    '三层嵌套引用给三段'
  );
  deepEq(lineMarkers('>>紧贴'), [{ start: 0, end: 1 }, { start: 1, end: 2 }], '紧贴的两个 > 也算两层');
  deepEq(lineMarkers('```js'), [{ start: 0, end: 5 }], '围栏行');
  deepEq(lineMarkers('```'), [{ start: 0, end: 3 }], '闭围栏行');
  deepEq(lineMarkers('普通文字'), [], '普通行没有标记');
});

/* ------------------------------------------------ 语法缺口：粗斜体 / 行内代码 / 链接标题 */

/** 把 hid 片段还原成字符，方便断言「藏的到底是哪几段」 */
function hideSegs(text, inl) {
  return inl.hide.map((p) => text.slice(p[0], p[1]));
}

test('强调：***粗斜*** 整段是粗斜体，首尾三个星号全藏', () => {
  const text = '***粗斜***\n';
  const r = scan(text);
  eq(r.inlines.length, 1, '只产生一条行内语法');
  const b = r.inlines[0];
  eq(b.type, 'bold italic', '类型是粗斜体（bold + italic）');
  eq(b.start, 3, '内容起点在三个星号之后');
  eq(b.end, 5, '内容终点在「粗斜」之后');
  eq(b.markerStart, 0, 'marker 从第一个星号开始');
  eq(b.markerEnd, 8, 'marker 到最后一个星号结束');
  deepEq(
    b.hide,
    [
      [0, 3],
      [5, 8],
    ],
    'hide 精确到偏移：前后各三个星号'
  );
  deepEq(hideSegs(text, b), ['***', '***'], '藏掉的是两段 ***');
  eq(text.slice(b.start, b.end), '粗斜', '留下的内容是「粗斜」');

  /* 下划线版也一样 */
  const t2 = '___粗斜___\n';
  const b2 = scan(t2).inlines[0];
  eq(b2.type, 'bold italic', '三下划线也是粗斜体');
  deepEq(hideSegs(t2, b2), ['___', '___'], '藏掉两段 ___');

  /* 退而求其次：开头三个、结尾两个 → 按粗体（前面多出来的 * 留着） */
  const t3 = '***粗**\n';
  const r3 = scan(t3);
  eq(r3.inlines.length, 1, '***粗** 也能成一条');
  eq(r3.inlines[0].type, 'bold', '等长 3 没闭合时退回按 2 个解析成粗体');
  deepEq(hideSegs(t3, r3.inlines[0]), ['**', '**'], '只藏两段 **，最前面的 * 留着');
});

test('行内代码：n 个反引号围起来的 code span，内部可以有更少的反引号', () => {
  const t1 = '``a ` b``\n';
  const r1 = scan(t1);
  eq(r1.inlines.length, 1, '一条行内代码');
  const c1 = r1.inlines[0];
  eq(c1.type, 'code', '类型是 code');
  eq(c1.start, 2, '内容起点在两个反引号之后');
  eq(c1.end, 7, '内容终点在闭合的两个反引号之前');
  eq(t1.slice(c1.start, c1.end), 'a ` b', '内容里带着一个反引号');
  eq(c1.markerEnd, 9, 'marker 到闭合的两个反引号之后');
  deepEq(hideSegs(t1, c1), ['``', '``'], '首尾各藏两个反引号，里面的那个留着');
  deepEq(
    c1.hide,
    [
      [0, 2],
      [7, 9],
    ],
    'hide 精确到偏移'
  );

  /* 内容只有一个反引号（被空格包着）：`` ` `` */
  const t2 = '`` ` ``\n';
  const c2 = scan(t2).inlines[0];
  eq(c2 && c2.type, 'code', '`` ` `` 也是行内代码');
  eq(t2.slice(c2.start, c2.end), '`', '内容是一个反引号（两端各去掉一个空格）');
  deepEq(hideSegs(t2, c2), ['``', '``'], '藏两段 ``');

  /* 三个反引号围起来、内部有两个反引号 */
  const t3 = '```x``y```\n';
  const c3 = scan(t3).inlines[0];
  eq(c3 && c3.type, 'code', '三个反引号也能围');
  eq(t3.slice(c3.start, c3.end), 'x``y', '内部两个反引号是字面量');
  deepEq(hideSegs(t3, c3), ['```', '```'], '藏两段 ```');

  /* 串长不一样的反引号只是字面量：`a `` b` 由单反引号配对，中间两个是内容 */
  const t4 = '`a `` b`\n';
  const r4 = scan(t4);
  eq(r4.inlines.length, 1, '单反引号配对，中间的两个反引号只是内容');
  eq(t4.slice(r4.inlines[0].start, r4.inlines[0].end), 'a `` b', '内容里带着两个反引号');
  deepEq(hideSegs(t4, r4.inlines[0]), ['`', '`'], '只藏两头的单个反引号');

  /* 真的没闭合（只有单反引号）还是不算 */
  eq(scan('``没闭合\n').inlines.length, 0, '两个反引号没闭合：不算行内代码');
});

test('链接：带标题时 url 不含标题，标题单独放在 title 里', () => {
  const t1 = '[文](https://example.com "标题")\n';
  const l1 = scan(t1).inlines[0];
  eq(l1.type, 'link', '是链接');
  eq(l1.url, 'https://example.com', 'url 是纯地址');
  eq(l1.title, '标题', '标题单独存');
  eq(t1.slice(l1.start, l1.end), '文', '链接文字不变');
  deepEq(hideSegs(t1, l1), ['[', ']', '(https://example.com "标题")'], '整段 (地址 "标题") 都要藏');

  const t2 = "[文](https://example.com '标题')\n";
  eq(scan(t2).inlines[0].url, 'https://example.com', '单引号标题：url 仍是纯地址');
  eq(scan(t2).inlines[0].title, '标题', '单引号标题也能取到');

  const t3 = '[文](https://example.com (标题))\n';
  eq(scan(t3).inlines[0].url, 'https://example.com', '圆括号标题：url 是纯地址');
  eq(scan(t3).inlines[0].title, '标题', '圆括号标题也能取到');

  /* 尖括号地址：里面可以有空格 */
  const t4 = '[文](<https://example.com/a b> "标题")\n';
  eq(scan(t4).inlines[0].url, 'https://example.com/a b', '尖括号地址保留空格、不含标题');
  eq(scan(t4).inlines[0].title, '标题', '尖括号地址 + 标题');

  /* 不带标题：url 原样，title 是空串 */
  const t5 = '[文](u)\n';
  eq(scan(t5).inlines[0].url, 'u', '无标题时 url 原样');
  eq(scan(t5).inlines[0].title, '', '无标题时 title 是空串');

  /* 图片同样适用 */
  const t6 = '[![图](i.png "图标题")](https://example.com "链接标题")\n';
  const r6 = scan(t6);
  eq(r6.inlines.length, 2, '徽章出 link + image');
  eq(r6.inlines[0].url, 'https://example.com', '外层 link 的 url 不含标题');
  eq(r6.inlines[0].title, '链接标题', '外层 link 的标题');
  eq(r6.inlines[1].url, 'i.png', '内层 image 的 url 不含标题');
  eq(r6.inlines[1].title, '图标题', '内层 image 的标题');
  deepEq(hideSegs(t6, r6.inlines[0]), ['[', ']', '(https://example.com "链接标题")'], '外层藏整段 (地址 "标题")');
  deepEq(hideSegs(t6, r6.inlines[1]), ['![', ']', '(i.png "图标题")'], '内层藏整段 (地址 "标题")');
});

/* ---------------------------------------------------------- 徽章相关 */

/** 把 hide 片段还原成字符，方便断言「藏的到底是哪几段」 */
function segs(text, hide) {
  return hide.map((p) => text.slice(p[0], p[1]));
}

test('徽章：链接里套图片，解析出一个 link 和一个 image', () => {
  const text = '[![alt](i.png)](https://href)\n';
  const r = scan(text);
  eq(r.inlines.length, 2, '徽章产生两条行内语法：外层 link + 内层 image');
  deepEq(
    r.inlines.map((x) => x.type),
    ['link', 'image'],
    '顺序是 link 在前、image 在后'
  );

  const link = r.inlines[0];
  const image = r.inlines[1];

  eq(link.url, 'https://href', 'link 的地址是外层的地址');
  eq(image.url, 'i.png', 'image 的地址是内层图片的地址');

  /* 外层 link 的三段：'['、']'、'(https://href)' */
  deepEq(
    link.hide,
    [
      [text.indexOf('['), text.indexOf('[') + 1],
      [text.indexOf('](https://href)'), text.indexOf('](https://href)') + 1],
      [text.indexOf('(https://href)'), text.indexOf('(https://href)') + '(https://href)'.length],
    ],
    'link.hide 精确到偏移'
  );
  deepEq(segs(text, link.hide), ['[', ']', '(https://href)'], 'link 藏的就是这三段');

  /* 内层 image 的三段：'!['、']'、'(i.png)' */
  deepEq(
    image.hide,
    [
      [text.indexOf('!['), text.indexOf('![') + 2],
      [text.indexOf('](i.png)'), text.indexOf('](i.png)') + 1],
      [text.indexOf('(i.png)'), text.indexOf('(i.png)') + '(i.png)'.length],
    ],
    'image.hide 精确到偏移'
  );
  deepEq(segs(text, image.hide), ['![', ']', '(i.png)'], 'image 藏的就是这三段');

  /* 两者不能互相覆盖，也不能漏掉 '(' 那一段 */
  ok(link.hide[1][0] === image.hide[2][1], "外层 ']' 紧接在内层 '(i.png)' 之后");
  ok(link.hide[2][0] === link.hide[1][1], "外层 '(https://href)' 紧接在外层 ']' 之后");

  /* children：link 里挂着那张 image */
  eq(link.children.length, 1, 'link 有一个子节点');
  eq(link.children[0].type, 'image', '子节点是图片');
  eq(link.children[0].url, 'i.png', '子节点的地址');
  deepEq(link.children[0].hide, image.hide, '子节点的 hide 和单独那条 image 一致');

  /* 关键：外层的 '](https://href)' 没有裸露成明文（老 bug 就是这里） */
  eq(text.slice(link.hide[2][0], link.hide[2][1]), '(https://href)', "外层 '](地址)' 被藏起来了");
  ok(link.markerEnd >= link.hide[2][1], 'markerEnd 覆盖到外层右括号之后');
});

test('徽章：真实场景的 wakatime 徽章行也能正确解析', () => {
  const url = 'https://wakatime.com/badge/user/915e5316-99c6-4563-a483-ef186cf000c9/project/018e705a-a1a7-409a-a849-3013485e6c8e.svg';
  const text = 'AstrBot 主仓库：[![wakatime](' + url + ')](' + url + ')\n';
  const r = scan(text);
  eq(r.inlines.length, 2, '一条 link + 一条 image');
  eq(r.inlines[0].type, 'link', '外层是 link');
  eq(r.inlines[1].type, 'image', '内层是 image');
  eq(r.inlines[0].url, url, '外层地址');
  eq(r.inlines[1].url, url, '内层图片地址');
  deepEq(
    segs(text, r.inlines[0].hide),
    ['[', ']', '(' + url + ')'],
    '外层藏三段'
  );
  deepEq(
    segs(text, r.inlines[1].hide),
    ['![', ']', '(' + url + ')'],
    '内层藏三段'
  );
});

test('徽章：同一行两个徽章，各自独立', () => {
  const text = '[![x](i.png)](u) 和 [![y](j.png)](v)\n';
  const r = scan(text);
  eq(r.inlines.length, 4, '两个徽章各出两条');
  deepEq(
    r.inlines.map((x) => x.type),
    ['link', 'image', 'link', 'image'],
    '顺序'
  );
  deepEq(r.inlines.map((x) => x.url), ['u', 'i.png', 'v', 'j.png'], '地址');
  deepEq(segs(text, r.inlines[0].hide), ['[', ']', '(u)'], '第一个徽章外层');
  deepEq(segs(text, r.inlines[2].hide), ['[', ']', '(v)'], '第二个徽章外层');
});

test('徽章：alt 为空、alt 带空格都正常', () => {
  const t1 = '[![](i.png)](u)\n';
  const r1 = scan(t1);
  eq(r1.inlines.length, 2, '空 alt 的徽章也有 link + image');
  eq(r1.inlines[0].url, 'u', '外层地址');
  eq(r1.inlines[1].url, 'i.png', '内层地址');
  eq(r1.inlines[1].start, r1.inlines[1].end, '空 alt：图片内容起止重合');
  deepEq(segs(t1, r1.inlines[0].hide), ['[', ']', '(u)'], '外层藏三段');
  deepEq(segs(t1, r1.inlines[1].hide), ['![', ']', '(i.png)'], '内层藏三段');

  const t2 = '[![a b](i.png)](u)\n';
  const r2 = scan(t2);
  eq(r2.inlines.length, 2, 'alt 带空格也有 link + image');
  eq(r2.inlines[1].start, t2.indexOf('a b'), 'alt 起点');
  eq(r2.inlines[1].end, t2.indexOf('a b') + 3, 'alt 终点');
  deepEq(segs(t2, r2.inlines[1].hide), ['![', ']', '(i.png)'], '内层藏三段');
});

test('徽章：不跨行 —— 跨行的部分不算徽章', () => {
  /* '[' 和内层图片被换行拆开：整个徽章不成语法 */
  const t1 = '[!\n[图](i.png)](u)\n';
  const r1 = scan(t1);
  eq(r1.inlines.length, 1, '没有徽章（外层 link 不成立），只有第二行那一个普通链接');
  eq(r1.inlines[0].type, 'link', '是普通链接');
  eq(r1.inlines[0].url, 'i.png', '地址是第二行图片那个');
  eq(r1.inlines[0].markerStart, t1.indexOf('[图]'), '起点在第二行');
  eq(r1.inlines[0].markerEnd, t1.indexOf('(i.png)') + '(i.png)'.length, '终点在第二行图片结束处');

  /* 外层 '](u)' 跑到下一行：徽章不成立，但内层图片仍然算图片 */
  const t2 = '[![a](i.png)\n](u)\n';
  const r2 = scan(t2);
  eq(r2.inlines.length, 1, '只有内层那张图片');
  eq(r2.inlines[0].type, 'image', '是图片');
  eq(r2.inlines[0].url, 'i.png', '地址');
  deepEq(segs(t2, r2.inlines[0].hide), ['![', ']', '(i.png)'], '图片藏三段');
  eq(r2.inlines[0].children.length, 0, '图片没有子节点');
});

test('徽章：只支持一层嵌套（两层嵌套的行为写死）', () => {
  /* 两层嵌套：[ [![a](1.png)](2.png) ](u)
     当前实现：外层 link 的文字是 '[![a](1.png)]'，
     只跳过第一层图片；第二个 '[' 没有被藏起来（已知限制，行为写死）。 */
  const text = '[[![a](1.png)](2.png)](u)\n';
  const r = scan(text);
  eq(r.inlines.length, 2, 'link + image 各一条');
  const link = r.inlines[0];
  const image = r.inlines[1];
  eq(link.type, 'link', '外层是 link');
  eq(link.url, '2.png', '外层地址是中间那层的图片地址');
  eq(image.type, 'image', '内层是 image');
  eq(image.url, '1.png', '内层地址是最里面那张图片');
  deepEq(segs(text, image.hide), ['![', ']', '(1.png)'], '最里层图片藏三段');
  deepEq(segs(text, link.hide), ['[', ']', '(2.png)'], '外层藏三段');
  /* 第二个 '['（下标 1）当前没有被藏 —— 记录现状 */
  eq(text[1], '[', "下标 1 处还留着一个 '['");
  eq(link.hide[0][1], 1, "外层只藏了下标 0 那一个 '['");
});

test('行内：独立的图片和普通链接的 hide 三段', () => {
  const text = '![图](i.png)\n';
  const r = scan(text);
  eq(r.inlines.length, 1, '一条');
  const image = r.inlines[0];
  eq(image.type, 'image', '是图片');
  eq(image.url, 'i.png', '地址');
  deepEq(
    image.hide,
    [
      [text.indexOf('!['), text.indexOf('![') + 2],
      [text.indexOf('](i.png)'), text.indexOf('](i.png)') + 1],
      [text.indexOf('(i.png)'), text.indexOf('(i.png)') + '(i.png)'.length],
    ],
    '图片 hide 精确到偏移'
  );
  deepEq(segs(text, image.hide), ['![', ']', '(i.png)'], '图片藏三段');

  const text2 = '[链](u)\n';
  const r2 = scan(text2);
  eq(r2.inlines.length, 1, '一条');
  const link = r2.inlines[0];
  eq(link.type, 'link', '是链接');
  eq(link.url, 'u', '地址');
  deepEq(
    link.hide,
    [
      [text2.indexOf('['), text2.indexOf('[') + 1],
      [text2.indexOf('](u)'), text2.indexOf('](u)') + 1],
      [text2.indexOf('(u)'), text2.indexOf('(u)') + '(u)'.length],
    ],
    '链接 hide 精确到偏移'
  );
  deepEq(segs(text2, link.hide), ['[', ']', '(u)'], '链接藏三段');
});

test('行内：强调也有 hide，藏掉两头的标记', () => {
  const text = '**粗**\n';
  const r = scan(text);
  eq(r.inlines.length, 1, '一条');
  const bold = r.inlines[0];
  eq(bold.type, 'bold', '是粗体');
  deepEq(
    bold.hide,
    [
      [text.indexOf('**'), text.indexOf('**') + 2],
      [text.indexOf('**') + 3, text.indexOf('**') + 5],
    ],
    '粗体 hide 是前后两段 **'
  );
  deepEq(segs(text, bold.hide), ['**', '**'], '藏的就是两个 **');

  const t2 = '~~删~~\n';
  const s2 = scan(t2).inlines[0];
  deepEq(segs(t2, s2.hide), ['~~', '~~'], '删除线也藏两段 ~~');

  const t3 = '*斜*\n';
  const s3 = scan(t3).inlines[0];
  deepEq(segs(t3, s3.hide), ['*', '*'], '斜体藏两段 *');
});

/* ---------------------------------------------------- 缩进代码块相关 */

test('缩进代码块：空行之后缩进 4 格算代码块，不是普通段落', () => {
  const text = '正常段落\n\n    缩进四格的正文\n';
  const r = scan(text);
  eq(r.blocks.length, 2, '段落 + 缩进代码块');
  const b = r.blocks[1];
  eq(b.type, 'code', '缩进 4 格是代码块');
  eq(b.indented, true, '是缩进代码块（不是围栏代码块）');
  eq(b.info, '', '缩进代码块没有语言');
  eq(b.plain, false, '不是普通段落');
  eq(b.start, text.indexOf('    缩进'), '起始偏移在缩进处');
  eq(b.end, text.length - 1, '结束在最后一行末尾');
  eq(isPlainParagraph(b), false, 'isPlainParagraph 说是 false');
  eq(isPlainParagraph(r.blocks[0]), true, '上面那个段落是普通段落');
});

test('缩进代码块：内容里不识别行内语法（和围栏代码块一致）', () => {
  const r = scan('    **粗** 和 `码` 还有 [链](http://a)\n');
  eq(r.blocks.length, 1, '只有一个块');
  eq(r.blocks[0].type, 'code', '是代码块');
  eq(r.inlines.length, 0, '缩进代码块里一个字都不能当行内语法');
});

test('缩进代码块：内部相对缩进保留，空行也算在块里', () => {
  const text = '    第一行\n        相对缩进\n\n    第三行\n';
  const r = scan(text);
  eq(r.blocks.length, 1, '空行不打断缩进代码块');
  const b = r.blocks[0];
  eq(b.type, 'code', '是代码块');
  eq(b.indented, true, '是缩进代码块');
  eq(b.start, 0, '起始偏移');
  eq(b.end, text.indexOf('第三行') + 3, '结束在最后一行末尾');
});

test('缩进 1~3 格的段落仍然是普通段落', () => {
  for (const n of [1, 2, 3]) {
    const text = ' '.repeat(n) + '正文\n';
    const r = scan(text);
    eq(r.blocks.length, 1, n + ' 格缩进只有一个块');
    eq(r.blocks[0].type, 'paragraph', n + ' 格缩进是普通段落');
    eq(r.blocks[0].plain, true, n + ' 格缩进是普通段落（plain=true）');
    eq(r.blocks[0].indented, undefined, n + ' 格缩进不是代码块');
  }
});

test('缩进代码块：段落中间出现的 4 格缩进仍然算段落', () => {
  /* CommonMark：缩进代码块不能打断段落 */
  const r = scan('文字\n    继续\n');
  eq(r.blocks.length, 1, '只有一个段落');
  eq(r.blocks[0].type, 'paragraph', '还是段落');
  eq(r.blocks[0].plain, true, '还是普通段落');
});

test('缩进代码块：围栏代码块不受影响（回归）', () => {
  const text = '```js\nconst a = **bold**;\n```\n';
  const r = scan(text);
  eq(r.blocks.length, 1, '只有一个块');
  const b = r.blocks[0];
  eq(b.type, 'code', '是代码块');
  eq(b.indented, false, '是围栏代码块，不是缩进代码块');
  eq(b.info, 'js', '语言还是 js');
  eq(r.inlines.length, 0, '围栏里仍然不识别行内语法');
});

test('缩进代码块：列表里的嵌套列表项不算代码块', () => {
  /* CommonMark：列表项正文缩进 2，缩进 4 的 "- " 是嵌套列表，不是代码 */
  const r = scan('- 一级\n  - 二级\n    - 三级\n');
  eq(r.blocks.length, 1, '三个列表项合成一个列表块');
  const b = r.blocks[0];
  eq(b.type, 'list', '是列表');
  eq(b.items.length, 3, '三项');
  eq(b.items[0].level, 1, '第一项是一级');
  eq(b.items[1].level, 2, '第二项是二级');
  eq(b.items[2].level, 3, '第三项是三级');
  eq(b.items[1].indent, 2, '第二项缩进 2 格');
  eq(b.items[2].indent, 4, '第三项缩进 4 格');
  eq(b.level, 1, '列表块自身的层级是第一项的层级');
});

test('缩进代码块：列表正文里的缩进代码块缩进 6 格', () => {
  const r = scan('- 一级\n\n      缩进六格\n');
  eq(r.blocks.length, 2, '列表 + 列表里的代码块');
  eq(r.blocks[1].type, 'code', '第二块是代码块');
  eq(r.blocks[1].indented, true, '是缩进代码块');
  eq(r.blocks[1].inList, true, '它在列表容器里');
});

test('缩进代码块：textLike 分辨「其实是正文」的缩进块', () => {
  const cn = scan('    这是一段普通的中文正文。\n').blocks[0];
  eq(cn.textLike, true, '中文正文看起来像正文');
  const code = scan('    const a = 1;\n').blocks[0];
  eq(code.textLike, false, '代码看起来像代码');
});

test('判断接口：scanLines 逐行给出「这是不是普通段落」', () => {
  const text = '普通段落\n\n    缩进的正文\n\n- 列表项\n  - 嵌套项\n\n```\n围栏\n```\n';
  const r = scanLines(text);
  const byLine = {};
  for (const l of r.lines) byLine[l.line] = l;

  eq(byLine[1].type, 'paragraph', '第 1 行是段落');
  eq(byLine[1].plain, true, '第 1 行是普通段落');
  eq(byLine[1].indent, 0, '第 1 行没有缩进');

  eq(byLine[3].type, 'code', '第 3 行是代码块');
  eq(byLine[3].plain, false, '第 3 行不是普通段落');
  eq(byLine[3].indentedCode, true, '第 3 行是缩进代码块');
  eq(byLine[3].indent, 4, '第 3 行缩进 4 格');

  eq(byLine[5].type, 'list', '第 5 行是列表项');
  eq(byLine[5].plain, false, '列表项不是普通段落');
  eq(byLine[5].listLevel, 1, '列表项是一级');
  eq(byLine[6].listLevel, 2, '嵌套项是二级');
  eq(byLine[6].item.marker.start, text.indexOf('- 嵌套项'), '嵌套项的 marker 位置');
});

test('判断接口：describeOffset 说出光标所在行是什么', () => {
  const text = '普通段落\n\n    缩进的正文\n';
  const info = describeOffset(text, text.indexOf('缩进'));
  eq(info.type, 'code', '光标在缩进代码块里');
  eq(info.plain, false, '不是普通段落');
  eq(info.indent, 4, '缩进 4 格');
});

/* ------------------------------------------------ 数学公式：$…$ / $$…$$ */

/** 取出一条行内公式 */
function mathOf(text) {
  const r = scan(text);
  const m = r.inlines.filter((x) => x.type === 'math');
  return { r: r, math: m, block: r.blocks.filter((x) => x.type === 'mathBlock') };
}

test('数学：$x$ 是行内公式，藏掉两个定界符', () => {
  const text = '$x$';
  const m = mathOf(text).math;
  eq(m.length, 1, '识别出一条公式');
  eq(m[0].type, 'math', '类型是 math');
  eq(m[0].display, false, '是行内公式');
  eq(m[0].start, 1, 'TeX 正文从 $ 之后开始');
  eq(m[0].end, 2, 'TeX 正文到第二个 $ 之前结束');
  eq(m[0].markerStart, 0, 'marker 从第一个 $ 开始');
  eq(m[0].markerEnd, 3, 'marker 到第二个 $ 结束');
  eq(m[0].tex, 'x', 'tex 是公式正文');
  deepEq(m[0].hide, [[0, 1], [2, 3]], 'hide 是前后两个定界符');
});

test('数学：闭 $ 后紧跟数字不算公式（$100 和 $200 是两个价格）', () => {
  eq(mathOf('$100 和 $200').math.length, 0, '不识别成公式');
});

test('数学：闭 $ 后跟数字、但闭 $ 前是 } 时放行', () => {
  eq(mathOf('$\\text{abc}$5').math.length, 1, '识别成公式');
});

test('数学：开 $ 后是空白 / 闭 $ 前是空白都不算', () => {
  eq(mathOf('$ x $').math.length, 0, '开 $ 后空白 → 不算');
  eq(mathOf('$x $').math.length, 0, '闭 $ 前空白 → 不算');
});

test('数学：空内容与未闭合都不算公式', () => {
  eq(mathOf('$$').math.length, 0, '空的不算');
  eq(mathOf('$x').math.length, 0, '没闭合的不算');
});

test('数学：\\$ 是转义，不是定界符', () => {
  eq(mathOf('\\$x\\$').math.length, 0, '转义的 $ 不算');
});

test('数学：a$b$c 算公式（不做 alpha 边界，与 Pandoc 一致）', () => {
  eq(mathOf('a$b$c').math.length, 1, '识别成公式');
});

test('数学：行内代码里的 $ 不是公式', () => {
  const r = mathOf('`$x$`').r;
  eq(r.inlines.filter((x) => x.type === 'math').length, 0, '代码里的不算公式');
  eq(r.inlines.filter((x) => x.type === 'code').length, 1, '但它是行内代码');
});

test('数学：行内公式不跨行', () => {
  eq(mathOf('$a +\nb$').math.length, 0, '跨行的不算');
});

test('数学：公式里的 * 不是斜体', () => {
  const r = mathOf('$a*b*c$').r;
  eq(r.inlines.filter((x) => x.type === 'italic').length, 0, '没有斜体');
  eq(r.inlines.filter((x) => x.type === 'math').length, 1, '有公式');
});

test('数学：两个公式之间的正文不会被强调的「找闭合」吃掉', () => {
  const r = mathOf('$a*b$ 和 $c*d$ 的乘积').r;
  eq(r.inlines.filter((x) => x.type === 'italic').length, 0, '没有斜体');
  eq(r.inlines.filter((x) => x.type === 'math').length, 2, '两个公式都在');
});

test('数学：强调内部的公式也要识别', () => {
  const r = mathOf('**粗 $a*b$ 体**').r;
  eq(r.inlines.filter((x) => x.type === 'bold').length, 1, '有粗体');
  eq(r.inlines.filter((x) => x.type === 'math').length, 1, '粗体里的公式也识别');
});

test('数学：链接文字里的公式也要识别', () => {
  const r = mathOf('[$a+b$](url)').r;
  eq(r.inlines.filter((x) => x.type === 'link').length, 1, '有链接');
  eq(r.inlines.filter((x) => x.type === 'math').length, 1, '链接文字里的公式也识别');
});

test('数学：表格单元格里的公式也要识别', () => {
  const r = scan('| a | $x$ |\n| --- | --- |\n');
  eq(r.inlines.filter((x) => x.type === 'math').length, 1, '表格里的公式也识别');
});

test('数学：块级 $$…$$ 独占一块，tex 与定界符位置都对', () => {
  const text = '前文\n\n$$\na+b\nc+d\n$$\n\n后文';
  const r = scan(text);
  const b = r.blocks.filter((x) => x.type === 'mathBlock');
  eq(b.length, 1, '有一个块级公式');
  eq(b[0].tex, 'a+b\nc+d', 'tex 是公式正文（多行）');
  eq(text.slice(b[0].marker.start, b[0].marker.end), '$$', '开定界符是 $$');
  eq(text.slice(b[0].closeMarker.start, b[0].closeMarker.end), '$$', '闭定界符是 $$');
  eq(b[0].texLines.length, 2, '内容行有两行（渲染态要全藏）');
  eq(b[0].display, true, '是块级公式');
});

test('数学：块级公式单行写法 $$a+b$$', () => {
  const r = scan('前文\n\n$$a+b$$\n\n后文');
  const b = r.blocks.filter((x) => x.type === 'mathBlock');
  eq(b.length, 1, '有一个块级公式');
  eq(b[0].tex, 'a+b', 'tex 是公式正文');
  eq(b[0].texLines.length, 0, '单行块没有内容行');
});

test('数学：块级公式内部不做行内扫描（公式里的 * 不是斜体）', () => {
  const r = scan('$$\na*b*c\n$$');
  eq(r.inlines.filter((x) => x.type === 'italic').length, 0, '没有斜体');
  eq(r.blocks.filter((x) => x.type === 'mathBlock').length, 1, '有块级公式');
});

test('数学：块级公式中间不能有空行', () => {
  const r = scan('$$\na\n\nb\n$$');
  eq(r.blocks.filter((x) => x.type === 'mathBlock').length, 0, '中间有空行 → 不成块');
});

test('数学：代码块里的 $ 不是公式', () => {
  const r = scan('```\n$x$\n```');
  eq(r.inlines.filter((x) => x.type === 'math').length, 0, '代码块里的不算');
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
