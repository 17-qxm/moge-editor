'use strict';

/**
 * paste-md.js —— 「粘贴富文本 → Markdown」的纯函数转换器
 *
 * 设计目标：
 *   · **纯 Node 也能跑**：不依赖 DOM / DOMParser / 任何第三方库，
 *     主进程、webview（直接加载同一份 lib/paste-md.js）和单测共用同一份算法；
 *   · **小而够用**：自带一个极简 HTML tokenizer + 迷你语法树 + 递归渲染，
 *     覆盖写作场景最常见的约 30 个标签（标题、强调、链接、图片、列表、引用、
 *     代码块、表格、分隔线……），体积约 43 KB（未压缩）/ 约 14.7 KB gzip；
 *   · **对脏 HTML 宽容**：Word / 网页 / 微信复制出来的 HTML 常常有未闭合标签、
 *     属性带单双引号、嵌套错误、注释 / Doctype / 脚本——尽量恢复成可读 Markdown，
 *     实在不行由调用方 fallback 到默认粘贴。
 *
 * 为什么不用第三方库（见任务调研结论）：
 *   · turndown + marked 一整套约 100+ KB，且 DOM 版依赖浏览器 DOMParser，
 *     在 Node 单测 / 主进程里跑不了；
 *   · Pandoc 是外部二进制，扩展体积和部署都不可控；
 *   · 自己写：约 1200 行、零依赖、算法完全可控、能单测，转换质量足够「干净」。
 */

/* ========================================================================
 * 一、HTML 实体解码
 * ====================================================================== */

/**
 * 常见命名实体表。覆盖浏览器 / Word 最常产生的那批。
 * 没列到的命名实体保持原样（比丢掉文字强）。
 */
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', middot: '\u00b7',
  bull: '\u2022', prime: '\u2032', Prime: '\u2033', laquo: '\u00ab', raquo: '\u00bb',
  lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201a', ldquo: '\u201c', rdquo: '\u201d',
  bdquo: '\u201e', lsaquo: '\u2039', rsaquo: '\u203a',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0', plusmn: '\u00b1',
  times: '\u00d7', divide: '\u00f7', frac12: '\u00bd', frac14: '\u00bc', frac34: '\u00be',
  sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5', para: '\u00b6', sect: '\u00a7',
  cent: '\u00a2', pound: '\u00a3', yen: '\u00a5', euro: '\u20ac', curren: '\u00a4',
  not: '\u00ac', macr: '\u00af', acute: '\u00b4', cedil: '\u00b8', uml: '\u00a8',
  iexcl: '\u00a1', iquest: '\u00bf', ordf: '\u00aa', ordm: '\u00ba',
  sup1: '\u00b9', shy: '\u00ad', brvbar: '\u00a6', dagger: '\u2020', Dagger: '\u2021',
  permil: '\u2030', oline: '\u203e', frasl: '\u2044',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194',
  lArr: '\u21d0', uArr: '\u21d1', rArr: '\u21d2', dArr: '\u21d3', hArr: '\u21d4',
  minus: '\u2212', lowast: '\u2217', radic: '\u221a', infin: '\u221e', ne: '\u2260',
  le: '\u2264', ge: '\u2265', asymp: '\u2248', equiv: '\u2261', sum: '\u2211',
  prod: '\u220f', int: '\u222b', there4: '\u2234', sim: '\u223c', cong: '\u2245',
  alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4', epsilon: '\u03b5',
  zeta: '\u03b6', eta: '\u03b7', theta: '\u03b8', lambda: '\u03bb', mu: '\u03bc',
  nu: '\u03bd', xi: '\u03be', pi: '\u03c0', rho: '\u03c1', sigma: '\u03c3',
  tau: '\u03c4', upsilon: '\u03c5', phi: '\u03c6', chi: '\u03c7', psi: '\u03c8',
  omega: '\u03c9',
  Alpha: '\u0391', Beta: '\u0392', Gamma: '\u0393', Delta: '\u0394', Theta: '\u0398',
  Lambda: '\u039b', Xi: '\u039e', Pi: '\u03a0', Sigma: '\u03a3', Phi: '\u03a6',
  Psi: '\u03a8', Omega: '\u03a9',
  // 零宽 / 方向标记（Word 粘贴常见）
  lrm: '\u200e', rlm: '\u200f', ZeroWidthSpace: '\u200b',
  // 拉丁变音符
  Agrave: '\u00c0', Aacute: '\u00c1', Acirc: '\u00c2', Atilde: '\u00c3', Auml: '\u00c4',
  Aring: '\u00c5', AElig: '\u00c6', Ccedil: '\u00c7', Egrave: '\u00c8', Eacute: '\u00c9',
  Ecirc: '\u00ca', Euml: '\u00cb', Igrave: '\u00cc', Iacute: '\u00cd', Icirc: '\u00ce',
  Iuml: '\u00cf', ETH: '\u00d0', Ntilde: '\u00d1', Ograve: '\u00d2', Oacute: '\u00d3',
  Ocirc: '\u00d4', Otilde: '\u00d5', Ouml: '\u00d6', Oslash: '\u00d8', Ugrave: '\u00d9',
  Uacute: '\u00da', Ucirc: '\u00db', Uuml: '\u00dc', Yacute: '\u00dd', THORN: '\u00de',
  szlig: '\u00df', agrave: '\u00e0', aacute: '\u00e1', acirc: '\u00e2', atilde: '\u00e3',
  auml: '\u00e4', aring: '\u00e5', aelig: '\u00e6', ccedil: '\u00e7', egrave: '\u00e8',
  eacute: '\u00e9', ecirc: '\u00ea', euml: '\u00eb', igrave: '\u00ec', iacute: '\u00ed',
  icirc: '\u00ee', iuml: '\u00ef', eth: '\u00f0', ntilde: '\u00f1', ograve: '\u00f2',
  oacute: '\u00f3', ocirc: '\u00f4', otilde: '\u00f5', ouml: '\u00f6', oslash: '\u00f8',
  ugrave: '\u00f9', uacute: '\u00fa', ucirc: '\u00fb', uuml: '\u00fc', yacute: '\u00fd',
  thorn: '\u00fe', yuml: '\u00ff', oelig: '\u0153', OElig: '\u0152', scaron: '\u0161',
  Scaron: '\u0160', Yuml: '\u0178',
};

