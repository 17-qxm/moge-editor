'use strict';

/**
 * paste-md-test.js —— 「粘贴富文本 → Markdown」转换器（lib/paste-md.js）的自测
 *
 * 纯 Node，不依赖任何测试框架，可离线跑。
 * 用法：node test/paste-md-test.js
 *   全部通过 → 退出码 0，最后一行是「全部通过（N 项）」
 *   有失败   → 退出码 1
 */

const {
  htmlToMarkdown,
  shouldConvert,
  decodeEntities,
  tokenize,
  hasRichHtml,
  textLooksLikeMarkdown,
} = require('../lib/paste-md.js');

/* ------------------------------------------------------- 迷你断言 */

let passed = 0;
let failed = 0;
const failures = [];

function pass(name) {
  passed++;
}

function fail(name, detail) {
  failed++;
  failures.push(typeof detail === 'string' ? name + ' —— ' + detail : name);
}

/** 严格相等（用 JSON 展示差异，中文和换行都看得见） */
function eq(name, actual, expected) {
  if (actual === expected) {
    pass(name);
    return;
  }
  fail(
    name,
    '期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual)
  );
}

function ok(name, cond, detail) {
  if (cond) pass(name);
  else fail(name, detail || '条件不成立');
}

/** 转换并断言 */
function md(name, html, expected) {
  eq(name, htmlToMarkdown(html), expected);
}

/* ======================================================================
 * 第 1 组：基础元素（标题 / 强调 / 代码 / 链接 / 图片）
 * ==================================================================== */

md('标题 h1~h6', '<h1>一级</h1><h2>二级</h2><h3>三级</h3><h4>四级</h4><h5>五级</h5><h6>六级</h6>',
  '# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级');

md('加粗 strong/b', '<p><strong>粗</strong>和<b>也粗</b></p>', '**粗**和**也粗**');
md('斜体 em/i', '<p><em>斜</em>和<i>也斜</i></p>', '*斜*和*也斜*');
md('删除线 del/s/strike', '<p><del>甲</del><s>乙</s><strike>丙</strike></p>', '~~甲~~~~乙~~~~丙~~');
md('行内代码 code', '<p>用 <code>npm install</code> 安装</p>', '用 `npm install` 安装');
md('行内代码含反引号', '<p><code>a`b</code></p>', '``a`b``');
md('链接 a href', '<p>看 <a href="https://example.com">示例</a>。</p>', '看 [示例](https://example.com)。');
md('链接只有 href 没文字 → 自动链接', '<p><a href="https://example.com"></a></p>', '<https://example.com>');
md('链接文字等于 URL → 自动链接', '<p><a href="https://example.com">https://example.com</a></p>', '<https://example.com>');
md('图片 img src/alt', '<p><img src="img/a.png" alt="封面图"></p>', '![封面图](img/a.png)');
md('图片没 alt', '<p><img src="a.png"></p>', '![](a.png)');
md('图片套链接', '<p><a href="https://x.y"><img src="i.png" alt="图"></a></p>', '[![图](i.png)](https://x.y)');

md('段落 p 之间空行', '<p>第一段</p><p>第二段</p>', '第一段\n\n第二段');
md('多个块级元素之间恰好一个空行', '<div>甲</div><div>乙</div><h2>丙</h2><p>丁</p>', '甲\n\n乙\n\n## 丙\n\n丁');

/* ======================================================================
 * 第 2 组：列表 / 引用 / 代码块 / 分隔线 / br
 * ==================================================================== */

md('无序列表 ul', '<ul><li>甲</li><li>乙</li></ul>', '- 甲\n- 乙');
md('有序列表 ol（自动编号）', '<ol><li>一</li><li>二</li><li>三</li></ol>', '1. 一\n2. 二\n3. 三');
md('有序列表 start 属性', '<ol start="3"><li>三</li><li>四</li></ol>', '3. 三\n4. 四');
md('列表项里有段落', '<ul><li><p>甲</p><p>乙</p></li></ul>', '- 甲\n  乙');
md('嵌套无序列表（2 空格缩进）',
  '<ul><li>甲<ul><li>甲一</li><li>甲二</li></ul></li><li>乙</li></ul>',
  '- 甲\n  - 甲一\n  - 甲二\n- 乙');
md('嵌套有序列表（按 marker 宽度缩进）',
  '<ol><li>一<ol><li>一a</li></ol></li><li>二</li></ol>',
  '1. 一\n   1. 一a\n2. 二');
md('有序套无序',
  '<ol><li>甲<ul><li>子</li></ul></li><li>乙</li></ol>',
  '1. 甲\n   - 子\n2. 乙');
