import { Uri, type Webview } from 'vscode';

/**
 * 生成聊天 Webview 的静态页面和资源策略。
 * @param webview VS Code 创建的 Webview，用于生成允许访问的本地资源 URI。
 * @param assetsRoot 已限制在构建目录下的 Webview 资源根目录。
 * @returns 完整 HTML。聊天数据通过消息协议传递，因此页面模板只引用固定资源。
 */
export function renderChatPage(webview: Webview, assetsRoot: Uri): string {
  const script = webview.asWebviewUri(Uri.joinPath(assetsRoot, 'main.js'));
  const style = webview.asWebviewUri(Uri.joinPath(assetsRoot, 'main.css'));
  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource}; img-src data:;">
    <title>DSH Code</title>
    <link rel="stylesheet" href="${style}">
  </head>
  <body>
    <div id="root"></div>
    <script defer src="${script}"></script>
  </body>
</html>`;
}
