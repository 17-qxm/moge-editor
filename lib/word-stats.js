/*!
 * word-stats.js — 字数统计与「今日新增 / 每日目标」的纯逻辑
 *
 * 这个模块只做算法，不碰 VS Code API（除了可选的 globalState 适配器，
 * 适配器只用到 Memento 的 get / update / keys，纯函数部分完全可单测）。
 *
 * 统一口径（全项目只有这一份）：
 *   统计对象 = 「去掉链接地址等语法尾巴之后的可见文本」的字数
 *     - 汉字 / 假名逐字计 1
 *     - 英文 / 数字按词计 1（词内可含 ' - . , / @ &）
 *     - 标点、空白、markdown 记号不计
 *   可见文本 = 原文去掉 link / image 的地址部分（`[文字](地址)` → `文字`），
 *   其余语法记号（** * ~~ ` 等）本身不含词，不影响字数。
 *
 * 每日进度（今日新增）：
 *   - 按「文件 × 当天首次打开时的字数」记基准（baseline）
 *   - 该文件净增 = 当前字数 - 基准（基准不随删除下降）
 *   - 当天总净增 = 各文件净增之和；为负时按 0 显示
 *   - 同一 uri 只记一条 ⇒ 同一文件开两个标签不会重复计数
 *   - 换天 ⇒ 新的一天，基准重算
 *
 * 零构建：同一份文件既能 <script src> 进浏览器（window.WordStats），
 * 也能在 Node 里 require()（module.exports）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.WordStats = api;
  }
})(
  /* 类型层面放宽：root 可能是 globalThis，也可能是别的宿主对象；挂全局是运行时的活，TS 不必知道 */
  /** @type {any} */ (typeof globalThis !== 'undefined' ? globalThis : this),
  function () {
  'use strict';

  /* ------------------------------------------------------- 依赖（可注入） */

  /** 取共用字数算法（浏览器里是 window.CountWords，Node 里 require） */
  function countNet(text) {
    var cw = null;
    if (typeof globalThis !== 'undefined' && globalThis.CountWords) cw = globalThis.CountWords;
    else if (typeof require === 'function') {
      try { cw = require('./count-words.js'); } catch (e) { cw = null; }
    }
    if (!cw) return 0;
    var fn = cw.countNetWords || cw.countWords;
    return fn ? fn(text) : 0;
  }

  /** 取 markdown 扫描器（浏览器里是 window.Markdown，Node 里 require） */
  function scanFn() {
    if (typeof globalThis !== 'undefined' && globalThis.Markdown && typeof globalThis.Markdown.scan === 'function') {
      return globalThis.Markdown.scan;
    }
    if (typeof require === 'function') {
      try {
        var md = require('./markdown.js');
        if (md && typeof md.scan === 'function') return md.scan;
      } catch (e) { /* 浏览器里没有 require，忽略 */ }
    }
    return null;
  }

  /* --------------------------------------------------- 可见文本 / 字数 */

  /**
   * 统计用的「可见文本」：把链接地址之类的语法尾巴去掉。
   *
   * 行为与 media/moge-editor.js 里的 visibleText 完全一致（逐字对齐）：
   *   - 只处理 type 为 link / image 的行内语法
   *   - 切掉 [内容结束, 整段语法结束) 这一段 —— 也就是 `](地址)` 里的地址
   *   - 内容本身保留（链接文字、图片 alt 都会留下）
   *   - 多个切段按起点排序后依次拼接，重叠的切段跳过
   *   - 没有可切的内容时原样返回
   *
   * @param {string} text 原文
   * @param {object} scan markdown.js 的 scan() 结果（可空）
   * @returns {string} 去掉语法尾巴后的可见文本
   */
  function visibleText(text, scan) {
    var t = String(text == null ? '' : text);
    if (!scan || !scan.inlines || !scan.inlines.length) return t;
    var cuts = [];
    for (var i = 0; i < scan.inlines.length; i++) {
      var inl = scan.inlines[i];
      if (!inl || (inl.type !== 'link' && inl.type !== 'image')) continue;
      if (typeof inl.end === 'number' && typeof inl.markerEnd === 'number' && inl.markerEnd > inl.end) {
        cuts.push([inl.end, inl.markerEnd]);
      }
    }
    if (!cuts.length) return t;
    cuts.sort(function (a, b) { return a[0] - b[0]; });
    var out = '';
    var pos = 0;
    for (var j = 0; j < cuts.length; j++) {
      var from = cuts[j][0], to = cuts[j][1];
      if (from < pos) continue;
      out += t.slice(pos, from);
      pos = to;
    }
    return out + t.slice(pos);
  }

  /**
   * 统一口径的字数统计。
   *
   * @param {string} text 原文
   * @param {object} [scan] markdown.js 的 scan() 结果；不给则内部现扫一次
   * @returns {number} 字数（>= 0）
   */
  function countWords(text, scan) {
    var s = scan;
    if (s === undefined || s === null) {
      var fn = scanFn();
      s = fn ? fn(String(text == null ? '' : text)) : null;
    }
    return countNet(visibleText(text, s));
  }

  /* ------------------------------------------------------------ 日期键 */

  /** 把 Date 变成 'YYYY-MM-DD'（本地时区，和扩展现有的 todayKey 一致） */
  function dayKey(date) {
    var d = date instanceof Date ? date : new Date();
    function pad(x) { return String(x).padStart(2, '0'); }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /* ------------------------------------------------------ 每日状态（纯） */

  /**
   * 一天的状态：
   *   { date: '2026-12-26',
   *     files: { '<uri>': { baseline: 100, current: 150 } } }
   * 只记录「当天碰过的文件」。
   */
  function emptyDay(date) {
    return { date: date || dayKey(), files: {} };
  }

  /** 把读出来的（可能来自旧版本 / 被手改过的）数据收拾成合法结构 */
  function normalizeDay(raw, date) {
    var day = emptyDay(date);
    if (!raw || typeof raw !== 'object') return day;
    if (typeof raw.date === 'string' && raw.date) day.date = raw.date;
    var files = raw.files;
    if (files && typeof files === 'object') {
      for (var uri in files) {
        if (!Object.prototype.hasOwnProperty.call(files, uri)) continue;
        var f = files[uri];
        if (!f || typeof f !== 'object') continue;
        var base = Number(f.baseline);
        var cur = Number(f.current);
        if (!isFinite(base) || !isFinite(cur)) continue;
        day.files[uri] = { baseline: base, current: cur };
      }
    }
    return day;
  }

  /**
   * 记一次「某文件当前有多少字」。基准只在当天第一次遇到这个 uri 时定下，
   * 之后不再变（删除不会让基准跟着下降 ⇒ 撤销不会虚增）。
   *
   * @param {object} day 当前天状态
   * @param {string} uri 文件标识（推荐 uri.toString()）
   * @param {number} current 当前字数
   * @returns {object} 新的天状态（不修改入参）
   */
  function withFile(day, uri, current) {
    var d = normalizeDay(day);
    var key = String(uri);
    var cur = Number(current) || 0;
    var entry = d.files[key];
    if (!entry) {
      /* 当天首次打开：基准 = 当前字数 */
      d.files[key] = { baseline: cur, current: cur };
    } else {
      /* 基准保持不变，只更新当前字数 */
      d.files[key] = { baseline: entry.baseline, current: cur };
    }
    return d;
  }

  /** 某个文件的净增（当前 - 基准）。可以为负（文件被删短了） */
  function fileDelta(day, uri) {
    var d = normalizeDay(day);
    var e = d.files[String(uri)];
    if (!e) return 0;
    return e.current - e.baseline;
  }

  /** 当天所有文件的净增之和（可能为负） */
  function dailyDelta(day) {
    var d = normalizeDay(day);
    var sum = 0;
    for (var uri in d.files) {
      if (!Object.prototype.hasOwnProperty.call(d.files, uri)) continue;
      sum += d.files[uri].current - d.files[uri].baseline;
    }
    return sum;
  }

  /** 当天总净增；为负按 0 显示 */
  function dailyGain(day) {
    return Math.max(0, dailyDelta(day));
  }

  /** 当天所有文件的当前字数之和 */
  function totalWords(day) {
    var d = normalizeDay(day);
    var sum = 0;
    for (var uri in d.files) {
      if (!Object.prototype.hasOwnProperty.call(d.files, uri)) continue;
      sum += d.files[uri].current;
    }
    return sum;
  }

  /* -------------------------------------------- globalState 存取（每天一键） */

  /** globalState 键前缀：每天一个键，键里带日期 */
  var STATE_PREFIX = 'moge-daily:';

  /** 某天的 globalState 键 */
  function stateKey(date) {
    return STATE_PREFIX + (date || dayKey());
  }

  /** 从键里取出日期（不是本模块的键就返回 null） */
  function dateFromStateKey(key) {
    if (typeof key !== 'string' || key.indexOf(STATE_PREFIX) !== 0) return null;
    var rest = key.slice(STATE_PREFIX.length);
    return /^\d{4}-\d{2}-\d{2}$/.test(rest) ? rest : null;
  }

  /**
   * 挑出要清理的旧键（纯函数，好测）。
   *
   * @param {string[]} keys globalState.keys() 的结果
   * @param {string[]} keepDates 要保留的日期键（如最近 N 天）
   * @returns {string[]} 需要删除的键
   */
  function staleKeys(keys, keepDates) {
    var keep = {};
    (keepDates || []).forEach(function (d) { keep[d] = true; });
    var out = [];
    (keys || []).forEach(function (k) {
      var d = dateFromStateKey(k);
      if (d && !keep[d]) out.push(k);
    });
    return out;
  }

  /** 读某天的状态（没有就返回空的一天） */
  function loadDay(store, date) {
    if (!store) return emptyDay(date);
    var raw = null;
    try { raw = store.get(stateKey(date)); } catch (e) { raw = null; }
    return normalizeDay(raw, date);
  }

  /** 写某天的状态 */
  function saveDay(store, day) {
    if (!store) return false;
    try { void store.update(stateKey(day.date), day); } catch (e) { return false; }
    return true;
  }

  /**
   * 记一次文件字数，并返回当天的统计。
   *
   * @param {object} store  globalState（Memento）
   * @param {string} date   日期键（默认今天）
   * @param {string} uri    文件标识
   * @param {number} current 当前字数
   * @returns {{day:object, entry:object, delta:number, gain:number, total:number}}
   */
  function recordFile(store, date, uri, current) {
    var d = date || dayKey();
    var day = withFile(loadDay(store, d), uri, current);
    saveDay(store, day);
    var entry = day.files[String(uri)] || { baseline: 0, current: 0 };
    return {
      day: day,
      entry: entry,
      delta: entry.current - entry.baseline,
      gain: dailyGain(day),
      total: totalWords(day),
    };
  }

  /** 读某文件当天的净增（可能是负数） */
  function readFileGain(store, date, uri) {
    return fileDelta(loadDay(store, date), uri);
  }

  /** 读当天总净增（负数按 0 显示） */
  function readDailyGain(store, date) {
    return dailyGain(loadDay(store, date));
  }

  /**
   * 清理旧的每日状态键：只保留最近 N 天（含今天）。
   * 用 store.keys() 找出所有 'moge-daily:YYYY-MM-DD' 键，删掉过期那些。
   *
   * @param {object} store globalState（Memento）
   * @param {number} keepDays 保留天数（默认 30）
   * @param {string} [today] 今天（默认当前日期）
   * @returns {string[]} 被删除的键
   */
  function pruneOldDays(store, keepDays, today) {
    if (!store || typeof store.keys !== 'function') return [];
    var keep = typeof keepDays === 'number' && keepDays > 0 ? keepDays : 30;
    var base = today || dayKey();
    var keepDates = [];
    for (var i = 0; i < keep; i++) {
      var d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - i);
      keepDates.push(dayKey(d));
    }
    /* 允许调用方指定「今天」以便测试 */
    if (today) {
      var parts = today.split('-');
      var anchor = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0, 0);
      keepDates = [];
      for (var j = 0; j < keep; j++) {
        var dd = new Date(anchor.getTime());
        dd.setDate(dd.getDate() - j);
        keepDates.push(dayKey(dd));
      }
    }
    var keys = [];
    try { keys = store.keys() || []; } catch (e) { return []; }
    var stale = staleKeys(keys, keepDates);
    stale.forEach(function (k) {
      try { void store.update(k, undefined); } catch (e) { /* 忽略 */ }
    });
    return stale;
  }

  return {
    /* 可见文本 / 字数 */
    visibleText: visibleText,
    countWords: countWords,
    countNetWords: countNet,   /* 兼容旧名字：直接按原文数（不剥链接地址） */

    /* 日期 */
    dayKey: dayKey,

    /* 每日状态（纯） */
    emptyDay: emptyDay,
    normalizeDay: normalizeDay,
    withFile: withFile,
    fileDelta: fileDelta,
    dailyDelta: dailyDelta,
    dailyGain: dailyGain,
    totalWords: totalWords,

    /* globalState 存取 */
    STATE_PREFIX: STATE_PREFIX,
    stateKey: stateKey,
    dateFromStateKey: dateFromStateKey,
    staleKeys: staleKeys,
    loadDay: loadDay,
    saveDay: saveDay,
    recordFile: recordFile,
    readFileGain: readFileGain,
    readDailyGain: readDailyGain,
    pruneOldDays: pruneOldDays,
  };
  }
);
