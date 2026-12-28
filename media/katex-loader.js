/*
 * KaTeX 按需加载器。
 *
 * 编辑器启动时不加载 KaTeX：只有文档里真的出现公式，调用方才会调 loadKatex()，
 * 那时才把 media/vendor/katex/ 的 JS、CSS、字体拉进来。行为和 Monaco 一样：
 * 资源都在扩展目录里（media/vendor/katex/），走 webview 的 vscode-resource 协议。
 *
 * 用法（示例，调用方自己决定什么时候调）：
 *
 *   import { loadKatex } from './katex-loader.js';
 *
 *   async function renderMath(tex) {
 *     const katex = await loadKatex();          // 第一次加载；之后直接命中缓存
 *     return katex.renderToString(tex, { displayMode: false });
 *   }
 *
 * 细节：
 *   · CSS 和 JS 各只加载一次（模块级缓存，成功的 Promise 才缓存；失败不缓存，
 *     下次调用可以重试）。
 *   · CSS 的 <link> 注册了 onload/onerror，所以能准确知道样式表何时可用；
 *     JS 的 import() 只在脚本执行完后 resolve。
 *   · 加载失败会抛出带具体路径和原因的 Error，不会静默返回空。
 *   · 如果页面的 HTML 里已经静态放了 KaTeX 的 <link rel="stylesheet"> 或
 *     <script>，这里会识别并复用，不会重复插入。
 *   · 扩展宿主也可以把「当前 webview 下 KaTeX 的绝对 src 地址」通过
 *     postMessage 发过来（例如 { type: 'katexAssets', katexSrc, katexCssHref }），
 *     加载器用 setKatexAssets() 记下来，优先使用；不提供时自动从本模块的
 *     import.meta.url 推出来。
 *   · 首次调用时如果已经知道地址，也可以直接传进来（见 loadKatex 参数）。
 */

/** @typedef {typeof import('./vendor/katex/katex.min.js').default} KatexModule */

/** @type {Record<string, string>} */
const EMPTY_ASSETS = Object.freeze({});
/** @type {Record<string, string>} */
let assets = EMPTY_ASSETS;

const CSS_ID = 'moge-katex-css';
/** CSS 文件名（相对 vendor/katex/） */
const CSS_FILE = 'katex.min.css';
/** JS 文件名（相对 vendor/katex/） */
const JS_FILE = 'katex.min.js';

/** @type {Promise<any> | null} */
let katexPromise = null;
/** @type {Promise<void> | null} */
let cssPromise = null;

function normalizeHref(href) {
  if (!href) return '';
  try {
    /* 相对地址按当前页面解析，固定成绝对地址，方便和 <link> 上已有的地址比较 */
    if (typeof location !== 'undefined' && location.href) {
      return new URL(href, location.href).href;
    }
  } catch (_) {
    /* 解析不了就原样返回 */
  }
  return String(href);
}

/** 页面的 editorHtml() 会注入 window.__MOGE_KATEX_BASE__（media/vendor/katex/ 的绝对地址） */
function hostKatexBase() {
  const g = /** @type {any} */ (globalThis);
  return g && typeof g.__MOGE_KATEX_BASE__ === 'string' ? g.__MOGE_KATEX_BASE__ : '';
}

/**
 * 告诉加载器 KaTeX 资源在哪（可选；不调也能用）。
 *
 * @param {{ katexCssHref?: string, katexSrc?: string, katexBase?: string }} next
 *   · katexCssHref: katex.min.css 的绝对地址（webview 下是 vscode-resource 协议）
 *   · katexSrc:     katex.min.js 的绝对地址
 *   · katexBase:    media/vendor/katex/ 目录的绝对地址（上面两个的缩写形式）
 */
