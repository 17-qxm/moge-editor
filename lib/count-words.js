/*!
 * count-words.js — 统一字数算法（口径 A：净字）
 *
 * 口径（前端与 Node 共用这一份，避免两端算法漂移）：
 *   - 汉字 / 假名：逐字计 1（常用 + 扩展A + 扩展B~G + 兼容汉字 + 兼容补充 + 假名）
 *   - 其余部分：ASCII 字母 / 数字组成的「词」按词计 1
 *       词内允许连接符：' ' - . , / @ &（所以 don't / well-known / 3.14 / 12,345 / a_b 各算 1）
 *   - 标点、全半角空白、换行、零宽字符、emoji、markdown 记号：都不计
 *   - 全角字母数字（ＡＢＣ / ２０２６）折半角后参与判定，各算 1 词
 *   - 章节标题不计（调用方在传进来之前已剥离标题行）
 *
 * 零构建：同一份文件既能 <script src> 进浏览器（window.CountWords），
 * 也能在 Node 里 require()（module.exports）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.CountWords = api;
  }
})(
  /* 类型层面放宽：root 可能是 globalThis，也可能是别的宿主对象；挂全局是运行时的活，TS 不必知道 */
  /** @type {any} */ (typeof globalThis !== 'undefined' ? globalThis : this),
  function () {
  'use strict';

  /* 全角字母数字 U+FF01-FF5E → 半角（只影响判定，不改变正文） */
  function foldFullwidth(s) {
    return s.replace(/[！-～]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xfee0);
    });
  }

  /* 汉字 / 假名区（必须带 u 标志，否则扩展区不生效） */
  var HAN_G =
    /[㐀-䶿一-鿿豈-﫿぀-ヿ]|[\u{20000}-\u{2A6DF}\u{2A700}-\u{2EBEF}\u{2F800}-\u{2FA1F}\u{30000}-\u{323AF}]/gu;

  /* 词：字母 / 数字串，允许词内连接符 ' ' - . , / @ & */
  var WORD_G = /[0-9A-Za-z]+(?:['’\-.,\/@&][0-9A-Za-z]+)*/g;

  /**
   * 统计净字数。
   * @param {string} text 待统计文本
   * @returns {number} 净字数（>= 0）
   */
  function countNetWords(text) {
    var s = foldFullwidth(String(text == null ? '' : text));
    if (!s) return 0;
    var han = (s.match(HAN_G) || []).length;
    var rest = s.replace(HAN_G, ' ');
    var words = (rest.match(WORD_G) || []).length;
    return han + words;
  }

  return {
    countNetWords: countNetWords,
    /* 旧名字保留，方便老代码 / 测试继续调用（现在指向同一个净字实现） */
    countWords: countNetWords,
  };
  }
);
