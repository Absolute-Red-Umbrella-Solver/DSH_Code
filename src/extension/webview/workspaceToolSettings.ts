import { ConfigurationTarget, env, UIKind, window, workspace } from 'vscode';
import type { WorkspaceToolPolicyChange } from '../../shared/protocol/chat.ts';
import { isLocalWorkspacePath } from '../harness/workspace/workspaceFiles.ts';

const SETTINGS = {
  'workspace.write': {
    label: '文件写入',
    detail: '下一轮可以请求修改受信任的本地首个工作区文件夹。每次写入仍需单独审批。',
  },
  'workspace.command': {
    label: '命令执行',
    detail: '下一轮可以请求执行命令，每次仍需单独审批。命令从工作区启动，以本机用户权限运行，不受文件或网络沙箱约束。',
  },
} as const;
type ToolSetting = keyof typeof SETTINGS;
const ENABLE = '开启';

/** 只读用户级权限，工作区配置不能自行扩大工具范围。 */
export function readWorkspaceToolSettings() {
  const settings = workspace.getConfiguration('dshCode');
  return {
    writeEnabled: settings.inspect<boolean>('workspace.write')?.globalValue === true,
    commandEnabled: settings.inspect<boolean>('workspace.command')?.globalValue === true,
  };
}

export function affectsWorkspaceToolSettings(affects: (section: string) => boolean): boolean {
  return Object.keys(SETTINGS).some((key) => affects(`dshCode.${key}`));
}

/** 切换用户级审批设置。开启时使用原生确认，保存前复核窗口、会话和当前值。 */
export async function configureWorkspaceTools(
  canApply: () => boolean, change?: WorkspaceToolPolicyChange,
): Promise<void> {
  const root = trustedLocalRoot();
  if (!root || !canApply()) return;
  const selected = change
    ? { key: `workspace.${change.tool}` as const, enabled: !change.enabled }
    : await pickWorkspaceToolSetting();
  if (!selected || !canApply() || trustedLocalRoot() !== root) return;

  const { key, enabled } = selected;
  if (isToolSettingEnabled(key) !== enabled) return;
  if (!enabled) {
    const { label, detail } = SETTINGS[key];
    const choice = await window.showWarningMessage(
      `开启${label}？`, { modal: true, detail: `${detail} 此项为 VS Code 用户设置。` }, ENABLE,
    );
    if (choice !== ENABLE) return;
  }
  if (!canApply() || trustedLocalRoot() !== root || isToolSettingEnabled(key) !== enabled) return;
  try {
    await workspace.getConfiguration('dshCode').update(key, !enabled, ConfigurationTarget.Global);
  } catch {
    void window.showWarningMessage('无法保存 DSH Code 工具权限，请检查 VS Code 用户设置。');
  }
}

function pickWorkspaceToolSetting() {
  const settings = workspace.getConfiguration('dshCode');
  const options = (Object.keys(SETTINGS) as ToolSetting[]).map((key) => {
    const enabled = settings.inspect<boolean>(key)?.globalValue === true;
    const { label } = SETTINGS[key];
    return { key, enabled, label: `${enabled ? '关闭' : ENABLE}${label}`, description: enabled ? '已开启' : '已关闭' };
  });
  return window.showQuickPick(options, { title: 'DSH Code: 工具权限', placeHolder: '选择要更改的权限' });
}

function isToolSettingEnabled(key: ToolSetting): boolean {
  return workspace.getConfiguration('dshCode').inspect<boolean>(key)?.globalValue === true;
}

function trustedLocalRoot(): string | undefined {
  const uri = workspace.workspaceFolders?.[0]?.uri;
  if (env.uiKind === UIKind.Desktop && !env.remoteName && workspace.isTrusted
    && uri?.scheme === 'file' && !uri.authority && isLocalWorkspacePath(uri.fsPath)) return uri.toString();
}