export function setKatexAssets(next) {
  if (!next || typeof next !== 'object') return;
  /** @type {Record<string, string>} */
  const merged = { ...assets };
  if (typeof next.katexCssHref === 'string' && next.katexCssHref) {
    merged.katexCssHref = next.katexCssHref;
  }
  if (typeof next.katexSrc === 'string' && next.katexSrc) {
    merged.katexSrc = next.katexSrc;
  }
  if (typeof next.katexBase === 'string' && next.katexBase) {
    merged.katexBase = next.katexBase;
  }
  assets = merged;
}

/** CSS 地址：宿主给的优先，否则从本模块地址推出来（./vendor/katex/katex.min.css） */
function cssHrefFromModule() {
  if (assets.katexCssHref) return String(assets.katexCssHref);
  if (assets.katexBase) return String(assets.katexBase).replace(/\/+$/, '') + '/' + CSS_FILE;
  const host = hostKatexBase();
  if (host) return host.replace(/\/+$/, '') + '/' + CSS_FILE;
  try {
    return new URL('./vendor/katex/' + CSS_FILE, import.meta.url).href;
  } catch (_) {
    return '';
  }
}

/** JS 地址：宿主给的优先，否则从本模块地址推出来（./vendor/katex/katex.min.js） */
function jsHrefFromModule() {
  if (assets.katexSrc) return String(assets.katexSrc);
  if (assets.katexBase) return String(assets.katexBase).replace(/\/+$/, '') + '/' + JS_FILE;
  const host = hostKatexBase();
  if (host) return host.replace(/\/+$/, '') + '/' + JS_FILE;
  try {
    return new URL('./vendor/katex/' + JS_FILE, import.meta.url).href;
  } catch (_) {
    return '';
  }
}

/** 当前应该用的 CSS 地址 */
export function katexCssHref() {
  return cssHrefFromModule();
}

/** 当前应该用的 JS 地址 */
export function katexJsHref() {
  return jsHrefFromModule();
}

/** 页面里是不是已经有同一份 KaTeX 样式表了 */
function existingKatexLink() {
  const target = normalizeHref(katexCssHref());
  if (!target) return null;
  /** @type {NodeListOf<HTMLLinkElement>} */
  const links = document.querySelectorAll('link[rel="stylesheet"]');
  for (let i = 0; i < links.length; i++) {
    if (links[i].href === target) return links[i];
  }
  return null;
}

/**
 * 按需加载 KaTeX 的样式表（幂等）。resolve = 样式表已经加载完成。
 * @returns {Promise<void>}
 */