md('列表项里有代码块',
  '<ul><li>说明<pre><code>let a = 1;\nlet b = 2;</code></pre></li></ul>',
  '- 说明\n  ```\n  let a = 1;\n  let b = 2;\n  ```');

md('引用 blockquote', '<blockquote><p>引用文字</p></blockquote>', '> 引用文字');
md('引用套列表', '<blockquote><p>引用</p><ul><li>a</li><li>b</li></ul></blockquote>', '> 引用\n>\n> - a\n> - b');
md('引用套引用', '<blockquote><blockquote>深</blockquote></blockquote>', '> > 深');

md('代码块 pre+code 带语言', '<pre><code class="language-js">function a() {\n  return 1;\n}</code></pre>',
  '```js\nfunction a() {\n  return 1;\n}\n```');
md('代码块 lang- 前缀', '<pre><code class="lang-python">print(1)</code></pre>', '```python\nprint(1)\n```');
md('代码块保留缩进', '<pre>  a\n    b</pre>', '```\n  a\n    b\n```');
md('代码块内容含三反引号 → 用更长围栏', '<pre>```\ncode\n```</pre>', '````\n```\ncode\n```\n````');
md('代码块里 <span> 样式被丢掉、文本保留', '<pre><code><span class="k">const</span> x = 1;</code></pre>', '```\nconst x = 1;\n```');

md('分隔线 hr', '<p>上</p><hr><p>下</p>', '上\n\n---\n\n下');
md('br → 硬换行（两空格 + 换行）', '<p>第一行<br>第二行</p>', '第一行  \n第二行');
md('br 自闭合 <br/>', '<p>a<br/>b</p>', 'a  \nb');
md('br 属性 <br class="x">', '<p>a<br class="x">b</p>', 'a  \nb');

/* ======================================================================
 * 第 3 组：表格
 * ==================================================================== */

md('表格 GFM（thead + tbody）',
  '<table><thead><tr><th>姓名</th><th>年龄</th></tr></thead><tbody><tr><td>张三</td><td>18</td></tr><tr><td>李四</td><td>20</td></tr></tbody></table>',
  '| 姓名 | 年龄 |\n| --- | --- |\n| 张三 | 18 |\n| 李四 | 20 |');
md('表格没有 thead：第一行当表头',
  '<table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>',
  '| 1 | 2 |\n| --- | --- |\n| 3 | 4 |');
md('表格单元格转义管道符 |',
  '<table><tr><th>a|b</th><th>c</th></tr><tr><td>x|y</td><td>z</td></tr></table>',
  '| a\\|b | c |\n| --- | --- |\n| x\\|y | z |');
md('表格单元格里的富文本',
  '<table><tr><th><strong>粗</strong></th></tr><tr><td><a href="u">链</a></td></tr></table>',
  '| **粗** |\n| --- |\n| [链](u) |');
md('表格 colspan 展开', '<table><tr><th colspan="2">合并</th></tr><tr><td>a</td><td>b</td></tr></table>',
  '| 合并 |  |\n| --- | --- |\n| a | b |');
md('表格 rowspan 展开', '<table><tr><td rowspan="2">x</td><td>1</td></tr><tr><td>2</td></tr></table>',
  '| x | 1 |\n| --- | --- |\n| x | 2 |');
md('空表格 → 空串', '<table></table>', '');

/* ======================================================================
 * 第 4 组：实体 / 空白 / 忽略标签 / 容错
 * ==================================================================== */

md('HTML 实体解码', '<p>&amp; &lt; &gt; &quot; &#39; &nbsp; &#x4e2d;</p>', '& < > " \' 中');
md('实体：&amp; &lt; &gt; &quot; &#39; 精确', decodeEntities('&amp;&lt;&gt;&quot;&#39;'), '&<>"\'');
ok('实体：&nbsp; → U+00A0（显示为普通空格，块内再归一成普通空格）', decodeEntities('a&nbsp;b') === 'a\u00a0b', JSON.stringify(decodeEntities('a&nbsp;b')));
md('命名实体：&hellip; &mdash; &copy;', decodeEntities('&hellip;&mdash;&copy;'), '\u2026\u2014\u00a9');
md('数字实体：&#20013; &#x6587;', decodeEntities('&#20013;&#x6587;'), '中文');
md('未知实体保持原样', decodeEntities('&notreal;'), '&notreal;');

