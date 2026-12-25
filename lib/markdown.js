'use strict';

/**
 * markdown.js —— Markdown 扫描器（只做结构分析，不做渲染）
 *
 * 对外只导出 scan(text)：
 *   const { scan } = require('./markdown.js');
 *   const { blocks, inlines } = scan(text);
 *
 * blocks —— 块级结构，按文档顺序排，互不重叠：
 *   type    'heading' | 'code' | 'quote' | 'list' | 'rule' | 'table' | 'paragraph'
 *   start   块起始偏移（UTF-16 码元，和 Monaco model 的 offset 一致）
 *   end     块结束偏移（不含结尾换行）
 *   line    1 起的行号（块的第一行）
 *   level   heading 的层级 1..6
 *   ordered list 是否有序
 *   marker  需要隐藏的语法标记范围
 *   info    代码块的语言
 *
 * inlines —— 行内语法：
 *   type            'bold' | 'italic' | 'strike' | 'code' | 'link' | 'image'
 *   start / end     内容的范围（不含标记）
 *   markerStart / markerEnd  整段语法的范围（含内容）
 *   url             link / image 的地址
 *   hide            要藏起来的**标记片段**（绝对偏移的 [起, 止) 数组）。
 *                   渲染层直接照它画装饰，不必再靠字符特征去猜边界 ——
 *                   「链接里套图片」（[![图](i.png)](u)）这种嵌套结构
 *                   靠猜是猜不准的。
 *   children        嵌套在里面的行内语法（徽章：链接里那张图片）
 *
 * 三条硬约定（三个模块都要对齐）：
 *   1) blocks 把全文的非空内容切成一组互不重叠的块；空行不产生块。
 *   2) 行内语法只在非代码块里识别：围栏代码块内部、以及反引号行内代码的内容，
 *      一律当字面量。
 *   3) 所有偏移都是 UTF-16 码元（= JS 字符串下标），Monaco 可以直接用。
 *
 * 标记怎么隐藏（装饰器照这个来）：
 *   - 块级 marker：直接隐藏 [marker.start, marker.end)。
 *       heading → 井号和它后面的空格
 *       list    → 第一项的列表符号（及其后的空格）
 *       quote   → 第一行的大于号（及其后的空格）
 *       rule    → null（分隔线整行都是标记，隐藏掉就没法画线了，
 *                       交给 .moge-md-rule 自己处理：透明字 + 下边框）
 *       table   → 第二行（分隔行）
 *       code    → 开围栏那一行（闭围栏在块的最后一行，
 *                 用 lineMarkers(那一行) 拿到整行范围）
 *     多行块（列表 / 引用 / 代码块）里其余行的标记，装饰器要自己按行算，
 *     可以用附加导出 lineMarkers(content)。
 *   - 行内 marker：markerStart..markerEnd 是整段语法（含内容），
 *     所以要隐藏的是两头：[markerStart, start) 和 [end, markerEnd)。
 *
 * 语法上的取舍（都按 CommonMark 的路子，个别地方放宽）：
 *   - ATX 标题：行首最多 3 个空格 + 1~6 个井号；七个井号不算标题。
 *   - 围栏：三个以上反引号或波浪号；反引号围栏的信息串里不能再有反引号。
 *   - 分隔线：三个以上同一个 - * _，中间只允许空白。
 *   - 列表：- * + 或 数字. 数字) ，符号后必须跟空白；有序无序分开成块。
 *   - 引用：行首最多 3 个空格 + 大于号；连续引用行合成一个块（嵌套也算一个）。
 *   - 表格：表头行含竖线，且下一行是 | --- | --- | 这种分隔行。
 *   - 强调：内容不能为空、不能以空白开头或结尾；下划线还要求两侧不是词内字符
 *     （snake_case 不算斜体）。
 *   - 转义：反斜杠 + ASCII 标点，该字符不当语法。
 *   - 没闭合的标记一律当普通文本，不报错。
 */

