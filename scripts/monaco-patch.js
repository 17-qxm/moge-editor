'use strict';

/**
 * 给 monaco-editor 打补丁：原生「满行两端对齐」
 *
 * ── 为什么必须改 monaco 本身 ─────────────────────────────────────
 *   · monaco 的每个可视行是一个 `white-space: nowrap` 的绝对定位 div，
 *     浏览器永远不会在行内换行，所以 CSS 的 text-align: justify 必然无效。
 *   · 但 monaco 自己的光标/选区像素位置是**直接读 DOM** 的
 *     （RenderedViewLine._actualReadPixelOffset → RangeUtil.readHorizontalRanges
 *      → Range.getClientRects()），
 *     所以只要在它测量之前把行拉伸，光标、选区、查找高亮就自动是对的。
 *
 * ── 补丁内容（4 处） ────────────────────────────────────────────
 *   A. editorOptions.js      新增编辑器选项 editor.justifyWrappedLines
 *   B. viewLineOptions.js    把该选项带进渲染层
 *   C. viewLine.js           满行走 DOM 测量路径，并单独标记折行末尾的全角句末标点
 *   D. viewLines.js          在 renderText() 里（行已进 DOM、光标尚未渲染时）做对齐
 *                             · 调整满行的字间距，段落末行保持左对齐
 *                             · 用字体度量收窄行尾标点右侧的留白，不拉伸字形
 *
 *   （另有 E. selections.js：选区高亮左右对称外扩 2px）
 *
 * 用法：
 *   node scripts/patch-monaco.js          # 自检：打印每个补丁是否命中
 *   （实际打包由 scripts/build-monaco.js 通过 esbuild 插件注入本文件的补丁）
 */

const path = require('path');
const fs = require('fs');

const PATCH_MARK = '/* moge-patch:justify */';

const FILES = {
  editorOptions: 'editor/common/config/editorOptions.js',
  viewLineOptions: 'editor/browser/viewParts/viewLines/viewLineOptions.js',
  viewLine: 'editor/browser/viewParts/viewLines/viewLine.js',
  viewLines: 'editor/browser/viewParts/viewLines/viewLines.js',
  selections: 'editor/browser/viewParts/selections/selections.js',
  // 折行感知「被藏起来的 markdown 语法」
  viewModelLines: 'editor/common/viewModel/viewModelLines.js',
  domLineBreaksComputer: 'editor/browser/view/domLineBreaksComputer.js',
  viewModelImpl: 'editor/common/viewModel/viewModelImpl.js',
};

// EditorOption.justifyWrappedLines
// 注意：monaco 的 editorOptionsRegistry 是按 id 索引的数组（0..N 必须连续），
// 用空洞 id 会让配置 schema 遍历到 undefined，所以必须用「下一个连续可用」的 id。
const OPTION_ID = 180;

/* ------------------------------------------------------------------ */
/* A. 新增编辑器选项                                                    */
/* ------------------------------------------------------------------ */
function patchEditorOptions(src) {
  if (src.includes('justifyWrappedLines')) return { src, hit: true, note: '已存在' };
  const anchor = `    allowOverflow: register(new EditorBooleanOption(4 /* EditorOption.allowOverflow */, 'allowOverflow', true)),`;
  if (!src.includes(anchor)) return { src, hit: false, note: '锚点 allowOverflow 未找到' };
  const add =
    anchor +
    `\n    ${PATCH_MARK}\n` +
    `    justifyWrappedLines: register(new EditorBooleanOption(${OPTION_ID} /* EditorOption.justifyWrappedLines */, 'justifyWrappedLines', false)),`;
  return { src: src.replace(anchor, add), hit: true };
}

/* ------------------------------------------------------------------ */
/* B. 把选项带进渲染层                                                  */
/* ------------------------------------------------------------------ */
function patchViewLineOptions(src) {
  if (src.includes('this.justifyWrappedLines')) return { src, hit: true, note: '已存在' };
  const anchor = `        this.useTwoCellFullwidthCharacters = options.get(179 /* EditorOption.effectiveFullwidthCharacterWidth */) === 'twoCells';`;
  if (!src.includes(anchor)) return { src, hit: false, note: '锚点 useTwoCellFullwidthCharacters 未找到' };
  let out = src.replace(
    anchor,
    anchor + `\n        ${PATCH_MARK}\n        this.justifyWrappedLines = options.get(${OPTION_ID} /* EditorOption.justifyWrappedLines */);`
  );

  const eqAnchor = `            && this.useTwoCellFullwidthCharacters === other.useTwoCellFullwidthCharacters);`;
  if (!out.includes(eqAnchor)) return { src: out, hit: false, note: 'equals 锚点未找到' };
  out = out.replace(
    eqAnchor,
    `            && this.useTwoCellFullwidthCharacters === other.useTwoCellFullwidthCharacters\n            && this.justifyWrappedLines === other.justifyWrappedLines);`
  );
  return { src: out, hit: true };
}

/* ------------------------------------------------------------------ */
/* C. 满行不走等宽字快速路径 + 行尾标点单独成 token                       */
/* ------------------------------------------------------------------ */
// 行尾标点单独成 token 用的常量（viewLine.js 模块作用域）
const JUSTIFY_VIEWLINE_CONST = `
/* moge-patch:justify */
/**
 * 允许做「句末标点补偿」的字符白名单。
 * 只认这 7 个**明确的句末标点**：。，、；：！？
 *   它们在中文排版里都是「墨迹只占字形框左半边、右边留一大片空白」，
 *   行尾是它们时，这一行的墨迹会比别的行短一截。
 * 不在白名单里的一律不处理（闭引号、窄 CJK、其它语言文字、异体字等都保持原样）。
 */
const MOGE_TRAILABLE_PUNCT = '。，、；：！？';
`;

// 在 viewLine.js 里给「软折行 + 行尾是句末标点」的行加一个 inline decoration，// 让 renderer 把末字**单独渲染成一个 token**（class = moge-justify-punctuation）。
// 这样 _applyJustification 只需要给这个 token 加负字距，
// 不用去动 monaco 自己的 token span（也就不会破坏列映射 / 不需要拆 DOM）。
const JUSTIFY_DECORATION = `
        ${PATCH_MARK}
        // 行尾是句末标点时，把它单独分成一个 token，便于只给这个 token 加负字距
        if (options.justifyWrappedLines && lineData.continuesWithWrappedLine && lineData.maxColumn > lineData.minColumn) {
            const mogeContent = lineData.content || '';
            const mogeLastChar = mogeContent.charAt(mogeContent.length - 1);
            if (MOGE_TRAILABLE_PUNCT.indexOf(mogeLastChar) >= 0) {
                actualInlineDecorations.push(new LineDecoration(lineData.maxColumn - 1, lineData.maxColumn, 'moge-justify-punctuation', 0 /* InlineDecorationType.Regular */));
            }
        }
`;

/**
 * 在类声明前插入「模块作用域」的代码。
 *
 * 不同版本的 monaco 里类声明有两种写法：
 *   export class Foo { … }        （monaco-editor-core）
 *   class Foo { … } export { Foo } （monaco-editor）
 *
 * 插入点必须落在 export 关键字**之后**，否则会把 `export` 和类拆成两行，
 * 类就不再是导出的了（打包时会报 "No matching export"）。
 */
function insertBeforeClass(src, classAnchor, code) {
  const escaped = classAnchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(export\\s+)?' + escaped);
  const m = re.exec(src);
  if (!m) return null;
  const prefix = m[1] || '';
  const head = src.slice(0, m.index);
  const tail = src.slice(m.index + m[0].length);
  return head + code + prefix + classAnchor + tail;
}

function patchViewLine(src) {
  let out = src;

  // C-1：模块作用域常量
  if (!out.includes('MOGE_TRAILABLE_PUNCT')) {
    const clsAnchor = `class ViewLine {`;
    const next = insertBeforeClass(out, clsAnchor, JUSTIFY_VIEWLINE_CONST);
    if (next === null) return { src: out, hit: false, note: '锚点 class ViewLine 未找到' };
    out = next;
  }

  // C-2：行尾标点单独成 token
  if (!out.includes('moge-justify-punctuation')) {
    const decAnchor = `        const actualInlineDecorations = LineDecoration.filter(lineData.inlineDecorations, lineNumber, lineData.minColumn, lineData.maxColumn);`;
    if (!out.includes(decAnchor)) return { src: out, hit: false, note: '锚点 actualInlineDecorations 未找到' };
    out = out.replace(decAnchor, decAnchor + JUSTIFY_DECORATION);
  }

  // C-3：满行不走等宽字快速路径（那条路径不认 letter-spacing）
  if (out.includes('allowFastRendering = !lineData.hasVariableFonts && !isJustifiedLine')) {
    return { src: out, hit: true, note: '已存在' };
  }
  const anchor = `        const allowFastRendering = !lineData.hasVariableFonts;`;
  if (!out.includes(anchor)) return { src: out, hit: false, note: '锚点 allowFastRendering 未找到' };
  out = out.replace(
    anchor,
    `        ${PATCH_MARK}\n` +
      `        const isJustifiedLine = options.justifyWrappedLines && lineData.continuesWithWrappedLine;\n` +
      `        const allowFastRendering = !lineData.hasVariableFonts && !isJustifiedLine;`
  );
  return { src: out, hit: true };
}