md('多个 &nbsp; 折叠成一个空格', '<p>a&nbsp;&nbsp;b</p>', 'a b');
md('去掉 <span> 样式、保留文字', '<p><span style="color:red;font-weight:bold">红字</span>普通</p>', '红字普通');
md('去掉 <font> / <u> / <mark> 等包装', '<p><font color="red">甲</font><u>乙</u><mark>丙</mark></p>', '甲乙丙');
md('丢弃 <script> 内容', '<p>a</p><script>alert(1)</script><p>b</p>', 'a\n\nb');
md('丢弃 <style> 内容', '<style>p { color: red; }</style><p>x</p>', 'x');
md('丢弃注释', '<p>a<!-- 注释 -->b</p>', 'ab');
md('丢弃 doctype', '<!DOCTYPE html><p>doc</p>', 'doc');
md('多余的结束标签被忽略', '</div><p>文本</p></div>', '文本');
md('没闭合的 <strong> 自动闭合', '<p><strong>没关</p><p>下一段</p>', '**没关**\n\n下一段');
md('没闭合的 <p>', '<p>a<p>b', 'a\n\nb');
md('没闭合的 <li>', '<ul><li>a<li>b</ul>', '- a\n- b');
md('空 HTML → 空串', '', '');
md('纯空白 HTML → 空串', '   \n  ', '');
md('空段落 / 只有 nbsp 的段落 → 空串', '<p>&nbsp;</p><p></p>', '');
md('三个空行压成一个空行', '<p>a</p><br><br><br><p>b</p>', 'a\n\nb');
md('普通文本里的 < 不误判', '<p>1 < 2 && 3 > 2</p>', '1 < 2 && 3 > 2');

/* 属性里的引号 */
md('属性值带双引号里的单引号', '<p><a href="https://x.y/?a=1&b=2">版</a></p>', '[版](https://x.y/?a=1&b=2)');
md('属性用单引号包裹', "<p><a href='https://x.y/?q=1'>链</a></p>", '[链](https://x.y/?q=1)');
md('alt 里有双引号', '<img src="a.png" alt=\'他说 "你好"\'>', '![他说 "你好"](a.png)');
md('链接 URL 里有空格 → %20', '<p><a href="https://x.y/a b">链接</a></p>', '[链接](https://x.y/a%20b)');
md('链接 URL 里有 > → 尖括号包裹并转义', '<a href="https://x.y/?a=>">x</a>', '[x](<https://x.y/?a=%3E>)');

/* 自闭合标签 */
md('自闭合 <img/> / <br/> / <hr/>', '<p>a<img src="i.png" alt=""/><br/>b<hr/>c</p>', 'a![](i.png)  \nb\n\n---\n\nc');

/* ======================================================================
 * 第 5 组：真实场景（Word / 网页 / 微信）
 * ==================================================================== */

md('Word 典型 HTML（Mso + o:p + 列表）',
  '<html><head><style>p{margin:0}</style></head><body><p class="MsoNormal"><b>加粗</b><o:p></o:p></p><ul><li>项目一</li><li>项目二</li></ul></body></html>',
  '**加粗**\n\n- 项目一\n- 项目二');

md('网页文章 HTML（标题 + 段落 + 链接 + 列表）',
  '<article><h2>标题</h2><p>正文里有<a href="https://example.com">链接</a>和<strong>重点</strong>。</p><ul><li>要点 1</li><li>要点 2</li></ul></article>',
  '## 标题\n\n正文里有[链接](https://example.com)和**重点**。\n\n- 要点 1\n- 要点 2');

md('微信 / 浏览器样式 span 被剥掉',
  '<section><p><span style="font-size: 17px; color: rgb(63, 63, 63);">普通文字</span></p></section>',
  '普通文字');

md('嵌套强调 strong+em',
  '<p><strong><em>又粗又斜</em></strong></p>',
  '***又粗又斜***');

md('强调标记里的前后空格挪到外面',
  '<p>a<strong> b </strong>c</p>',
  'a **b** c');

/* ======================================================================
 * 第 6 组：块级文本转义（普通段落里的 Markdown 元字符）
 * ==================================================================== */

md('段落行首 # 转义', '<p># 这其实是普通文字</p>', '\\# 这其实是普通文字');
md('段落行首 - 转义', '<p>- 这不是列表</p>', '\\- 这不是列表');
md('段落行首 1. 转义', '<p>1. 这不是列表</p>', '1\\. 这不是列表');
md('段落行首 > 转义', '<p>&gt; 这不是引用</p>', '\\> 这不是引用');

/* ======================================================================
 * 第 7 组：shouldConvert —— 该不该转换
 * ==================================================================== */

