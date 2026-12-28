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
 *           quote 的 marker 只覆盖第一行第一层的大于号；
 *           嵌套引用其余层的标记用 lineMarkers(行内容) 逐段拿
 *   info    代码块的语言
 *   plain   这块是不是「普通段落」（顶层正文段落）。
 *           true  → 行首空格是多余的，可以安全清掉；
 *           false → 属于列表 / 代码块 / 引用等，缩进有结构意义，不能动。
 *   inList  这块是不是在列表容器里面
 *   indented  代码块专用：true = 缩进代码块（4 格以上），false = 围栏代码块
 *   textLike  缩进代码块专用：内容看起来像「正文」而不是代码
 *           （用来识别「其实是正文、只是被缩进了」的段落）
 *   items   列表专用：每一项的信息（含 level 层级）
 *   level   列表专用：列表块的层级（等于第一项的层级）
 *
 * inlines —— 行内语法：
 *   type            'bold' | 'italic' | 'bold italic'（粗斜体）| 'strike' | 'code' | 'link' | 'image'
 *   start / end     内容的范围（不含标记）
 *   markerStart / markerEnd  整段语法的范围（含内容）
 *   url             link / image 的地址
 *   title           link / image 的标题（`[文](地址 "标题")` 里的「标题」）；
 *                   没有标题时是空串 ''。url 不含标题。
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
 * 缩进代码块（CommonMark）：
 *   空行之后，缩进 4 格及以上的内容构成缩进代码块；
 *   代码块内部的相对缩进（超过 4 格的部分）会被保留。
 *   缩进代码块不能打断段落 —— 段落中间出现的 4 格缩进仍然算段落。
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

/**
 * 行的前导缩进宽度。
 * 制表符按 4 列制表位算（CommonMark 的规矩）。
 * 返回 { width, chars }：width 是列宽，chars 是空白字符个数。
 */
function indentWidth(content) {
  let w = 0;
  let i = 0;
  while (i < content.length) {
    const c = content.charCodeAt(i);
    if (c === CH_SPACE) {
      w++;
      i++;
      continue;
    }
    if (c === CH_TAB) {
      w += 4 - (w % 4);
      i++;
      continue;
    }
    break;
  }
  return { width: w, chars: i };
}

/**
 * 列表项的层级：每 2 格缩进算一级，顶层是 1。
 * （墨阁自己的约定，只要求「层级能区分开」，不追求 CommonMark 精确。）
 */
function listLevelOf(indent) {
  return 1 + Math.floor(indent / 2);
}

/**
 * 这段文字看起来像「正文」而不是代码吗？
 * 用来识别「本来就是正文、只是被多缩进了 4 格」的段落。
 */