/* 字符码 */
const CH_TAB = 9;
const CH_LF = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_BANG = 33;
const CH_HASH = 35;
const CH_LPAREN = 40;
const CH_RPAREN = 41;
const CH_STAR = 42;
const CH_PLUS = 43;
const CH_MINUS = 45;
const CH_DOT = 46;
const CH_GT = 62;
const CH_UNDERSCORE = 95;
const CH_BACKTICK = 96;
const CH_LBRACKET = 91;
const CH_BACKSLASH = 92;
const CH_RBRACKET = 93;
const CH_PIPE = 124;
const CH_TILDE = 126;

/* ------------------------------------------------------------ 小工具 */

function isSpaceCode(c) {
  return c === CH_SPACE || c === CH_TAB;
}

/** 这一行是不是空的（只有空白） */
function isBlankLine(s) {
  for (let i = 0; i < s.length; i++) {
    if (!isSpaceCode(s.charCodeAt(i))) return false;
  }
  return true;
}

/** 行尾空白前的长度 */
function trimEndLen(s) {
  let e = s.length;
  while (e > 0 && isSpaceCode(s.charCodeAt(e - 1))) e--;
  return e;
}

/** 词内字符（判断 snake_case 这类情况用） */
function isWordCharCode(c) {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === CH_UNDERSCORE ||
    c > 127
  );
}

/** ASCII 标点（可以被反斜杠转义） */
function isEscapable(c) {
  return (
    (c >= 33 && c <= 47) ||
    (c >= 58 && c <= 64) ||
    (c >= 91 && c <= 96) ||
    (c >= 123 && c <= 126)
  );
}

/** 在 [from, to) 里找某个字符，返回下标或 -1 */
function indexOfChar(text, ch, from, to) {
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) === ch) return i;
  }
  return -1;
}

/* ------------------------------------------------------------ 行拆分 */

/** 把文本拆成行：start 是行首偏移，content 不含换行，end 是行尾偏移（不含换行） */
function splitLines(text) {
  const lines = [];
  const n = text.length;
  let start = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === CH_LF) {
      lines.push({ start: start, content: text.slice(start, i), end: i });
      start = i + 1;
    } else if (c === CH_CR) {
      lines.push({ start: start, content: text.slice(start, i), end: i });
      if (text.charCodeAt(i + 1) === CH_LF) i++;
      start = i + 1;
    }
  }
  lines.push({ start: start, content: text.slice(start), end: n });
  return lines;
}

/* -------------------------------------------------------- 各种行匹配 */

/**
 * ATX 标题：行首最多 3 个空格 + 1~6 个井号。
 * 返回 marker（井号和它后面的空格）的行内相对位置。
 */
function matchHeading(content) {
  let p = 0;
  while (p < content.length && p < 3 && content.charCodeAt(p) === CH_SPACE) p++;
  let h = 0;
  while (p + h < content.length && content.charCodeAt(p + h) === CH_HASH) h++;
  if (h < 1 || h > 6) return null;
  if (p + h < content.length && content.charCodeAt(p + h) === CH_HASH) return null; /* 第七个井号 */
  /*
   * CommonMark：井号后面必须是空格 / 制表符，或者就是行尾。
   * 所以 '#标题' **不是**标题 —— 它就是普通文字。
   * 这条规则保证了标题记号永远是「井号 + 空格」，
   * 不会出现「只有一个井号」的记号（渲染时那个空格是标题文字的分隔）。
   */
  if (p + h < content.length && !isSpaceCode(content.charCodeAt(p + h))) return null;
  let e = p + h;
  while (e < content.length && isSpaceCode(content.charCodeAt(e))) e++;
  return { level: h, markerStart: p, markerEnd: e, textStart: e };
}

/** 围栏开头：三个以上反引号或波浪号 */
function matchFenceStart(content) {
  let p = 0;
  while (p < content.length && p < 3 && content.charCodeAt(p) === CH_SPACE) p++;
  const ch = content.charCodeAt(p);
  if (ch !== CH_BACKTICK && ch !== CH_TILDE) return null;
  let n = 0;
  while (p + n < content.length && content.charCodeAt(p + n) === ch) n++;
  if (n < 3) return null;
  const infoStart = p + n;
  const infoRaw = content.slice(infoStart);
  if (ch === CH_BACKTICK && infoRaw.indexOf('`') >= 0) return null; /* 反引号围栏的信息串里不能有反引号 */
  return { char: ch, count: n, markerStart: p, infoStart: infoStart, infoRaw: infoRaw };
}

