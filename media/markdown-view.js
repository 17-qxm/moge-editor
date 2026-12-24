/*!
 * markdown-view.js —— Monaco 上的 Markdown 渲染装饰器
 *
 * 干的事：把 lib/markdown.js 扫出来的「块 / 行内语法」，翻译成 Monaco 的装饰，
 * 让编辑器看起来像一份排好版的稿子：
 *   · 标题 —— 换字号（用 CSS 变量把上限夹在行高里）+ 隐藏 '#' 记号
 *   · 加粗 / 斜体 / 删除线 / 行内代码 —— 上样式 + 隐藏记号
 *   · 链接 —— 文字留样式，方括号与 '(地址)' 整段隐藏
 *   · 图片 —— 从 '!' 到右括号整段隐藏
 *   · 代码块 / 引用 / 列表 / 分隔线 / 表格 —— 上块级样式
 *
 * 约定（三方对齐，改动前先看 lib/markdown.js）：
 *   · 所有偏移都是 UTF-16 码元（Monaco 的 offset 口径），直接可用；
 *   · 隐藏用 .moge-md-hide（display:none），Monaco 的光标位置是量 DOM 得到的，
 *     所以隐藏之后光标 / 选区依然落在正确的地方；
 *   · 零依赖、纯 CommonJS（也能 <script src> 进浏览器拿 globalThis.MarkdownView）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.MarkdownView = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 标题相对正文字号的倍数（h1 .. h6） */
  var HEADING_RATIO = [1.6, 1.4, 1.25, 1.15, 1.08, 1.05];

  /* 每个 model 记住上一批装饰 id，下次 deltaDecorations 换掉 */
  var decorationIds = new WeakMap();

  /* ------------------------------------------------------------ 小工具 */

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    if (!isNum(v)) return lo;
    return v < lo ? lo : v > hi ? hi : v;
  }

  /* -------------------------------------------------------- 文本 / 偏移 */

  /**
   * 建立「偏移 ↔ 行列」的换算表。
   * 不用 model.getPositionAt：它按 model 内部的 EOL 记账，
   * 跟扫描器拿到的文本（model.getValue()）可能差一个换行长度，自己算更稳。
   */
  function createContext(model) {
    var text = '';
    try {
      if (model && typeof model.getValue === 'function') text = String(model.getValue());
    } catch (_) {
      text = '';
    }

    /* 每一行的起始偏移 */
    var starts = [0];
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code === 10) {
        starts.push(i + 1);
      } else if (code === 13) {
        if (text.charCodeAt(i + 1) === 10) i++;
        starts.push(i + 1);
      }
    }

    return {
      text: text,
      length: text.length,
      starts: starts,

      /* 偏移 -> { line（1 起）, column（1 起） } */
      posAt: function (offset) {
        var o = clamp(offset, 0, this.length);
        var lo = 0;
        var hi = this.starts.length - 1;
        while (lo < hi) {
          var mid = (lo + hi + 1) >> 1;
          if (this.starts[mid] <= o) lo = mid;
          else hi = mid - 1;
        }
        return { line: lo + 1, column: o - this.starts[lo] + 1 };
      },

      /* 所在行的起始偏移 */
      lineStart: function (offset) {
        return this.starts[this.posAt(offset).line - 1];
      },

      /* 所在行的结束偏移（不含换行符） */
      lineEnd: function (offset) {
        var o = clamp(offset, 0, this.length);
        var t = this.text;
        while (o < t.length) {
          var c = t.charCodeAt(o);
          if (c === 10 || c === 13) break;
          o++;
        }
        return o;
      },

      /* 偏移落在第几行（1 起） */
      lineOf: function (offset) {
        return this.posAt(offset).line;
      },
    };
  }

  /* -------------------------------------------------------- 装饰的构造 */

  function createBuilder(ctx) {
    var decos = [];
    /* 描述去重表：同一个基名第二次出现就加 #2、#3…… */
    var used = Object.create(null);

    function describe(base) {
      if (!(base in used)) {
        used[base] = 1;
        return base;
      }
      used[base] += 1;
      return base + '#' + used[base];
    }

    /* 偏移 -> Monaco 用的 range（普通对象即可，Monaco 会自己 lift） */
    function range(start, end) {
      var s = clamp(start, 0, ctx.length);
      var e = clamp(end, 0, ctx.length);
      if (e <= s) return null;
      var ps = ctx.posAt(s);
      var pe = ctx.posAt(e);
      return {
        startLineNumber: ps.line,
        startColumn: ps.column,
        endLineNumber: pe.line,
        endColumn: pe.column,
      };
    }

    function push(start, end, className, base) {
      var r = range(start, end);
      if (!r) return;
      decos.push({
        range: r,
        options: {
          inlineClassName: className,
          description: describe(base || className.split(' ')[0]),
          inlineClassNameAffectsLetterSpacing: false,
        },
      });
    }

    return {
      decos: decos,

      /* 光标所在的行：块级标记（# / > / 围栏 / 表格分隔行）在这行时不隐藏 */
      revealLine: -1,
      setRevealLine: function (lineNumber) {
        this.revealLine = isNum(lineNumber) ? lineNumber : -1;
      },

      /*
       * 光标所在的行内语法块：true 时这个块的标记不隐藏。
       * 行内标记按「块」判断（不是按行）—— 同一行里两个 ** 时，
       * 光标在第一个里就只露第一个，第二个照常渲染。
       */
      revealInline: false,
      setRevealInline: function (v) {
        this.revealInline = !!v;
      },

      /*
       * 跨行的行内块：只露「光标所在这一行」上的标记。
       * （一对 ** 裹了三行时，动一行只让那一行的标记冒出来，
       *   其它行不动 —— 与用户说的「动一行别的别变」一致。）
       */
      revealInlineLine: -1,
      setRevealInlineLine: function (lineNumber) {
        this.revealInlineLine = isNum(lineNumber) ? lineNumber : -1;
      },

      /* 上样式 */
      style: function (start, end, className, base) {
        push(start, end, className, base);
      },

      /* 整行样式：className 套在 .view-line 那一行上（背景才铺满整行） */
      lineStyle: function (lineNumber, className, base) {
        decos.push({
          range: {
            startLineNumber: lineNumber,
            startColumn: 1,
            endLineNumber: lineNumber,
            endColumn: 1,
          },
          options: {
            isWholeLine: true,
            className: className,
            description: describe(base || 'moge-md-line'),
          },
        });
      },

      /* 隐藏一段 */
      hide: function (start, end, base) {
        if (this.revealLine >= 0 && ctx.lineOf(start) === this.revealLine) return;
        push(start, end, 'moge-md-hide', (base || 'moge-md') + '-hide');
      },

      /* 隐藏一段（行内标记）：光标在这个行内块里时不隐藏 */
      hideInline: function (start, end, base) {
        if (this.revealInline) return;
        if (this.revealInlineLine >= 0 && ctx.lineOf(start) === this.revealInlineLine) return;
        push(start, end, 'moge-md-hide', (base || 'moge-md') + '-hide');
      },

      /* 隐藏块记号（marker: { start, end }） */
      hideBlockMarker: function (marker, base) {
        if (!marker || typeof marker !== 'object') return;
        if (!isNum(marker.start) || !isNum(marker.end)) return;
        if (marker.end <= marker.start) return;
        this.hide(marker.start, marker.end, base);
      },

      /* 隐藏行内记号（markerStart / markerEnd）
       *
       * 注意：扫描器给的 marker 是「整段语法」（含内容），比如 '**粗**' 整段。
       * 真正要藏的只有两头 —— 前面的标记与后面的标记，内容必须留着。
       */
      hideInlineMarker: function (inl, base) {
        if (!inl || typeof inl !== 'object') return;
        var ms = inl.markerStart;
        var me = inl.markerEnd;
        var s = inl.start;
        var e = inl.end;
        if (!isNum(ms) || !isNum(me) || !isNum(s) || !isNum(e)) return;
        if (me <= ms) return;
        if (ms >= s && me <= e) {
          /* 兜底：记号与内容重叠（不该发生），整段藏 */
          this.hideInline(ms, me, base);
          return;
        }
        if (ms < s) this.hideInline(ms, s, base);
        if (me > e) this.hideInline(e, me, base);
      },

      /* 隐藏代码块首尾的围栏行 */
      hideFences: function (start, end) {
        var firstEnd = ctx.lineEnd(start);
        if (hasFence(ctx.text.slice(start, firstEnd))) {
          this.hide(start, firstEnd, 'moge-md-codeblock');
        }
        if (end > start) {
          var lastChar = end - 1;
          var lastStart = ctx.lineStart(lastChar);
          var lastEnd = Math.min(ctx.lineEnd(lastChar), end);
          if (lastStart > start && hasFence(ctx.text.slice(lastStart, lastEnd))) {
            this.hide(lastStart, lastEnd, 'moge-md-codeblock');
          }
        }
      },

      /* 隐藏引用里每行行首的 '>' 与空格 */
      hideQuoteMarks: function (start, end) {
        var firstLine = ctx.lineOf(start);
        var lastLine = ctx.lineOf(Math.max(start, end - 1));
        for (var ln = firstLine; ln <= lastLine; ln++) {
          var ls = ctx.starts[ln - 1];
          var le = ctx.lineEnd(ls);
          var seg = ctx.text.slice(ls, le);
          var m = /^([ \t]*>+[ \t]?)/.exec(seg);
          if (!m) continue;
          var a = ls + m.index;
          var z = a + m[0].length;
          if (z <= start) continue;
          if (a >= end) break;
          this.hide(Math.max(a, start), Math.min(z, end), 'moge-md-quote');
        }
      },

      /* 链接：隐藏方括号与 '(地址)'，文字保留 */
      hideLinkMarks: function (inl) {
        var text = ctx.text;
        var s = clamp(inl.start, 0, ctx.length);
        var e = clamp(inl.end, 0, ctx.length);
        var found = false;

        if (s - 1 >= 0 && text.charAt(s - 1) === '[') {
          this.hideInline(s - 1, s, 'moge-md-link');
          found = true;
        }
        var p = e;
        if (p < text.length && text.charAt(p) === ']') {
          this.hideInline(p, p + 1, 'moge-md-link');
          found = true;
          p += 1;
        }
        if (p < text.length && text.charAt(p) === '(') {
          var close = text.indexOf(')', p);
          if (close >= 0) {
            this.hideInline(p, close + 1, 'moge-md-link');
            found = true;
          }
        }
        if (!found) {
          /* 兜底：整段记号（不与文字重叠时才敢隐藏） */
          var ms = inl.markerStart;
          var me = inl.markerEnd;
          if (isNum(ms) && isNum(me) && me > ms && (me <= s || ms >= e)) {
            this.hideInline(ms, me, 'moge-md-link');
          }
        }
      },

      /* 图片：从 '!' 到右括号整段隐藏 */
      hideImage: function (inl) {
        var text = ctx.text;
        var s = clamp(inl.start, 0, ctx.length);
        var e = clamp(inl.end, 0, ctx.length);

        var bang = -1;
        for (var i = s - 1; i >= Math.max(0, s - 3); i--) {
          if (text.charAt(i) === '!') {
            bang = i;
            break;
          }
        }
        var close = -1;
        for (var j = e; j < text.length && j < e + 512; j++) {
          if (text.charAt(j) === ')') {
            close = j;
            break;
          }
        }
        if (bang >= 0 && close >= 0 && close > bang) {
          this.hideInline(bang, close + 1, 'moge-md-image');
          return;
        }
        this.hideInlineMarker(inl, 'moge-md-image');
      },
    };
  }

  function hasFence(seg) {
    return seg.indexOf('```') >= 0 || seg.indexOf('~~~') >= 0;
  }

  /* ------------------------------------------------------- 块 / 行内语法 */

  function applyBlock(b, ctx, block) {
    if (!block || typeof block !== 'object') return;
    var start = block.start;
    var end = block.end;
    if (!isNum(start) || !isNum(end) || end <= start) return;

    switch (block.type) {
      case 'heading': {
        var lvl = Math.round(clamp(block.level || 1, 1, 6));
        b.style(start, end, 'moge-md-heading moge-md-h' + lvl, 'moge-md-heading');
        b.hideBlockMarker(block.marker, 'moge-md-heading');
        break;
      }
      case 'code': {
        /*
         * 围栏代码块：一行一行上「整行」样式（isWholeLine）——
         * 之前用 inlineClassName 只给文字上底色，每行背景只有文字那么宽，
         * 长短不一还带圆角，看着是一块一块的。
         * 整行装饰 = 背景铺满整行，连围栏行（被隐藏了文字）也成了上下留白。
         */
        var blockFirst = ctx.lineOf(start);
        var blockLast = ctx.lineOf(Math.max(start, end - 1));
        for (var ln = blockFirst; ln <= blockLast; ln++) {
          var cls = 'moge-md-codeblock-line';
          if (ln === blockFirst) cls += ' moge-md-codeblock-first';
          if (ln === blockLast) cls += ' moge-md-codeblock-last';
          b.lineStyle(ln, cls, 'moge-md-codeblock-line');
        }
        /* 文字本身的等宽字体（整行 className 是 cdr 覆盖层，吃不到文字上） */
        b.style(start, end, 'moge-md-codeblock', 'moge-md-codeblock');
        /*
         * 围栏行：只藏 ``` 那一段，语言名（js 之类）留着当右上角的小标签。
         * 没有语言名就整行藏掉。
         */
        var openEnd = ctx.lineEnd(start);
        var openText = ctx.text.slice(start, openEnd);
        var info = typeof block.info === 'string' ? block.info.trim() : '';
        var infoIdx = info ? openText.lastIndexOf(info) : -1;
        if (infoIdx > 0) {
          b.style(start + infoIdx, start + infoIdx + info.length, 'moge-md-codeblock-lang', 'moge-md-codeblock-lang');
          b.hide(start, start + infoIdx, 'moge-md-codeblock');
          if (start + infoIdx + info.length < openEnd) {
            b.hide(start + infoIdx + info.length, openEnd, 'moge-md-codeblock');
          }
        } else {
          b.hide(start, openEnd, 'moge-md-codeblock');
        }
        if (blockLast > blockFirst) {
          var closeStart = ctx.lineStart(Math.max(start, end - 1));
          var closeEnd = Math.min(ctx.lineEnd(closeStart), end);
          if (hasFence(ctx.text.slice(closeStart, closeEnd))) {
            b.hide(closeStart, closeEnd, 'moge-md-codeblock');
          }
        }
        break;
      }
      case 'quote':
        b.style(start, end, 'moge-md-quote', 'moge-md-quote');
        b.hideQuoteMarks(start, end);
        break;
      case 'list':
        /* 列表符号保留（要留住列表感），只上样式 */
        b.style(start, end, 'moge-md-list', 'moge-md-list');
        break;
      case 'rule':
        b.style(start, end, 'moge-md-rule', 'moge-md-rule');
        break;
      case 'table': {
        b.style(start, end, 'moge-md-table', 'moge-md-table');
        /* 表格的分隔行（| --- | --- |）是标记，要藏起来 */
        b.hideBlockMarker(block.marker, 'moge-md-table');
        /* 表头：第一行加粗 + 一条下边框，看起来才像表 */
        var headEnd = ctx.lineEnd(start);
        if (headEnd > start) {
          b.style(start, headEnd, 'moge-md-table-head', 'moge-md-table-head');
        }
        /* 竖线：调暗一点，别抢正文 */
        var seg = ctx.text.slice(start, end);
        var from = start;
        for (var ci = seg.indexOf('|'); ci >= 0; ci = seg.indexOf('|', ci + 1)) {
          var pipeAt = from + ci;
          b.style(pipeAt, pipeAt + 1, 'moge-md-table-sep', 'moge-md-table-sep');
        }
        break;
      }
      default:
        /* paragraph 不加装饰 */
        break;
    }
  }

  function applyInline(b, ctx, inl) {
    if (!inl || typeof inl !== 'object') return;
    var s = inl.start;
    var e = inl.end;
    if (!isNum(s) || !isNum(e)) return;

    if (e > s) {
      switch (inl.type) {
        case 'bold':
          b.style(s, e, 'moge-md-bold', 'moge-md-bold');
          break;
        case 'italic':
          b.style(s, e, 'moge-md-italic', 'moge-md-italic');
          break;
        case 'strike':
          b.style(s, e, 'moge-md-strike', 'moge-md-strike');
          break;
        case 'code':
          b.style(s, e, 'moge-md-code', 'moge-md-code');
          break;
        case 'link':
          b.style(s, e, 'moge-md-link', 'moge-md-link');
          break;
        default:
          break;
      }
    }

    switch (inl.type) {
      case 'link':
        b.hideLinkMarks(inl);
        break;
      case 'image':
        b.hideImage(inl);
        break;
      case 'bold':
      case 'italic':
      case 'strike':
      case 'code':
        b.hideInlineMarker(inl, 'moge-md-' + inl.type);
        break;
      default:
        break;
    }
  }

  /* ---------------------------------------------------------- 标题字号 */

  function getContainer(editor, model) {
    try {
      if (editor && typeof editor.getDomNode === 'function') {
        var node = editor.getDomNode();
        if (node) return node;
      }
      if (editor && typeof editor.getContainerDomNode === 'function') {
        var node2 = editor.getContainerDomNode();
        if (node2) return node2;
      }
      if (model && model.dom) return model.dom;
    } catch (_) {
      /* 拿不到就算了 */
    }
    return null;
  }

  /**
   * 把标题字号写成 CSS 变量（--moge-md-h1-size .. --moge-md-h6-size）。
   * Monaco 的行高是固定的，字号超过行高会被裁掉，所以上限夹在 lineHeight - 2。
   */
  function applyHeadingSizes(editor, model, options) {
    var host = getContainer(editor, model);
    if (!host || !host.style || typeof host.style.setProperty !== 'function') return;

    var fontSize = Number(options.fontSize) || 16;
    var lineHeight = Number(options.lineHeight) || 0;
    var cap = lineHeight > 0 ? lineHeight - 2 : Infinity;
    if (cap < 1) cap = 1;

    for (var i = 0; i < HEADING_RATIO.length; i++) {
      var size = HEADING_RATIO[i] * fontSize;
      if (size > cap) size = cap;
      size = Math.round(size * 10) / 10;
      if (size < 1) size = 1;
      try {
        host.style.setProperty('--moge-md-h' + (i + 1) + '-size', size + 'px');
      } catch (_) {
        /* 老浏览器不支持自定义属性，忽略 */
      }
    }
  }

  /* ------------------------------------------------------------ 对外接口 */

  /**
   * 把扫描结果应用到编辑器上。
   * @param {object} editor     Monaco 编辑器（用来拿到容器节点）
   * @param {object} model      Monaco 模型（提供 deltaDecorations）
   * @param {object} scanResult scan(text) 的结果 { blocks, inlines }
   * @param {object} options    { fontSize, lineHeight, caretOffset }
   *                            caretOffset 有值时做「Typora 式编辑」：光标所在的
   *                            那个块不隐藏语法标记（正在编辑就显示 markdown 源码）；
   *                            光标移开再藏回去，恢复渲染态。
   * @returns {number[]} 新的装饰 id 数组
   */
  function applyMarkdown(editor, model, scanResult, options) {
    options = options || {};
    if (!model || typeof model.deltaDecorations !== 'function') return [];

    var result = scanResult && typeof scanResult === 'object' ? scanResult : {};
    var blocks = Array.isArray(result.blocks) ? result.blocks : [];
    var inlines = Array.isArray(result.inlines) ? result.inlines : [];

    /* 1. 标题字号 */
    applyHeadingSizes(editor, model, options);

    /* 2. 块 + 行内 -> 装饰 */
    var ctx = createContext(model);
    var b = createBuilder(ctx);

    /*
     * Typora 式编辑：光标在哪个语法块里，就只露出那个块的源码。
     *   · 行内语法（** / * / ` / 链接）：光标在这个 span 里 → 露这个 span 的标记
     *   · 块级标记（# / > / 围栏 / 表格分隔行）：光标在这一行 → 露这一行的标记
     * 所以三行连着的 **…** 段里，点哪一行只动哪一行；跨行的 **…** 也只露自己。
     */
    var caret = isNum(options.caretOffset) ? options.caretOffset : -1;
    var caretLine = caret >= 0 ? ctx.lineOf(caret) : -1;

    b.setRevealLine(caretLine);
    for (var i = 0; i < blocks.length; i++) {
      try {
        applyBlock(b, ctx, blocks[i]);
      } catch (_) {
        /* 一块出问题不影响其它块 */
      }
    }
    for (var j = 0; j < inlines.length; j++) {
      var il = inlines[j];
      /*
       * 光标在这个行内块里 → 露它的标记。
       * 范围用 markerStart..markerEnd（含标记本身）——
       * 这样光标点在加粗的**开头**（第 2 列）时也会露出来。
       * 跨行的块（一对 ** 裹了三行）：只露光标所在那行的标记，
       * 别的行不动 —— 跟用户说的「动一行别的别变」一致。
       */
      var inSpan = caret >= il.markerStart && caret <= il.markerEnd;
      var spanFirst = ctx.lineOf(il.markerStart);
      var spanLast = ctx.lineOf(Math.max(il.markerStart, il.markerEnd - 1));
      var crossLine = spanFirst !== spanLast;
      b.setRevealInline(inSpan && !crossLine);
      b.setRevealInlineLine(inSpan && crossLine ? caretLine : -1);
      try {
        applyInline(b, ctx, il);
      } catch (_) {
        /* 同上 */
      }
      b.setRevealInline(false);
      b.setRevealInlineLine(-1);
    }

    /* 3. 换掉上一批装饰 */
    var old = decorationIds.get(model) || [];
    var ids = [];
    try {
      ids = model.deltaDecorations(old, b.decos) || [];
    } catch (_) {
      ids = [];
    }
    decorationIds.set(model, ids);
    return ids;
  }

  /** 清掉某个模型上的全部 Markdown 装饰 */
  function clearMarkdown(model) {
    if (!model || typeof model.deltaDecorations !== 'function') return [];
    var old = decorationIds.get(model) || [];
    var ids = [];
    try {
      ids = model.deltaDecorations(old, []) || [];
    } catch (_) {
      ids = [];
    }
    decorationIds.delete(model);
    return ids;
  }

  return {
    applyMarkdown: applyMarkdown,
    clearMarkdown: clearMarkdown,
  };
});