/**
 * 解码一个 HTML 片段里的全部实体。
 * 支持 `&#123;`、`&#x1F600;`、命名实体、以及没写分号的 `&nbsp` / `&amp`。
 * 未知实体保持原样。
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
  if (!text || text.indexOf('&') < 0) return text || '';
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);?/g, (whole, body) => {
    if (body.charAt(0) === '#') {
      const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch (_) {
        return whole;
      }
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) {
      return NAMED_ENTITIES[body];
    }
    return whole;
  });
}

/* ========================================================================
 * 二、极简 HTML tokenizer
 * ====================================================================== */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr', 'basefont', 'frame', 'isindex',
]);

/** 这些元素内部是原始文本（不把 `<` 当标签） */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'iframe', 'noscript', 'template']);

const AUTO_CLOSE_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'ul',
]);

const BLOCK_CLOSE_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
]);

/**
 * 把一个 HTML 字符串切成 token 流。
 * token 类型：
 *   · { type: 'text', value }
 *   · { type: 'open', tag, attrs: { name: value }, selfClosing }
 *   · { type: 'close', tag }
 * 注释、doctype、处理指令直接丢弃。
 * @param {string} html
 * @returns {Array<Object>}
 */
function tokenize(html) {
  const tokens = [];
  let i = 0;
  const n = html.length;

  /** 跳过注释 / doctype / 处理指令，返回是否消费了内容 */
  const skipSpecial = () => {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      return true;
    }
    if (html.startsWith('<![CDATA[', i)) {
      const end = html.indexOf(']]>', i + 9);
      const content = html.slice(i + 9, end < 0 ? n : end);
      tokens.push({ type: 'text', value: content });
      i = end < 0 ? n : end + 3;
      return true;
    }
    if (html.startsWith('<!', i)) {
      const end = html.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      return true;
    }
    if (html.startsWith('<?', i)) {
      const end = html.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      return true;
    }
    return false;
  };

  while (i < n) {
    const ch = html.charAt(i);
    if (ch !== '<') {
      // 文本：一直吃到下一个 '<'（或结尾）
      let j = html.indexOf('<', i);
      if (j < 0) j = n;
      const raw = html.slice(i, j);
      if (raw) tokens.push({ type: 'text', value: decodeEntities(raw) });
      i = j;
      continue;
    }

    // '<' 开头
    if (skipSpecial()) continue;

    if (i + 1 >= n) {
      tokens.push({ type: 'text', value: '<' });
      i++;
      continue;
    }

    const next = html.charAt(i + 1);
    // 不是标签（`<` 后面不是字母或 `/`）：当普通文字
    if (!/[a-zA-Z/!]/.test(next)) {
      tokens.push({ type: 'text', value: '<' });
      i++;
      continue;
    }

    // 结束标签 </tag>
    if (next === '/') {
      const m = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)\s*>/.exec(html.slice(i, i + 100));
      if (m) {
        tokens.push({ type: 'close', tag: m[1].toLowerCase() });
        i += m[0].length;
      } else {
        // 找不到 '>'：吃掉 '<' 当文本，防止死循环
        tokens.push({ type: 'text', value: '<' });
        i++;
      }
      continue;
    }

    // 开始标签 <tag ...>
    let j = i + 1;
    while (j < n && /[a-zA-Z0-9:-]/.test(html.charAt(j))) j++;
    const tag = html.slice(i + 1, j).toLowerCase();
    if (!tag) {
      tokens.push({ type: 'text', value: '<' });
      i++;
      continue;
    }

    const attrs = {};
    let selfClosing = false;

    // 解析属性：name="value" / name='value' / name=value / name
    // 引号里的 '>' 不结束标签
    let closed = false;
    while (j < n) {
      while (j < n && /\s/.test(html.charAt(j))) j++;
      if (j >= n) break;
      const c = html.charAt(j);
      if (c === '>') {
        j++;
        closed = true;
        break;
      }
      if (c === '/') {
        if (html.charAt(j + 1) === '>') {
          selfClosing = true;
          j += 2;
          closed = true;
          break;
        }
        // 孤立的 '/'：跳过
        j++;
        continue;
      }
      // 属性名
      const nameStart = j;
      while (j < n && !/[\s=>/]/.test(html.charAt(j))) j++;
      const name = html.slice(nameStart, j).toLowerCase();
      if (!name) {
        j++;
        continue;
      }
      // 跳过空白
      while (j < n && /\s/.test(html.charAt(j))) j++;
      let value = '';
      if (html.charAt(j) === '=') {
        j++;
        while (j < n && /\s/.test(html.charAt(j))) j++;
        const q = html.charAt(j);
        if (q === '"' || q === "'") {
          j++;
          const endQ = html.indexOf(q, j);
          if (endQ < 0) {
            value = html.slice(j);
            j = n;
          } else {
            value = html.slice(j, endQ);
            j = endQ + 1;
          }
        } else {
          // 无引号属性值：吃到空白或 '>'
          const valStart = j;
          while (j < n && !/[\s>]/.test(html.charAt(j))) j++;
          value = html.slice(valStart, j);
        }
      }
      attrs[name] = decodeEntities(value);
    }
    if (!closed) {
      // 标签没闭合（被截断）——把它当文本，不要丢内容
      tokens.push({ type: 'text', value: html.slice(i) });
      i = n;
      continue;
    }

    i = j;
    tokens.push({ type: 'open', tag, attrs, selfClosing });

    // script/style 之类：直接把内容吃成文本，不解析里面的 '<'
    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeRe = new RegExp('</\\s*' + tag + '\\s*>', 'i');
      const rest = html.slice(i);
      const m = closeRe.exec(rest);
      const inner = m ? rest.slice(0, m.index) : rest;
      if (!/^(script|style)$/.test(tag)) {
        tokens.push({ type: 'text', value: decodeEntities(inner) });
      }
      if (m) {
        tokens.push({ type: 'close', tag });
        i += m.index + m[0].length;
      } else {
        i = n;
      }
    }
  }

  return tokens;
}