/** 围栏结束：同种字符、个数不少于开围栏、后面只能是空白 */
function matchFenceClose(content, char, count) {
  let p = 0;
  while (p < content.length && p < 3 && content.charCodeAt(p) === CH_SPACE) p++;
  let n = 0;
  while (p + n < content.length && content.charCodeAt(p + n) === char) n++;
  if (n < count) return null;
  for (let i = p + n; i < content.length; i++) {
    if (!isSpaceCode(content.charCodeAt(i))) return null;
  }
  return { markerStart: p, markerEnd: p + n };
}

/** 分隔线：三个以上同一个 - * _，中间只允许空白 */
function matchRule(content) {
  let p = 0;
  while (p < content.length && isSpaceCode(content.charCodeAt(p))) p++;
  const ch = content.charCodeAt(p);
  if (ch !== CH_MINUS && ch !== CH_STAR && ch !== CH_UNDERSCORE) return null;
  let count = 0;
  for (let i = p; i < content.length; i++) {
    const c = content.charCodeAt(i);
    if (c === ch) count++;
    else if (!isSpaceCode(c)) return null;
  }
  if (count < 3) return null;
  return { markerStart: p, markerEnd: content.length };
}

/** 引用：行首最多 3 个空格 + 大于号 */
function matchQuote(content) {
  let p = 0;
  while (p < content.length && p < 3 && content.charCodeAt(p) === CH_SPACE) p++;
  if (p >= content.length || content.charCodeAt(p) !== CH_GT) return null;
  let e = p + 1;
  while (e < content.length && isSpaceCode(content.charCodeAt(e))) e++;
  return { markerStart: p, markerEnd: e };
}

/** 列表项：- * + 或 1. 2) ，符号后必须跟空白 */
function matchListItem(content) {
  let p = 0;
  while (p < content.length && p < 3 && content.charCodeAt(p) === CH_SPACE) p++;
  if (p >= content.length) return null;
  const c = content.charCodeAt(p);
  let ordered = false;
  let markerEnd;
  if (c === CH_MINUS || c === CH_STAR || c === CH_PLUS) {
    markerEnd = p + 1;
  } else if (c >= 48 && c <= 57) {
    let n = 0;
    while (p + n < content.length) {
      const d = content.charCodeAt(p + n);
      if (d < 48 || d > 57) break;
      n++;
    }
    if (p + n >= content.length) return null;
    const sep = content.charCodeAt(p + n);
    if (sep !== CH_DOT && sep !== CH_RPAREN) return null;
    ordered = true;
    markerEnd = p + n + 1;
  } else {
    return null;
  }
  if (markerEnd < content.length && !isSpaceCode(content.charCodeAt(markerEnd))) return null;
  let e = markerEnd;
  while (e < content.length && isSpaceCode(content.charCodeAt(e))) e++;
  return { ordered: ordered, markerStart: p, markerEnd: e, contentStart: e };
}

/** 表格分隔行：| --- | --- | 这种 */
function isDelimiterRow(content) {
  const t = content.trim();
  if (t.indexOf('|') < 0) return false;
  let s = t;
  if (s.charCodeAt(0) === CH_PIPE) s = s.slice(1);
  if (s.length > 0 && s.charCodeAt(s.length - 1) === CH_PIPE) s = s.slice(0, -1);
  if (s.trim() === '') return false;
  const cells = s.split('|');
  for (let i = 0; i < cells.length; i++) {
    if (!/^:?-+:?$/.test(cells[i].trim())) return false;
  }
  return true;
}

