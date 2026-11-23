import type { WebviewToHostMessage } from "../../shared/protocol/chat.ts";

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
};

// VS Code 每次加载 Webview 只允许获取一次 API，由此模块集中持有。
const vscode = acquireVsCodeApi();

/**
 * 把 Webview 的请求发给扩展宿主。
 * @param message 按跨端协议构造的请求对象。
 */
export function postToHost(message: WebviewToHostMessage): void {
  vscode.postMessage(message);
}

/**
 * 转交宿主发送的消息载荷，业务模块按自己的协议检查载荷。
 * @param receive 处理原始消息载荷的回调。
 * @returns 用于解除同一个监听器的函数。
 */
export function subscribeToHost(receive: (data: unknown) => void): () => void {
  const listener = (event: MessageEvent<unknown>) => receive(event.data);
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}
