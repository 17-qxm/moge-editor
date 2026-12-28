/*
 * math-view.js —— 数学公式的渲染（KaTeX）
 *
 * ⚠️ 这个文件用 **`<script type="module">`** 引入 —— 因为它要
 * `import('./katex-loader.js')`（按需加载 KaTeX）。
 * 模块脚本是延迟执行的（DOMContentLoaded 之后），
 * 所以 moge-editor.js 里访问 `globalThis.MathView` 时它可能还没就位 ——
 * 接线处要能容忍「还没有」。
 *
 * 架构上的关键约束（决定了为什么这么写）：
 *
 *   Monaco 的 `before` / `after` content decoration **只能注入单行纯文本**
 *   （`InjectedTextOptions.content: string`，d.ts 里明确写了 "Must be a single line"），
 *   **不能是 HTMLElement**，而且注入的内容**不撑高行高**。
 *
 *   → KaTeX 的 HTML 只能走 **viewZone**（`IViewZone` 持有真实 domNode，
 *     `heightInPx` 自己给），这是唯一能承载任意 HTML + 自定高度的官方机制。
 *
 * 交互（照用户的要求）：
 *   · 渲染态：只显示渲染结果，源码看不见；
 *   · 编辑态（光标进入公式）：
 *       - 行内公式 → **就地**换成 LaTeX 源码（Typora / Zettlr / Obsidian 的做法）。
 *         行内公式只有一行，要「下方多一行」就得用 contenteditable
 *         （IME / 撤销栈 / 选区 / 复制粘贴全要重写），明确不做。
 *       - 块级公式 → **上方保留渲染结果，下方露出源码**（源码是模型里的真实行）。
 *   · 离开公式范围 → 立刻恢复渲染态。
 */
'use strict';