export function loadKatexCss() {
  if (cssPromise) return cssPromise;
  cssPromise = new Promise((resolve, reject) => {
    try {
      if (typeof document === 'undefined' || !document.head) {
        throw new Error('katex-loader: 当前环境没有 document.head，无法加载 KaTeX 样式表');
      }
      const existing = existingKatexLink();
      if (existing) {
        /* 已经在页面里了 —— 等它可用就行 */
        if (existing.dataset && existing.dataset.mogeState === 'ready') {
          resolve();
          return;
        }
        const done = () => {
          existing.dataset.mogeState = 'ready';
          resolve();
        };
        if (existing.dataset && existing.dataset.mogeState === 'error') {
          reject(new Error('katex-loader: KaTeX 样式表加载失败：' + existing.href));
          return;
        }
        /* link 已存在但没挂过回调：再挂一次，用 once 防止重复触发 */
        existing.addEventListener('load', done, { once: true });
        existing.addEventListener(
          'error',
          () => reject(new Error('katex-loader: KaTeX 样式表加载失败：' + existing.href)),
          { once: true }
        );
        return;
      }
      const href = katexCssHref();
      if (!href) {
        throw new Error('katex-loader: 无法解析 KaTeX 样式表地址（import.meta.url 不可用？）');
      }
      const link = document.createElement('link');
      link.id = CSS_ID;
      link.rel = 'stylesheet';
      link.href = href;
      link.dataset.mogeState = 'loading';
      link.addEventListener(
        'load',
        () => {
          link.dataset.mogeState = 'ready';
          resolve();
        },
        { once: true }
      );
      link.addEventListener(
        'error',
        () => {
          link.dataset.mogeState = 'error';
          reject(new Error('katex-loader: KaTeX 样式表加载失败：' + href));
        },
        { once: true }
      );
      document.head.appendChild(link);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  return cssPromise;
}

/**
 * 按需加载 KaTeX 运行时 + 样式表。第一次调用才真正下载，后续调用复用同一个 Promise。
 *
 * 解析出来的对象就是 KaTeX 模块本身（renderToString / render / version / ParseError），
 * 以及一个 `.katexHrefs` 字段（本次实际用的 CSS / JS 地址，便于排查）。
 *
 * @param {{ katexCssHref?: string, katexSrc?: string, katexBase?: string }} [next]
 *   可选：第一次调用时顺带指定资源地址（之后改地址请用 setKatexAssets）
 * @returns {Promise<KatexModule & { katexHrefs: { css: string, js: string } }>}
 */
export function loadKatex(next) {
  if (next) setKatexAssets(next);
  if (katexPromise) return katexPromise;

  katexPromise = (async () => {
    /* CSS 和 JS 并行拉取；JS 的 import() 在脚本执行完之后才 resolve */
    const cssTask = loadKatexCss();
    let mod;
    try {
      mod = await import('./vendor/katex/katex.min.js');
    } catch (err) {
      /* JS 失败：把缓存的 Promise 清掉，下次调用可以重试（但不会吞掉这次错误） */
      katexPromise = null;
      const msg = err && err.message ? err.message : String(err);
      throw new Error(
        'katex-loader: 加载 KaTeX 脚本失败（' + JS_FILE + '）：' + msg +
          '（地址：' + katexJsHref() + '）',
        { cause: err }
      );
    }
    try {
      await cssTask;
    } catch (err) {
      katexPromise = null;
      throw err;
    }
    /* 注意模块形状：
       dist/katex.min.js 是 UMD 产物，但用 <script type="module"> 经 import() 加载时，
       因为文件里没有 import/export，Chromium 不把它当 ESM 模块 —— 命名空间是空的，
       脚本的返回值被丢弃；UMD 走到最后一家分支，实际把 KaTeX 挂在 `self.katex` 上。
       所以动态 import 只当「下载并执行」用，真正的对象从全局取。
       另外兼容 Node / 打包器里的 CJS 或 ESM 形状。 */
    const katex = pickKatex(mod);
    if (!katex) {
      katexPromise = null;
      throw new Error(
        'katex-loader: katex.min.js 已加载，但没有导出 renderToString（模块键：' +
          Object.keys(mod || {}).join(', ') + '）'
      );
    }
    return Object.assign({}, katex, {
      katexHrefs: { css: katexCssHref(), js: katexJsHref() },
    });
  })();

  return katexPromise;
}

/**
 * 从模块命名空间或全局里找出真正的 KaTeX 对象。
 * 顺序：模块本身 → 模块的 default / katex → 全局 self.katex / window.katex。
 * @param {any} mod
 * @returns {KatexModule | null}
 */function pickKatex(mod) {
  const g = /** @type {any} */ (typeof self !== 'undefined' ? self : globalThis);
  const candidates = [
    mod,
    mod && mod.default,
    mod && mod.katex,
    mod && mod.default && mod.default.default,
    g && g.katex,
    typeof globalThis !== 'undefined' ? globalThis.katex : null,
  ];
  for (const c of candidates) {
    if (c && typeof c.renderToString === 'function') return c;
  }
  return null;
}

/**
 * 重置加载缓存（只用于自检 / 热重载；正常流程不要调）。
 */
export function resetKatexLoader() {
  katexPromise = null;
  cssPromise = null;
  assets = EMPTY_ASSETS;
  if (typeof document !== 'undefined' && document.head) {
    const link = document.getElementById(CSS_ID);
    if (link) link.remove();
  }
}