/* ------------------------------------------------------------------ */
/* D. 真正的对齐实现                                                    */
/* ------------------------------------------------------------------ */
// 插入到 viewLines.js 模块作用域的辅助函数。
// 用途：量出「行尾字符的字形框右侧留了多少空白」，
//       也就是全角句末标点（。，、；：！？）那种「墨迹只占字形框左半边」的空白。
const JUSTIFY_HELPERS = `
/* moge-patch:justify */
/**
 * 行尾标点的「尾部留白」缓存。
 * key = 字体串 + 字符；value = { advance, trail }
 *   advance —— 字形前进宽度（一个字身框的宽度）
 *   trail   —— 字形框右缘到**墨迹**右缘的距离（空白）
 */
const MOGE_TRAIL_CACHE = new Map();
let MOGE_TRAIL_CANVAS = null;

/**
 * 每字字距压缩量的上限（px）。
 *
 * 字距压得太狠字会挤在一起，一眼就能看出来。
 *
 * 实测「markdown 加粗 + monaco 度量偏差」那种情况需要 0.4~0.8px/字，
 * 所以 1.0px 是「够用又不至于挤」的折中。
 *
 * ⚠️ **这是有边界的**：一行 48 字最多吸收 48px 的溢出。
 * 溢出超过这个量（极端情况：整行都是加粗的超长英文单词）时，
 * 末尾仍然会被正文列裁掉 —— 那种情况靠「换字体 / 缩小字号」解决，
 * 硬压字距只会让整行挤成一团。
 */
const MOGE_MAX_TIGHTEN = 1.0;

/**
 * 用离屏 canvas 量一个字符的尾部留白。
 *
 * 优先用 TextMetrics.actualBoundingBoxRight（Chrome/Edge 都支持）：
 *   它是「墨迹包围盒」右缘相对字形原点的距离，相减就是尾部留白。
 *   实测应用字体栈下：。=9px、，=11px、；=10px，汉字=0px。
 *
 * 只有在 actualBoundingBoxRight 拿不到（老浏览器 / 某些字体返回 0 或 NaN）时，
 * 才退回「画到 canvas 上找墨迹像素包围盒」——画布按字号放大（3em），
 * 保证任何字号都不会把字形裁掉。
 */
function mogeMeasureTrailingWhitespace(font, fontSize, ch) {
    const key = font + '\\u0000' + ch;
    const hit = MOGE_TRAIL_CACHE.get(key);
    if (hit !== undefined) {
        return hit;
    }
    let result = null;
    try {
        const SIZE = Math.max(64, Math.ceil(fontSize * 3));
        if (!MOGE_TRAIL_CANVAS) {
            MOGE_TRAIL_CANVAS = document.createElement('canvas');
        }
        MOGE_TRAIL_CANVAS.width = SIZE;
        MOGE_TRAIL_CANVAS.height = SIZE;
        const ctx = MOGE_TRAIL_CANVAS.getContext('2d', { willReadFrequently: true });
        ctx.font = font;
        // 赋值失败时 ctx.font 会保持旧值 —— 用字号做一次自检
        if (!ctx.font || ctx.font.indexOf(fontSize + 'px') < 0) {
            return null;
        }
        ctx.clearRect(0, 0, SIZE, SIZE);
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#000';
        const metrics = ctx.measureText(ch);
        const advance = metrics.width;
        let inkRight = null;
        const abbr = metrics.actualBoundingBoxRight;
        if (typeof abbr === 'number' && isFinite(abbr) && abbr > 0) {
            // 1) 首选 TextMetrics
            inkRight = abbr;
        } else {
            // 2) 退回像素扫描（画布按字号放大，不会裁掉字形）
            const originX = Math.ceil(fontSize);
            const originY = Math.ceil(fontSize * 2);
            ctx.fillText(ch, originX, originY);
            const data = ctx.getImageData(0, 0, SIZE, SIZE).data;
            let maxX = -1;
            for (let py = 0; py < SIZE; py++) {
                for (let px = 0; px < SIZE; px++) {
                    if (data[(py * SIZE + px) * 4 + 3] > 24 && px > maxX) {
                        maxX = px;
                    }
                }
            }
            if (maxX >= 0) {
                inkRight = maxX - originX;
            }
        }
        if (inkRight !== null && inkRight > 0) {
            result = { advance: advance, trail: Math.max(0, advance - inkRight) };
        }
    } catch (e) {
        result = null;
    }
    if (MOGE_TRAIL_CACHE.size > 512) {
        MOGE_TRAIL_CACHE.clear();
    }
    MOGE_TRAIL_CACHE.set(key, result);
    return result;
}

/**
 * 零宽字符（不占宽度，也不吃字距）。
 *
 * monaco 渲染空白时会写「nbsp + U+2060(word joiner)」两个字符，
 * U+2060 是零宽的 —— 算进字符数会让摊字距的分母偏大。
 */
const MOGE_ZERO_WIDTH_RE = /[\u200B-\u200F\u2060\uFEFF]/g;

/**
 * 数一行里「真正渲染出来」的字符数。
 *
 * letter-spacing 是按**渲染出来的**字符加的：被 display:none 藏起来的
 * 标记（markdown 的 ** / # 等）既不占宽度，也不吃字距。
 * 但 inner.textContent 里它们仍然存在 —— 拿 textContent 的长度去摊字距，
 * 字距就会被摊薄，行尾差几个像素对不齐（实测：49 vs 45 → 差 3~4px）。
 *
 * 所以这里遍历 DOM，只数「可见」的文本节点。
 */
function mogeVisibleCharCount(el) {
    if (!el) {
        return 0;
    }
    let n = 0;
    const walk = (node) => {
        for (let child = node.firstChild; child; child = child.nextSibling) {
            if (child.nodeType === 3) {
                /*
                 * 文本节点：去掉零宽字符。
                 * monaco 渲染空白时会写「nbsp + U+2060(word joiner)」两个字符，
                 * U+2060 是零宽的 —— 它不占宽度也不吃字距，算进去会让分母偏大。
                 */
                const v = child.nodeValue || '';
                if (v) {
                    n += v.replace(MOGE_ZERO_WIDTH_RE, '').length;
                }
            } else if (child.nodeType === 1) {
                // 元素节点：display:none 的（隐藏的 markdown 标记）不算
                const inline = child.style;
                if (inline && inline.display === 'none') {
                    continue;
                }
                const cs = getComputedStyle(child);
                if (cs && cs.display === 'none') {
                    continue;
                }
                /*
                 * .mtkz —— monaco 渲染出来的「定宽空白盒」。
                 * 它被写了显式的 style="width:Npx"，宽度是**写死的**，
                 * 父级的 letter-spacing 加不进去 => 它**不吃字距**。
                 *
                 * 而它内部的空格字符是可见的（display 是 inline-block），
                 * 所以只按 display:none 过滤会把它算进字符数 ->
                 * 分母偏大 -> 每字补得不够 -> 这一行的右边界齐不了。
                 * （选中一行时就会出现：renderWhitespace='selection'）
                 */
                if (child.classList && child.classList.contains('mtkz')) {
                    continue;
                }
                n += mogeVisibleCharCount(child);
            }
        }
    };
    walk(el);
    return n;
}

/**
 * 这一行是不是「不该参与两端对齐」的行？
 *
 * 两端对齐的前提：行的文字从正文列左边缘起排、按正文字体度量、占满正文列。
 * markdown 渲染里有些行的前提根本不成立 —— 拉伸/压回只会把版面搞坏：
 *
 *   · 代码块（.moge-md-codeblock / 行级 .moge-md-codeblock-line）：
 *     等宽字体 + 行级 padding 14px（markdown.css），右边界口径是
 *     「正文列 - padding」，不是正文列；而且代码本来就该保持左对齐、
 *     字距必须原样。软折行的代码行照样拉伸 → 每行末尾被拉长、字符被压扁。
 *   · 标题（.moge-md-heading，字号按级次放大 1.05em~1.8em）：
 *     正文字体的折行宽度口径对不上；而且它本来就不是「两端对齐的正文段」。
 *   · 分隔线（.moge-md-rule）：是画出来的线，不是文字。
 *
 * 列表 / 引用 / 表格：它们只是字体/颜色不同（或加一点 inline padding），
 * 行级没有 padding、文字仍从列左缘起排、按正文字体度量，
 * 折行挤下来的满行照样该对齐 —— 实测（780 列）右缘正好落在列边界，
 * 所以保留参与。行里的 inline 代码、加粗也一样保留。
 *
 * 判定方式：只看 DOM（行级 class 在 .view-line 上，文字级 class 在子 span 上），
 * 不看模型 —— 对齐只影响「看得见」的文字。
 */
function mogeLineIsExcluded(inner, domNode) {
    // 文字级（子 span）：代码块、标题、分隔线
    if (inner && inner.querySelector) {
        if (inner.querySelector('.moge-md-codeblock, .moge-md-heading, .moge-md-rule')) {
            return true;
        }
    }
    // 行级（.view-line）：代码块整行底色（markdown-view.js 的 lineStyle）
    if (domNode && domNode.classList) {
        if (domNode.classList.contains('moge-md-codeblock-line')) {
            return true;
        }
    }
    return false;
}
`;

