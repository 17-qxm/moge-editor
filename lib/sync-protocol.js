'use strict';

/**
 * sync-protocol.js —— webview ↔ 文档的同步协议（纯逻辑，可单测）
 *
 * 不依赖 VS Code API，也没有任何全局状态；上层（extension.js）负责注入真正的
 * applyEdit 实现与时钟。这样这里的每一条规则都能在纯 Node 里跑测试。
 *
 * 解决的问题（见 issue #1）：
 *   A. 保存后继续打字 —— 空 contentChanges 事件被当成外部改动推回全文
 *   B. 连续两次改动间隔短于一次 applyEdit 往返 —— 并发写互相基于旧文本计算
 *   C. 撤销有两份历史 —— Monaco 撤销 + VS Code 撤销
 *
 * 本模块提供四组能力：
 *   1. 空事件识别        isRealTextChange / isEmptyContentChange
 *   2. 串行队列 + 合并    createSerialQueue
 *   3. 增量改动          computeMinimalEdit / applyIncrementalChange
 *   4. 按停顿合并        createPauseBatcher
 */

/* ------------------------------------------------------------ 空事件 */

/**
 * 判断一个 onDidChangeTextDocument 事件是不是「真的文本改动」。
 *
 * 保存时（以及保存后敲第一个字时）VS Code 会额外触发一次 onDidChangeTextDocument，
 * 其 contentChanges 为空 —— 那只是未保存标记变了，文本没变。
 * 上层拿到 false 就应该直接 return，别把全文推回 webview。
 *
 * @param {{contentChanges?: Array}} event  文档变更事件
 * @returns {boolean}  true 表示文本确实变了
 */
function isRealTextChange(event) {
  if (!event) return false;
  const changes = event.contentChanges;
  if (!changes || !Array.isArray(changes)) return false;
  return changes.length > 0;
}

/**
 * isRealTextChange 的反面：是不是「空事件」（保存导致的未保存标记变化）。
 * @param {{contentChanges?: readonly unknown[] | null}} event
 * @returns {boolean}
 */
function isEmptyContentChange(event) {
  if (!event) return true;
  const changes = event.contentChanges;
  if (!changes || !Array.isArray(changes)) return true;
  return changes.length === 0;
}

/* ------------------------------------------------------------ 增量改动 */

/**
 * 求 old → new 的最小替换（公共前后缀裁剪）。
 * 返回 { startOffset, endOffset, text }，偏移都是 UTF-16 码元，和 VS Code 一致。
 *
 * 与 extension.js 里的 computeMinimalEdit 完全同源（搬过来，未改行为）：
 *   · old === new → null（无变化）
 *   · 纯插入 → endOffset === startOffset
 *   · 纯删除 → text === ''
 *   · 全量替换 → startOffset 0，endOffset oldText.length
 *
 * @param {string} oldText
 * @param {string} newText
 * @returns {{startOffset:number,endOffset:number,text:string}|null}
 */
function computeMinimalEdit(oldText, newText) {
  if (oldText === newText) return null;
  const max = Math.min(oldText.length, newText.length);
  let start = 0;
  while (start < max && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
  let endOld = oldText.length;
  let endNew = newText.length;
  while (endOld > start && endNew > start && oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)) {
    endOld--;
    endNew--;
  }
  return { startOffset: start, endOffset: endOld, text: newText.slice(start, endNew) };
}

/**
 * 应用一段增量改动，返回应用后的新文本（纯函数，不碰文档）。
 *
 * 增量描述（webview 新协议发来的东西）：
 *   { startOffset: number, deleteCount: number, text: string }
 * 也可以用 { startOffset, endOffset, text }（endOffset 是被删区间的结束偏移）。
 *
 * @param {string} text  改动前的文本
 * @param {{startOffset:number,deleteCount?:number,endOffset?:number,text?:string}} change
 * @returns {string} 改动后的文本
 */
