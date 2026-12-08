import { realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { commands, Uri, window, workspace, type TextDocumentContentProvider } from 'vscode';
import { isTurnChangePath, isTurnReviewId } from '../../shared/protocol/turnChanges.ts';
import type { ChatConversation } from '../chat/ChatConversation.ts';
import { workspaceSnapshotRoot } from '../harness/readHarnessLaunch.ts';
import { TurnSnapshotStore } from '../harness/snapshots/turnSnapshots.ts';
import { isLocalWorkspacePath } from '../harness/workspace/workspaceFiles.ts';

export const SNAPSHOT_SCHEME = 'dsh-snapshot';
const REVERT_CONFIRMATION = '撤销修改';

/** 在用户批准前检查目标对应的本机编辑器缓冲区。 */
export function approveWorkspaceTargets(root: string, paths: readonly string[]): boolean {
  if (currentWorkspaceRoot() !== root) {
    void window.showWarningMessage('工作区范围已变更。请重新提交本轮请求。');
    return false;
  }
  const dirty = paths.find((path) => isDirtyDocument(resolve(root, path)));
  if (dirty) {
    void window.showWarningMessage(`文件 ${dirty} 有未保存修改。请保存后重新提交。`);
    return false;
  }
  if (!paths.length && workspace.textDocuments.some((doc) => {
    if (!doc.isDirty || doc.uri.scheme !== 'file' || doc.uri.authority || !isLocalWorkspacePath(doc.uri.fsPath)) return false;
    return isTurnChangePath(relative(root, localPath(doc.uri.fsPath)).replaceAll('\\', '/'));
  })) {
    void window.showWarningMessage('审批目标尚未确认，且工作区有未保存修改。请保存后重新提交。');
    return false;
  }
  return true;
}

/** 为原生 diff 与确认撤销提供限定在当前受信任本地首根的入口。 */
export class TurnReviewActions implements TextDocumentContentProvider {
  private readonly storagePath: string;
  private readonly conversation: ChatConversation;
  private readonly publish: () => void;
  private confirmingRevert = false;

  constructor(storagePath: string, conversation: ChatConversation, publish: () => void) {
    this.storagePath = storagePath;
    this.conversation = conversation;
    this.publish = publish;
  }

  async provideTextDocumentContent(uri: Uri): Promise<string> {
    const root = currentWorkspaceRoot();
    const path = uri.path.slice(1);
    if (root && uri.scheme === SNAPSHOT_SCHEME && isTurnReviewId(uri.authority) && isTurnChangePath(path)) {
      const original = await this.store(root).readBefore(uri.authority, path);
      if (original !== undefined) return original;
    }
    throw new Error('此变更快照不可用。');
  }

  async openDiff(reviewId?: string, path?: string): Promise<void> {
    try {
      const root = currentWorkspaceRoot();
      if (!root) {
        void window.showWarningMessage('请在受信任的本地工作区打开变更审阅。');
        return;
      }
      const store = this.store(root);
      const review = reviewId ? await store.read(reviewId) : await store.latest();
      if (!review) {
        void window.showInformationMessage('此轮快照已过期，或当前工作区还没有变更记录。');
        return;
      }
      const chosenPath = path ?? (review.files.length === 1
        ? review.files[0].path
        : await window.showQuickPick(review.files.map((file) => file.path), { placeHolder: '选择要查看变更的文件' }));
      if (!chosenPath || currentWorkspaceRoot() !== root) return;
      const target = await store.diffTarget(review.id, chosenPath);
      if (!target || currentWorkspaceRoot() !== root) {
        void window.showWarningMessage('无法在当前工作区打开此变更文件。');
        return;
      }
      if (target.changedSinceWrite || isDirtyDocument(target.absolutePath)) {
        void window.showWarningMessage('文件在本轮写入后已有其他修改，右侧显示当前版本。');
      }
      const before = Uri.from({ scheme: SNAPSHOT_SCHEME, authority: review.id, path: `/${chosenPath}` });
      await workspace.openTextDocument(before);
      if (currentWorkspaceRoot() !== root) return;
      await commands.executeCommand('vscode.diff', before, Uri.file(target.absolutePath), `${chosenPath}（修改前 ↔ 当前）`);
    } catch {
      void window.showWarningMessage('无法读取变更快照。');
    }
  }

  async revert(reviewId?: string): Promise<void> {
    if (this.confirmingRevert) return;
    if (this.conversation.busy) {
      void window.showWarningMessage('请等待当前轮次结束后撤销。');
      return;
    }
    this.confirmingRevert = true;
    try {
      const root = currentWorkspaceRoot();
      if (!root) {
        void window.showWarningMessage('请在受信任的本地工作区撤销修改。');
        return;
      }
      const store = this.store(root);
      const review = reviewId ? await store.read(reviewId) : await store.latest();
      if (!review || review.reverted) {
        void window.showInformationMessage('没有可撤销的变更。此轮可能已撤销或快照已过期。');
        return;
      }
      const paths = review.files.map((file) => file.path).join('\n');
      const confirmed = await window.showWarningMessage(
        `撤销本轮对 ${review.files.length} 个文件的修改？`,
        { modal: true, detail: `${paths}\n\n仅恢复仍与模型写入结果一致的文件。仍未改动的本轮新建文件会被移除。` },
        REVERT_CONFIRMATION,
      );
      if (confirmed !== REVERT_CONFIRMATION || currentWorkspaceRoot() !== root) return;
      const result = await this.conversation.runWorkspaceMaintenance(async () => {
        const result = await store.revert(review.id, (absolutePath) =>
          currentWorkspaceRoot() !== root || isDirtyDocument(absolutePath));
        this.conversation.markTurnReverted(review.id);
        this.publish();
        return result;
      });
      if (!result) {
        void window.showWarningMessage('当前对话开始了新的轮次，请结束后再撤销。');
        return;
      }
      if (result.skipped.length) {
        const detail = result.skipped.map(({ path, reason }) => `${path}（${reason}）`).join('\n');
        void window.showWarningMessage(`已恢复 ${result.restored.length} 个文件，跳过 ${result.skipped.length} 个文件。`, {
          modal: true, detail,
        });
      } else {
        void window.showInformationMessage(`已恢复 ${result.restored.length} 个文件。请在编辑器中重新加载文件。`);
      }
    } catch {
      void window.showWarningMessage('撤销未完成。请检查工作区与快照目录。');
    } finally {
      this.confirmingRevert = false;
    }
  }

  private store(root: string): TurnSnapshotStore {
    return new TurnSnapshotStore(workspaceSnapshotRoot(this.storagePath), root);
  }
}

function currentWorkspaceRoot(): string | undefined {
  const uri = workspace.workspaceFolders?.[0]?.uri;
  if (!workspace.isTrusted || !uri || uri.scheme !== 'file' || uri.authority || !isLocalWorkspacePath(uri.fsPath)) return;
  try {
    // 与 worker 的异步 realpath 使用同一种解析方式，Windows 盘符大小写也保持一致。
    const root = realpathSync.native(uri.fsPath);
    if (isLocalWorkspacePath(root)) return root;
  } catch {
    // 工作区已移除或路径不可访问。
  }
}

function isDirtyDocument(absolutePath: string): boolean {
  const target = pathKey(absolutePath);
  return workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.scheme === 'file' && !doc.uri.authority
    && isLocalWorkspacePath(doc.uri.fsPath) && pathKey(localPath(doc.uri.fsPath)) === target);
}

function localPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}
