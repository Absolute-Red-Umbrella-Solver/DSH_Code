import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { RelativePattern, window, workspace, type QuickPickItem, type Uri } from 'vscode';
import type { ChatAttachment } from '../../shared/protocol/chat.ts';
import { readWorkspaceChatFile, WorkspaceChatFileError } from './readWorkspaceChatFile.ts';

export { WorkspaceChatFileError } from './readWorkspaceChatFile.ts';

/** 最多枚举 2,000 个候选，避免在大型工作区阻塞 VS Code 列表。 */
const MAX_CANDIDATES = 2_000;
const WORKSPACE_FILE_EXCLUDES = '**/{.git,node_modules}/**';

/** 读取闭包留在宿主内部。发送快照时只应传输 ChatAttachment 字段。 */
export type ConversationFile = ChatAttachment & { readonly read: () => Promise<string> };

type WorkspaceFileItem = QuickPickItem & {
  readonly uri: Uri;
  readonly root: Uri;
  readonly path: string;
};

/**
 * 在 VS Code 原生列表中选择一批工作区文件。
 * @returns 文件展示信息与延迟读取函数。关闭选择器时返回 undefined。
 * @throws WorkspaceChatFileError 工作区未受信任、没有本地工作区或无法列出文件时。
 */
export async function pickWorkspaceChatFiles(): Promise<readonly ConversationFile[] | undefined> {
  requireWorkspaceTrust();
  if (!workspace.workspaceFolders?.some((folder) => isLocalFile(folder.uri))) {
    throw new WorkspaceChatFileError('请先打开本地工作区文件夹。');
  }
  const candidates = await findWorkspaceFileItems();
  if (candidates.length === 0) {
    throw new WorkspaceChatFileError('当前工作区没有可选文件。');
  }
  const picked = await window.showQuickPick(candidates, {
    canPickMany: true,
    matchOnDescription: true,
    title: '添加工作区文件',
    placeHolder: '搜索工作区文件',
  });
  if (!picked) {
    return undefined;
  }
  requireWorkspaceTrust();
  return picked.map(createConversationFile);
}

/** 枚举本地工作区候选，避免依赖和版本控制目录占满列表，并确认每个候选的工作区归属。 */
async function findWorkspaceFileItems(): Promise<WorkspaceFileItem[]> {
  try {
    const items = new Map<string, WorkspaceFileItem>();
    for (const folder of workspace.workspaceFolders ?? []) {
      if (!isLocalFile(folder.uri)) {
        continue;
      }
      const matches = await workspace.findFiles(
        new RelativePattern(folder, '**/*'),
        WORKSPACE_FILE_EXCLUDES,
        MAX_CANDIDATES - items.size,
      );
      for (const uri of matches) {
        const item = createWorkspaceFileItem(uri);
        if (item) {
          items.set(uri.toString(), item);
        }
      }
      if (items.size >= MAX_CANDIDATES) {
        break;
      }
    }
    return [...items.values()].sort((first, second) => first.path.localeCompare(second.path));
  } catch {
    throw new WorkspaceChatFileError('无法列出工作区文件，请稍后重试。');
  }
}

/** 从 VS Code 搜索结果提取本地文件和工作区相对显示路径。多根工作区以文件夹名称区分。 */
function createWorkspaceFileItem(uri: Uri): WorkspaceFileItem | undefined {
  const folder = workspace.getWorkspaceFolder(uri);
  if (!folder || !isLocalFile(uri) || !isLocalFile(folder.uri)) {
    return undefined;
  }
  const name = basename(uri.fsPath);
  const child = relative(folder.uri.fsPath, uri.fsPath);
  if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) {
    return undefined;
  }
  const relativePath = child.split(sep).join('/');
  const path = (workspace.workspaceFolders?.length ?? 0) > 1
    ? `${folder.name}/${relativePath}`
    : relativePath;
  const parent = path.slice(0, path.lastIndexOf('/') + 1);
  return { label: name, description: parent || undefined, uri, root: folder.uri, path };
}

/** 为所选文件生成稳定的宿主 ID，并将可信状态和工作区归属检查延迟到真正读取之前。 */
function createConversationFile(item: WorkspaceFileItem): ConversationFile {
  const id = createHash('sha256').update(item.uri.toString()).digest('hex');
  return {
    id,
    name: item.label,
    path: item.path,
    read: async () => {
      requireWorkspaceTrust();
      const folder = workspace.getWorkspaceFolder(item.uri);
      if (!folder || folder.uri.toString() !== item.root.toString()) {
        throw new WorkspaceChatFileError('文件已不属于原工作区文件夹，请重新选择。');
      }
      return readWorkspaceChatFile(item.root.fsPath, item.uri.fsPath);
    },
  };
}

/** 文件附件会被用于模型请求，所以选择和读取两个入口都要求工作区受信任。 */
function requireWorkspaceTrust(): void {
  if (!workspace.isTrusted) {
    throw new WorkspaceChatFileError('请在受信任的工作区中使用文件附件。');
  }
}

/** 仅接受不带远程主机地址的本地文件 URI。 */
function isLocalFile(uri: Uri): boolean {
  return uri.scheme === 'file' && !uri.authority;
}