/** 这一行会不会开一个新块（用来打断段落） */
function startsBlock(content, lines, idx) {
  if (matchFenceStart(content)) return true;
  if (matchHeading(content)) return true;
  if (matchRule(content)) return true;
  if (matchQuote(content)) return true;
  if (matchListItem(content)) return true;
  if (
    content.indexOf('|') >= 0 &&
    idx + 1 < lines.length &&
    isDelimiterRow(lines[idx + 1].content)
  ) {
    return true;
  }
  return false;
}

/* ------------------------------------------------------------ 块扫描 */

function scanBlocks(lines, blocks, codeLines) {
  let i = 0;
  const total = lines.length;
  while (i < total) {
    const line = lines[i];
    if (isBlankLine(line.content)) {
      i++;
      continue;
    }

    /* 围栏代码块 */
    const fence = matchFenceStart(line.content);
    if (fence) {
      let close = -1;
      for (let j = i + 1; j < total; j++) {
        if (matchFenceClose(lines[j].content, fence.char, fence.count)) {
          close = j;
          break;
        }
      }
      let lastIdx = i;
      if (close >= 0) {
        lastIdx = close;
      } else {
        /* 没闭合：一直到文末最后一个非空行 */
        for (let j = i + 1; j < total; j++) {
          if (!isBlankLine(lines[j].content)) lastIdx = j;
        }
      }
      const last = lines[lastIdx];
      const infoWord = fence.infoRaw.trim().split(/\s+/)[0] || '';
      blocks.push({
        type: 'code',
        start: line.start,
        end: last.end,
        line: i + 1,
        info: infoWord,
        marker: {
          start: line.start + fence.markerStart,
          end: line.start + trimEndLen(line.content),
        },
      });
      for (let j = i; j <= lastIdx; j++) codeLines[j] = true;
      i = lastIdx + 1;
      continue;
    }

    /* ATX 标题 */
    const heading = matchHeading(line.content);
    if (heading) {
      blocks.push({
        type: 'heading',
        start: line.start,
        end: line.end,
        line: i + 1,
        level: heading.level,
        marker: {
          start: line.start + heading.markerStart,
          end: line.start + heading.markerEnd,
        },
      });
      i++;
      continue;
    }

    /* 分隔线 */
    const rule = matchRule(line.content);
    if (rule) {
      blocks.push({
        type: 'rule',
        start: line.start,
        end: line.end,
        line: i + 1,
        marker: null, /* 整行都是标记，隐藏掉就没法画线了，交给 CSS */
      });
      i++;
      continue;
    }

    /* 引用（连续的引用行合成一个块，嵌套引用也算在里面） */
    const quote = matchQuote(line.content);
    if (quote) {
      let j = i;
      while (j < total && matchQuote(lines[j].content)) j++;
      blocks.push({
        type: 'quote',
        start: line.start,
        end: lines[j - 1].end,
        line: i + 1,
        marker: {
          start: line.start + quote.markerStart,
          end: line.start + quote.markerEnd,
        },
      });
      i = j;
      continue;
    }

    /* 列表（连续的同种列表行合成一个块） */
    const item = matchListItem(line.content);
    if (item) {
      let j = i;
      while (j < total) {
        const m = matchListItem(lines[j].content);
        if (!m || m.ordered !== item.ordered) break;
        j++;
      }
      blocks.push({
        type: 'list',
        start: line.start,
        end: lines[j - 1].end,
        line: i + 1,
        ordered: item.ordered,
        marker: {
          start: line.start + item.markerStart,
          end: line.start + item.markerEnd,
        },
      });
      i = j;
      continue;
    }

    /* 表格：表头行 + 分隔行（+ 后面带竖线的行） */
    if (
      line.content.indexOf('|') >= 0 &&
      i + 1 < total &&
      isDelimiterRow(lines[i + 1].content)
    ) {
      let j = i + 2;
      while (
        j < total &&
        !isBlankLine(lines[j].content) &&
        lines[j].content.indexOf('|') >= 0
      ) {
        j++;
      }
      const delim = lines[i + 1];
      blocks.push({
        type: 'table',
        start: line.start,
        end: lines[j - 1].end,
        line: i + 1,
        marker: {
          start: delim.start,
          end: delim.start + trimEndLen(delim.content),
        },
      });
      i = j;
      continue;
    }

    /* 段落：连续的非空行，遇到别的块开头就断开 */
    let j = i;
    while (j < total) {
      const c = lines[j].content;
      if (isBlankLine(c)) break;
      if (j > i && startsBlock(c, lines, j)) break;
      j++;
    }
    blocks.push({
      type: 'paragraph',
      start: line.start,
      end: lines[j - 1].end,
      line: i + 1,
      marker: null,
    });
    i = j;
  }
}

