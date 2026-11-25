import { Range, Uri, env, window, workspace } from 'vscode';
import { readWorkspaceChatLink } from '../../shared/protocol/chatLinks.ts';
import { resolveWorkspaceChatLink } from '../chat/resolveWorkspaceChatLink.ts';

/** 将实际目标完整展示在宿主确认框中。仅确认后交给浏览器。 */
export async function openChatExternalLink(url: string): Promise<void> {
  try {
    const open = '打开链接';
    const choice = await window.showWarningMessage('在浏览器中打开链接？', { modal: true, detail: url }, open);
    if (choice === open && !await env.openExternal(Uri.parse(url, true))) {
      void window.showWarningMessage('无法打开链接。');
    }
  } catch {
    void window.showWarningMessage('无法打开链接。');
  }
}

/** 在本地可信工作区中定位文件。路径及行号不会进入模型上下文。 */
export async function openChatWorkspaceFile(path: string): Promise<void> {
  const link = readWorkspaceChatLink(path);
  if (!link) return;
  const roots = (workspace.workspaceFolders ?? [])
    .filter(({ uri }) => uri.scheme === 'file' && !uri.authority)
    .map(({ uri }) => uri.fsPath);
  if (!workspace.isTrusted || env.remoteName || roots.length === 0) {
    void window.showWarningMessage('请在受信任的本地工作区中打开文件路径。');
    return;
  }

  try {
    const located = await resolveWorkspaceChatLink(roots, link.relativePath);
    if (!located) {
      void window.showWarningMessage('无法在工作区内唯一定位该文件。');
      return;
    }
    const document = await workspace.openTextDocument(Uri.file(located));
    // 模型给出的行号可能已过时，定位范围最多到文档末行。
    let selection: Range | undefined;
    if (link.line !== undefined) {
      const start = Math.min(link.line, document.lineCount) - 1;
      const end = Math.min(link.endLine ?? link.line, document.lineCount) - 1;
      selection = new Range(start, 0, end, link.endLine === undefined ? 0 : document.lineAt(end).text.length);
    }
    await window.showTextDocument(document, { selection });
  } catch {
    void window.showWarningMessage('无法在编辑器中打开该文件。');
  }
}

/** 浏览器剪贴板不可用时，使用 VS Code 宿主的剪贴板接口。 */
export async function copyChatCode(text: string): Promise<void> {
  try {
    await env.clipboard.writeText(text);
    void window.showInformationMessage('已复制代码。');
  } catch {
    void window.showWarningMessage('无法复制代码。');
  }
}