const JUSTIFY_METHOD = `
    ${PATCH_MARK}
    /**
     * 满行两端对齐：把「被折行挤下来的行」拉伸到与文本区右边界齐平。
     *
     * 判定满行用 monaco 自己的 continuesWithWrappedLine 标志
     * （true 表示这一行后面还有同段落的下一行 => 不是段落末行）。
     *
     * 拉伸量以 letter-spacing 施加在 .view-line 上（可继承到内部所有 token span），
     * 因为 monaco 后续测量光标/选区时读的就是这个 DOM，所以位置天然一致。
     *
     * 目标宽度：layoutInfo.contentWidth 已经扣掉了 minimap，但**没有**扣掉垂直
     * 滚动条，而正文区的右边界正好是 contentWidth - verticalScrollbarWidth。
     *
     * 拉伸量：letter-spacing 在每个字符**之后**都加一份（包括最后一个字符），
     * 所以一行的盒子宽度 = 自然宽度 + 字符数 * 字距。除以字符数正好让盒子右边界
     * 落在目标宽度上（最后一个字符之后多出来的那份字距是空白，视觉上只是让
     * 末字距右边界略近一点）。
     *
     * ── 行尾句末标点的「负字距补偿」──────────────────────────────
     *   中文全角句末标点（。，、；：！？）的墨迹只占字形框的左半边，
     *   右边是一大片空白（16px 字体下实测 8~12px）。只把字形框右缘对齐到
     *   列边界的话，这一行的**墨迹**会短出去一截 —— 就是用户反馈的
     *   「当行尾是标点符号的时候，字体的长度还是不太好」。
     *
     *   末字由 viewLine.js 的 inline decoration 单独分成一个 token
     *   （class = moge-justify-punctuation），只给它负字距 -hang，
     *   整行继承 (缺口 + hang) / (字符数 - 1) 的字距补回来，于是
     *   行的流宽 = 列边界，末字墨迹离边界只差 2~3px。
     *   详见下面第三遍的注释。
     */
    _applyJustification(viewportData) {
        const options = this._viewLineOptions;
        const startLineNumber = this._visibleLines.getStartLineNumber();
        const endLineNumber = this._visibleLines.getEndLineNumber();
        if (endLineNumber < startLineNumber) {
            return;
        }
        // GPU 渲染没有 DOM，无法拉伸
        const enabled = !!(options && options.justifyWrappedLines && !options.useGpu);
        if (!enabled) {
            // 关闭两端对齐（或切到 GPU 渲染）时，必须把之前写进 DOM 的字距清掉，
            // 否则残留的 letter-spacing 会一直留在行上（monaco 会复用 DOM 节点）。
            for (let lineNumber = startLineNumber; lineNumber <= endLineNumber; lineNumber++) {
                const line = this._visibleLines.getVisibleLine(lineNumber);
                if (!line) {
                    continue;
                }
                const domNode = line.getDomNode();
                if (domNode && domNode.style.letterSpacing) {
                    domNode.style.letterSpacing = '';
                    line.resetCachedWidth();
                }
                // 同样要清掉末字 token 上的负字距
                const punctEl = domNode && domNode.firstChild && domNode.firstChild.querySelector
                    ? domNode.firstChild.querySelector('.moge-justify-punctuation')
                    : null;
                if (punctEl && punctEl.style.letterSpacing) {
                    punctEl.style.letterSpacing = '';
                    line.resetCachedWidth();
                }
            }
            return;
        }
        const layoutInfo = this._context.configuration.options.get(169 /* EditorOption.layoutInfo */);
        if (!layoutInfo) {
            return;
        }
        // 文本区右边界（contentWidth 已扣除 minimap，需要再扣掉垂直滚动条）
        const targetWidth = layoutInfo.contentWidth - layoutInfo.verticalScrollbarWidth;
        if (!targetWidth || targetWidth <= 0) {
            return;
        }
        // 第一遍（只读）：收集要测量的行 + 数「可见字符数」
        //
        // 字距是按**渲染出来的**字符加的：被 display:none 藏起来的
        // markdown 标记（** / # 等）既不占宽度，也不吃字距。
        // 所以这里数「可见字符数」，不能拿 textContent 的长度 ——
        // 那会把字距摊薄，行尾差几个像素对不齐（实测 49 vs 45 → 差 3~4px）。
        const items = [];
        for (let lineNumber = startLineNumber; lineNumber <= endLineNumber; lineNumber++) {
            const line = this._visibleLines.getVisibleLine(lineNumber);
            if (!line) {
                continue;
            }
            const domNode = line.getDomNode();
            if (!domNode) {
                continue;
            }
            const inner = domNode.firstChild;
            if (!inner) {
                continue;
            }
            /*
             * 代码块 / 标题 / 分隔线不参与对齐（见 mogeLineIsExcluded）。
             * 必须放在「清除旧字距」之前 —— skip 的行会被清零，
             * 否则 monaco 复用 DOM 节点时，上一轮写进去的 letter-spacing 会残留。
             * 这类行也不打 data-moge-overflow 标记：它们本来就不按正文列口径量。
             */
            if (mogeLineIsExcluded(inner, domNode)) {
                domNode.removeAttribute('data-moge-overflow');
                if (domNode.style.letterSpacing) {
                    domNode.style.letterSpacing = '';
                }
                const oldPunct = inner.querySelector ? inner.querySelector('.moge-justify-punctuation') : null;
                if (oldPunct && oldPunct.style.letterSpacing) {
                    oldPunct.style.letterSpacing = '';
                }
                items.push({ line: line, domNode: domNode, inner: inner, skip: true, count: 0 });
                if (domNode.style.letterSpacing) {
                    line.resetCachedWidth();
                }
                continue;
            }
            // 不是满行（段落末行）=> 保持左对齐
            let continues = false;
            try {
                continues = viewportData.getViewLineContinuesWithWrappedLine(lineNumber);
            } catch (e) {
                continues = false;
            }
            const count = mogeVisibleCharCount(inner);
            if (!count) {
                // 整行都被藏起来了（空行 / 纯标记行）=> 字距清零 + 清掉上一轮残留的标记
                domNode.removeAttribute('data-moge-overflow');
                items.push({ line: line, domNode: domNode, inner: inner, skip: true, count: 0 });
                continue;
            }
            // 行尾标点 token（由 viewLine.js 的 inline decoration 单独分出来）
            const punctEl = inner.querySelector ? inner.querySelector('.moge-justify-punctuation') : null;
            /*
             * 段落末行（continues = false）本来不拉伸，但**要量**：
             * markdown 加粗会让渲染出来的宽度比 monaco 估的大（见下面的阈值注释），
             * 末行太宽时末尾的字会被裁掉 —— 所以末行也要能「压回来」。
             */
            items.push({ line, domNode, inner, punctEl: punctEl, count: count, continues: continues });
        }

        // 第二遍（只写）：清掉旧字距（monaco 会复用 DOM 节点）+ 把待测行归零
        for (const item of items) {
            if (item.punctEl && item.punctEl.style.letterSpacing) {
                // 清除上一轮的负字距
                item.punctEl.style.letterSpacing = '';
            }
            if (item.skip) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                continue;
            }
            item.domNode.style.letterSpacing = '0px';
        }
        const measurable = items.filter((it) => !it.skip);
        if (!measurable.length) {
            return;
        }

        // 第三遍（只读）：测量自然宽度
        for (const item of measurable) {
            // 用 getBoundingClientRect 取小数宽度（offsetWidth 会被取整，
            // 最多能带来 1px 的误差）
            const naturalWidth = item.inner.getBoundingClientRect().width;
            if (!naturalWidth) {
                item.skip = true;
                continue;
            }
            item.naturalWidth = naturalWidth;

            // 量行尾标点的「尾部留白」。
            // 末字 token 只在「软折行 + 行尾是白名单句末标点」时才存在（见 viewLine.js 的补丁）。
            item.trail = 0;
            item.fontSize = 0;
            if (item.punctEl && item.count > 1) {
                const ch = item.punctEl.textContent || '';
                if (ch.length === 1) {
                    const cs = getComputedStyle(item.punctEl);
                    const size = parseFloat(cs.fontSize) || 0;
                    if (size) {
                        const font = (cs.fontStyle || 'normal') + ' ' + (cs.fontWeight || 'normal') + ' ' + cs.fontSize + ' ' + cs.fontFamily;
                        const measured = mogeMeasureTrailingWhitespace(font, size, ch);
                        if (measured && measured.trail > 1) {
                            item.trail = measured.trail;
                            item.fontSize = size;
                        }
                    }
                }
            }
        }

        // 第四遍（只写）：写入字距（不再读布局）
        for (const item of measurable) {
            if (item.skip) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                continue;
            }
            const naturalWidth = item.naturalWidth;
            const deficit = targetWidth - naturalWidth;
            const charWidth = naturalWidth / item.count;

            /*
             * 段落末行：本来不拉伸（保持左对齐），但**太宽时要压回来** ——
             * markdown 加粗让渲染宽度超过了 monaco 估的宽度，
             * 不压的话末尾的字会被正文列的右边裁掉。
             * 只压不拉：deficit >= 0 就原样不动。
             */
            if (!item.continues) {
                if (deficit >= 0) {
                    item.domNode.style.letterSpacing = '';
                    item.line.resetCachedWidth();
                    continue;
                }
                const overLimit = Math.max(charWidth * 2, targetWidth * 0.15);
                if (deficit < -overLimit) {
                    item.domNode.style.letterSpacing = '';
                    item.line.resetCachedWidth();
                    continue;
                }
                /* 每字压缩量也有上限（压太狠字会挤在一起） */
                const tight = Math.max(deficit / item.count, -MOGE_MAX_TIGHTEN);
                /*
                 * 压到上限还补不平 => 这一行注定溢出正文列，末尾的字会被裁。
                 * 打个标记，让「裁字」这件事可观测（而不是静默放行）。
                 */
                if (tight * item.count > deficit) {
                    item.domNode.setAttribute('data-moge-overflow', '1');
                } else {
                    item.domNode.removeAttribute('data-moge-overflow');
                }
                item.domNode.style.letterSpacing = tight + 'px';
                item.line.resetCachedWidth();
                continue;
            }

            // 已经在目标宽度上了（缺口小于 0.5px）就不动
            // 注意：行尾有可悬挂的标点时例外 —— 那一行的墨迹仍然短了一截
            if (Math.abs(deficit) < 0.5 && !item.trail) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                continue;
            }
            // 保护阈值：只拦「病态」的行。
            //   · deficit 很大（差掉半个正文区）=> 这一行多半不是折行挤下来的满行
            //     （例如后面跟着一个超长不可断的英文单词），硬拉会稀拉；
            //   · deficit 为负（这一行比正文区还宽）=> 用负字距压回去，保证右边界仍然齐平。
            //
            // 「比正文区还宽」的几种常见原因：
            //   · 中文禁则让 monaco 多塞了一个字进来；
            //   · **Markdown 加粗**：monaco 是按 400 字重算折行点的，但加粗的
            //     拉丁字母每字会宽 0.95px 左右（Songti 这类字体没有真粗体，
            //     浏览器合成出来的会略微变宽）。于是一行加粗文字渲染出来比
            //     monaco 估的宽 —— 整行溢出正文列，末尾的字还会被裁掉。
            //   · monaco 的内部字体度量与浏览器实际渲染有系统性偏差
            //     （实测同一段文字，monaco 估 ~770px、浏览器渲染 806px）。
            //
            // 阈值取「正文区的 15% 与两个字宽里取大的那个」。
            //
            // 为什么是 15% 而不是更小的数：加粗带来的额外宽度是
            // **每字 0.95px × 字符数**，对长行是**线性增长**的 ——
            // 实测一行 100 个加粗拉丁字母就多出 95px（占 780px 的 12.2%），
            // 阈值若取 12% 恰好把它挡在外面 → 整行溢出 95px、末尾被裁。
            // 15% 能覆盖「整行加粗」这种极端情况；而真正病态的行
            // （一个超长不可断的英文单词，deficit 超过半个正文区）仍会被拦下。
            const overLimit = Math.max(charWidth * 2, targetWidth * 0.15);
            if (deficit > targetWidth * 0.5 || deficit < -overLimit) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                item.domNode.removeAttribute('data-moge-overflow');
                continue;
            }
            let spacing;
            /* 末字 token 是否自带字距（自带的话它就不吃父级的字距） */
            let punctOwnSpacing = false;
            if (item.trail > 0) {
                // ── 句末标点的「负字距补偿」────────────────────────────
                //  末字（。，、；：！？）字形框右边有一大片空白（trail），
                //  所以这一行的**墨迹**比列边界短 trail 像素。
                //
                //  末字已经被 viewLine.js 的 inline decoration 单独分成了一个 token
                //  （class = moge-justify-punctuation），只给**这个 token** 一个
                //  负字距 -hang（把它字形框右侧的空白收掉），整行继承
                //  (缺口 + hang) / (字符数 - 1) 的字距补回来：
                //
                //      行流宽 = 自然宽度 + (n-1) * 字距 - hang = 目标宽度
                //      ⇒ 字距 = (目标宽度 - 自然宽度 + hang) / (n - 1)
                //
                //  于是：行的流宽 = 列边界；末字 token 的盒子右缘 = 列边界；
                //  末字墨迹离列边界还差 (trail - hang) 像素（保守余量，不越界）。
                //
                //  hang 是**保守**取值：min(trail - 1, 0.5em)
                //  ——留 1px 余量，且不超过半字宽，宁可墨迹差 2~3px 也不越界。
                const hang = Math.min(item.trail - 1, item.fontSize * 0.5);
                const spacingWithHang = (targetWidth - naturalWidth + hang) / (item.count - 1);
                if (hang > 0 && spacingWithHang > 0) {
                    spacing = spacingWithHang;
                    item.punctEl.style.letterSpacing = (-hang) + 'px';
                    punctOwnSpacing = true;
                } else {
                    spacing = deficit / item.count;
                }
            } else {
                // letter-spacing 会在最后一个字符之后也加一份，因此除以字符总数
                spacing = deficit / item.count;
            }
            /*
             * 每字压缩量的上限：字距压得太狠字会挤在一起（看得出来的）。
             * 实测加粗那种情况需要 0.4~0.8px/字，所以 1.0px 是「够用又不至于挤」的折中。
             */
            if (spacing < -MOGE_MAX_TIGHTEN) {
                spacing = -MOGE_MAX_TIGHTEN;
            }
            /*
             * 压到上限还补不平 => 这一行注定溢出正文列，末尾的字会被裁。
             * 打个标记，让「裁字」这件事可观测（而不是静默放行）。
             */
            if (spacing * item.count > deficit) {
                item.domNode.setAttribute('data-moge-overflow', '1');
            } else {
                item.domNode.removeAttribute('data-moge-overflow');
            }
            item.domNode.style.letterSpacing = spacing + 'px';
            item.punctOwnSpacing = punctOwnSpacing;
            // 让 monaco 丢弃该行缓存的像素偏移，下次按新布局重新测量
            item.line.resetCachedWidth();
        }

        /*
         * ── 第五遍：复核 ────────────────────────────────────────
         * 上面是「按估计摊字距」：除数是**可见字符数**，
         * 但真正吃字距的字符数未必等于它 ——
         *   · 隐藏的 markdown 标记（display:none）不生成盒子，不吃字距 ✔（已排除）
         *   · monaco 的 .mtkz（定宽空白盒，renderWhitespace='selection' 且该行有选中时出现）
         *     宽度是写死的，也不吃字距 ✔（已在 mogeVisibleCharCount 里排除）
         *   · 段首的 text-indent（显示级缩进）是**加性常量**：它计入了自然宽度，
         *     但不随字距变化 —— 而 deficit = 目标宽度 - 自然宽度 已经把它算进去了，
         *     摊到 count 个字上依然是精确的，所以**不需要**特殊处理。
         * 所以这里量一次**实际**宽度，再补一次差值 ——
         * 这样「右边缘落在正文列边界上」才是真的，而不是估出来的。
         *
         * 读写**分开**：先全部量完，再全部写。
         * 读写交替会让浏览器在每一行之后强制同步重排（layout thrashing）——
         * 可见行数 N 次全量重排，滚动会卡。
         */
        const corrections = [];
        for (const item of measurable) {
            if (item.skip || !item.count) {
                continue;
            }
            const actual = item.inner.getBoundingClientRect().width;
            if (!actual) {
                continue;
            }
            const err = targetWidth - actual;
            if (Math.abs(err) < 0.5) {
                continue;
            }
            const cur = parseFloat(item.domNode.style.letterSpacing);
            if (!Number.isFinite(cur)) {
                continue;
            }
            /*
             * 真正吃**父级**字距的字符数：
             * 末字标点被单独分成了一个 token，**只有在第四遍给它设了自己的字距时**
             * （hang 分支），它才覆盖父级 —— 这时父级字距只作用在 count - 1 个字符上。
             * 回退分支里它没有自己的字距，照样吃父级的 —— 那就是 count 个。
             * （第四遍的 hang 公式用的也是 count - 1，这里要保持一致。）
             */
            const eaters = item.punctOwnSpacing ? Math.max(1, item.count - 1) : Math.max(1, item.count);
            let next = cur + err / Math.max(1, eaters);
            if (next < -MOGE_MAX_TIGHTEN) {
                next = -MOGE_MAX_TIGHTEN;
            }
            if (next === cur) {
                /* 已经顶到限幅，再补也没用 —— 标记一下「压不回来」 */
                item.domNode.setAttribute('data-moge-overflow', '1');
                continue;
            }
            corrections.push({ item: item, next: next });
        }
        /* 只写不读：避免逐行强制重排 */
        for (const c of corrections) {
            c.item.domNode.style.letterSpacing = c.next + 'px';
            c.item.line.resetCachedWidth();
        }
    }
`;