/* ------------------------------------------------------------ 行内扫描 */

/** 单反引号行内代码：内容是字面量 */
function matchInlineCode(text, i, to) {
  const close = indexOfChar(text, CH_BACKTICK, i + 1, to);
  if (close < 0) return null;
  const contentStart = i + 1;
  if (close <= contentStart) return null; /* 空内容不算 */
  return {
    inline: {
      type: 'code',
      start: contentStart,
      end: close,
      markerStart: i,
      markerEnd: close + 1,
      /* 藏掉两头的反引号 */
      hide: [[i, contentStart], [close, close + 1]],
    },
    next: close + 1,
  };
}

/** 强调：* * _ __ ~~ */
function matchEmphasis(text, from, i, to) {
  const c = text.charCodeAt(i);
  let markerLen = 1;
  let type;
  if (c === CH_STAR || c === CH_UNDERSCORE) {
    if (text.charCodeAt(i + 1) === c) {
      markerLen = 2;
      type = 'bold';
    } else {
      type = 'italic';
    }
  } else {
    if (text.charCodeAt(i + 1) !== CH_TILDE) return null;
    markerLen = 2;
    type = 'strike';
  }

  /* 找闭合标记 */
  let close = -1;
  let j = i + markerLen;
  while (j < to) {
    const k = indexOfChar(text, c, j, to);
    if (k < 0) break;
    if (markerLen === 1) {
      close = k;
      break;
    }
    if (text.charCodeAt(k + 1) === c) {
      close = k;
      break;
    }
    j = k + 1;
  }
  if (close < 0) return null; /* 没闭合：按普通文本 */

  const contentStart = i + markerLen;
  const contentEnd = close;
  if (contentEnd <= contentStart) return null; /* 空内容 */
  if (isSpaceCode(text.charCodeAt(contentStart))) return null; /* 标记后面不能是空白 */
  if (isSpaceCode(text.charCodeAt(contentEnd - 1))) return null; /* 标记前面不能是空白 */

  if (c === CH_UNDERSCORE) {
    /* 下划线要求两侧不是词内字符（snake_case 不算斜体） */
    if (i > from && isWordCharCode(text.charCodeAt(i - 1))) return null;
    if (contentEnd + markerLen < to && isWordCharCode(text.charCodeAt(contentEnd + markerLen))) {
      return null;
    }
  }

  return {
    inline: {
      type: type,
      start: contentStart,
      end: contentEnd,
      markerStart: i,
      markerEnd: close + markerLen,
      /* 藏掉两头的标记（** / * / ~~） */
      hide: [[i, contentStart], [contentEnd, close + markerLen]],
    },
    next: close + markerLen,
  };
}

/**
 * 链接 [文字](地址) 和图片 ![文字](地址)
 *
 * 「链接里套图片」（徽章）是常见写法：
 *   [![alt](img.svg)](https://example.com)
 *
 * 链接文字里先出现一张图片，所以找配对的 ']' 时要把整张图片跳过去 ——
 * 否则会把图片的 ']' 当成链接的结尾，外层的 '](地址)' 就漏成明文了。
 *
 * 返回的 inline 带三样东西：
 *   hide      —— 要藏起来的标记片段（精确位置，渲染层照着画）
 *   children  —— 嵌在里面的语法（徽章里那张图片）
 *   url       —— 链接/图片的地址
 */