function looksLikeText(s) {
  if (/[\u3000-\u9fff\uff00-\uffef]/.test(s)) return true; /* 有中文 */
  /* 一眼是代码的，先排除掉 */
  if (
    /(^|\n)\s*(const|let|var|function|class|import|export|return|if|for|while|def|func|public|private|static)\b/.test(s)
  ) {
    return false;
  }
  if (/[A-Za-z][ \t]+[A-Za-z]/.test(s)) return true; /* 至少两个单词 */
  const t = s.trim();
  if (t && /[。！？；：，、.!?;,]$/.test(t)) return true; /* 句末标点 */
  return false;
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

/**
 * 引用：行首最多 3 个空格 + 大于号。
 * 返回 marker（第一层的大于号和它后面的空格），以及每层一段的 markers ——
 * 嵌套引用 `> > 文字` 有两层，**每层**的 `>` 都要藏起来。
 */
function matchQuote(content) {
  let p = 0;
  while (p < 3 && p < content.length && content.charCodeAt(p) === CH_SPACE) p++;
  if (p >= content.length || content.charCodeAt(p) !== CH_GT) return null;
  let e = p + 1;
  while (e < content.length && isSpaceCode(content.charCodeAt(e))) e++;
  /* 逐层收集：每层是 '>' 加上紧跟的空白 */
  const markers = [];
  while (p < content.length && content.charCodeAt(p) === CH_GT) {
    let q = p + 1;
    while (q < content.length && isSpaceCode(content.charCodeAt(q))) q++;
    markers.push({ start: p, end: q });
    p = q;
  }
  return { markerStart: markers[0].start, markerEnd: markers[0].end, markers: markers };
}

/**
 * 列表项：- * + 或 1. 2) ，符号后必须跟空白。
 * @param {string} content   行内容
 * @param {number} [maxIndent=3] 行首最多允许几个空格（默认 3 = CommonMark 的上限；
 *                          在列表容器里会放宽，好让嵌套列表项能被认出来）
 */
function matchListItem(content, maxIndent) {
  const lim = maxIndent === undefined ? 3 : maxIndent;
  let p = 0;
  while (p < content.length && p < lim && content.charCodeAt(p) === CH_SPACE) p++;
  if (p >= content.length) return null;
  const c = content.charCodeAt(p);
  let ordered = false;
  let markerLen;
  let markerEnd;
  if (c === CH_MINUS || c === CH_STAR || c === CH_PLUS) {
    markerLen = 1;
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
    markerLen = n + 1;
    markerEnd = p + n + 1;
  } else {
    return null;
  }
  if (markerEnd < content.length && !isSpaceCode(content.charCodeAt(markerEnd))) return null;
  let e = markerEnd;
  while (e < content.length && isSpaceCode(content.charCodeAt(e))) e++;
  return {
    ordered: ordered,
    markerStart: p,
    markerEnd: e,
    contentStart: e,
    /* 符号本身占几格（"- " 是 2，"1. " 是 3）—— 用来算容器的内容缩进 */
    markerWidth: markerLen + 1,
    /* 符号前的空格数 */
    indent: p,
  };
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
  if (/^ {0,3}\$\$/.test(content)) return true;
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
  /*
   * 列表容器上下文：
   *   contentIndent —— 列表项正文的起始缩进（"- " 是 2，"1. " 是 3）。
   *   在容器里，缩进达到 contentIndent 的内容都还属于这个列表；
   *   缩进再深 4 格（contentIndent + 4）才算列表里的缩进代码块。
   * 容器之外：缩进 4 格就是缩进代码块。
   */
  let listCtx = null;

  while (i < total) {
    const line = lines[i];
    if (isBlankLine(line.content)) {
      i++;
      continue;
    }

    const ind = indentWidth(line.content);

    /* 还在列表容器里吗？ */
    if (listCtx) {
      const relaxed = matchListItem(line.content, listCtx.contentIndent + 3);
      if (ind.width < listCtx.contentIndent && !relaxed) {
        /* 出了列表容器，这一行归外层，重新判断 */
        listCtx = null;
        continue;
      }
    }

    const inList = !!listCtx;
    /* 缩进代码块所需的缩进量 */
    const codeIndent = inList ? listCtx.contentIndent + 4 : 4;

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
        indented: false,
        plain: false,
        inList: inList,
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
      listCtx = null;
      i = lastIdx + 1;
      continue;
    }

    /* 块级数学公式 $$…$$ */
    const mathBlock = matchMathBlock(lines, i);
    if (mathBlock) {
      const first = lines[i];
      const last = lines[mathBlock.lastLine];
      blocks.push({
        type: 'mathBlock',
        plain: false,
        inList: inList,
        start: first.start,
        end: last.end,
        line: i + 1,
        /* 公式正文（TeX 源码） */
        tex: mathBlock.tex,
        display: true,
        /* 定界符的位置（行内偏移 → 绝对偏移） */
        marker: {
          start: first.start + mathBlock.openStart,
          end: first.start + mathBlock.openEnd,
        },
        closeMarker: {
          start: lines[mathBlock.lastLine].start + mathBlock.closeStart,
          end: lines[mathBlock.lastLine].start + mathBlock.closeEnd,
        },
        /* 内容行（多行块才有）：渲染态要全藏 */
        texLines:
          mathBlock.kind === 'multi'
            ? lines
                .slice(i + 1, mathBlock.lastLine)
                .map((L) => ({ start: L.start, end: L.end }))
            : [],
      });
      /*
       * 块级公式内部**不做行内扫描** ——
       * 公式里的 `*` `_` `[` 都是 LaTeX 的一部分，不是 Markdown 语法。
       */
      for (let j = i; j <= mathBlock.lastLine; j++) codeLines[j] = true;
      listCtx = null;
      i = mathBlock.lastLine + 1;
      continue;
    }

    /* ATX 标题 */
    const heading = matchHeading(line.content);
    if (heading) {
      blocks.push({
        type: 'heading',
        plain: false,
        inList: inList,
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
        plain: false,
        inList: inList,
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
        plain: false,
        inList: inList,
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
    const item = matchListItem(line.content, inList ? listCtx.contentIndent + 3 : 3);
    if (item) {
      if (!listCtx) {
        listCtx = {
          baseIndent: ind.width,
          contentIndent: ind.width + item.markerWidth,
        };
      }
      /* 容器里的嵌套列表项也算同一个列表块（层级记在 items 里） */
      const lim = listCtx.contentIndent + 3;
      const items = [];
      let j = i;
      while (j < total) {
        const m = matchListItem(lines[j].content, lim);
        if (!m || m.ordered !== item.ordered) break;
        const itemIndent = indentWidth(lines[j].content).width;
        items.push({
          line: j + 1,
          start: lines[j].start,
          end: lines[j].end,
          indent: itemIndent,
          level: listLevelOf(itemIndent),
          ordered: m.ordered,
          marker: {
            start: lines[j].start + m.markerStart,
            end: lines[j].start + m.markerEnd,
          },
          contentStart: lines[j].start + m.contentStart,
        });
        j++;
      }
      blocks.push({
        type: 'list',
        start: line.start,
        end: lines[j - 1].end,
        line: i + 1,
        ordered: item.ordered,
        level: items.length ? items[0].level : 1,
        items: items,
        plain: false,
        inList: inList,
        marker: {
          start: line.start + item.markerStart,
          end: line.start + item.markerEnd,
        },
      });
      i = j;
      continue;
    }

    /* 缩进代码块：空行之后缩进 4 格及以上的内容（CommonMark） */
    if (ind.width >= codeIndent) {
      let last = i;
      let j = i;
      while (j < total) {
        const c = lines[j].content;
        if (isBlankLine(c)) {
          j++;
          continue;
        }
        if (indentWidth(c).width < codeIndent) break;
        last = j;
        j++;
      }
      const body = lines
        .slice(i, last + 1)
        .map((L) => L.content)
        .join('\n');
      blocks.push({
        type: 'code',
        indented: true,
        plain: false,
        inList: inList,
        start: line.start,
        end: lines[last].end,
        line: i + 1,
        info: '',
        marker: null,
        indent: codeIndent,
        textLike: looksLikeText(body),
      });
      for (let k = i; k <= last; k++) codeLines[k] = true;
      i = last + 1;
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
        plain: false,
        inList: inList,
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
      /* 列表容器里的段落：缩进比容器内容缩进还小的行不属于这个列表 */
      if (j > i && inList && indentWidth(c).width < listCtx.contentIndent) break;
      if (j > i && startsBlock(c, lines, j)) break;
      j++;
    }
    blocks.push({
      type: 'paragraph',
      plain: !inList,
      inList: inList,
      start: line.start,
      end: lines[j - 1].end,
      line: i + 1,
      marker: null,
    });
    i = j;
  }
}

/* ------------------------------------------------------------ 行内扫描 */

/**
 * 数学公式：行内 `$…$` 与块级 `$$…$$`（Pandoc 的 tex_math_dollars 规则）。
 *
 * 为什么规则这么严：
 * 中文正文里 `$` 完全可能是价格（`100 美元`、`花了 $100`），
 * 判定太松就会把普通文字当公式、渲染出一堆乱码。
 *
 * 行内 `$…$` 的成立条件（Pandoc / Typora / Obsidian 一致）：
 *   1. 开 `$` 后紧邻**非空白**
 *   2. 闭 `$` 前紧邻**非空白**
 *   3. 闭 `$` 后**不能紧跟数字**（`$100 和 $200` 是两个价格，不是公式）
 *      —— 除非闭 `$` 前是 `}`（`\text{100}$5` 放行）
 *   4. **同一行**闭合，不跨行
 *   5. 内容非空
 *   6. `$$` 不作行内定界符
 *   7. `\$` 是转义
 *   8. `a$b$c` **算公式**（不做 alpha 边界，与 Pandoc 一致）
 *
 * 已知局限（Pandoc 也一样）：`花了 $100 买了 $200 的东西` 这种中文句式
 * 两个 `$` 都合法，会被当成公式 —— 教用户写 `\$` 即可。
 */

const CH_DOLLAR = 36; /* '$' */

/**
 * 匹配行内公式 `$…$`。
 * @param {string} text 全文
 * @param {number} i    开 `$` 的偏移
 * @param {number} to   本行的结尾偏移（行内公式不跨行）
 * @returns {{inline: object, next: number}|null}
 */
function matchMathInline(text, i, to) {
  if (text.charCodeAt(i) !== CH_DOLLAR) return null;
  /* `$$` 是块级，不在这里处理 */
  if (text.charCodeAt(i + 1) === CH_DOLLAR) return null;

  const contentStart = i + 1;
  /* 开 `$` 后不能是空白 */
  if (contentStart >= to) return null;
  if (isSpaceCode(text.charCodeAt(contentStart))) return null;

  for (let j = contentStart; j < to; j++) {
    const c = text.charCodeAt(j);
    if (c === CH_BACKSLASH) {
      j++; /* `\$` 是转义，跳过 */
      continue;
    }
    if (c !== CH_DOLLAR) continue;
    /* 闭 `$` 前不能是空白 */
    if (j <= contentStart) return null;
    if (isSpaceCode(text.charCodeAt(j - 1))) continue;
    /* 内容不能为空 */
    if (j === contentStart) continue;

    /* 闭 `$` 后不能紧跟数字（`$100 和 $200` 是两个价格） */
    const after = j + 1;
    if (after < to) {
      const nc = text.charCodeAt(after);
      if (nc >= 48 && nc <= 57) {
        /* 除非闭 `$` 前是 `}`（`\text{100}$5`） */
        if (text.charCodeAt(j - 1) !== 125 /* '}' */) continue;
      }
    }

    const contentEnd = j;
    return {
      inline: {
        type: 'math',
        display: false,
        /* TeX 正文范围（不含定界符） */
        start: contentStart,
        end: contentEnd,
        /* 整段范围（含定界符） */
        markerStart: i,
        markerEnd: j + 1,
        /* 要藏起来的是两个定界符 */
        hide: [
          [i, i + 1],
          [j, j + 1],
        ],
        tex: text.slice(contentStart, contentEnd),
      },
      next: j + 1,
    };
  }
  return null;
}

/**
 * 匹配块级公式 `$$…$$`。
 *
 * 规则：
 *   · 开 `$$` 必须在行首（≤3 个空格）
 *   · 可以单行（`$$a+b$$`），也可以多行（中间不能有空行）
 *   · 闭 `$$` 行：行首 ≤3 空格 + `$$` + 尾随空白
 *   · 空公式不算
 *
 * @param {Array}  lines  行数组（每项有 content / start / end）
 * @param {number} idx    开 `$$` 所在行
 * @returns {object|null}
 */
function matchMathBlock(lines, idx) {
  const line = lines[idx];
  if (!line) return null;
  const content = line.content;

  /* 开 `$$` 必须在行首（≤3 空格） */
  const m = /^ {0,3}\$\$/.exec(content);
  if (!m) return null;
  const openStart = m[0].length - 2; /* 行内偏移 */
  const afterOpen = m[0].length;

  /* 单行块：$$a+b$$ */
  const single = /^ {0,3}\$\$(.+?)\$\$ *$/.exec(content);
  if (single && single[1].length > 0) {
    const openStart = single[0].indexOf('$$');
    const contentStart = openStart + 2;
    const contentEnd = contentStart + single[1].length;
    return {
      kind: 'single',
      openStart: openStart,
      openEnd: openStart + 2,
      closeStart: contentEnd,
      closeEnd: contentEnd + 2,
      tex: single[1],
      lastLine: idx,
    };
  }

  /* 多行块 */
  const texLines = [];
  let closeLine = -1;
  let closeStart = -1;
  for (let j = idx + 1; j < lines.length; j++) {
    const c = lines[j].content;
    if (isBlankLine(c)) break; /* 中间不能有空行 */
    const cm = /^ {0,3}\$\$ *$/.exec(c);
    if (cm) {
      closeLine = j;
      closeStart = cm[0].length - 2;
      break;
    }
    texLines.push(c);
  }
  if (closeLine < 0) return null; /* 没闭合 */
  const tex = texLines.join('\n');
  if (tex.trim() === '') return null; /* 空公式 */

  return {
    kind: 'multi',
    openStart: openStart,
    openEnd: openStart + 2,
    closeStart: closeStart,
    closeEnd: closeStart + 2,
    tex: tex,
    firstTexLine: idx + 1,
    lastTexLine: closeLine - 1,
    lastLine: closeLine,
  };
}

/* ---------------------------------------------------------- 数学区间 */

/**
 * 找出这一段里的所有行内公式（返回完整的 inline 对象）。
 *
 * 强调 / 链接命中之后会把整段跳过，所以它们**内部**的公式要单独补扫 ——
 * `**粗 $a*b$ 体**` 里的公式也得被识别出来。
 */
function findMathInlines(text, from, to) {
  const out = [];
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (c === CH_BACKSLASH) {
      i += 2;
      continue;
    }
    if (c === CH_BACKTICK) {
      /* 行内代码里的 $ 不是公式 */
      const r = matchInlineCode(text, i, to);
      if (r) {
        i = r.next;
        continue;
      }
      i++;
      continue;
    }
    if (c === CH_DOLLAR && text.charCodeAt(i + 1) !== CH_DOLLAR) {
      const m = matchMathInline(text, i, to);
      if (m) {
        out.push(m.inline);
        i = m.next;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * 一行里的「数学区间」——公式的正文范围（不含定界符）。
 *
 * 为什么要这张表：
 * 公式里的 `*` `_` 不能被当成强调，两个公式之间的正文也不能被
 * 强调的「找闭合」跨过去吃掉。所以扫行内语法之前先算出这张表，
 * matchEmphasis / matchLink 找闭合时跳过这些区间。
 *
 * 区间是**升序**的（扫描顺序决定的），查找用二分或线性指针。
 */
function makeMathRegions(text, from, to) {
  const inlines = findMathInlines(text, from, to);
  const regions = [];
  for (let k = 0; k < inlines.length; k++) {
    regions.push({ start: inlines[k].start, end: inlines[k].end });
  }
  return regions;
}

/**
 * 这个偏移是否落在某个数学区间里？
 * @param {Array} regions 升序的区间表
 * @param {number} off     偏移
 */
function inMathRegion(regions, off) {
  if (!regions || !regions.length) return false;
  for (let k = 0; k < regions.length; k++) {
    const r = regions[k];
    if (off >= r.start && off < r.end) return true;
    if (off < r.start) return false; /* 升序，后面更靠后 */
  }
  return false;
}

/**
 * 找到下一个不在数学区间里的偏移（>= from）。
 * 用于「找闭合」的循环：整段跳过公式区间。
 * @returns {number} 找不到时返回 -1
 */
function nextOutsideMath(regions, from, limit) {
  let off = from;
  while (off < limit) {
    const r = findMathRegion(regions, off);
    if (!r) return off;
    off = r.end;
  }
  return -1;
}

/** 找到包含 off（或从 off 开始遇到的第一个）数学区间 */
function findMathRegion(regions, off) {
  if (!regions || !regions.length) return null;
  for (let k = 0; k < regions.length; k++) {
    const r = regions[k];
    if (r.end <= off) continue;
    return r;
  }
  return null;
}

/**
 * 行内代码：n 个反引号围起来的 code span（CommonMark 规则）。
 *   `码`   ``a ` b``   ```x``y```
 *
 * 起始反引号串有 n 个，就必须由**恰好** n 个反引号结束 ——
 * 串长不一样的反引号（比如 `a ` b` 里中间那个 `）只是字面量。
 * 内容首尾各一个空格（且不全空白）会被去掉，这是 CommonMark 的
 * 「两端去一个空格」规则；单反引号、内容为空（``）以及没闭合的都不算。
 */
function matchInlineCode(text, i, to) {
  let n = 0;
  while (i + n < to && text.charCodeAt(i + n) === CH_BACKTICK) n++;
  /* 找一串恰好 n 个反引号 */
  let k = i + n;
  let close = -1;
  while (k < to) {
    if (text.charCodeAt(k) !== CH_BACKTICK) {
      k++;
      continue;
    }
    let m = 0;
    while (k + m < to && text.charCodeAt(k + m) === CH_BACKTICK) m++;
    if (m === n) {
      close = k;
      break;
    }
    k += m;
  }
  if (close < 0) return null; /* 没闭合：按普通文本 */
  /* 内容范围：去掉首尾各一个空格（内容里有非空白时） */
  let contentStart = i + n;
  let contentEnd = close;
  if (
    contentEnd - contentStart >= 2 &&
    isSpaceCode(text.charCodeAt(contentStart)) &&
    isSpaceCode(text.charCodeAt(contentEnd - 1))
  ) {
    let hasNonSpace = false;
    for (let p = contentStart + 1; p < contentEnd - 1; p++) {
      if (!isSpaceCode(text.charCodeAt(p))) {
        hasNonSpace = true;
        break;
      }
    }
    if (hasNonSpace) {
      contentStart++;
      contentEnd--;
    }
  }
  if (contentEnd <= contentStart) return null; /* 空内容不算 */
  return {
    inline: {
      type: 'code',
      start: contentStart,
      end: contentEnd,
      markerStart: i,
      markerEnd: close + n,
      /* 藏掉两头的反引号串（n 个） */
      hide: [[i, i + n], [close, close + n]],
    },
    next: close + n,
  };
}

/**
 * 强调：* * ** __ *** ___ ~~
 *
 * 开头可以是一到三个标记符（`*` / `_`）：
 *   *斜*       → italic
 *   **粗**     → bold
 *   ***粗斜*** → bold + italic（粗斜体，两端三个 marker 全藏）
 * 闭合标记必须与开头**等长**；长度 3 但如果找不到等长的闭合，
 * 退回按 2 个（粗体）再试，再不行按 1 个（斜体）试 ——
 * 这和 CommonMark 的「尽量用上开头标记」一致。
 * 删除线 `~~` 只有一种长度。
 */
function matchEmphasis(text, from, i, to, mathRegions) {
  const c = text.charCodeAt(i);
  const isTilde = c === CH_TILDE;
  if (isTilde && text.charCodeAt(i + 1) !== CH_TILDE) return null;

  /* 开头的标记串长度 */
  let run = 0;
  while (i + run < to && text.charCodeAt(i + run) === c) run++;
  let tries;
  if (isTilde) {
    tries = [2];
  } else if (run >= 3) {
    tries = [3, 2, 1];
  } else if (run === 2) {
    tries = [2, 1];
  } else {
    tries = [1];
  }

  for (const markerLen of tries) {
    /*
     * 找闭合：一串恰好 markerLen 个 c（串更长的不算）。
     *
     * ⚠️ **必须跳过数学区间** —— 否则公式里的 `*` 会被当强调，
     * 更糟的是两个公式之间的正文会被「跨过去」配成一对：
     *   `$a*b$ 和 $c*d$ 的乘积` 会被解析成斜体 `b$ 和 $c`。
     */
    let close = -1;
    let j = i + markerLen;
    while (j < to) {
      /* 跳过公式区间 */
      const outside = nextOutsideMath(mathRegions, j, to);
      if (outside < 0) break;
      if (outside !== j) {
        j = outside;
        continue;
      }
      if (text.charCodeAt(j) !== c) {
        j++;
        continue;
      }
      let m = 0;
      while (j + m < to && text.charCodeAt(j + m) === c) m++;
      if (m === markerLen) {
        close = j;
        break;
      }
      j += m;
    }
    if (close < 0) continue; /* 这个长度没闭合，换下一个长度 */

    const contentStart = i + markerLen;
    const contentEnd = close;
    if (contentEnd <= contentStart) continue; /* 空内容 */
    if (isSpaceCode(text.charCodeAt(contentStart))) continue; /* 标记后面不能是空白 */
    if (isSpaceCode(text.charCodeAt(contentEnd - 1))) continue; /* 标记前面不能是空白 */

    if (c === CH_UNDERSCORE) {
      /* 下划线要求两侧不是词内字符（snake_case 不算斜体） */
      if (i > from && isWordCharCode(text.charCodeAt(i - 1))) return null;
      if (contentEnd + markerLen < to && isWordCharCode(text.charCodeAt(contentEnd + markerLen))) {
        return null;
      }
    }

    let type;
    if (isTilde) type = 'strike';
    else if (markerLen === 3) type = 'bold italic'; /* 粗斜体：样式层拆成两个 class */
    else if (markerLen === 2) type = 'bold';
    else type = 'italic';

    return {
      inline: {
        type: type,
        start: contentStart,
        end: contentEnd,
        markerStart: i,
        markerEnd: close + markerLen,
        /* 藏掉两头的标记（*** / ** / * / ~~） */
        hide: [[i, contentStart], [contentEnd, close + markerLen]],
      },
      next: close + markerLen,
    };
  }
  return null; /* 都没闭合：按普通文本 */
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
 *   url       —— 链接/图片的地址（去掉首尾空白；带标题时**不含**标题）
 *   title     —— 链接/图片的标题（`"标题"` / `'标题'` / `(标题)`），没有就不出现
 */
/**
 * 拆开 `(地址 "标题")` 括号里的内容。
 * 地址可以是 `<...>` 包起来的（里面可以有空格），否则到第一个空白为止；
 * 剩下的部分如果是一对引号/圆括号包着的标题，就当 title。
 * @returns {{ url: string, title: string }}
 */
function parseLinkDestination(raw) {
  const s = raw;
  let url = '';
  let rest = '';
  let p = 0;
  while (p < s.length && isSpaceCode(s.charCodeAt(p))) p++;
  if (p < s.length && s.charCodeAt(p) === 60) {
    /* <地址>：尖括号里可以有空格 */
    const gt = indexOfChar(s, 62, p + 1, s.length);
    if (gt >= 0) {
      url = s.slice(p + 1, gt);
      rest = s.slice(gt + 1);
      p = s.length;
    }
  }
  if (p < s.length) {
    let q = p;
    while (q < s.length && !isSpaceCode(s.charCodeAt(q))) q++;
    url = s.slice(p, q);
    rest = s.slice(q);
  }
  rest = rest.trim();
  let title = '';
  if (rest.length >= 2) {
    const open = rest.charCodeAt(0);
    const close = rest.charCodeAt(rest.length - 1);
    if (
      (open === 34 && close === 34) || /* "标题" */
      (open === 39 && close === 39) || /* '标题' */
      (open === 40 && close === 41) /* (标题) */
    ) {
      title = rest.slice(1, -1);
    }
  }
  return { url: url, title: title };
}

function matchLink(text, i, to, mathRegions) {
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
    /* 跳过数学区间：公式里的 ']' 不是链接的结束 */
    const outside = nextOutsideMath(mathRegions, k, to);
    if (outside < 0) break;
    if (outside !== k) {
      k = outside - 1;
      continue;
    }
    const c = text.charCodeAt(k);
    if (c === CH_BACKSLASH) {
      k++;
      continue;
    }
    if (!isImage && c === CH_BANG && text.charCodeAt(k + 1) === CH_LBRACKET) {
      const img = matchLink(text, k, to, mathRegions);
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
    /* 跳过数学区间：公式里的 ')' 不是链接地址的结束 */
    const outside = nextOutsideMath(mathRegions, k, to);
    if (outside < 0) break;
    if (outside !== k) {
      k = outside - 1;
      continue;
    }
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

  const dest = parseLinkDestination(text.slice(closeBracket + 2, closeParen));
  return {
    inline: {
      type: isImage ? 'image' : 'link',
      start: contentStart,
      end: contentEnd,
      markerStart: i,
      markerEnd: closeParen + 1,
      url: dest.url,
      title: dest.title,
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
  /*
   * 先算出这一段的数学区间 —— 强调 / 链接的「找闭合」要跳过它们，
   * 而且 `$…$` 本身也要作为一个行内语法被识别出来。
   */
  const mathRegions = makeMathRegions(text, from, to);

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
    if (c === CH_DOLLAR && text.charCodeAt(i + 1) !== CH_DOLLAR) {
      /* 行内公式 `$…$`（不跨行） */
      const r = matchMathInline(text, i, lineEndOf(i));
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
      const r = matchEmphasis(text, from, i, limit, mathRegions);
      if (r) {
        out.push(r.inline);
        /*
         * 强调**内部**的公式也要识别 ——
         * `**粗 $a*b$ 体**` 里的公式不是斜体的一部分，是独立的公式。
         */
        const inner = findMathInlines(text, r.inline.start, r.inline.end);
        for (const m of inner) out.push(m);
        i = r.next;
        continue;
      }
      i++;
      continue;
    }
    if (c === CH_LBRACKET || c === CH_BANG) {
      /* 链接不跨行 */
      const r = matchLink(text, i, lineEndOf(i), mathRegions);
      if (r) {
        out.push(r.inline);
        /* 徽章（链接里套图片）：里面的图片要单独记一条 */
        if (r.inline.children && r.inline.children.length) {
          for (const child of r.inline.children) {
            out.push(child);
          }
        }
        /* 链接**文字**里的公式也要识别（`[$a+b$](url)`） */
        const inner = findMathInlines(text, r.inline.start, r.inline.end);
        for (const m of inner) out.push(m);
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
    return quote.markers;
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

/* ------------------------------------------------- 给上层的判断接口 */

/**
 * 这块是不是「普通段落」？
 * 普通段落 = 顶层的正文段落：行首空格是多余的，可以安全清掉。
 * 列表 / 代码块 / 引用 / 标题 / 表格都不是普通段落 —— 它们的缩进有结构意义。
 * @param {object} block 块
 * @returns {boolean}
 */
function isPlainParagraph(block) {
  return !!block && block.type === 'paragraph' && block.plain === true;
}

/**
 * 逐行扫描：给每一行标出「它是什么」。
 * 上层（清段首空格、按 Tab 调层级）靠这个决定动不动某一行。
 *
 * 返回的每一项：
 *   line / start / end / content   行号与范围
 *   indent                        前导缩进的列宽（制表符按 4 列算）
 *   blank                         是不是空行
 *   type                          'blank' | 'paragraph' | 'list' | 'code' |
 *                                 'heading' | 'quote' | 'rule' | 'table'
 *   plain                         是不是普通段落（可安全清行首空格）
 *   inList                        是不是在列表容器里
 *   code / indentedCode           是不是代码块 / 是不是缩进代码块
 *   textLike                      缩进代码块里的内容看起来像正文（不是代码）
 *   listLevel                     列表项的层级（非列表行是 0）
 *   item                          列表项的详情（含 marker / contentStart）
 *   block                         这一行所属的块
 *
 * @param {string} text 全文
 * @returns {{ lines: Array, blocks: Array }}
 */
function scanLines(text) {
  const src = typeof text === 'string' ? text : '';
  const lines = splitLines(src);
  const blocks = [];
 const codeLines = [];
  scanBlocks(lines, blocks, codeLines);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    const b = blockOfLine(blocks, L.start);
    const ind = indentWidth(L.content);
    const blank = isBlankLine(L.content);
    let item = null;
    if (b && b.type === 'list' && b.items) {
      for (const it of b.items) {
        if (it.line === i + 1) {
          item = it;
          break;
        }
      }
    }
    out.push({
      line: i + 1,
      start: L.start,
      end: L.end,
      content: L.content,
      indent: ind.width,
      blank: blank,
      type: blank ? 'blank' : b ? b.type : 'paragraph',
      plain: !blank && isPlainParagraph(b),
      inList: !blank && !!b && b.inList === true,
      code: !blank && !!b && b.type === 'code',
      indentedCode: !blank && !!b && b.type === 'code' && b.indented === true,
      textLike: !blank && !!b && b.textLike === true,
      listLevel: item ? item.level : b && b.type === 'list' ? b.level : 0,
      item: item,
      block: b,
    });
  }
  return { lines: out, blocks: blocks };
}

/**
 * 给一个偏移，说清「这一行是什么」。
 * @param {string} text   全文
 * @param {number} offset 光标偏移
 * @returns {object|null} 与 scanLines().lines 里的一项同构
 */
function describeOffset(text, offset) {
  const src = typeof text === 'string' ? text : '';
  const lines = splitLines(src);
  for (let i = 0; i < lines.length; i++) {
    if (offset >= lines[i].start && offset <= lines[i].end) {
      const r = scanLines(src);
      return r.lines[i];
    }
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
    /* 判断接口：这一行 / 这一块是不是普通段落 */
    isPlainParagraph: isPlainParagraph,
    scanLines: scanLines,
    describeOffset: describeOffset,
    blockAtOffset: blockOfLine,
  };
} else if (typeof globalThis !== 'undefined') {
 globalThis.Markdown = {
   scan: scan,
   lineMarkers: lineMarkers,
    isPlainParagraph: isPlainParagraph,
    scanLines: scanLines,
    describeOffset: describeOffset,
    blockAtOffset: blockOfLine,
 };
}
