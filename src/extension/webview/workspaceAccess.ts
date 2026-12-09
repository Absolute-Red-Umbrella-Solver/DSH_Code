import { realpathSync } from 'node:fs';
import { env, UIKind, workspace } from 'vscode';
import { isWriteToolName, type ToolApprovalName } from '../../shared/protocol/toolApproval.ts';
import { isLocalWorkspacePath } from '../harness/workspace/workspaceFiles.ts';
import { readWorkspaceToolSettings } from './workspaceToolSettings.ts';

/** 与 Harness 启动时使用相同的规范路径，只接受受信任的本机首根。 */
export function currentWorkspaceRoot(): string | undefined {
  const uri = workspace.workspaceFolders?.[0]?.uri;
  if (env.uiKind !== UIKind.Desktop || env.remoteName || !workspace.isTrusted
    || uri?.scheme !== 'file' || uri.authority || !isLocalWorkspacePath(uri.fsPath)) return;
  try {
    const root = realpathSync.native(uri.fsPath);
    if (isLocalWorkspacePath(root)) return root;
  } catch {
    // 工作区已移除或路径不可访问。
  }
}

/** 以申请和批准时的首根、信任状态和用户设置为准。 */
export function canApproveWorkspaceTool(root: string, tool: ToolApprovalName): boolean {
  if (currentWorkspaceRoot() !== root) return false;
  const settings = readWorkspaceToolSettings();
  return isWriteToolName(tool) ? settings.writeEnabled : settings.commandEnabled;
}