function matchLink(text, i, to) {
  let isImage = false;
  let bracket = i;
  if (text.charCodeAt(i) === CH_BANG) {
    if (text.charCodeAt(i + 1) !== CH_LBRACKET) return null;
    isImage = true;
    bracket = i + 1;
  }
  /* 找 ']'（链接文字里套着图片时，整张图片要跳过去） */
  let closeBracket = -1;
  let nested = null; /* 链接文字里套着的那张图片 */
  for (let k = bracket + 1; k < to; k++) {
    const c = text.charCodeAt(k);
    if (c === CH_BACKSLASH) {
      k++;
      continue;
    }
    if (!isImage && c === CH_BANG && text.charCodeAt(k + 1) === CH_LBRACKET) {
      const img = matchLink(text, k, to);
      if (img) {
        nested = img.inline;
        k = img.next - 1;
        continue;
      }
    }
    if (c === CH_RBRACKET) {
      closeBracket = k;
      break;
    }
  }
  if (closeBracket < 0) return null;
  if (text.charCodeAt(closeBracket + 1) !== CH_LPAREN) return null;

  /* 找配对的 ')' */
  let closeParen = -1;
  let depth = 0;
  for (let k = closeBracket + 1; k < to; k++) {
    const c = text.charCodeAt(k);
    if (c === CH_BACKSLASH) {
      k++;
      continue;
    }
    if (c === CH_LPAREN) {
      depth++;
      continue;
    }
    if (c === CH_RPAREN) {
      depth--;
      if (depth === 0) {
        closeParen = k;
        break;
      }
    }
  }
  if (closeParen < 0) return null;

  const contentStart = bracket + 1;
  const contentEnd = closeBracket;
  const urlStart = closeBracket + 2;
  const urlEnd = closeParen;

  /*
 * 要藏起来的标记片段：
 *   普通链接 [文字](地址)   → 藏 '['、']'、'(地址)'
 *   普通图片 ![文字](地址)   → 藏 '!['、']'、'(地址)'（文字本身留给渲染层处理）
 *   徽章   [![图](i)](u)     → 藏外层 '['、']'、'(u)'
 *                              内层图片自己藏 '!['、']'、'(i)'
 */
  const hide = [];
  if (!isImage) {
    hide.push([i, i + 1]); /* 外层 '[' */
  } else {
    hide.push([i, i + 2]); /* '![' */
  }
  hide.push([closeBracket, closeBracket + 1]); /* ']' */
  hide.push([urlStart - 1, urlEnd + 1]); /* '(地址)' */

  return {
    inline: {
      type: isImage ? 'image' : 'link',
      start: contentStart,
      end: contentEnd,
      markerStart: i,
      markerEnd: closeParen + 1,
      url: text.slice(closeBracket + 2, closeParen).trim(),
      hide: hide,
      children: nested ? [nested] : [],
    },
    next: closeParen + 1,
  };
}

/**
 * 在一段范围里找行内语法。
 * @param {string}   text      全文
 * @param {number}   from      起点偏移
 * @param {number}   to        终点偏移
 * @param {Array}    out       结果数组
 * @param {Function} lineEndOf 给一个偏移，返回它所在行的结束偏移
 * @param {boolean}  crossLine 强调（* ** _ ~~）是否允许跨行
 *                              （CommonMark 允许强调跨软换行）
 */
