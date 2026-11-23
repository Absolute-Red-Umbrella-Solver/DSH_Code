import * as vscode from 'vscode';
import {
  clearHarnessApiKey,
  normalizeHarnessApiKey,
  readStoredHarnessApiKey,
  storeHarnessApiKey,
} from './harnessCredentials.ts';

const INVALID_KEY_MESSAGE = '请输入有效的 DeepSeek API Key。';

/**
 * 从聊天侧栏打开 VS Code 原生密码框，输入不会经过 Webview。
 * @param secrets 当前扩展的安全存储。替换时不预填旧密钥，取消则不写入。
 */
export async function configureHarnessApiKey(secrets: vscode.SecretStorage): Promise<void> {
  if (!canManageApiKey()) return;
  try {
    const replacing = (await readStoredHarnessApiKey(secrets)) !== undefined;
    const input = await vscode.window.showInputBox({
      title: replacing ? '替换 DeepSeek API Key' : '设置 DeepSeek API Key',
      placeHolder: 'DeepSeek API Key',
      prompt: 'DeepSeek 官方服务',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => normalizeHarnessApiKey(value) ? undefined : INVALID_KEY_MESSAGE,
    });
    if (input === undefined) return;
    if (!(await storeHarnessApiKey(secrets, input))) {
      void vscode.window.showErrorMessage(INVALID_KEY_MESSAGE);
      return;
    }
    void vscode.window.showInformationMessage(replacing ? 'DeepSeek API Key 已替换。' : 'DeepSeek API Key 已保存。');
  } catch {
    // 存储服务的原始错误可能携带输入，不用于通知。
    void vscode.window.showErrorMessage('无法保存 DeepSeek API Key，请检查 VS Code 的安全存储。');
  }
}

/** 允许用户明确恢复为环境变量模式；删除之前由宿主界面确认。 */
export async function removeSavedHarnessApiKey(secrets: vscode.SecretStorage): Promise<void> {
  if (!canManageApiKey()) return;
  try {
    if ((await readStoredHarnessApiKey(secrets)) === undefined) {
      void vscode.window.showInformationMessage('没有已保存的 DeepSeek API Key。');
      return;
    }
    const remove = '清除';
    const selection = await vscode.window.showWarningMessage('清除已保存的 DeepSeek API Key？', { modal: true }, remove);
    if (selection !== remove) return;
    await clearHarnessApiKey(secrets);
    void vscode.window.showInformationMessage('已清除保存的 DeepSeek API Key。');
  } catch {
    void vscode.window.showErrorMessage('无法清除 DeepSeek API Key，请检查 VS Code 的安全存储。');
  }
}

/** 与 SDK 保持相同的本地桌面与工作区信任要求。 */
function canManageApiKey(): boolean {
  if (vscode.env.uiKind !== vscode.UIKind.Desktop || vscode.env.remoteName) {
    void vscode.window.showErrorMessage('请在本地桌面版 VS Code 中管理 DeepSeek API Key。');
    return false;
  }
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage('请先信任当前工作区，再管理 DeepSeek API Key。');
    return false;
  }
  return true;
}
