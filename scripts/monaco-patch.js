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
                // 文本节点
                n += Array.from(child.nodeValue || '').length;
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
                n += mogeVisibleCharCount(child);
            }
        }
    };
    walk(el);
    return n;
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
            // 不是满行（段落末行）=> 保持左对齐
            let continues = false;
            try {
                continues = viewportData.getViewLineContinuesWithWrappedLine(lineNumber);
            } catch (e) {
                continues = false;
            }
            if (!continues) {
                // 段落末行：保持左对齐（第二遍统一清字距）
                items.push({ line: line, domNode: domNode, inner: inner, skip: true, count: 0 });
                continue;
            }
            const count = mogeVisibleCharCount(inner);
            if (!count) {
                // 整行都被藏起来了（空行 / 纯标记行）=> 清字距
                items.push({ line: line, domNode: domNode, inner: inner, skip: true, count: 0 });
                continue;
            }
            // 行尾标点 token（由 viewLine.js 的 inline decoration 单独分出来）
            const punctEl = inner.querySelector ? inner.querySelector('.moge-justify-punctuation') : null;
            items.push({ line, domNode, inner, punctEl: punctEl, count: count });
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
            // 已经是满行（没有剩余空间）就不动
            // 注意：行尾有可悬挂的标点时例外 —— 那一行的墨迹仍然短了一截
            if (Math.abs(deficit) < 0.5 && !item.trail) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                continue;
            }
            // 保护阈值：只拦「病态」的行。
            //   · deficit 很大（差掉半个正文区）=> 这一行多半不是折行挤下来的满行
            //     （例如后面跟着一个超长不可断的英文单词），硬拉会稀拉；
            //   · deficit 为负（这一行比正文区还宽，通常是中文禁则让 monaco
            //     多塞了一个字进来）=> 用负字距压回去，保证右边界仍然齐平。
            if (deficit > targetWidth * 0.5 || deficit < -charWidth * 2) {
                item.domNode.style.letterSpacing = '';
                item.line.resetCachedWidth();
                continue;
            }
            let spacing;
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
                } else {
                    spacing = deficit / item.count;
                }
            } else {
                // letter-spacing 会在最后一个字符之后也加一份，因此除以字符总数
                spacing = deficit / item.count;
            }
            item.domNode.style.letterSpacing = spacing + 'px';
            // 让 monaco 丢弃该行缓存的像素偏移，下次按新布局重新测量
            item.line.resetCachedWidth();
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

const PATCHERS = {
  [FILES.editorOptions]: patchEditorOptions,
  [FILES.viewLineOptions]: patchViewLineOptions,
  [FILES.viewLine]: patchViewLine,
  [FILES.viewLines]: patchViewLines,
  [FILES.selections]: patchSelections,
};

/** 对一个文件内容应用对应补丁 */
function applyPatches(filePath, contents) {
  const key = Object.keys(PATCHERS).find((k) => filePath.endsWith(k.replace(/\\/g, '/')));
  if (!key) return { contents, hit: false, note: '无需补丁' };
  return PATCHERS[key](contents);
}

/** esbuild 插件：在打包时把补丁注入对应模块 */
function monacoPatchPlugin() {
  return {
    name: 'moge-monaco-patch',
    setup(build) {
      // 注意：Windows 上 esbuild 传入的是反斜杠路径，这里统一用 / 匹配
      build.onLoad({ filter: /monaco-editor-core[\\/]esm[\\/]vs[\\/].*\.js$/ }, async (args) => {
        const contents = await fs.promises.readFile(args.path, 'utf8');
        const rel = args.path.replace(/\\/g, '/');
        const res = applyPatches(rel, contents);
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