function scanInlineRange(text, from, to, out, lineEndOf, crossLine) {
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (c === CH_BACKSLASH) {
      if (i + 1 < to && isEscapable(text.charCodeAt(i + 1))) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (c === CH_BACKTICK) {
      /* 行内代码不跨行 */
      const r = matchInlineCode(text, i, lineEndOf(i));
      if (r) {
        out.push(r.inline);
        i = r.next;
        continue;
      }
      i++;
      continue;
    }
    if (c === CH_STAR || c === CH_UNDERSCORE || c === CH_TILDE) {
      const limit = crossLine ? to : lineEndOf(i);
      const r = matchEmphasis(text, from, i, limit);
      if (r) {
        out.push(r.inline);
        i = r.next;
        continue;
      }
      i++;
      continue;
    }
    if (c === CH_LBRACKET || c === CH_BANG) {
      /* 链接不跨行 */
      const r = matchLink(text, i, lineEndOf(i));
      if (r) {
        out.push(r.inline);
        /* 徽章（链接里套图片）：里面的图片要单独记一条 */
        if (r.inline.children && r.inline.children.length) {
          for (const child of r.inline.children) {
            out.push(child);
          }
        }
        i = r.next;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
}

/* ------------------------------------------------------------ 附加导出 */

/**
 * 附加导出（不在约定接口里，但多行块的其余行要隐藏标记时用得上）：
 *   lineMarkers(content) => [{ start, end }]
 * 返回这一行里"要隐藏的标记"范围（相对行首，行内相对位置）。
 *   列表行 → 列表符号；引用行 → 大于号；围栏行 → 整行围栏。
 */
function lineMarkers(content) {
  const fence = matchFenceStart(content);
  if (fence) {
    return [{ start: fence.markerStart, end: trimEndLen(content) }];
  }
  const close = matchFenceClose(content, CH_BACKTICK, 3);
  if (close) {
    return [{ start: 0, end: trimEndLen(content) }];
  }
  const tildeClose = matchFenceClose(content, CH_TILDE, 3);
  if (tildeClose) {
    return [{ start: 0, end: trimEndLen(content) }];
  }
  const item = matchListItem(content);
  if (item) {
    return [{ start: item.markerStart, end: item.markerEnd }];
  }
  const quote = matchQuote(content);
  if (quote) {
    return [{ start: quote.markerStart, end: quote.markerEnd }];
  }
  return [];
}

/* ------------------------------------------------------------ 主入口 */

/**
 * 扫描 Markdown 文本。
 * @param {string} text 全文
 * @returns {{ blocks: Array, inlines: Array }}
 */
function scan(text) {
  const src = typeof text === 'string' ? text : '';
  if (src === '') return { blocks: [], inlines: [] };

  const lines = splitLines(src);
  const blocks = [];
  const inlines = [];
  const codeLines = [];

  scanBlocks(lines, blocks, codeLines);

  const lineEndOf = makeLineEndLookup(lines);

  /*
   * 段落块：整段扫 —— 强调（* ** _ ~~）允许跨软换行
   *（CommonMark 就是这么规定的：「**粗\n体**」是跨行的粗体）。
   * 其它块（标题 / 列表 / 引用 / 表格）还是逐行扫。
   */
  const paraLines = [];
  for (let i = 0; i < lines.length; i++) {
    const b = blockOfLine(blocks, lines[i].start);
    if (b && b.type === 'paragraph') paraLines.push(i);
  }
  const inPara = new Set(paraLines);

  for (const b of blocks) {
    if (b.type === 'code') continue; /* 代码块里不识别行内语法 */
    if (b.type !== 'paragraph') continue;
    scanInlineRange(src, b.start, b.end, inlines, lineEndOf, true);
  }

  for (let i = 0; i < lines.length; i++) {
    if (codeLines[i]) continue; /* 代码块里不识别行内语法 */
    if (inPara.has(i)) continue; /* 段落已经整段扫过了 */
    scanInlineRange(src, lines[i].start, lines[i].end, inlines, lineEndOf, false);
  }

  return { blocks: blocks, inlines: inlines };
}

/** 给一个偏移，找到它所在的那一行（按行首偏移二分） */
function blockOfLine(blocks, offset) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (offset >= b.start && offset <= b.end) return b;
  }
  return null;
}

/** 给一个偏移，返回它所在行的结束偏移（行内代码 / 链接不许越过它） */
function makeLineEndLookup(lines) {
  return function (offset) {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const L = lines[mid];
      if (offset < L.start) hi = mid - 1;
      else if (offset > L.end) lo = mid + 1;
      else return L.end;
    }
    return offset;
  };
}

/* 既是 CommonJS 模块，也能直接 <script src> 进浏览器（拿 globalThis.Markdown） */
if (typeof module === 'object' && module.exports) {
  module.exports = {
    scan: scan,
    /* 附加导出，方便装饰器按行隐藏标记 */
    lineMarkers: lineMarkers,
  };
} else if (typeof globalThis !== 'undefined') {
  globalThis.Markdown = {
    scan: scan,
    lineMarkers: lineMarkers,
  };
}
