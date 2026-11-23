import * as vscode from 'vscode';
import { ChatConversation } from './extension/chat/ChatConversation.ts';
import { runDemoPrompt } from './extension/chat/runDemoPrompt.ts';
import { HarnessConversationRunner } from './extension/harness/HarnessConversationRunner.ts';
import { configureHarnessApiKey, removeSavedHarnessApiKey } from './extension/harness/harnessApiKeyPrompt.ts';
import { readHarnessWorkerEnvironment } from './extension/harness/harnessCredentials.ts';
import { readHarnessLaunch } from './extension/harness/readHarnessLaunch.ts';
import { ChatViewProvider } from './extension/webview/ChatViewProvider.ts';

let runner: HarnessConversationRunner | undefined;

/**
 * 组装 SDK 会话或显式选用的本地演示，并向 VS Code 注册辅助侧栏。
 * @param context VS Code 提供的扩展上下文，负责定位资源并回收视图注册。
 */
export function activate(context: vscode.ExtensionContext): void {
  const conversation = createConversation(context);
  const assetsRoot = vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview');
  const configureApiKey = conversation.snapshot.runtime === 'harness'
    ? () => configureHarnessApiKey(context.secrets)
    : undefined;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'dshCode.chat',
      new ChatViewProvider(assetsRoot, conversation, configureApiKey),
      // 切换视图时保留当前草稿和等待用户确认的交互。
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('dshCode.clearApiKey', () => removeSavedHarnessApiKey(context.secrets)),
  );
}

/** 扩展退出时先通知工作进程关闭 SDK，再结束当前会话。 */
export async function deactivate(): Promise<void> {
  await runner?.dispose();
  runner = undefined;
}

function createConversation(context: vscode.ExtensionContext): ChatConversation {
  const settings = vscode.workspace.getConfiguration('dshCode');
  if (settings.inspect<string>('runtime')?.globalValue === 'demo') {
    return new ChatConversation(runDemoPrompt);
  }

  const sdkRunner = new HarnessConversationRunner(() => {
    if (vscode.env.uiKind !== vscode.UIKind.Desktop || vscode.env.remoteName) {
      throw new Error('Harness SDK 目前仅支持本地桌面版 VS Code。');
    }
    if (!vscode.workspace.isTrusted) {
      throw new Error('请先信任当前工作区，再使用 Harness SDK。');
    }
    const storage = context.storageUri ?? context.globalStorageUri;
    if (storage.scheme !== 'file' && storage.scheme !== 'vscode-userdata') {
      throw new Error('Harness SDK 需要本地 VS Code 数据存储目录。');
    }

    const userSettings = vscode.workspace.getConfiguration('dshCode');
    return readHarnessLaunch({
      extensionPath: context.extensionUri.fsPath,
      storagePath: storage.fsPath,
      // 仅信任用户级设置，仓库不能通过 .vscode/settings.json 选择可执行文件。
      nodeExecutable: userSettings.inspect<string>('harness.nodeExecutable')?.globalValue,
      cliEntry: userSettings.inspect<string>('harness.cliEntry')?.globalValue,
    });
  }, () => readHarnessWorkerEnvironment(context.secrets));
  runner = sdkRunner;
  return new ChatConversation(sdkRunner.run, {
    runtime: 'harness',
    resetRuntimeSession: () => sdkRunner.resetSession(),
  });
}