ok('shouldConvert：只有纯文本（没有 text/html）→ false', shouldConvert({ text: 'hello' }) === false);
ok('shouldConvert：html 为空串 → false', shouldConvert({ html: '', text: 'hello' }) === false);
ok('shouldConvert：null / undefined → false', shouldConvert(null) === false && shouldConvert(undefined) === false);
ok('shouldConvert：明显的富文本（strong）→ true',
  shouldConvert({ html: '<p><strong>粗</strong></p>', text: '粗' }) === true);
ok('shouldConvert：列表 → true',
  shouldConvert({ html: '<ul><li>a</li><li>b</li></ul>', text: 'a\nb' }) === true);
ok('shouldConvert：表格 → true',
  shouldConvert({ html: '<table><tr><th>a</th></tr></table>', text: 'a' }) === true);
ok('shouldConvert：只有包装标签（p/span/div）→ false',
  shouldConvert({ html: '<p><span>纯文字</span></p>', text: '纯文字' }) === false);
ok('shouldConvert：从本扩展复制出的 Markdown 源码（**加粗**）→ false',
  shouldConvert({ html: '<p>**加粗**</p>', text: '**加粗**' }) === false);
ok('shouldConvert：从本扩展复制出的 Markdown 标题（# 标题）→ false',
  shouldConvert({ html: '<p># 标题</p>', text: '# 标题' }) === false);
ok('shouldConvert：从本扩展复制出的 Markdown 列表（- a）→ false',
  shouldConvert({ html: '<ul><li>a</li></ul>', text: '- a' }) === false);
ok('shouldConvert：从本扩展复制出的 Markdown 引用（> x）→ false',
  shouldConvert({ html: '<blockquote>x</blockquote>', text: '> x' }) === false);
ok('shouldConvert：从本扩展复制出的 Markdown 链接 → false',
  shouldConvert({ html: '<p>[x](u)</p>', text: '[x](u)' }) === false);
ok('shouldConvert：force=true（Ctrl 强制）→ 有 html 就转换',
  shouldConvert({ html: '<p><span>hi</span></p>', text: 'hi' }, { force: true }) === true);
ok('shouldConvert：mode=plain 强制原样 → false',
  shouldConvert({ html: '<p><strong>粗</strong></p>', text: '粗' }, { mode: 'plain' }) === false);
ok('shouldConvert：mode=convert 强制转换 → true',
  shouldConvert({ html: '<p>hi</p>', text: 'hi' }, { mode: 'convert' }) === true);

ok('textLooksLikeMarkdown：普通中文句子 → false', textLooksLikeMarkdown('今天天气不错，适合写稿。') === false);
ok('textLooksLikeMarkdown：普通英文句子 → false', textLooksLikeMarkdown('This is a normal sentence.') === false);
ok('textLooksLikeMarkdown：**加粗** → true', textLooksLikeMarkdown('**加粗**') === true);
ok('textLooksLikeMarkdown：`code` → true', textLooksLikeMarkdown('`code`') === true);
ok('textLooksLikeMarkdown：表格行 → true', textLooksLikeMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |') === true);

ok('hasRichHtml：只有 <p> → false', hasRichHtml('<p>hello</p>') === false);
ok('hasRichHtml：含 <ol> → true', hasRichHtml('<ol><li>a</li></ol>') === true);

/* ======================================================================
 * 第 8 组：导出和健壮性
 * ==================================================================== */

ok('tokenize 输出数组', Array.isArray(tokenize('<p>a</p>')));
eq('htmlToMarkdown 对 null / undefined 返回空串', htmlToMarkdown(null) + '|' + htmlToMarkdown(undefined), '|');
eq('htmlToMarkdown 不修改传入的 html 字符串', (() => {
  const s = '<p><strong>x</strong></p>';
  const before = s;
  htmlToMarkdown(s);
  return s === before ? 'same' : 'changed';
})(), 'same');
eq('同一输入多次调用结果稳定', (() => {
  const h = '<h1>T</h1><ul><li>a</li><li>b</li></ul>';
  return htmlToMarkdown(h) === htmlToMarkdown(h) ? 'stable' : 'unstable';
})(), 'stable');
eq('很长的未闭合标签不会死循环', (() => {
  const h = '<div><p><strong><em>' + 'x'.repeat(5000);
  const r = htmlToMarkdown(h);
  return r.length > 0 ? 'ok' : 'empty';
})(), 'ok');
eq('乱序闭合标签也能出结果', htmlToMarkdown('<p>a<strong>b</p></strong>'), 'a**b**');

/* ------------------------------------------------------------------ 汇总 */

if (failures.length) {
  console.error('\n失败 ' + failed + ' 项：');
  for (const f of failures) console.error('  ✗ ' + f);
  console.error('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  process.exit(1);
}

console.log('全部通过（' + passed + ' 项）');
process.exit(0);
