/*
 * KaTeX 运行时（media/vendor/katex/）的类型声明。
 *
 * 上游的 dist/katex.min.js 是 UMD 包，没有打包类型；这里手写一份最小声明，
 * 覆盖 webview 侧会用到的东西：renderToString、render、ParseError、version。
 * 更完整的选项说明见 https://katex.org/docs/options
 */

export interface KatexOptions {
  /** 行间公式模式（true）还是行内模式（false，默认） */
  displayMode?: boolean;
  /** 输出格式，默认 "htmlAndMathml" */
  output?: 'html' | 'mathml' | 'htmlAndMathml';
  /** 默认 true：^ 上标出错时抛出 ParseError；false 时把错误渲染成红色文本 */
  throwOnError?: boolean;
  errorColor?: string;
  macros?: Record<string, unknown>;
  minRuleThickness?: number;
  colorIsTextColor?: boolean;
  maxSize?: number;
  maxExpand?: number;
  strict?: boolean | 'ignore' | 'warn' | 'error';
  trust?: boolean;
  globalGroup?: boolean;
  leqno?: boolean;
  fleqn?: boolean;
}

export class ParseError extends Error {
  position: number;
  length: number;
  rawMessage: string;
}

/** 渲染成 HTML 字符串（不碰 DOM） */
export function renderToString(tex: string, options?: KatexOptions): string;

/** 直接渲染进 DOM 元素 */
export function render(tex: string, element: HTMLElement, options?: KatexOptions): void;

export const version: string;

declare const katex: {
  version: string;
  render: typeof render;
  renderToString: typeof renderToString;
  ParseError: typeof ParseError;
};
export default katex;
