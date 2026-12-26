/*
 * Webview 侧的全局声明。
 *
 * VS Code 在 webview 里注入 `acquireVsCodeApi()`，它不在任何 npm 包里，
 * 所以只能手写一份最小声明 —— 只描述本项目实际用到的字段。
 */

interface MogeWebviewApi {
  postMessage(message: unknown): void;
  setState(state: unknown): void;
  getState(): unknown;
}

declare function acquireVsCodeApi(): MogeWebviewApi;