(function (global) {
  if (typeof module === 'object' && module.exports) {
    module.exports = { applyMath: applyMath, clearMath: clearMath };
  } else if (global) {
    global.MathView = { applyMath: applyMath, clearMath: clearMath };
  }

  /* 每个 model 一份状态：viewZone id / 缓存的 tex→html */
  var state = new WeakMap();
  /* viewZone 的 id 序号（全局自增，保证不同 model 的 id 不撞） */
  var zoneSeq = 1;

  /** 找出扫描结果里的公式 */
  function collectMath(scan) {
    var out = { inline: [], block: [] };
    if (!scan || typeof scan !== 'object') return out;
    var inlines = Array.isArray(scan.inlines) ? scan.inlines : [];
    for (var i = 0; i < inlines.length; i++) {
      if (inlines[i] && inlines[i].type === 'math') out.inline.push(inlines[i]);
    }
    var blocks = Array.isArray(scan.blocks) ? scan.blocks : [];
    for (var j = 0; j < blocks.length; j++) {
      if (blocks[j] && blocks[j].type === 'mathBlock') out.block.push(blocks[j]);
    }
    return out;
  }

  /**
   * 渲染公式。
   *
   * @param {object} editor  Monaco editor
   * @param {object} model   Monaco model
   * @param {object} scan    扫描结果（scan() 的输出）
   * @param {object} options { caretOffset, fontSize, lineHeight }
   * @returns {Promise} 渲染完成（KaTeX 加载 + 挂载）后 resolve
   */
  function applyMath(editor, model, scan, options) {
    options = options || {};
    if (!editor || !model) return Promise.resolve();

    var st = state.get(model);
    if (!st) {
      st = { zoneIds: [], cache: new Map(), pending: null };
      state.set(model, st);
    }

    var all = collectMath(scan);
    /* 一个公式都没有 → 把之前的 viewZone 清掉就收工 */
    if (!all.inline.length && !all.block.length) {
      clearZones(editor, model);
      return Promise.resolve();
    }

    var caret = typeof options.caretOffset === 'number' ? options.caretOffset : -1;
    var fontSize = options.fontSize || 16;

    /* 1. 算出每个公式该「渲染」还是「露源码」 */
    var items = [];
    var k;
    for (k = 0; k < all.block.length; k++) {
      var blk = all.block[k];
      var inBlock = caret >= blk.start && caret <= blk.end;
      /*
       * viewZone 的位置随编辑态切换：
       *
       *   · 渲染态 → 放在块的**后面**。
       *     源码被藏了但**行高还在**（monaco 0.58 不支持把行高压成 0），
       *     所以块的位置会空出几行 —— 把渲染结果放在后面，空白就成了
       *     「公式上方的间距」，比「公式下面空几行」好看。
       *
       *   · 编辑态 → 放在块的**前面**。
       *     这样就是「上面渲染出来的，下面源码」（用户要的），
       *     源码在模型里、可直接编辑。
       */
      items.push({
        kind: 'block',
        tex: blk.tex || '',
        anchorLine: inBlock
          ? Math.max(1, lineOf(model, blk.start) - 1)
          : lineOf(model, Math.max(blk.start, blk.end - 1)),
        height: Math.round(fontSize * 2.4),
        /* 块级：编辑态**也保留**渲染结果（用户要在下面改源码、同时看着效果） */
        show: true,
        editing: inBlock,
        domNode: null,
      });
    }
    for (k = 0; k < all.inline.length; k++) {
      var il = all.inline[k];
      var inInline = caret >= il.markerStart && caret <= il.markerEnd;
      items.push({
        kind: 'inline',
        tex: il.tex || '',
        anchorLine: lineOf(model, il.markerStart),
        height: Math.round(fontSize * 1.6),
        /*
         * 行内：编辑态**就地**换成源码（Typora 式）——
         * 行内公式只有一行，要「下方多一行」就得用 contenteditable
         * （IME / 撤销栈 / 选区 / 复制粘贴全要重写），明确不做。
         * 所以编辑态不渲染，渲染态渲染。
         */
        show: !inInline,
        editing: inInline,
        domNode: null,
      });
    }

    /* 2. 渲染 HTML（KaTeX 按需加载） */
    return loadKatex()
      .then(function (katex) {
        var zones = [];
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          if (!it.show) continue;
          var html = renderTex(katex, it.tex, it.kind === 'block', st.cache);
          if (html === null) continue; /* 渲染失败 → 降级（源码还在） */
          var node = document.createElement('div');
          node.className = 'moge-md-math' + (it.kind === 'block' ? ' moge-md-math-block' : ' moge-md-math-inline');
          node.innerHTML = html;
          it.domNode = node;
          zones.push({
            afterLineNumber: it.anchorLine,
            heightInPx: it.height,
            domNode: node,
          });
        }
        /* 3. 换掉上一批 viewZone
         *
         * ⚠️ Monaco 0.58 的 `editor.changeViewZones` **只接受回调**：
         *   changeViewZones((accessor) => { accessor.addZone(...); accessor.removeZone(id); })
         * 传数组会被 `safeInvoke1Arg` **静默吞掉**（什么都不发生，也不报错）——
         * 这个坑很容易让人以为「viewZone 挂了」。
         */
        try {
          editor.changeViewZones(function (accessor) {
            /* 删掉上一批 */
            for (var i = 0; i < st.zoneIds.length; i++) {
              accessor.removeZone(st.zoneIds[i]);
            }
            /* 加新的一批 */
            var newIds = [];
            for (var j = 0; j < zones.length; j++) {
              var z = zones[j];
              var id = accessor.addZone({
                afterLineNumber: z.afterLineNumber,
                heightInPx: z.heightInPx,
                domNode: z.domNode,
              });
              newIds.push(id);
            }
            st.zoneIds = newIds;
          });
        } catch (e) {
          /* 编辑器已销毁 */
        }
        return items;
      })
      .catch(function (e) {
        /* KaTeX 加载失败 → 不渲染，源码保持可见（不白屏） */
        if (global.console && console.warn) {
          console.warn('[moge] 公式渲染失败：', e && e.message ? e.message : e);
        }
        clearZones(editor, model);
        return null;
      });
  }

  /** 渲染一段 TeX（带缓存） */
  function renderTex(katex, tex, display, cache) {
    var key = (display ? 'D:' : 'I:') + tex;
    if (cache.has(key)) return cache.get(key);
    var html = null;
    try {
      html = katex.renderToString(tex, {
        displayMode: !!display,
        /* 出错时不要抛 —— 返回带错误标记的 HTML，降级显示 */
        throwOnError: false,
        /* 数学公式里的换行是 \\\\ 换的，不是 Markdown 的软换行 */
        output: 'htmlAndMathml',
      });
    } catch (e) {
      html = null;
    }
    cache.set(key, html);
    return html;
  }

  /** 某个偏移所在的行号（1 基） */
  function lineOf(model, offset) {
    try {
      return model.getPositionAt(offset).lineNumber;
    } catch (e) {
      return 1;
    }
  }

  /** 清掉这个 model 的所有 viewZone */
  function clearZones(editor, model) {
    var st = state.get(model);
    if (!st || !editor) return;
    try {
      editor.changeViewZones(function (accessor) {
        for (var i = 0; i < st.zoneIds.length; i++) {
          accessor.removeZone(st.zoneIds[i]);
        }
      });
      st.zoneIds = [];
    } catch (e) {
      /* 编辑器已销毁 */
    }
  }

  /** 清掉这个 model 的状态（换文件 / 卸载时） */
  function clearMath(editor, model) {
    clearZones(editor, model);
    state.delete(model);
  }

  /* 加载 KaTeX（走 media/katex-loader.js 的按需加载器） */
  var katexPromise = null;
  function loadKatex() {
    if (katexPromise) return katexPromise;
    katexPromise = import('./katex-loader.js')
      .then(function (mod) {
        return mod.loadKatex();
      })
      .catch(function (err) {
        /* 失败不缓存 —— 下次还能重试 */
        katexPromise = null;
        throw err;
      });
    return katexPromise;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