function patchViewLines(src) {
  if (src.includes('_applyJustification(viewportData)')) return { src, hit: true, note: '已存在' };

  // 辅助函数（模块作用域）：量行尾标点的尾部留白
  let out = src;
  if (!out.includes('MOGE_TRAIL_CACHE')) {
    const clsAnchor = `class ViewLines extends ViewPart {`;
    const next = insertBeforeClass(out, clsAnchor, JUSTIFY_HELPERS);
    if (next === null) return { src: out, hit: false, note: '锚点 class ViewLines 未找到' };
    out = next;
  }

  const methodAnchor = `    renderText(viewportData) {`;
  if (!out.includes(methodAnchor)) return { src: out, hit: false, note: '锚点 renderText 未找到' };
  out = out.replace(methodAnchor, JUSTIFY_METHOD + methodAnchor);
  const callAnchor = `        this._visibleLines.renderLines(viewportData);`;
  if (!out.includes(callAnchor)) return { src: out, hit: false, note: '锚点 renderLines 未找到' };
  out = out.replace(
    callAnchor,
    callAnchor + `\n        ${PATCH_MARK}\n        this._applyJustification(viewportData);`
  );
  return { src: out, hit: true };
}

/* ------------------------------------------------------------------ */
/* E. 选区高亮：左右对称外扩                                             */
/* ------------------------------------------------------------------ */
// 高亮块原本紧贴文字左边，而右边因为最后一个字符的字形右侧留白 + 字距
// 会略微超出文字，看上去不对称。这里让选区左右各外扩 2px。
const SEL_PAD = 2;