function applyIncrementalChange(text, change) {
  const src = String(text == null ? '' : text);
  if (!change) return src;
  const start = Math.max(0, Math.min(src.length, Number(change.startOffset) || 0));
  let deleteCount;
  if (typeof change.deleteCount === 'number' && isFinite(change.deleteCount)) {
    deleteCount = Math.max(0, change.deleteCount);
  } else if (typeof change.endOffset === 'number' && isFinite(change.endOffset)) {
    deleteCount = Math.max(0, Number(change.endOffset) - start);
  } else {
    deleteCount = 0;
  }
  const end = Math.min(src.length, start + deleteCount);
  const inserted = change.text == null ? '' : String(change.text);
  return src.slice(0, start) + inserted + src.slice(end);
}

/**
 * 把多段增量按偏移从后往前应用（webview 可能一次报多个 change）。
 * 传入的 change 需要基于同一个旧文本。
 *
 * @param {string} text
 * @param {Array<{startOffset:number,deleteCount?:number,endOffset?:number,text?:string}>} changes
 * @returns {string}
 */
function applyIncrementalChanges(text, changes) {
  if (!Array.isArray(changes) || changes.length === 0) return String(text == null ? '' : text);
  const sorted = changes
    .map((c, i) => ({ c: c, i: i }))
    .sort((a, b) => (Number(b.c.startOffset) || 0) - (Number(a.c.startOffset) || 0));
  let out = String(text == null ? '' : text);
  for (const item of sorted) {
    out = applyIncrementalChange(out, item.c);
  }
  return out;
}

/* ------------------------------------------------------------ 串行队列 */

function defaultDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 串行队列的配置项。
 * @typedef {object} SerialQueueOptions
 * @property {(text:string)=>Promise<any>} [apply] 真正写文档的函数
 * @property {number} [latency] 模拟一次往返的毫秒数（测试用）
 * @property {(ms:number)=>Promise<void>} [delay] 延迟实现，默认 setTimeout
 */

/**
 * 串行队列：同一时刻只有一个 apply 在飞；等待期间到来的新改动只保留最新的一份。
 *
 * 状态机（三个状态）：
 *
 *        submit(text)
 *   idle ──────────────► pending ──┐
 *    ▲                    │         │ 取走 pending，变成 inFlight
 *    │                    │ submit  ▼
 *    │                    └────► inFlight ──apply() resolve──┐
 *    │                                                     │ 再次 pump
 *    └─────────────────────────────────────────────────────┘
 *
 *   - pending：有一份待应用的文本（永远只保留最新的一份，中间态丢弃）
 *   - inFlight：apply 正在执行（同一时刻最多一个）
 *   - idle：什么都不在跑
 *
 * @param {SerialQueueOptions} [opts]
 *   - apply    真正写文档的函数（上层传 applyText）
 *   - latency  模拟一次往返的毫秒数（测试用）
 *   - delay    延迟实现，默认 setTimeout
 * @returns {{submit:Function,hasPending:Function,flush:Function,isIdle:Function,whenIdle:Function,error:Function}}
 */
function createSerialQueue(opts) {
  const options = /** @type {SerialQueueOptions} */ (opts || {});
  const apply = typeof options.apply === 'function' ? options.apply : async () => {};
  const latency = Number(options.latency) || 0;
  const delay = typeof options.delay === 'function' ? options.delay : defaultDelay;

  let pending = null; // 待应用的最新文本；null = 无
  let inFlight = false; // 是否有一个 apply 正在跑
  let chain = Promise.resolve(); // 串起所有 pump，保证串行
  let lastError = null;

  function pump() {
    if (inFlight) return chain;
    if (pending === null) return chain;
    const text = pending;
    pending = null;
    inFlight = true;
    chain = chain.then(async () => {
      try {
        if (latency > 0) await delay(latency);
        await apply(text);
      } catch (err) {
        lastError = err;
      } finally {
        inFlight = false;
      }
      // 等待期间若又来了新改动，继续刷（最新的一份）
      if (pending !== null) pump();
    });
    return chain;
  }

  return {
    /**
     * 提交一份待应用的文本。若队列正忙，这一份会覆盖等待中的旧文本。
     * @param {string} text
     */
    submit(text) {
      pending = text == null ? '' : String(text);
      return pump();
    },
    /** 当前是否还有待处理的改动（有在飞的或排队中的） */
    hasPending() {
      return pending !== null || inFlight;
    },
    /** 队列是否完全空闲 */
    isIdle() {
      return pending === null && !inFlight;
    },
    /** 最后一次 apply 抛出的错误（没有则为 null） */
    error() {
      return lastError;
    },
    /**
     * 立即把待处理的刷出去，并等待完成。
     * 已经在飞的那一次会先跑完，随后排队的最新一份被应用，最后才 resolve。
     * @returns {Promise<void>}
     */
    async flush() {
      if (pending !== null) pump();
      // 等到既没有在飞的、也没有排队的
      while (inFlight || pending !== null) {
        await chain.catch(() => {});
        // chain 已经串好，这里再等一拍，确保 pump 链走完
        if (pending !== null) pump();
      }
    },
    /** 等待队列彻底空闲（不主动触发 pending） */
    async whenIdle() {
      while (inFlight || pending !== null) {
        await chain.catch(() => {});
        if (pending === null && !inFlight) break;
      }
    },
  };
}