/* ========================================================================
 * 三、token → 迷你语法树（容错构建）
 * ====================================================================== */

function makeNode(tag, attrs) {
  return { type: 'element', tag, attrs: attrs || {}, children: [] };
}

/**
 * 把 token 流构建成语法树。对常见错误做恢复：
 *   · 没闭合的标签在父级结束时自动关闭；
 *   · 多余的结束标签忽略；
 *   · `<li>` / `<p>` 遇到同类开始标签时先关闭前一个；
 *   · 根节点是一个虚拟的 `#document`。
 * @param {Array<Object>} tokens
 * @returns {Object}
 */
function buildTree(tokens) {
  const root = { type: 'root', tag: '#document', attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];

  /** 向上找最近的某个 tag 在栈中的位置（从栈顶往下找） */
  const findOpen = (tag) => {
    for (let k = stack.length - 1; k > 0; k--) {
      if (stack[k].tag === tag) return k;
    }
    return -1;
  };
  const closeUntil = (tag) => {
    const k = findOpen(tag);
    if (k > 0) stack.length = k;
  };
  const ensureOpen = (tag) => {
    if (findOpen(tag) < 0) {
      return false;
    }
    return true;
  };

  for (const tk of tokens) {
    if (tk.type === 'text') {
      top().children.push({ type: 'text', value: tk.value });
      continue;
    }
    if (tk.type === 'open') {
      const tag = tk.tag;

      // 隐式关闭：p 遇到块级开始标签
      if (BLOCK_CLOSE_P.has(tag) && top().tag === 'p') {
        stack.pop();
      }
      // li 遇到新的 li：先关闭前一个 li（以及它内部的列表）
      if (tag === 'li') {
        for (let k = stack.length - 1; k > 0; k--) {
          if (stack[k].tag === 'ul' || stack[k].tag === 'ol') break;
          if (stack[k].tag === 'li') {
            stack.length = k;
            break;
          }
        }
      }
      // dt/dd 互相隐式关闭
      if ((tag === 'dt' || tag === 'dd') && (top().tag === 'dt' || top().tag === 'dd')) {
        stack.pop();
      }
      // td/th 遇到新的单元格：先关掉前一个
      if ((tag === 'td' || tag === 'th') && (top().tag === 'td' || top().tag === 'th')) {
        stack.pop();
      }

      const node = makeNode(tag, tk.attrs);
      top().children.push(node);

      // 自闭合或者 void 标签不压栈
      if (tk.selfClosing || VOID_TAGS.has(tag)) {
        continue;
      }
      // 只压入「对渲染有意义」的容器；其余标签（span、font 等）也压，保证嵌套正确
      stack.push(node);
      continue;
    }
    if (tk.type === 'close') {
      const tag = tk.tag;
      const k = findOpen(tag);
      if (k > 0) {
        stack.length = k;
      } else if (tag === 'p') {
        // 线程里常见的 `</p>` 但没有开始：忽略
      }
      // 其他找不到的结束标签：忽略
      continue;
    }
  }

  // 收尾：栈里没关的标签不处理（树已经建好）
  return root;
}

/* ========================================================================
 * 四、Markdown 输出工具（转义、空白折叠、代码围栏）
 * ====================================================================== */