function patchSelections(src) {
  if (src.includes('MOGE_SELECTION_PADDING')) return { src, hit: true, note: '已存在' };
  let out = src;

  const repl = [
    // 起点圆角片（左）
    [
      `innerCornerOutput += this._createSelectionPiece(top, bottom, SelectionsOverlay.SELECTION_CLASS_NAME, visibleRange.left - SelectionsOverlay.ROUNDED_PIECE_WIDTH, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
      `innerCornerOutput += this._createSelectionPiece(top, bottom, SelectionsOverlay.SELECTION_CLASS_NAME, visibleRange.left - SelectionsOverlay.ROUNDED_PIECE_WIDTH - MOGE_SELECTION_PADDING, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
    ],
    [
      `innerCornerOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left - SelectionsOverlay.ROUNDED_PIECE_WIDTH, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
      `innerCornerOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left - SelectionsOverlay.ROUNDED_PIECE_WIDTH - MOGE_SELECTION_PADDING, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
    ],
    // 终点圆角片（右）
    [
      `innerCornerOutput += this._createSelectionPiece(top, bottom, SelectionsOverlay.SELECTION_CLASS_NAME, visibleRange.left + visibleRange.width, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
      `innerCornerOutput += this._createSelectionPiece(top, bottom, SelectionsOverlay.SELECTION_CLASS_NAME, visibleRange.left + visibleRange.width + MOGE_SELECTION_PADDING, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
    ],
    [
      `innerCornerOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left + visibleRange.width, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
      `innerCornerOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left + visibleRange.width + MOGE_SELECTION_PADDING, SelectionsOverlay.ROUNDED_PIECE_WIDTH);`,
    ],
    // 主体高亮片
    [
      `restOfSelectionOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left, visibleRange.width);`,
      `restOfSelectionOutput += this._createSelectionPiece(top, bottom, className, visibleRange.left - MOGE_SELECTION_PADDING, visibleRange.width + 2 * MOGE_SELECTION_PADDING);`,
    ],
  ];

  for (const [from, to] of repl) {
    if (!out.includes(from)) return { src: out, hit: false, note: '锚点未找到：' + from.slice(40, 90) };
    out = out.replace(from, to);
  }

  // 在类外插入常量
  const constAnchor = `class SelectionsOverlay extends DynamicViewOverlay {`;
  const next = insertBeforeClass(
    out,
    constAnchor,
    `/* moge-patch:justify */\nconst MOGE_SELECTION_PADDING = ${SEL_PAD};\n`
  );
  if (next === null) return { src: out, hit: false, note: 'SelectionsOverlay 未找到' };
  out = next;
  return { src: out, hit: true };
}

/* ------------------------------------------------------------------ */
/* F. 折行感知「被藏起来的 markdown 语法」                              */
/* ------------------------------------------------------------------ */
/*
 * 背景：Monaco 的折行计算器（wrappingStrategy: 'advanced' 走
 * domLineBreaksComputer.js）只拿 model.getLineContent()（源文本），
 * 不看 inline 装饰。于是被 .moge-md-hide（display:none）藏起来的字符
 * ——比如 81 个字符的长链接地址——照样占折行宽度，把一行文字撑成好几行。
 *
 * 做法（三处）：
 *   1. viewModelLines.js：把模型里 inlineClassName 含 'moge-md-hide'
 *      的装饰收成「每行的隐藏区间」，通过 context.getHiddenRanges()
 *      交给折行计算器；
 *   2. domLineBreaksComputer.js：渲染离屏 DOM 时给隐藏区间套一个
 *      display:none 的 span —— 浏览器于是不给它任何宽度，
 *      折行计算与真实渲染就此一致；
 *   3. viewModelImpl.js：隐藏区间变了（光标进出语法块）就重算这几行的折行，
 *      否则「露出来的源码」会比折行算出来的宽度还宽，撑破右边界。
 *
 * 不动渲染层（viewLineRenderer.js）：光标位置是量 DOM 得到的，
 * 那里一根汗毛都不能动。
 */

const PATCH_MARK_WRAP = '/* moge-patch:hide-wrap */';

/* -- F-1. viewModelLines.js：收集隐藏区间，交给折行计算器 ------------- */

const VIEW_MODEL_LINES_HELPERS = `
/* moge-patch:hide-wrap */
/**
 * 收集模型里「被藏起来」的字符区间（.moge-md-hide）。
 *
 * 返回 Map<行号, [{startOffset, endOffset}]>，偏移是**行内**的（列 - 1），
 * 右端开区间。跨行的装饰按行拆开 —— 真实渲染里 inline 装饰也是按行切的。
 */
function mogeCollectHiddenRanges(model) {
    const result = new Map();
    if (!model || typeof model.getAllDecorations !== 'function') {
        return result;
    }
    let decorations;
    try {
        decorations = model.getAllDecorations(0);
    }
    catch (e) {
        return result;
    }
    if (!decorations || !decorations.length) {
        return result;
    }
    for (const decoration of decorations) {
        const options = decoration.options;
        if (!options) {
            continue;
        }
        const className = options.inlineClassName;
        if (!className) {
            continue;
        }
        let hidden = false;
        if (Array.isArray(className)) {
            for (const c of className) {
                if (typeof c === 'string' && c.indexOf('moge-md-hide') >= 0) {
                    hidden = true;
                    break;
                }
            }
        }
        else if (typeof className === 'string') {
            hidden = className.indexOf('moge-md-hide') >= 0;
        }
        if (!hidden) {
            continue;
        }
        const range = decoration.range;
        if (!range) {
            continue;
        }
        const from = range.startLineNumber;
        const to = range.endLineNumber;
        if (from < 1 || to < from) {
            continue;
        }
        for (let lineNumber = from; lineNumber <= to; lineNumber++) {
            const start = (lineNumber === from ? range.startColumn : 1) - 1;
            const maxColumn = (model.getLineMaxColumn ? model.getLineMaxColumn(lineNumber) : 1);
            const end = (lineNumber === to ? range.endColumn : maxColumn) - 1;
            if (end <= start) {
                continue;
            }
            let list = result.get(lineNumber);
            if (!list) {
                list = [];
                result.set(lineNumber, list);
            }
            list.push({ startOffset: start, endOffset: end });
        }
    }
    // 排序 + 合并重叠的区间
    for (const [lineNumber, list] of result) {
        list.sort((a, b) => a.startOffset - b.startOffset);
        const merged = [];
        for (const r of list) {
            const last = merged.length ? merged[merged.length - 1] : null;
            if (last && r.startOffset <= last.endOffset) {
                if (r.endOffset > last.endOffset) {
                    last.endOffset = r.endOffset;
                }
            }
            else {
                merged.push({ startOffset: r.startOffset, endOffset: r.endOffset });
            }
        }
        result.set(lineNumber, merged);
    }
    return result;
}

/* moge-patch:hide-wrap */
function mogeSameHiddenRanges(a, b) {
    const aLen = a ? a.length : 0;
    const bLen = b ? b.length : 0;
    if (aLen !== bLen) {
        return false;
    }
    for (let i = 0; i < aLen; i++) {
        if (a[i].startOffset !== b[i].startOffset || a[i].endOffset !== b[i].endOffset) {
            return false;
        }
    }
    return true;
}

/* moge-patch:hide-wrap */
function mogeDiffHiddenRanges(oldMap, newMap) {
    const lineNumbers = new Set();
    if (oldMap) {
        for (const lineNumber of oldMap.keys()) {
            lineNumbers.add(lineNumber);
        }
    }
    if (newMap) {
        for (const lineNumber of newMap.keys()) {
            lineNumbers.add(lineNumber);
        }
    }
    const changed = [];
    for (const lineNumber of lineNumbers) {
        if (!mogeSameHiddenRanges(oldMap ? oldMap.get(lineNumber) : null, newMap ? newMap.get(lineNumber) : null)) {
            changed.push(lineNumber);
        }
    }
    changed.sort((a, b) => a - b);
    return changed;
}
`;

// viewModelLines.js 里 createLineBreaksComputer 的新版本：
//  · 每次建折行计算器之前，先收一遍模型的隐藏装饰
//  · 给 context 补一个 getHiddenRanges(lineNumber)
const VIEW_MODEL_LINES_CREATE_COMPUTER = `    createLineBreaksComputer(_context) {
        /* moge-patch:hide-wrap
         * 折行计算要知道「哪些字符被藏起来了」——先收一遍模型里的隐藏装饰。
         */
        this._mogeHiddenRanges = mogeCollectHiddenRanges(this.model);
        const lineBreaksComputerFactory = (this.wrappingStrategy === 'advanced'
            ? this._domLineBreaksComputerFactory
            : this._monospaceLineBreaksComputerFactory);
        const context = _context ?? {
            getLineContent: (lineNumber) => {
                return this.model.getLineContent(lineNumber);
            },
            getLineInjectedText: (lineNumber) => {
                return this.model.getLineInjectedText(lineNumber, this._editorId);
            },
            /* moge-patch:hide-wrap —— 折行计算器用得上的隐藏区间 */
            getHiddenRanges: (lineNumber) => {
                const ranges = this._mogeHiddenRanges;
                if (!ranges) {
                    return null;
                }
                return ranges.get(lineNumber) || null;
            }
        };
        return lineBreaksComputerFactory.createLineBreaksComputer(context, this.fontInfo, this.tabSize, this.wrappingColumn, this.wrappingIndent, this.wordBreak, this.wrapOnEscapedLineFeeds, this.useTwoCellFullwidthCharacters);
    }
`;

// viewModelLines.js 里新增的方法：隐藏区间变了就重算这几行的折行
const VIEW_MODEL_LINES_ON_HIDDEN_CHANGED = `    /* moge-patch:hide-wrap */
    /**
     * 隐藏区间变了（光标进出语法块）→ 重算这几行的折行。
     *
     * 不重算的话，「露出来的源码」会比折行算出来的宽度还宽 —— 那一行
     * 会直接撑破右边界（monaco 的行是 white-space: nowrap）。
     *
     * 返回 null（没变）或者 onModelLineChanged() 的返回值数组。
     */
    onHiddenRangesChanged() {
        const newRanges = mogeCollectHiddenRanges(this.model);
        const changedLines = mogeDiffHiddenRanges(this._mogeHiddenRanges, newRanges);
        this._mogeHiddenRanges = newRanges;
        if (changedLines.length === 0) {
            return null;
        }
        const computer = this.createLineBreaksComputer();
        for (const lineNumber of changedLines) {
            computer.addRequest(lineNumber, null);
        }
        const breaks = computer.finalize();
        const result = [];
        for (let i = 0; i < changedLines.length; i++) {
            result.push(this.onModelLineChanged(null, changedLines[i], breaks[i]));
        }
        return result;
    }

`;

function patchViewModelLines(src) {
  if (src.includes('mogeCollectHiddenRanges')) return { src, hit: true, note: '已存在' };
  let out = src;

  // 1) 模块作用域的辅助函数
  /*
   * 锚点不带 'export ' 前缀：
   * monaco-editor-core 里写的是 'export class X {'，
   * monaco-editor（完整包）里写的是 'class X {' + 文件末尾 'export { X }'。
   * insertBeforeClass() 的正则两种都能匹配，所以锚点要写成不带 export 的形式。
   */
  const clsAnchor = `class ViewModelLinesFromProjectedModel {`;
  const next = insertBeforeClass(out, clsAnchor, VIEW_MODEL_LINES_HELPERS);
  if (next === null) return { src: out, hit: false, note: '锚点 ViewModelLinesFromProjectedModel 未找到' };
  out = next;

  // 2) 构造函数里初始化状态
  const ctorAnchor = `        this.useTwoCellFullwidthCharacters = useTwoCellFullwidthCharacters;
        this._constructLines(/*resetHiddenAreas*/ true, null);`;
  if (!out.includes(ctorAnchor)) return { src: out, hit: false, note: '锚点 构造函数未找到' };
  out = out.replace(
    ctorAnchor,
    `        this.useTwoCellFullwidthCharacters = useTwoCellFullwidthCharacters;
        ${PATCH_MARK_WRAP}
        this._mogeHiddenRanges = new Map();
        this._constructLines(/*resetHiddenAreas*/ true, null);`
  );

  // 3) createLineBreaksComputer：收隐藏区间 + 给 context 补 getHiddenRanges
  const ccStart = `    createLineBreaksComputer(_context) {
        const lineBreaksComputerFactory = (this.wrappingStrategy === 'advanced'`;
  const ccEnd = `        return lineBreaksComputerFactory.createLineBreaksComputer(context, this.fontInfo, this.tabSize, this.wrappingColumn, this.wrappingIndent, this.wordBreak, this.wrapOnEscapedLineFeeds, this.useTwoCellFullwidthCharacters);
    }`;
  const startIdx = out.indexOf(ccStart);
  const endIdx = out.indexOf(ccEnd, startIdx);
  if (startIdx < 0 || endIdx < 0) return { src: out, hit: false, note: '锚点 createLineBreaksComputer 未找到' };
  out =
    out.slice(0, startIdx) +
    VIEW_MODEL_LINES_ON_HIDDEN_CHANGED +
    VIEW_MODEL_LINES_CREATE_COMPUTER +
    out.slice(endIdx + ccEnd.length);

  return { src: out, hit: true };
}

/* -- F-2. domLineBreaksComputer.js：隐藏区间按零宽渲染 ---------------- */

// 离屏 DOM 的渲染辅助：把模型给的隐藏区间换算到「渲染用的行内容」偏移
const DOM_HIDDEN_RANGES_HELPER = `
/* moge-patch:hide-wrap */
/**
 * 取这一行「被藏起来」的字符区间，换算到「渲染用的行内容」的偏移。
 *
 * 模型给的偏移是行内的（列 - 1）；渲染用的行内容是
 *   applyInjectedText(getLineContent()) 再去掉行首空白，
 * 所以要依次加上「注入文本」的长度、减去「行首空白」的长度。
 */
function mogeGetHiddenRanges(context, lineNumber, firstNonWhitespaceIndex, injectedTexts) {
    if (!context || typeof context.getHiddenRanges !== 'function') {
        return null;
    }
    let ranges;
    try {
        ranges = context.getHiddenRanges(lineNumber);
    }
    catch (e) {
        return null;
    }
    if (!ranges || !ranges.length) {
        return null;
    }
    const result = [];
    for (const range of ranges) {
        if (!range) {
            continue;
        }
        let start = range.startOffset;
        let end = range.endOffset;
        if (injectedTexts && injectedTexts.length) {
            let addStart = 0;
            let addEnd = 0;
            for (const injectedText of injectedTexts) {
                const offset = injectedText.column - 1;
                const length = injectedText.options.content.length;
                if (offset <= start) {
                    addStart += length;
                }
                if (offset < end) {
                    addEnd += length;
                }
            }
            start += addStart;
            end += addEnd;
        }
        start -= firstNonWhitespaceIndex;
        end -= firstNonWhitespaceIndex;
        if (end <= start) {
            continue;
        }
        if (start < 0) {
            start = 0;
        }
        result.push({ startOffset: start, endOffset: end });
    }
    if (!result.length) {
        return null;
    }
    result.sort((a, b) => a.startOffset - b.startOffset);
    return result;
}

/* moge-patch:hide-wrap */
/**
 * 这一行是不是「整个都被藏起来了」。
 *
 * 整行都藏起来的时候，行里一个字符都没有 client rects，
 * readLineTop() 会抛 "No character of the line has client rects"。
 * 这种行本来也没有东西可折行，直接跳过测量即可。
 */
function mogeIsFullyHidden(lineContent, hiddenRanges) {
    if (!hiddenRanges || !hiddenRanges.length) {
        return false;
    }
    let visible = '';
    let pos = 0;
    for (const hiddenRange of hiddenRanges) {
        const start = Math.max(pos, Math.min(hiddenRange.startOffset, lineContent.length));
        const end = Math.max(start, Math.min(hiddenRange.endOffset, lineContent.length));
        visible += lineContent.substring(pos, start);
        pos = end;
    }
    visible += lineContent.substring(pos);
    return visible.trim().length === 0;
}

/**
 * 全角字符判定 —— **两种包布局都要能用**。
 *
 *   · monaco-editor-core（扩展用）：只有具名的 strings.isFullWidthCharacter
 *   · monaco-editor（完整包，主仓库用）：只有具名的 isFullWidthCharacter
 *
 * 之前这里写死了 strings.isFullWidthCharacter，
 * 在完整包下会抛 ReferenceError（strings is not defined）——
 * 折行计算整个崩掉（主仓库的 ui-test 有 7 项因此失败）。
 */
function mogeIsFullWidthCharacter(charCode) {
    if (typeof isFullWidthCharacter === 'function') {
        return isFullWidthCharacter(charCode);
    }
    if (typeof strings !== 'undefined' && strings && typeof strings.isFullWidthCharacter === 'function') {
        return strings.isFullWidthCharacter(charCode);
    }
    return false;
}
`;

// renderLine 的新版本：隐藏区间套 display:none 的 span
const DOM_RENDER_LINE = `function renderLine(lineContent, initialVisibleColumn, tabSize, width, sb, wrappingIndentLength, fixedWidthRanges, fullwidthCharacterWidth, hiddenRanges) {
    if (wrappingIndentLength !== 0) {
        const hangingOffset = String(wrappingIndentLength);
        sb.appendString('<div style="text-indent: -');
        sb.appendString(hangingOffset);
        sb.appendString('px; padding-left: ');
        sb.appendString(hangingOffset);
        sb.appendString('px; box-sizing: border-box; width:');
    }
    else {
        sb.appendString('<div style="width:');
    }
    sb.appendString(String(width));
    sb.appendString('px;">');
    // if (containsRTL) {
    // \tsb.appendASCIIString('" dir="ltr');
    // }
    const len = lineContent.length;
    let visibleColumn = initialVisibleColumn;
    let charOffset = 0;
    let fixedWidthRangeIndex = 0;
    /* moge-patch:hide-wrap */
    const hiddenRangeCount = hiddenRanges ? hiddenRanges.length : 0;
    let hiddenRangeIndex = 0;
    let inHiddenRange = false;
    let hiddenRangeEnd = -1;
    const charOffsets = [];
    const spanStartOffsets = [0];
    const visibleColumns = [];
    let spanOpen = true;
    sb.appendString('<span>');
    for (let charIndex = 0; charIndex < len; charIndex++) {
        /* moge-patch:hide-wrap
         * 被 .moge-md-hide 藏起来的字符，套一个 display:none 的 span：
         * 浏览器于是不给它任何宽度 —— 折行计算与真实渲染就此一致。
         * span 的边界同步记进 spanStartOffsets，readClientRect() 依然能把
         * 「字符偏移 → 文本节点」对上。
         */
        if (!inHiddenRange && hiddenRangeIndex < hiddenRangeCount) {
            const hiddenRange = hiddenRanges[hiddenRangeIndex];
            if (hiddenRange.startOffset <= charIndex && hiddenRange.endOffset > charIndex) {
                if (spanOpen) {
                    sb.appendString('</span>');
                    spanOpen = false;
                }
                sb.appendString('<span style="display:none">');
                spanStartOffsets.push(charOffset);
                inHiddenRange = true;
                hiddenRangeEnd = hiddenRange.endOffset;
                hiddenRangeIndex++;
            }
        }
        let fixedWidthRange = fixedWidthRanges[fixedWidthRangeIndex];
        const startsFixedWidth = fixedWidthRange && fixedWidthRange.startOffset === charIndex;
        const charCode = lineContent.charCodeAt(charIndex);
        /* 局部常量会遮蔽 import，所以名字跟原版错开 */
        const isFullWidthChar = fullwidthCharacterWidth !== undefined && mogeIsFullWidthCharacter(charCode);
        /* 隐藏区间里不再切 span：里面的字符全都 display:none，
         * 切了也没意义，反而会把「span ↔ 字符偏移」的对应关系弄乱。 */
        const useFullWidthSpan = isFullWidthChar && !inHiddenRange;
        if (inHiddenRange) {
            fixedWidthRange = undefined;
        }
        else if (startsFixedWidth) {
            if (spanOpen) {
                sb.appendString('</span>');
            }
            // Injected text that only reserves horizontal space covers no character, so it gets a span of
            // its own. Rendering it inside the span of the character below would make that character fixed
            // width as well. Several such injections can sit at the same offset.
            while (fixedWidthRange && fixedWidthRange.startOffset === charIndex && fixedWidthRange.endOffset === charIndex) {
                sb.appendString('<span style="display:inline-block;box-sizing:border-box;white-space:nowrap;width:');
                sb.appendString(String(fixedWidthRange.widthInEm));
                sb.appendString('em;">');
                sb.appendString('</span>');
                spanStartOffsets.push(charOffset);
                fixedWidthRange = fixedWidthRanges[++fixedWidthRangeIndex];
            }
            // The character below goes into a fixed width span if one still covers it, a normal one
            // otherwise. At most one such range can start here: injections at the same column are laid
            // out one after the other, so only an empty one leaves the next one starting at the same offset.
            if (fixedWidthRange && fixedWidthRange.startOffset === charIndex) {
                sb.appendString('<span style="display:inline-block;box-sizing:border-box;white-space:nowrap;width:');
                sb.appendString(String(fixedWidthRange.widthInEm));
                sb.appendString('em;">');
            }
            else {
                sb.appendString('<span>');
            }
            spanStartOffsets.push(charOffset);
            spanOpen = true;
        }
        else if (useFullWidthSpan) {
            if (spanOpen) {
                sb.appendString('</span>');
            }
            sb.appendString('<span class="mtkfullwidth" style="width:');
            sb.appendString(String(fullwidthCharacterWidth));
            sb.appendString('px;">');
            spanStartOffsets.push(charOffset);
            spanOpen = true;
        }
        else if (!spanOpen) {
            sb.appendString('<span>');
            spanStartOffsets.push(charOffset);
            spanOpen = true;
        }
        else if ((!fixedWidthRange || charIndex < fixedWidthRange.startOffset) && charIndex !== 0 && charIndex % 16384 /* Constants.SPAN_MODULO_LIMIT */ === 0) {
            sb.appendString('</span><span>');
            spanStartOffsets.push(charOffset);
        }
        charOffsets[charIndex] = charOffset;
        visibleColumns[charIndex] = visibleColumn;
        let producedCharacters = 1;
        let charWidth = 1;
        if (useFullWidthSpan) {
            sb.appendCharCode(charCode);
            charWidth = 2;
            sb.appendString('</span>');
            spanOpen = false;
        }
        else {
            switch (charCode) {
                case 9 /* CharCode.Tab */:
                    producedCharacters = (tabSize - (visibleColumn % tabSize));
                    charWidth = producedCharacters;
                    for (let space = 1; space <= producedCharacters; space++) {
                        if (space < producedCharacters) {
                            sb.appendCharCode(0xA0); // &nbsp;
                        }
                        else {
                            sb.appendASCIICharCode(32 /* CharCode.Space */);
                        }
                    }
                    break;
                case 32 /* CharCode.Space */:
                    // \`charCodeAt\` past the end of the line yields \`NaN\`, which is not a space either.
                    if (lineContent.charCodeAt(charIndex + 1) === 32 /* CharCode.Space */) {
                        sb.appendCharCode(0xA0); // &nbsp;
                    }
                    else {
                        sb.appendASCIICharCode(32 /* CharCode.Space */);
                    }
                    break;
                case 60 /* CharCode.LessThan */:
                    sb.appendString('&lt;');
                    break;
                case 62 /* CharCode.GreaterThan */:
                    sb.appendString('&gt;');
                    break;
                case 38 /* CharCode.Ampersand */:
                    sb.appendString('&amp;');
                    break;
                case 0 /* CharCode.Null */:
                    sb.appendString('&#00;');
                    break;
                case 65279 /* CharCode.UTF8_BOM */:
                case 8232 /* CharCode.LINE_SEPARATOR */:
                case 8233 /* CharCode.PARAGRAPH_SEPARATOR */:
                case 133 /* CharCode.NEXT_LINE */:
                    sb.appendCharCode(0xFFFD);
                    break;
                default:
                    if (mogeIsFullWidthCharacter(charCode)) {
                        charWidth++;
                    }
                    if (charCode < 32) {
                        sb.appendCharCode(9216 + charCode);
                    }
                    else {
                        sb.appendCharCode(charCode);
                    }
            }
        }
        charOffset += producedCharacters;
        visibleColumn += charWidth;
        /* moge-patch:hide-wrap —— 隐藏区间收尾 */
        if (inHiddenRange && charIndex + 1 >= hiddenRangeEnd) {
            sb.appendString('</span>');
            inHiddenRange = false;
            hiddenRangeEnd = -1;
            spanOpen = false;
            while (fixedWidthRangeIndex < fixedWidthRanges.length && fixedWidthRanges[fixedWidthRangeIndex].endOffset <= charIndex + 1) {
                fixedWidthRangeIndex++;
            }
        }
        // A range that covers no character has already been closed above, and must not be consumed here:
        // its \`endOffset\` equals its \`startOffset\`, so this condition would hold one character too early.
        if (!inHiddenRange && fixedWidthRange && fixedWidthRange.startOffset < fixedWidthRange.endOffset && charIndex + 1 === fixedWidthRange.endOffset) {
            sb.appendString('</span>');
            spanOpen = false;
            fixedWidthRangeIndex++;
        }
    }
    /* moge-patch:hide-wrap —— 行尾还埋在隐藏区间里的话，把 span 关掉 */
    if (inHiddenRange) {
        sb.appendString('</span>');
        inHiddenRange = false;
    }
    if (spanOpen) {
        sb.appendString('</span>');
    }
    // A spacing-only injection at the very end of the line is left out on purpose: nothing follows it,
    // so it cannot move a break point. \`MonospaceLineBreaksComputer\` ignores it for the same reason.
    charOffsets[lineContent.length] = charOffset;
    visibleColumns[lineContent.length] = visibleColumn;
    sb.appendString('</div>');
    return [charOffsets, visibleColumns, spanStartOffsets];
}
`;

function patchDomLineBreaksComputer(src) {
  if (src.includes('moge-patch:hide-wrap')) return { src, hit: true, note: '已存在' };
  let out = src;

  // 1) 模块作用域的辅助函数
  /* 同上：不带 'export '，两种包写法都能匹配 */
  const clsAnchor = `class DOMLineBreaksComputerFactory {`;
  const next = insertBeforeClass(out, clsAnchor, DOM_HIDDEN_RANGES_HELPER);
  if (next === null) return { src: out, hit: false, note: '锚点 DOMLineBreaksComputerFactory 未找到' };
  out = next;

  // 2) 调用点：把这一行的隐藏区间交给 renderLine
  const callAnchor = `        const tmp = renderLine(renderLineContent, wrappedTextIndentLength, tabSize, width, sb, additionalIndentLength, shiftedFixedWidthRanges, fullwidthCharacterWidth);`;
  if (!out.includes(callAnchor)) return { src: out, hit: false, note: '锚点 renderLine 调用未找到' };
  out = out.replace(
    callAnchor,
    `        /* moge-patch:hide-wrap —— 被藏起来的字符按零宽渲染 */\n` +
      `        const hiddenRanges = mogeGetHiddenRanges(context, lineNumber, firstNonWhitespaceIndex, injectedTexts);\n` +
      callAnchor.replace(
        `, fullwidthCharacterWidth);`,
        `, fullwidthCharacterWidth, hiddenRanges);`
      )
  );

  // 2.5) 整行都被藏起来的行：跳过测量（否则 readLineTop 会抛异常）
  const arrAnchor = `    const allVisibleColumns = [];`;
  if (!out.includes(arrAnchor)) return { src: out, hit: false, note: '锚点 allVisibleColumns 未找到' };
  out = out.replace(
    arrAnchor,
    arrAnchor + `\n    /* moge-patch:hide-wrap */\n    const allFullyHidden = [];`
  );
  const setAnchor = `        allVisibleColumns[i] = tmp[1];`;
  if (!out.includes(setAnchor)) return { src: out, hit: false, note: '锚点 allVisibleColumns[i] 未找到' };
  out = out.replace(
    setAnchor,
    setAnchor + `\n        /* moge-patch:hide-wrap */\n        allFullyHidden[i] = mogeIsFullyHidden(renderLineContent, hiddenRanges);`
  );
  const measAnchor = `        const breakOffsets = readLineBreaks(range, lineDomNode, renderLineContents[i], allCharOffsets[i], allSpanStartOffsets[i]);`;
  if (!out.includes(measAnchor)) return { src: out, hit: false, note: '锚点 readLineBreaks 未找到' };
  out = out.replace(
    measAnchor,
    `        /* moge-patch:hide-wrap —— 整行都藏起来了：没有东西可折行 */\n` +
      `        if (allFullyHidden[i]) {\n` +
      `            result[i] = createEmptyLineBreakWithPossiblyInjectedText(lineNumber);\n` +
      `            continue;\n` +
      `        }\n` +
      measAnchor
  );

  // 3) 换掉 renderLine 本体
  const fnStart = `function renderLine(lineContent, initialVisibleColumn, tabSize, width, sb, wrappingIndentLength, fixedWidthRanges, fullwidthCharacterWidth) {`;
  const fnEnd = `    return [charOffsets, visibleColumns, spanStartOffsets];
}`;
  const startIdx = out.indexOf(fnStart);
  const endIdx = out.indexOf(fnEnd, startIdx);
  if (startIdx < 0 || endIdx < 0) return { src: out, hit: false, note: '锚点 renderLine 未找到' };
  out = out.slice(0, startIdx) + DOM_RENDER_LINE + out.slice(endIdx + fnEnd.length);

  return { src: out, hit: true };
}

/* -- F-3. viewModelImpl.js：隐藏区间变了就重算折行 -------------------- */

const VIEW_MODEL_IMPL_METHOD = `    /* moge-patch:hide-wrap */
    /**
     * 隐藏区间变了（光标进出语法块）→ 重算这几行的折行。
     *
     * 不重算的话，「露出来的源码」会比折行算出来的宽度还宽 —— monaco 的行是
     * white-space: nowrap，那一行会直接撑破右边界。
     */
    _mogeRewrapHiddenLines() {
        let results;
        try {
            results = this._lines.onHiddenRangesChanged();
        }
        catch (e) {
            return;
        }
        if (!results || !results.length) {
            return;
        }
        this._emitViewEvent((eventsCollector) => {
            let lineMappingChanged = false;
            for (const result of results) {
                const changed = result[1];
                const inserted = result[2];
                const deleted = result[3];
                if (result[0]) {
                    lineMappingChanged = true;
                }
                if (changed) {
                    eventsCollector.emitViewEvent(changed);
                }
                if (inserted) {
                    eventsCollector.emitViewEvent(inserted);
                    this.viewLayout.onLinesInserted(inserted.fromLineNumber, inserted.toLineNumber);
                }
                if (deleted) {
                    eventsCollector.emitViewEvent(deleted);
                    this.viewLayout.onLinesDeleted(deleted.fromLineNumber, deleted.toLineNumber);
                }
            }
            if (lineMappingChanged) {
                eventsCollector.emitViewEvent(new viewEvents.ViewLineMappingChangedEvent());
                eventsCollector.emitViewEvent(new viewEvents.ViewDecorationsChangedEvent(null));
                this._cursor.onLineMappingChanged(eventsCollector);
                this._decorations.onLineMappingChanged();
            }
        });
        this.viewLayout.onHeightMaybeChanged();
        this._updateConfigurationViewLineCountNow();
    }

`;

function patchViewModelImpl(src) {
  if (src.includes('_mogeRewrapHiddenLines')) return { src, hit: true, note: '已存在' };
  let out = src;

  /*
   * 锚点只取「两种包写法都一样」的那几行：
   *   monaco-editor-core: new viewEvents.ViewDecorationsChangedEvent(e)
   *   monaco-editor:      new ViewDecorationsChangedEvent(e)
   * 所以不锚在那一行上，改锚在紧接着的 emitOutgoingEvent 那一行。
   */
  const anchor = `            this._eventDispatcher.emitOutgoingEvent(new ModelDecorationsChangedEvent(e));
        }));`;
  if (!out.includes(anchor)) return { src: out, hit: false, note: '锚点 onDidChangeDecorations 未找到' };
  out = out.replace(
    anchor,
    `            this._eventDispatcher.emitOutgoingEvent(new ModelDecorationsChangedEvent(e));
            /* moge-patch:hide-wrap —— 隐藏区间变了，这几行的折行要重算 */
            if (this._lines && this._lines.onHiddenRangesChanged) {
                this._mogeRewrapHiddenLines();
            }
        }));`
  );

  // 方法插到 _registerModelEvents 之前
  const methodAnchor = `    _registerModelEvents() {`;
  if (!out.includes(methodAnchor)) return { src: out, hit: false, note: '锚点 _registerModelEvents 未找到' };
  out = out.replace(methodAnchor, VIEW_MODEL_IMPL_METHOD + methodAnchor);

  return { src: out, hit: true };
}

const PATCHERS = {
  [FILES.editorOptions]: patchEditorOptions,
  [FILES.viewLineOptions]: patchViewLineOptions,
  [FILES.viewLine]: patchViewLine,
  [FILES.viewLines]: patchViewLines,
  [FILES.selections]: patchSelections,
  [FILES.viewModelLines]: patchViewModelLines,
  [FILES.domLineBreaksComputer]: patchDomLineBreaksComputer,
  [FILES.viewModelImpl]: patchViewModelImpl,
};

/** 对一个文件内容应用对应补丁 */
function applyPatches(filePath, contents) {
  const key = Object.keys(PATCHERS).find((k) => filePath.endsWith(k.replace(/\\/g, '/')));
  if (!key) return { contents, hit: false, note: '无需补丁' };
  return PATCHERS[key](contents);
}

/** esbuild 插件：在打包时把补丁注入对应模块 */
function monacoPatchPlugin() {
  // 折行感知隐藏字符的那几个补丁（见 F 段）可以单独关掉，
  // 方便做「修之前 / 修之后」的对照测量：
  //   $env:MOGE_DISABLE_HIDE_WRAP=1; node scripts/monaco-build.js
  const hideWrapFiles = [FILES.viewModelLines, FILES.domLineBreaksComputer, FILES.viewModelImpl];
  const disableHideWrap = !!process.env.MOGE_DISABLE_HIDE_WRAP;
  return {
    name: 'moge-monaco-patch',
    setup(build) {
      // 注意：Windows 上 esbuild 传入的是反斜杠路径，这里统一用 / 匹配
      build.onLoad({ filter: /monaco-editor-core[\\/]esm[\\/]vs[\\/].*\.js$/ }, async (args) => {
        const contents = await fs.promises.readFile(args.path, 'utf8');
        const rel = args.path.replace(/\\/g, '/');
        const res =
          disableHideWrap && hideWrapFiles.some((f) => rel.endsWith(f))
            ? { src: contents, hit: true, note: 'MOGE_DISABLE_HIDE_WRAP' }
            : applyPatches(rel, contents);
        if (!res.hit && res.note !== '无需补丁') {
          console.warn(`[monaco-patch] ⚠ 补丁未命中：${rel} (${res.note || ''})`);
        }
        return { contents: res.src, loader: 'js' };
      });
    },
  };
}

/* ------------------------------------------------------------------ */
if (require.main === module) {
const esmDir = path.join(__dirname, '..', 'node_modules', 'monaco-editor-core', 'esm', 'vs');
  let allOk = true;
  for (const [rel, patcher] of Object.entries(PATCHERS)) {
    const file = path.join(esmDir, rel);
    if (!fs.existsSync(file)) {
      console.error(`✗ 找不到源文件：${rel}`);
      allOk = false;
      continue;
    }
    const src = fs.readFileSync(file, 'utf8');
    const res = patcher(src);
    console.log(`${res.hit ? '✓' : '✗'} ${rel}  ${res.note || ''}`);
    if (!res.hit) allOk = false;
  }
  process.exit(allOk ? 0 : 1);
}

module.exports = { monacoPatchPlugin, applyPatches, PATCHERS, OPTION_ID };