/* ------------------------------------------------------------ 停顿合并 */

/**
 * 停顿检测器：连续输入按「停顿」分成一批，一批 = 一次 applyEdit = 一个撤销步骤。
 *
 * 规则：相邻两次改动的时间间隔 <= thresholdMs 就归同一批；
 *       间隔 > thresholdMs 就开新一批。
 *
 * @param {object} [opts]
 * @param {number} [opts.thresholdMs=300]  停顿阈值（毫秒）
 * @param {() => number} [opts.now]  时钟（测试可注入假时钟）
 * @returns {object}
 */
function createPauseBatcher(opts) {
  const options = opts || {};
  const thresholdMs = Number.isFinite(options.thresholdMs) ? Number(options.thresholdMs) : 300;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  let batch = null; // { startedAt, lastAt, chars, count }
  let batches = 0; // 已开出的批次数

  function start(t) {
    batches++;
    batch = { startedAt: t, lastAt: t, chars: 0, count: 0, index: batches };
    return batch;
  }

  /** 当前批次快照（没有批次时 null） */
  function getBatch() {
    if (!batch) return null;
    const t = now();
    return {
      index: batch.index,
      startedAt: batch.startedAt,
      lastAt: batch.lastAt,
      ageMs: t - batch.startedAt,
      idleMs: t - batch.lastAt,
      chars: batch.chars,
      count: batch.count,
    };
  }

  return {
    /** 阈值（毫秒） */
    thresholdMs,
    /**
     * 记一次改动（传改动后的新文本，用来统计字数）。
     * @param {string} [text]
     * @returns {{batch:object,newBatch:boolean,thresholdMs:number}}
     */
    push(text) {
      const t = now();
      let isNew = false;
      if (batch === null) {
        start(t);
        isNew = true;
      } else if (t - batch.lastAt > thresholdMs) {
        start(t);
        isNew = true;
      }
      batch.lastAt = t;
      batch.chars += text == null ? 0 : String(text).length;
      batch.count++;
      return { batch: getBatch(), newBatch: isNew, thresholdMs };
    },
    /**
     * 当前这一批的信息：攒了多久（ageMs）、距上次改动多久（idleMs）、攒了多少字（chars）。
     * 没有批次时返回 null。
     */
    getBatch,
    /** 这一批是否已经「停顿够了」（idleMs 超过阈值，可以提交成一次 applyEdit） */
    isSettled() {
      if (!batch) return false;
      return now() - batch.lastAt > thresholdMs;
    },
    /** 结掉当前批次（提交之后调用） */
    commit() {
      const done = batch ? { ...batch } : null;
      batch = null;
      return done;
    },
    /** 已开出的批次数 */
    batchCount() {
      return batches;
    },
  };
}

module.exports = {
  isRealTextChange,
  isEmptyContentChange,
  computeMinimalEdit,
  applyIncrementalChange,
  applyIncrementalChanges,
  createSerialQueue,
  createPauseBatcher,
};