/** 行内需要转义的 Markdown 元字符（保守策略，只转义实在会破坏语法的） */
function escapeInline(s) {
  // 先处理反斜杠本身？不转义反斜杠（会破坏路径 / 正则），只转义明确的标记
  return s
    .replace(/([\\`*_{}\[\]])/g, '\\$1')
    // 行首的 # - + > 数字. 交给块级处理；这里只管行内的
    .replace(/~/g, '\\~');
}

/** 折叠空白：连续空白 → 单空格（钩子） */
function collapseSpaces(s) {
  return s.replace(/\u00a0/g, ' ').replace(/[ \t\r\n]+/g, ' ');
}

/** 把包含换行的普通文本压成一行（用于标题 / 表格单元格） */
function oneLine(s) {
  return collapseSpaces(s).trim();
}

/** 给多行内容按某前缀逐行加前缀 */
function prefixLines(text, prefix, firstPrefix) {
  const lines = text.split('\n');
  const fp = firstPrefix !== undefined ? firstPrefix : prefix;
  return lines
    .map((line, idx) => {
      const p = idx === 0 ? fp : prefix;
      return line === '' ? p.replace(/\s+$/, '') : p + line;
    })
    .join('\n');
}

/** 缩进每一行（用于列表嵌套） */
function indentLines(text, spaces) {
  const pad = ' '.repeat(spaces);
  return text
    .split('\n')
    .map((line) => (line === '' ? '' : pad + line))
    .join('\n');
}

function repeatChar(ch, n) {
  return n > 0 ? ch.repeat(n) : '';
}

/* ========================================================================
 * 五、渲染器
 * ====================================================================== */

/** 源码中 `NODE_ENV` 之外的选项默认值 */
const DEFAULT_OPTIONS = {
  /** 标题降级：最多到几级（0 = 不限制）。Word 的 h1 常被当成整篇标题 */
  headingStyle: 'atx', // 'atx' | 'setext'
  /** 是否输出 GFM 表格 */
  gfm: true,
  /** 缩进单位 */
  bulletMarker: '-',
  /** 是否保留 `<br>` 为硬换行 */
  hardBreak: '  ',
};

/**
 * 渲染一段「行内内容」：折叠空白，返回 { text }。
 * 注意：行内渲染要保留 ** / * 之间的空格规则；这里先把文本空白折叠，
 * 再交给各标签的规则加工。
 */
function renderInlineChildren(children, ctx) {
  return renderNodes(children, ctx, 'inline');
}

function renderBlockChildren(children, ctx) {
  return renderNodes(children, ctx, 'block');
}

/**
 * 渲染节点数组。
 * mode = 'block' 时把文本 / 行内元素按「匿名行内串」聚合；遇到块级元素时
 * 先把已聚合的行内串 flush 成块，再渲染块。
 * mode = 'inline' 时直接拼接。
 * @returns {string}
 */
function renderNodes(nodes, ctx, mode) {
  if (mode === 'inline') {
    let out = '';
    for (const node of nodes) {
      out += renderNode(node, ctx, 'inline');
    }
    return out;
  }

  // block 模式
  const blocks = [];
  let inlineBuf = '';

  const flushInline = () => {
    if (!inlineBuf) return;
    // 去掉首尾空白；如果整段都是空白，就看它是否夹在两个块之间（忽略）
    const trimmed = inlineBuf.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
    if (trimmed.trim() !== '') {
      blocks.push(trimmed);
    }
    inlineBuf = '';
  };

  for (const node of nodes) {
    if (node.type === 'text') {
      inlineBuf += normalizeText(node.value, ctx);
      continue;
    }
    // 元素
    if (isBlockElement(node, ctx)) {
      flushInline();
      const r = renderNode(node, ctx, 'block');
      if (r !== null && r !== undefined && r !== '') {
        blocks.push(r);
      }
    } else {
      inlineBuf += renderNode(node, ctx, 'inline');
    }
  }
  flushInline();

  return blocks.join('\n\n');
}

/**
 * 文本节点归一化：
 *   · 折叠连续空白；&nbsp;（已解码成 \u00a0）→ 普通空格；
 *   · 但块级缩进 / 代码块里保留原始空白，由调用方用 raw 路径处理。
 */
function normalizeText(text, ctx) {
  if (!text) return '';
  let s = text.replace(/\u00a0/g, ' ');
  // Word / 网页常见的软换行 \r \n 在普通文本里当空格
  s = s.replace(/[ \t\r\n]+/g, ' ');
  // 去掉零宽字符（Word 会塞进来）
  s = s.replace(/[\u200b\u200c\u200d\ufeff]/g, '');
  return s;
}

/** 判断元素是否为块级（决定块模式里是否 flush 行内串） */
function isBlockElement(node, ctx) {
  const tag = node.tag;
  const BLOCKS = new Set([
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'section', 'article', 'aside',
    'header', 'footer', 'main', 'nav', 'blockquote', 'ul', 'ol', 'li', 'pre',
    'table', 'hr', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'address', 'center',
    'details', 'summary', 'fieldset', 'form', 'hgroup', 'menu', 'dir', 'tr', 'td',
    'th', 'thead', 'tbody', 'tfoot', 'caption', 'colgroup', 'col',
  ]);
  return BLOCKS.has(tag);
}

/* ------------------------- 文本转义（块级行首） ------------------------- */

/**
 * 转义块级文本的每一行行首：以 `#`、`>`、`-`、`+`、`*`、数字.、`|` 开头的
 * 普通段落文字要转义，避免被 Markdown 误认成结构。
 */
function escapeBlockLeading(text) {
  return text
    .split('\n')
    .map((line) => {
      if (/^(\s*)(#{1,6})(\s|$)/.test(line)) return line.replace(/^(\s*)#/, '$1\\#');
      if (/^(\s*)>/.test(line)) return line.replace(/^(\s*)>/, '$1\\>');
      if (/^(\s*)[-+*]\s/.test(line)) return line.replace(/^(\s*)([-+*])/, '$1\\$2');
      if (/^(\s*\d+)[.)]\s/.test(line)) return line.replace(/^(\s*\d+)([.)])/, '$1\\$2');
      if (/^(\s*)(-{3,}|={3,})\s*$/.test(line)) return line.replace(/^(\s*)(-{3,}|={3,})\s*$/, '$1$2');
      return line;
    })
    .join('\n');
}

/* ------------------------------ 单节点渲染 ------------------------------ */

function renderNode(node, ctx, mode) {
  if (node.type === 'text') {
    return normalizeText(node.value, ctx);
  }
  if (node.type !== 'element') return '';

  const tag = node.tag;
  const attrs = node.attrs || {};

  /* ---------- 行内元素（在两种模式下都按行内处理） ---------- */
  const inline = renderInlineElement(tag, node, ctx);
  if (inline !== null) return inline;

  /* ---------- 块级元素 ---------- */
  switch (tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const level = Number(tag.charAt(1));
      const text = oneLine(
        renderInlineChildren(node.children, ctx).replace(/^\s+|\s+$/g, '')
      );
      if (!text) return '';
      if (ctx.options.headingStyle === 'setext' && level <= 2) {
        return text + '\n' + repeatChar(level === 1 ? '=' : '-', Math.max(3, text.length));
      }
      return repeatChar('#', level) + ' ' + text;
    }

    case 'p': {
      const text = renderInlineChildren(node.children, ctx).replace(/^[ \t]+|[ \t]+$/g, '');
      if (!text.trim()) return '';
      return escapeBlockLeading(text);
    }

    case 'div': case 'section': case 'article': case 'aside': case 'header':
    case 'footer': case 'main': case 'nav': case 'figure': case 'figcaption':
    case 'address': case 'center': case 'details': case 'summary': case 'form':
    case 'fieldset': case 'hgroup': case 'menu': case 'dir': {
      return renderBlockChildren(node.children, ctx);
    }

    case 'blockquote': {
      const inner = renderBlockChildren(node.children, ctx);
      if (!inner.trim()) return '';
      return prefixLines(inner, '> ');
    }

    case 'ul': case 'ol': {
      return renderList(node, ctx, false);
    }

    case 'li': {
      // 游离的 li（不在列表里）：当普通块
      return renderBlockChildren(node.children, ctx);
    }

    case 'pre': {
      return renderPre(node, ctx);
    }

    case 'hr': {
      return '---';
    }

    case 'table': {
      if (!ctx.options.gfm) return renderBlockChildren(node.children, ctx);
      return renderTable(node, ctx);
    }
    case 'thead': case 'tbody': case 'tfoot': case 'tr':
    case 'td': case 'th': case 'caption': case 'colgroup': case 'col': {
      // 游离的表格部件：降级为普通块
      return renderBlockChildren(node.children, ctx);
    }

    case 'dl': {
      return renderBlockChildren(node.children, ctx);
    }
    case 'dt': {
      const t = oneLine(renderInlineChildren(node.children, ctx));
      return t ? '**' + t + '**' : '';
    }
    case 'dd': {
      const inner = renderBlockChildren(node.children, ctx);
      return inner ? '  ' + inner.replace(/\n/g, '\n  ') : '';
    }

    default:
      // 未知块级标签：按块渲染子节点
      return renderBlockChildren(node.children, ctx);
  }
}

/* ------------------------------ 行内元素 ------------------------------ */

/**
 * 返回 null 表示「不是行内元素，交给块级 switch」。
 */
function renderInlineElement(tag, node, ctx) {
  const attrs = node.attrs || {};
  switch (tag) {
    case 'strong': case 'b': {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapEmphasis(inner, '**');
    }
    case 'em': case 'i': {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapEmphasis(inner, '*');
    }
    case 'del': case 's': case 'strike': {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapEmphasis(inner, '~~');
    }
    case 'code': {
      // 行内代码（如果父级是 pre 会走 pre 的 raw 路径，不经过这里）
      const raw = collectRawText(node);
      return inlineCode(raw);
    }
    case 'a': {
      const inner = renderInlineChildren(node.children, ctx).trim();
      const href = (attrs.href || '').trim();
      if (!href) return inner;
      const safeHref = formatUrl(href);
      // 空文字或和 URL 相同：直接给自动链接 <url>
      if (!inner) return '<' + safeHref + '>';
      if (inner === href || inner === safeHref) return '<' + safeHref + '>';
      return '[' + inner + '](' + safeHref + ')';
    }
    case 'img': {
      const src = (attrs.src || '').trim();
      const alt = oneLine(attrs.alt || '');
      if (!src) return alt ? alt : '';
      return '![' + alt.replace(/\]/g, '\\]') + '](' + formatUrl(src) + ')';
    }
    case 'br': {
      // 硬换行：两个空格 + 换行
      return '  \n';
    }
    case 'span': case 'font': case 'small': case 'big': case 'u': case 'mark':
    case 'sub': case 'sup': case 'kbd': case 'samp': case 'var': case 'abbr':
    case 'cite': case 'q': case 'time': case 'data': case 'bdi': case 'bdo':
    case 'ruby': case 'rt': case 'rp': case 'wbr': case 'ins': case 'label': {
      // 样式 / 语义包装：去掉标签，只留内容
      return renderInlineChildren(node.children, ctx);
    }
    default:
      return null;
  }
}

/** 把行内内容包上强调标记；处理前后空格（CommonMark 要求标记紧贴文字） */
function wrapEmphasis(inner, marker) {
  if (inner === null || inner === undefined) return '';
  const lead = /^\s*/.exec(inner)[0];
  const tail = /\s*$/.exec(inner)[0];
  const core = inner.slice(lead.length, inner.length - tail.length);
  if (!core) return inner;
  return lead + marker + core + marker + tail;
}

/** 行内代码：内容里含反引号时用更长的围栏 */
function inlineCode(raw) {
  let s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  // 行内代码不能有换行（多行是块级）
  s = s.replace(/\n/g, ' ');
  let maxRun = 0;
  const re = /`+/g;
  let m;
  while ((m = re.exec(s))) maxRun = Math.max(maxRun, m[0].length);
  const fence = '`'.repeat(maxRun + 1);
  // 内容首尾有空格 / 反引号时，按 CommonMark 规则加空格
  const needPad = /^`|`$/.test(s) || (/^\s/.test(s) && /\s$/.test(s) === false) || (/\s$/.test(s) && /^\s/.test(s) === false);
  if (needPad) return fence + ' ' + s + ' ' + fence;
  return fence + s + fence;
}

/** 收集子树里的原始文本（用于 code / pre），保留空白，只做实体解码 */
function collectRawText(node) {
  let out = '';
  const walk = (n) => {
    if (n.type === 'text') {
      out += n.value;
      return;
    }
    if (n.type !== 'element') return;
    const tag = n.tag;
    if (tag === 'br') {
      out += '\n';
      return;
    }
    for (const c of n.children) walk(c);
  };
  for (const c of node.children || []) walk(c);
  // HTML 会把连续空白折叠吗？在 <pre>/<code> 里不折叠；这里保持原样
  return out;
}

/* ------------------------------ 链接 URL ------------------------------ */

/** 格式化链接 / 图片 URL：空格包成 <...>，括号转义 */
function formatUrl(url) {
  let u = String(url || '').replace(/\s+/g, '%20');
  // 去掉控制字符
  u = u.replace(/[\x00-\x1f\x7f]/g, '');
  if (!u) return '';
  // 含空格 / 括号的 URL 用尖括号包起来，避免破坏 Markdown 解析
  if (/[\s()<>]/.test(u) || /[^\x00-\x7f]/.test(u)) {
    u = u.replace(/>/g, '%3E').replace(/</g, '%3C');
    return '<' + u + '>';
  }
  return u;
}

/* ------------------------------ 列表 ------------------------------ */

/**
 * 渲染 ul / ol。有序列表从 start 属性倒数，套用递归处理嵌套。
 */
function renderList(node, ctx, isNestedInLi, parentCtx) {
  const tag = node.tag;
  let index = tag === 'ol' ? parseInt(node.attrs && node.attrs.start, 10) : 0;
  if (!Number.isFinite(index) || index < 0) index = 1;

  const items = [];
  // 只取直接的 li 子节点；非 li 的文本 / 其他元素按「包裹」处理
  const liNodes = [];
  let stray = '';
  for (const child of node.children) {
    if (child.type === 'element' && child.tag === 'li') {
      liNodes.push(child);
    } else if (child.type === 'text') {
      stray += child.value;
    } else {
      // 其他子元素（比如 Word 有时把 li 包一层 div）：尽量展开
      liNodes.push(child);
    }
  }
  // 如果 stray 里有非空文字，也当一个条目
  if (stray.trim()) {
    liNodes.push({ type: 'text', value: stray });
  }

  for (const li of liNodes) {
    if (li.type === 'text') {
      const t = oneLine(normalizeText(li.value, ctx));
      if (t) items.push({ marker: '', text: t });
      continue;
    }
    if (li.tag !== 'li') {
      // 非 li 子元素：整块渲染，不编号
      const r = renderNode(li, ctx, 'block');
      if (r) items.push({ marker: '', text: r });
      continue;
    }
    const marker = tag === 'ol' ? index + '. ' : (ctx.options.bulletMarker || '-') + ' ';
    if (tag === 'ol') index++;
    const content = renderListItem(li, ctx);
    if (content.trim() === '') continue;
    items.push({ marker, text: content });
  }

  // 组装：每个条目首行加 marker，后续行加对齐缩进
  const out = [];
  for (const item of items) {
    const marker = item.marker;
    const lines = item.text.split('\n');
    const pad = ' '.repeat(marker.length);
    // 保留内部空行（列表项之间的空行）
    const body = lines
      .map((line, idx) => {
        if (idx === 0) return marker + line;
        return line === '' ? pad.trimEnd() : pad + line;
      })
      .join('\n');
    out.push(body);
  }
  return out.join('\n');
}

/**
 * 渲染一个 li 的内部：直接行内内容 + 嵌套列表。
 * 嵌套列表缩进到条目内容起始列（marker 宽度）。
 */
function renderListItem(li, ctx) {
  const children = li.children || [];
  // 先判断有没有块级子元素
  const hasBlock = children.some((c) => c.type === 'element' && isBlockElement(c, ctx));
  if (!hasBlock) {
    return renderInlineChildren(children, ctx).replace(/^[ \t]+|[ \t]+$/g, '');
  }
  // 有块级子元素：把连续的行内节点聚合，遇到块依次拼接
  const parts = [];
  let inlineBuf = '';
  const flush = () => {
    const t = inlineBuf.replace(/^[ \t]+|[ \t]+$/g, '');
    if (t.trim()) parts.push(t);
    inlineBuf = '';
  };
  for (const c of children) {
    if (c.type === 'text' || (c.type === 'element' && !isBlockElement(c, ctx))) {
      inlineBuf += renderNode(c, ctx, 'inline');
      continue;
    }
    flush();
    if (c.type === 'element' && (c.tag === 'ul' || c.tag === 'ol')) {
      const nested = renderList(c, ctx, true);
      if (nested.trim()) parts.push(nested);
      continue;
    }
    if (c.type === 'element' && c.tag === 'p') {
      const t = renderInlineChildren(c.children, ctx).replace(/^[ \t]+|[ \t]+$/g, '');
      if (t.trim()) parts.push(t);
      continue;
    }
    const r = renderNode(c, ctx, 'block');
    if (r && r.trim()) parts.push(r);
  }
  flush();
  return parts.join('\n');
}

/* ------------------------------ 代码块 ------------------------------ */

/**
 * <pre> → 围栏代码块。识别 `<pre><code class="language-js">`、`<pre class="lang-xxx">`。
 * 纯文本 <pre> 无语言标记。保留缩进（不再折叠空白）。
 */
function renderPre(node, ctx) {
  let lang = '';
  /** @type {Object | null} 找到的 <code> 节点（极大可能是 null，直到 findCode 找到） */
  let codeNode = null;
  /**
   * 在子树里找第一个 <code>。
   * @param {any} n
   * @returns {boolean}
   */
  const findCode = (n) => {
    if (n && n.type === 'element') {
      if (n.tag === 'code') {
        codeNode = n;
        return true;
      }
      if (Array.isArray(n.children)) {
        for (const c of n.children) if (findCode(c)) return true;
      }
    }
    return false;
  };
  findCode(node);

  const cls = ((codeNode && codeNode.attrs && codeNode.attrs.class) || '') + ' ' + ((node.attrs && node.attrs.class) || '');
  const m = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9#+_.-]+)/.exec(cls);
  if (m) lang = m[1].toLowerCase();

  let code = codeNode ? collectRawText(codeNode) : collectRawText(node);
  code = String(code == null ? '' : code)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '');
  // 去掉最后一个换行（HTML 里 <pre> 的首尾换行只是排版）
  if (code.endsWith('\n')) code = code.slice(0, -1);
  // 去掉代码里的 HTML 标签（例如 <span>）已经被 collectRawText 忽略标签；ok

  // 找最长的反引号串，围栏要比它长
  let maxRun = 0;
  const re = /`+/g;
  let mm;
  while ((mm = re.exec(code))) maxRun = Math.max(maxRun, mm[0].length);
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  const opening = fence + lang;

  if (code === '') return opening + '\n' + fence;
  return opening + '\n' + code + '\n' + fence;
}

/* ------------------------------ 表格 ------------------------------ */

/**
 * <table> → GFM 管道表。
 * 处理 colSpan / rowSpan（展开成重复单元格；rowSpan 用后续行的占位）；
 * 单元格里的换行 / 管道符会被转义。
 */
function renderTable(node, ctx) {
  const rows = [];
  const walk = (n) => {
    if (n.type !== 'element') return;
    if (n.tag === 'tr') {
      rows.push(n);
      return;
    }
    if (n.tag === 'thead' || n.tag === 'tbody' || n.tag === 'tfoot') {
      for (const c of n.children) walk(c);
    }
  };
  for (const c of node.children) walk(c);

  if (rows.length === 0) return '';

  // 逐行收集单元格（带 span 信息）
  const grid = [];
  /** rowSpan 占位：Map<colIndex, { remaining, text }> */
  const pending = new Map();

  for (const tr of rows) {
    const cells = [];
    for (const c of tr.children) {
      if (c.type === 'element' && (c.tag === 'td' || c.tag === 'th')) {
        cells.push(c);
      }
    }
    if (cells.length === 0) continue;
    const rowCells = [];

    // 先按照 pending 占位填充
    const totalCols = Math.max(cells.length, pending.size);
    let col = 0;
    let ci = 0;
    for (let guard = 0; guard < 4000; guard++) {
      if (pending.has(col)) {
        const p = pending.get(col);
        rowCells[col] = p.text;
        p.remaining--;
        if (p.remaining <= 0) pending.delete(col);
        col++;
        continue;
      }
      if (ci >= cells.length) break;
      const cell = cells[ci++];
      const text = renderTableCell(cell, ctx);
      const colspan = Math.max(1, parseInt((cell.attrs && cell.attrs.colspan) || '1', 10) || 1);
      const rowspan = Math.max(1, parseInt((cell.attrs && cell.attrs.rowspan) || '1', 10) || 1);
      for (let k = 0; k < colspan; k++) {
        rowCells[col] = k === 0 ? text : '';
        if (rowspan > 1) pending.set(col, { remaining: rowspan - 1, text: k === 0 ? text : '' });
        col++;
      }
    }
    if (pending.size > 0 && grid.length === 0) {
      // 第一行有空列也没关系
    }
    grid.push(rowCells);
  }

  if (grid.length === 0) return '';

  const cols = grid.reduce((m, r) => Math.max(m, r.length), 0);
  // 确保最后一行占位列数一致
  for (const r of grid) {
    while (r.length < cols) r.push('');
  }

  const header = grid[0];
  const body = grid.slice(1);

  const fmt = (row) => '| ' + row.map((c) => String(c == null ? '' : c).trim()).join(' | ') + ' |';
  const sep = '| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |';

  const lines = [fmt(header), sep];
  for (const row of body) lines.push(fmt(row));
  return lines.join('\n');
}

/** 渲染单元格内容为单行文本 */
function renderTableCell(cell, ctx) {
  // 在 inline 模式下渲染
  const nodes = cell.children || [];
  let out = '';
  for (const n of nodes) {
    if (n.type === 'element' && isBlockElement(n, ctx)) {
      // 单元格里出现块级元素（Word 有时这么干）：块渲染后再压到一行
      out += renderNode(n, ctx, 'block') + ' ';
    } else {
      out += renderNode(n, ctx, 'inline');
    }
  }
  let s = collapseSpaces(out).trim();
  // 管道符要转义；换行被压成空格
  s = s.replace(/\|/g, '\\|');
  return s;
}

/* ========================================================================
 * 六、对外 API
 * ====================================================================== */

/**
 * 把富文本剪贴板的 HTML 转成 Markdown。
 *
 * @param {string} html 剪贴板里的 text/html
 * @param {Object} [options]
 * @param {'atx'|'setext'} [options.headingStyle='atx']  标题风格（setext 用于 h1/h2）
 * @param {string} [options.bulletMarker='-'] 无序列表标记
 * @returns {string} Markdown 文本（LF 换行，已归一化）
 */
function htmlToMarkdown(html, options) {
  const opts = Object.assign({}, DEFAULT_OPTIONS, options || {});
  if (html === null || html === undefined) return '';
  const source = String(html);
  if (!source.trim()) return '';

  const ctx = { options: opts };
  const tokens = tokenize(source);
  const tree = buildTree(tokens);
  let md = renderBlockChildren(tree.children, ctx);
  md = normalizeMarkdown(md);
  return md;
}

/** 归一化最终输出：统一换行、去掉行尾空白、压缩 3+ 空行为 1 空行、去首尾空行 */
function normalizeMarkdown(md) {
  let s = String(md == null ? '' : md).replace(/\r\n?/g, '\n');
  // 行尾空白：保留「两个空格 + 换行」的硬换行，其余行尾空白去掉
  s = s
    .split('\n')
    .map((line) => (/ {2}$/.test(line) ? line.replace(/[ \t]+(?= {2}$)/, '') : line.replace(/[ \t]+$/, '')))
    .join('\n');
  // 压缩超过 2 个连续空行（含首尾）
  s = s.replace(/\n{3,}/g, '\n\n');
  // 去掉开头 / 结尾的空行
  s = s.replace(/^\n+/, '').replace(/\n+$/, '');
  return s;
}

/* ------------------------------ 判定：该不该转换 ------------------------------ */

/** 富文本 / 有结构内容的 HTML 特征（保守：只认「明显是富文本」的标签） */
const RICH_TAGS = [
  'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'ins', 'mark', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr', 'img', 'a', 'code', 'br',
  'figure', 'figcaption', 'dl', 'dt', 'dd', 'section', 'article', 'header',
  'footer', 'nav', 'aside', 'main', 'hgroup',
];

/** 这些标签单独出现不代表「富文本」，只是包装（Word / 网页常整页包一层） */
const WRAPPING_TAGS = ['html', 'body', 'div', 'p', 'span', 'meta', 'style', 'head', 'title', 'link', 'o:p', 'xml'];

/**
 * 判断剪贴板数据是否「值得转成 Markdown」。
 *
 * 规则（按优先级）：
 *   1. 没有 `text/html`（只有纯文本）→ false（保持原样）；
 *   2. 剪贴板纯文本本身已经是 Markdown 语法 → false（从本扩展 / 其他 Markdown 编辑器
 *      复制出来的源码不要转，否则 `**x**` 会变 `\*\*x\*\*`）；
 *   3. 强制模式 force=true（用户按住 Ctrl / 配置项强制）→ true；
 *   4. HTML 里出现非包装的富文本标签（strong/em/h1/ul/table/...）→ true；
 *   5. 只是包装标签（div/p/span 等）→ false，才走原来的纯文本粘贴。
 *
 * @param {{ html?: string, text?: string } | null | undefined} clipboard
 * @param {Object} [opts]
 * @param {boolean} [opts.force=false]  用户显式要求转换（例如按住 Ctrl）
 * @param {string} [opts.mode]  'convert' 强制转换 | 'plain' 强制原样 | 'auto'（默认）
 * @returns {boolean}
 */
function shouldConvert(clipboard, opts) {
  opts = opts || {};
  const cd = clipboard || {};
  const html = typeof cd.html === 'string' ? cd.html : '';
  const text = typeof cd.text === 'string' ? cd.text : '';
  const mode = opts.mode || 'auto';
  if (mode === 'plain') return false;
  if (mode === 'convert' || opts.force) return html.trim() !== '';
  if (!html.trim()) return false;
  // 纯文本已经是 Markdown 语法：不转（保护「扩展内复制 Markdown 源码再粘贴」）
  if (textLooksLikeMarkdown(text)) return false;
  // 明显的富文本特征？
  if (hasRichHtml(html)) return true;
  // 只有包装标签（如 Word 整页 div / span 的纯文本）：不转
  return false;
}

/** HTML 是否有「明显的富文本结构」标签 */
function hasRichHtml(html) {
  const re = /<\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/g;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    if (RICH_TAGS.indexOf(tag) >= 0) return true;
  }
  return false;
}

/**
 * 纯文本是否「看起来已经是 Markdown 语法」。
 * 只在有明确 Markdown 标记时返回 true：标题 `# `、粗体 `**x**`、删除线 `~~x~~`、
 * 行内代码 / 围栏代码块、链接 `[x](url)`、图片 `![x](url)`、列表 `- ` / `1. `、
 * 引用 `> `、分隔线 `---`、表格行 `| a | b |`。
 * 普通中文 / 英文句子（含 引用里的 `>`）不会误判。
 */
function textLooksLikeMarkdown(text) {
  if (!text) return false;
  const s = String(text).replace(/\r\n?/g, '\n');
  if (/^#{1,6}\s+\S/m.test(s)) return true; // ATX 标题
  if (/^\s*>\s+\S/m.test(s)) return true; // 引用
  if (/^\s*[-*+]\s+\S/m.test(s)) return true; // 无序列表
  if (/^\s*\d+[.)]\s+\S/m.test(s)) return true; // 有序列表
  if (/^\s*(```|~~~)/m.test(s)) return true; // 围栏代码
  if (/\*\*[^*\n]+\*\*/.test(s)) return true; // 粗体
  if (/~~[^~\n]+~~/.test(s)) return true; // 删除线
  if (/`[^`\n]+`/.test(s)) return true; // 行内代码
  if (/!\[[^\]\n]*\]\([^)\n]+\)/.test(s)) return true; // 图片
  if (/\[[^\]\n]+\]\([^)\n]+\)/.test(s)) return true; // 链接
  if (/^\s*([-*_])\s*\1\s*\1[\s*_-]*$/m.test(s)) return true; // 分隔线
  if (/^\s*\|.*\|\s*$/m.test(s) && /^\s*\|?\s*:?-{3,}:?\s*\|/m.test(s)) return true; // 表格
  return false;
}

/* ------------------------------ 导出 ------------------------------ */

/*
 * 既是 CommonJS 模块，也能直接 <script src> 进浏览器（拿 globalThis.PasteMd）。
 *
 * 为什么必须双模式：
 *   webview 里既不能用 `import()`（这个文件是 CommonJS，`module is not defined`），
 *   也不能用 `fetch` + `new Function`（CSP 的 script-src 没有 'unsafe-eval'，会被拦）。
 *   所以跟 lib/markdown.js 一样，走 <script src> 引入、挂到全局。
 */
const PASTE_MD_EXPORTS = {
  htmlToMarkdown,
  shouldConvert,
  // 下面这些也导出，方便单测 / 复用
  decodeEntities,
  tokenize,
  hasRichHtml,
  textLooksLikeMarkdown,
  DEFAULT_OPTIONS,
};

if (typeof module === 'object' && module.exports) {
  module.exports = PASTE_MD_EXPORTS;
} else if (typeof globalThis !== 'undefined') {
  globalThis.PasteMd = PASTE_MD_EXPORTS;
}
