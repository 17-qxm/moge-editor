/*!
 * markdown-view.js —— Monaco 上的 Markdown 渲染装饰器
 *
 * 干的事：把 lib/markdown.js 扫出来的「块 / 行内语法」，翻译成 Monaco 的装饰，
 * 让编辑器看起来像一份排好版的稿子：
 *   · 标题 —— 换字号（CSS 变量 + 装饰的 fontSize / lineHeight 选项）+ 隐藏 '#' 记号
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
(function (/** @type {any} */ root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.MarkdownView = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 标题相对正文字号的倍数（h1 .. h6）——与 markdown.css 里的兜底值一致 */
  var HEADING_RATIO = [1.8, 1.5, 1.3, 1.15, 1.08, 1.05];

  /* 标题行高 = 字号 × 这个倍数（Monaco 的行高是固定的，字号一大就得有更高的行） */
  var HEADING_LINE_RATIO = 1.65;

  /* 字号下限（太小就没法看了） */
  var MIN_FONT_SIZE = 8;

  /* Monaco 的 LINE_HEIGHT_CEILING：装饰的 lineHeight（行高倍数）上限 */
  var MAX_LINE_HEIGHT_MULTIPLIER = 300;

  /* 每个 model 记住上一批装饰 id，下次 deltaDecorations 换掉 */
  var decorationIds = new WeakMap();
  /* 每个 model 记住上一批装饰的内容（缩进开关时用来强制重画） */
  var lastDecos = new WeakMap();

  /* ------------------------------------------------------------ 图片 */

  /*
   * Monaco 的 inline decoration 只能加 class，插不了 <img>。
   * 所以图片走「注入文本 + 伪元素」这条���：
   *   · 在图片语法所在位置注入一个零宽字符（'\u200b'），带专属 class；
   *   · 动态注入一条 <style> 规则，让这个 class 的 ::after 用
   *     content: url(...) 把真正的图画出来。
   *
   * content:url() 加载失败时什么都不画 —— 整行就空了。
   * 所以每张图先用 new Image() 探一次：失败就把规则换成
   * 「🖼 alt 文字」的占位，再重画一次装饰。
   */
  var imgSeq = 0;
  /* class -> { key, url, alt, status } */
  var imgRules = Object.create(null);
  var imgStyleEl = null;
  var imgProbed = Object.create(null);

  /** 把字符串安全地放进 CSS 的 content: "..." 里 */
  function cssQuote(s) {
    return String(s == null ? '' : s)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/[\r\n]+/g, ' ');
  }

  /** 保留 4 位小数的数字（写进 CSS 的比例系数） */
  function round(n) {
    return Math.round(n * 10000) / 10000;
  }

  /** 图片地址：远程原样用；相对路径按文档目录（baseUri）解析 */
  function resolveImageUrl(raw, baseUri) {
    var u = String(raw == null ? '' : raw).trim();
    if (!u) return '';
    /* markdown 允许 ![a](url "title")，只取第一段当地址 */
    u = u.split(/\s+/)[0] || u;
    if (/^(https?:|data:|blob:|file:|vscode-webview-resource:|vscode-webview:)/i.test(u)) return u;
    if (!baseUri) return u;
    try {
      var base = String(baseUri);
      /* 目录 URI 结尾补 '/'，否则 new URL 会把最后一段当成文件名 */
      if (!/[?#]$/.test(base) && base.charAt(base.length - 1) !== '/') base += '/';
      return new URL(u, base).href;
    } catch (_) {
      return u;
    }
  }

  /** 拿到（并按需创建）装图片规则的 <style> */
  function imgStyleElement() {
    if (imgStyleEl && imgStyleEl.parentNode) return imgStyleEl;
    if (typeof document === 'undefined') return null;
    try {
      var el = document.getElementById('moge-md-img-style');
      if (!el) {
        el = document.createElement('style');
        el.id = 'moge-md-img-style';
        (document.head || document.documentElement).appendChild(el);
      }
      imgStyleEl = el;
      return el;
    } catch (_) {
      return null;
    }
  }

  /** 把所有图片规则重新写进 <style> */
  function flushImgRules() {
    var el = imgStyleElement();
    if (!el) return;
    var out = [];
    for (var cls in imgRules) {
      var r = imgRules[cls];
      if (r.status === 'error') {
        /* 加载失败：显示占位 + alt 文字，别让整行空着 */
        out.push(
          '.' + cls + '::after{content:"\u{1F5BC} ' + cssQuote(r.alt || '图片') + '";' +
          'display:inline-block;max-height:1.4em;max-width:16em;vertical-align:middle;' +
          'font-size:.9em;font-style:normal;color:var(--vscode-descriptionForeground,#888);' +
          'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}'
        );
      } else {
        /*
         * 图片本体：用 background-image + background-size:contain，
         * 这样按原始比例缩放，不会被拉变形。
         * 宽高按图片原始比例算，并卡在 1.4em 高 / 16em 宽里。
         * （比例还没探到时先按正方形占位，探到后重写这条规则。）
         */
        var w = '1.4em';
        var h = '1.4em';
        if (r.natW > 0 && r.natH > 0) {
          var ratio = r.natW / r.natH;
          w = 'min(calc(1.4em * ' + round(ratio) + '), 16em)';
          h = 'min(1.4em, calc(16em * ' + round(r.natH / r.natW) + '))';
        }
        out.push(
          '.' + cls + '::after{content:"";display:inline-block;' +
          'width:' + w + ';height:' + h + ';' +
          'background-image:url("' + cssQuote(r.url) + '");' +
          'background-size:contain;background-repeat:no-repeat;background-position:center;' +
          'vertical-align:middle;}'
        );
      }
    }
    try {
      el.textContent = out.join('\n');
    } catch (_) {
      /* 忽略 */
    }
  }

  /**
   * 给一张图片分配专属 class，并登记规则。
   * @param {string} raw     markdown 里写的地址
   * @param {string} alt     alt 文字（失败时当占位用）
   * @param {string} baseUri 文档目录的 webview URI
   */
  function imageClassFor(raw, alt, baseUri) {
    var url = resolveImageUrl(raw, baseUri);
    if (!url) return '';
    var key = url + '\u0000' + (alt || '');
    var cls = null;
    for (var k in imgRules) {
      if (imgRules[k].key === key) {
        cls = k;
        break;
      }
    }
    if (!cls) {
      imgSeq += 1;
      cls = 'moge-md-img-' + imgSeq;
      imgRules[cls] = { key: key, url: url, alt: alt || '', status: 'pending' };
      flushImgRules();
      /* 探一次能不能加载：失败就换成占位 */
      if (!imgProbed[cls] && typeof Image !== 'undefined') {
        imgProbed[cls] = true;
        try {
          var probe = new Image();
          probe.onload = function () {
            if (imgRules[cls] && imgRules[cls].status !== 'ok') {
              imgRules[cls].status = 'ok';
              /* 记下原始尺寸 → 按比例算显示宽高（不变形） */
              imgRules[cls].natW = probe.naturalWidth || probe.width || 0;
              imgRules[cls].natH = probe.naturalHeight || probe.height || 0;
              flushImgRules();
            }
          };
          probe.onerror = function () {
            if (imgRules[cls] && imgRules[cls].status !== 'error') {
              imgRules[cls].status = 'error';
              flushImgRules();
            }
          };
          probe.src = url;
        } catch (_) {
          /* 忽略 */
        }
      }
    }
    return cls;
  }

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

      /* 第 n 行（1 起）的起始偏移 */
      lineStartOf: function (lineNumber) {
        var n = clamp(lineNumber, 1, this.starts.length) - 1;
        return this.starts[n];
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

    /* 文档目录的 webview URI（相对图片路径靠它解析） */
    var baseUri = '';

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

    function push(start, end, className, base, extra) {
      var r = range(start, end);
      if (!r) return;
      var opts = {
        inlineClassName: className,
        description: describe(base || className.split(' ')[0]),
        inlineClassNameAffectsLetterSpacing: false,
      };
      /* 额外的装饰选项（fontSize / lineHeight …） */
      if (extra) {
        for (var k in extra) {
          if (!Object.prototype.hasOwnProperty.call(extra, k)) continue;
          if (extra[k] === null || extra[k] === undefined) continue;
          opts[k] = extra[k];
        }
      }
      decos.push({
        range: r,
        options: opts,
      });
    }

    return {
      decos: decos,

      baseUri: baseUri,
      setBaseUri: function (v) {
        baseUri = typeof v === 'string' ? v : '';
        this.baseUri = baseUri;
      },

      /* 光标所在的行：块级标记（# / > / 围栏 / 表格分隔行）在这行时不隐藏 */
      revealLine: -1,
      setRevealLine: function (lineNumber) {
        this.revealLine = isNum(lineNumber) ? lineNumber : -1;
      },
      /* 这一行是不是「光标所在行」 */
      isRevealedLine: function (lineNumber) {
        return isNum(lineNumber) && this.revealLine === lineNumber;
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

      /*
       * 标题的字号 / 行高（由 applyMarkdown 塞进来）。
       *   headingSize(level)          —— 该级标题的字号（px）
       *   headingLineMultiplier(level)—— 该级标题的行高倍数（相对编辑器行高）
       */
      headingSizes: null,
      baseLineHeight: 0,
      setHeading: function (sizes, lineHeight) {
        this.headingSizes = Array.isArray(sizes) ? sizes : null;
        this.baseLineHeight = isNum(lineHeight) && lineHeight > 0 ? lineHeight : 0;
      },
      headingSize: function (level) {
        var s = this.headingSizes;
        if (!s || !s.length) return 0;
        var idx = Math.round(clamp(level || 1, 1, s.length)) - 1;
        return s[idx] || 0;
      },
      headingLineMultiplier: function (level) {
        var size = this.headingSize(level);
        var base = this.baseLineHeight;
        if (!size || !base) return 0;
        /* 行高 = 字号 × HEADING_LINE_RATIO（至少不低于正文行高） */
        var row = Math.round(size * HEADING_LINE_RATIO);
        if (row < base) row = base;
        var mult = row / base;
        if (mult > MAX_LINE_HEIGHT_MULTIPLIER) mult = MAX_LINE_HEIGHT_MULTIPLIER;
        if (mult < 0.1) mult = 0.1;
        return mult;
      },

      /*
       * 上样式 + 改这一段的字号 / 行高（Monaco 0.58 的装饰选项）。
       *   fontSize  —— 字符串（'28.8px'），告诉 Monaco 这段文字是多大字号
       *   lineHeight —— 行高**倍数**（相对于编辑器的行高），上限 300
       * 用它给标题撑出足够的行高，字号放大后就不会被裁掉。
       */
      styleFont: function (start, end, className, base, fontSize, lineHeight) {
        var extra = /** @type {{fontSize: string, lineHeight?: number} | null} */ (null);
        if (isNum(fontSize) && fontSize > 0) extra = { fontSize: fontSize + 'px' };
        if (extra && isNum(lineHeight) && lineHeight > 0) {
          extra.lineHeight = Math.min(lineHeight, MAX_LINE_HEIGHT_MULTIPLIER);
        }
        push(start, end, className, base, extra);
      },

      /*
       * 段落首行标记：给「普通段落的第一行」打一个 class，
       * 显示级的段首缩进（CSS text-indent）靠它定位。
       *
       * 只盖住第一个字符 —— 一个 model 行折行后会变成好几个 .view-line，
       * 标记如果盖满整行，后面的折行也会被当成「首行」缩进。
       */
      markParagraphStart: function (start) {
        push(start, start + 1, 'moge-md-para', 'moge-md-para');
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

      /*
       * 把一段范围的**行高压成 0**（Monaco 的 lineHeight 装饰选项是「倍数」，
       * 0 → 0 像素）。
       *
       * ⚠️ 实测在 monaco 0.58 上**不生效**（整行文字范围的装饰没走到
       * customLineHeight 那条路径）—— 留着备用，等 monaco 支持了再启用。
       * 现在公式在渲染态的空白行由「viewZone 插在块后面」来规避。
       */
      collapseRange: function (start, end) {
        if (!isNum(start) || !isNum(end) || end <= start) return;
        push(start, end, 'moge-md-collapsed', 'moge-md-collapsed', { lineHeight: 0 });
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
        /* 扫描器给了精确的「要藏哪几段」，直接照着画（嵌套结构也准） */
        if (Array.isArray(inl.hide) && inl.hide.length) {
          for (var hi = 0; hi < inl.hide.length; hi++) {
            var seg = inl.hide[hi];
            if (!seg || seg.length < 2) continue;
            this.hideInline(seg[0], seg[1], base);
          }
          return;
        }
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

      /*
       * 隐藏引用里每行行首的 '>' 与空格。
       *
       * 嵌套引用每层一个 '>'：`> > 内层` 有两段（第一层 `> ` 和第二层 `> `），
       * 必须逐段藏 —— 只藏一段的话，内层的 '>' 会以原文露出来。
       * 逐段的切法：从行首开始，每遇到一个 '>' 就把它和紧跟的空白算一段；
       * 前导空白只算在第一段里（`  > 引用`）。不依赖正则，
       * 这样 `> >`、`>>`、`>   >` 各种写法都覆盖得到。
       */
      hideQuoteMarks: function (start, end) {
        var firstLine = ctx.lineOf(start);
        var lastLine = ctx.lineOf(Math.max(start, end - 1));
        for (var ln = firstLine; ln <= lastLine; ln++) {
          var ls = ctx.starts[ln - 1];
          var le = ctx.lineEnd(ls);
          if (le <= start || ls >= end) continue;
          var p = ls;
          /* 前导空白只归第一段 */
          while (p < le && (ctx.text.charCodeAt(p) === 32 || ctx.text.charCodeAt(p) === 9)) p++;
          while (p < le && ctx.text.charCodeAt(p) === 62 /* '>' */) {
            var q = p + 1;
            while (q < le && (ctx.text.charCodeAt(q) === 32 || ctx.text.charCodeAt(q) === 9)) q++;
            if (q > start && p < end) {
              this.hide(Math.max(p, start), Math.min(q, end), 'moge-md-quote');
            }
            p = q;
          }
        }
      },

      /* 链接：隐藏方括号与 '(地址)'，文字保留 */
      hideLinkMarks: function (inl) {
        this.hideInlineMarker(inl, 'moge-md-link');
      },

      /*
       * 图片：把 '![alt](地址)' 整段换成真正的图片。
       *
       * Monaco 的 decoration 插不了 <img>，所以：
       *   · 整段源码用 .moge-md-hide 藏掉；
       *   · 在同一段前面注入一个零宽字符（before），带专属 class；
       *   · 该 class 的 ::after 用 content:url(...) 把图画出来
       *     （规则由本文件动态注入 <style>）。
       *
       * 光标在图片语法里时（Typora 式编辑）：什么都不做，
       * 让源码原样露出来。
       */
      renderImage: function (inl) {
        var ms = inl.markerStart;
        var me = inl.markerEnd;
        if (!isNum(ms) || !isNum(me) || me <= ms) return;
        /* 光标在图片语法块里 → 露源码，不画图 */
        if (this.revealInline) return;
        if (this.revealInlineLine >= 0 && ctx.lineOf(ms) === this.revealInlineLine) return;

        var alt = '';
        if (isNum(inl.start) && isNum(inl.end) && inl.end > inl.start) {
          alt = ctx.text.slice(inl.start, inl.end);
        }
        var cls = imageClassFor(inl.url, alt, this.baseUri);
        var r = range(ms, me);
        if (!r) return;
        /* 装饰 1：把图片语法整段藏掉 */
        decos.push({
          range: r,
          options: {
            inlineClassName: 'moge-md-hide',
            description: describe('moge-md-image-hide'),
            inlineClassNameAffectsLetterSpacing: false,
          },
        });
        /*
         * 装饰 2：在同一段前面注入一个零宽字符，
         * 它的 ::after 用 content:url(...) 把真正的图画出来。
         * （单独一条装饰，别把 moge-md-hide 混进来 —— 否则图片也一起没了。）
         */
        decos.push({
          range: r,
          options: {
            description: describe('moge-md-image-img'),
            inlineClassNameAffectsLetterSpacing: false,
            before: {
              content: '\u200b',
              inlineClassName: 'moge-md-img ' + cls,
            },
          },
        });
      },
    };
  }

  function hasFence(seg) {
    return seg.indexOf('```') >= 0 || seg.indexOf('~~~') >= 0;
  }

  /* ------------------------------------------------------- 块 / 行内语法 */

  function applyBlock(b, ctx, block, caret) {
    if (!block || typeof block !== 'object') return;
    var start = block.start;
    var end = block.end;
    if (!isNum(start) || !isNum(end) || end <= start) return;

    switch (block.type) {
      case 'mathBlock': {
        /*
         * 块级公式 $$…$$：
         *   · 渲染态：源码全藏（`$$` 定界符 + 所有内容行），
         *     渲染结果由 math-view.js 用 viewZone 放在原位置。
         *   · 编辑态：源码要露出来（用户在下面直接改 LaTeX）。
         *
         * 判断「光标是否在这个块里」用**偏移范围**，不是行号 ——
         * 多行块里光标落在任意一行都要露出源码。
         */
        if (!(caret >= block.start && caret <= block.end)) {
          b.hideBlockMarker(block.marker, 'moge-md-math');
          if (block.closeMarker) b.hideBlockMarker(block.closeMarker, 'moge-md-math');
          /* 内容行也藏（多行块） */
          if (block.texLines && block.texLines.length) {
            for (var tl = 0; tl < block.texLines.length; tl++) {
              b.hide(block.texLines[tl].start, block.texLines[tl].end, 'moge-md-math');
            }
          }
          /*
           * 藏了文字但**行高还在** → 公式的位置会空出几行。
           * monaco 0.58 不支持把行高压成 0（实测），所以靠「viewZone 的位置」
           * 来规避：渲染态把渲染结果放在块的**后面**（空白就成了上边距）。
           * （见 media/math-view.js）
           */
        }
        break;
      }
      case 'heading': {
        var lvl = Math.round(clamp(block.level || 1, 1, 6));
        /*
         * 字号 + 行高一起给（Monaco 0.58 的装饰选项）：
         *   fontSize  —— 这段标题的字号（'28.8px'）
         *   lineHeight —— 行高**倍数**（相对编辑器的行高），
         *                按「行高 = 字号 × HEADING_LINE_RATIO」算。
         * 放大后的标题因此有足够的行高，不会挤在一起 / 被裁掉。
         */
        b.styleFont(
          start,
          end,
          'moge-md-heading moge-md-h' + lvl,
          'moge-md-heading',
          b.headingSize(lvl),
          b.headingLineMultiplier(lvl)
        );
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
      case 'paragraph':
        /*
         * 段落：显示级的段首缩进靠一个标记定位。
         * 只给「普通段落」打（plain 为真 = 不在列表里）；
         * 列表里的段落（inList）、引用、代码块、标题、表格都不打。
         */
        if (block.plain !== false && !block.inList) {
          b.markParagraphStart(start);
        }
        break;
      default:
        /* 其它块不加装饰 */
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
        case 'bold italic':
          /* 粗斜体：一个类型两个样式 class（加粗 + 斜体） */
          b.style(s, e, 'moge-md-bold moge-md-italic', 'moge-md-bold-italic');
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
        case 'math':
          /*
           * 行内公式 $…$：
           *   · 渲染态：TeX 正文**藏起来**（渲染结果由 math-view.js 放在上面），
           *     两个 `$` 也藏起来；
           *   · 编辑态：TeX 正文**要露出来**（就地编辑，Typora 式），
           *     所以给它加等宽样式（提示「这是 LaTeX 源码」）。
           *
           * 露出与否由外层的 setRevealInline 控制（hideInline 会看它）。
           */
          b.style(s, e, 'moge-md-math-src', 'moge-md-math-src');
          b.hideInline(s, e, 'moge-md-math');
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
        b.renderImage(inl);
        break;
      case 'math':
        /* 行内公式：只藏两个定界符，TeX 正文留着（编辑态要能看见） */
        b.hideInline(inl.markerStart, inl.markerStart + 1, 'moge-md-math');
        b.hideInline(inl.markerEnd - 1, inl.markerEnd, 'moge-md-math');
        break;
      case 'bold':
      case 'bold italic':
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
   * 各级标题的字号（px）。
   *
   * 以前这里把字号夹在「行高 − 2」以内（注释说 Monaco 的行高是固定的，
   * 字号超过行高会被裁掉），于是 h1 最多也就是行高 − 2，而不是真正的
   * 标题比例。现在字号按正常比例来（与 HEADING_RATIO 一致），
   * 行高不够的问题交给装饰的 lineHeight 选项解决（见 applyBlock 的 heading）。
   */
  function headingSizes(options) {
    options = options || {};
    var fontSize = Number(options.fontSize) || 16;
    var sizes = [];
    for (var i = 0; i < HEADING_RATIO.length; i++) {
      var size = HEADING_RATIO[i] * fontSize;
      if (size < MIN_FONT_SIZE) size = MIN_FONT_SIZE;
      sizes.push(Math.round(size * 10) / 10);
    }
    return sizes;
  }

  /** 编辑器的行高（px）——装饰的 lineHeight 是「行高倍数」，要拿它换算 */
  function baseLineHeight(options) {
    options = options || {};
    var lh = Number(options.lineHeight) || 0;
    if (lh <= 0) {
      var fs = Number(options.fontSize) || 16;
      lh = Math.round(fs * 1.85);
    }
    return lh;
  }

  /**
   * 把标题字号写成 CSS 变量（--moge-md-h1-size .. --moge-md-h6-size）。
   *
   * 这条 CSS 变量通道一直都在用（markdown.css 里 font-size: var(...)），
   * 留着它：两条路（CSS 变量 / 装饰的 fontSize）给出的数值一致，不会打架。
   */
  function applyHeadingSizes(editor, model, options, sizes) {
    var host = getContainer(editor, model);
    if (!host || !host.style || typeof host.style.setProperty !== 'function') return;

    var list = sizes || headingSizes(options);
    for (var i = 0; i < list.length; i++) {
      try {
        host.style.setProperty('--moge-md-h' + (i + 1) + '-size', list[i] + 'px');
      } catch (_) {
        /* 老浏览器不支持自定义属性，忽略 */
      }
    }
  }

  /* ------------------------------------------------------------ 对外接口 */

  /**
   * 开关「显示级的段首缩进」（issue #4）。
   *
   * 只是给编辑器容器加一个 class（.moge-indent-display），
   * CSS（media/markdown.css）看到它就给普通段落的首行加 text-indent。
   * 文件内容一个字也不动 —— 真正的「按 Tab 插什么」由主 agent 那边决定。
   *
   * @param {object}  editor   Monaco 编辑器
   * @param {object}  model    模型（容器拿不到时的备用）
   * @param {boolean} enabled  开 / 关（默认关）
   * @param {object}  options  { indentSize: '2em' } 可选，缩进宽度
   * @param {boolean} skipRerender 内部用：装饰马上要重贴时不用再强制重画
   * @returns {boolean} 有没有找到容器
   */
  function setIndentDisplay(editor, model, enabled, options, skipRerender) {
    var host = getContainer(editor, model);
    if (!host) return false;
    var on = !!enabled;
    try {
      if (host.classList) {
        host.classList.toggle('moge-indent-display', on);
      } else if (on) {
        host.className = String(host.className || '') + ' moge-indent-display';
      } else {
        host.className = String(host.className || '').replace(/\s*moge-indent-display\b/g, '');
      }
    } catch (_) {
      return false;
    }
    var size = options && options.indentSize;
    if (size && host.style && typeof host.style.setProperty === 'function') {
      try {
        host.style.setProperty('--moge-md-indent-size', String(size));
      } catch (_) {
        /* 忽略 */
      }
    }
    /*
     * 缩进是纯 CSS 改的，Monaco 不知道这一行变宽了 ——
     * 两端对齐的字距是渲染时算的，不重画就会按旧宽度算，右边缘会歪。
     * 所以这里把上一批装饰原样再贴一遍，逼 Monaco 重画这一屏。
     */
    if (!skipRerender) {
      rerender(model);
    }
    if (editor && typeof editor.layout === 'function') {
      try {
        editor.layout();
      } catch (_) {
        /* 忽略 */
      }
    }
    return true;
  }

  /** 把上一批装饰原样再贴一遍，强制 Monaco 重画（缩进开关后要用） */
  function rerender(model) {
    if (!model || typeof model.deltaDecorations !== 'function') return;
    var decos = lastDecos.get(model);
    if (!decos || !decos.length) return;
    var ids = decorationIds.get(model) || [];
    try {
      decorationIds.set(model, model.deltaDecorations(ids, decos) || []);
    } catch (_) {
      /* 忽略 */
    }
  }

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

    /* 1. 标题字号：CSS 变量 + 装饰选项（fontSize / lineHeight） */
    var sizes = headingSizes(options);
    var baseLh = baseLineHeight(options);
    applyHeadingSizes(editor, model, options, sizes);

    /* 1b. 显示级的段首缩进开关（默认关闭，只有显式传 true 才开） */
    if (typeof options.indentDisplay === 'boolean') {
      setIndentDisplay(editor, model, options.indentDisplay, options, true);
    }

    /* 2. 块 + 行内 -> 装饰 */
    var ctx = createContext(model);
    var b = createBuilder(ctx);
    /* 文档目录的 webview URI（相对图片路径靠它解析） */
    b.setBaseUri(options.baseUri);
    /* 标题的字号 / 行高（装饰选项要用） */
    b.setHeading(sizes, baseLh);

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
        applyBlock(b, ctx, blocks[i], caret);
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
    lastDecos.set(model, b.decos);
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
    lastDecos.delete(model);
    return ids;
  }

  return {
    applyMarkdown: applyMarkdown,
    clearMarkdown: clearMarkdown,
    setIndentDisplay: setIndentDisplay,
  };
});
