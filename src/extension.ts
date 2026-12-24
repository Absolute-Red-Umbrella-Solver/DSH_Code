import * as vscode from 'vscode';
import type { ChatRuntime, WorkspaceToolScope } from './shared/protocol/chat.ts';
import { ChatConversation } from './extension/chat/ChatConversation.ts';
import { runDemoPrompt } from './extension/chat/runDemoPrompt.ts';
import { ChatSessionStore } from './extension/chat/sessionStore.ts';
import { formatHarnessDiagnostics } from './extension/harness/formatHarnessDiagnostics.ts';
import { HarnessConversationRunner } from './extension/harness/HarnessConversationRunner.ts';
import { configureHarnessApiKey, removeSavedHarnessApiKey } from './extension/harness/harnessApiKeyPrompt.ts';
import { readHarnessWorkerEnvironment } from './extension/harness/harnessCredentials.ts';
import { HarnessDiagnostics } from './extension/harness/harnessDiagnostics.ts';
import { configureHarnessRuntime, promptRuntimeOnboarding } from './extension/harness/harnessRuntimeGuide.ts';
import { initialWorkspaceToolScope, readHarnessLaunch } from './extension/harness/readHarnessLaunch.ts';
import { ChatViewProvider } from './extension/webview/ChatViewProvider.ts';
import { approveWorkspaceTargets, SNAPSHOT_SCHEME, TurnReviewActions } from './extension/webview/turnReviewActions.ts';
import { canApproveWorkspaceTool } from './extension/webview/workspaceAccess.ts';
import {
  affectsWorkspaceToolSettings, configureWorkspaceTools, readWorkspaceToolSettings,
} from './extension/webview/workspaceToolSettings.ts';

let disposeSession: (() => Promise<void>) | undefined;

/**
 * 组装 SDK 会话或显式选用的本地演示，并向 VS Code 注册辅助侧栏。
 * @param context VS Code 提供的扩展上下文，负责定位资源并回收视图注册。
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const settings = vscode.workspace.getConfiguration('dshCode');
  const runtime: ChatRuntime = settings.inspect<string>('runtime')?.globalValue === 'demo' ? 'demo' : 'harness';
  const storagePath = localStoragePath(context);
  const diagnostics = new HarnessDiagnostics();
  const readLaunch = runtime === 'harness' ? createHarnessLaunchReader(context, storagePath) : undefined;
  const runner = readLaunch && new HarnessConversationRunner(
    readLaunch, () => readHarnessWorkerEnvironment(context.secrets), diagnostics, approveWorkspaceTargets, canApproveWorkspaceTool,
  );
  const store = storagePath ? new ChatSessionStore(storagePath, runtime, () => {
    void vscode.window.showWarningMessage('无法保存本地聊天记录，请检查 VS Code 数据目录。');
  }) : undefined;
  const readWorkspaceToolPolicy = runner ? (): WorkspaceToolScope => storagePath
    ? initialWorkspaceToolScope(harnessWorkspace())
    : { mode: 'isolated', reason: '当前窗口不支持本地工作区操作。' } : undefined;
  const conversation = new ChatConversation(runner?.run ?? runDemoPrompt, {
    runtime,
    toolScope: readWorkspaceToolPolicy?.(),
    resetRuntimeSession: runner ? () => runner.resetSession() : undefined,
    onTranscriptChanged: (transcript) =>
      store?.save(transcript && { ...transcript, runtimeSession: runner?.resumableSession }),
  });
  await restoreConversation(conversation, store, runner);
  disposeSession = async () => {
    await runner?.dispose();
    // 写入失败由存储回调提示，避免重载被存储错误卡住。
    await store?.flush().catch(() => undefined);
  };

  const assetsRoot = vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview');
  const configureApiKey = runner
    ? () => configureHarnessApiKey(context.secrets)
    : undefined;
  const provider = new ChatViewProvider(assetsRoot, conversation, {
    configureApiKey, configureWorkspaceTools: runner ? configureWorkspaceTools : undefined,
    readWorkspaceToolPolicy,
  });
  if (runner && storagePath) {
    const review = new TurnReviewActions(storagePath, conversation, () => provider.publishState());
    provider.setTurnReview(review);
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, review),
      vscode.commands.registerCommand('dshCode.openTurnDiff', () => review.openDiff()),
      vscode.commands.registerCommand('dshCode.revertTurn', () => review.revert()),
    );
  }
  const attach = async (source: Parameters<typeof provider.attachEditorContext>[0], uri?: vscode.Uri) => {
    if (await provider.attachEditorContext(source, uri)) await vscode.commands.executeCommand('dshCode.chat.focus');
  };
  const diagnosticOutput = vscode.window.createOutputChannel('DSH Code');
  const updateToolScope = () => {
    if (!readWorkspaceToolPolicy) return;
    if (!conversation.busy) conversation.setToolScope(readWorkspaceToolPolicy());
    provider.publishState();
  };

  context.subscriptions.push(
    diagnosticOutput,
    vscode.window.registerWebviewViewProvider(
      'dshCode.chat',
      provider,
      // 切换视图时保留当前草稿和等待用户确认的交互。
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('dshCode.clearApiKey', () => removeSavedHarnessApiKey(context.secrets)),
    vscode.commands.registerCommand('dshCode.configureWorkspaceTools', () => provider.openWorkspaceToolSettings()),
    vscode.commands.registerCommand('dshCode.runDiagnostics', async () => {
      const report = await formatHarnessDiagnostics(diagnostics, readLaunch);
      diagnosticOutput.replace(report);
      diagnosticOutput.show(true);
    }),
    vscode.commands.registerCommand('dshCode.setupRuntime', async () => {
      if (!readLaunch) {
        void vscode.window.showInformationMessage('当前为本地演示模式（dshCode.runtime = demo），无需配置运行环境。');
        return;
      }
      await configureHarnessRuntime(readLaunch, context.extensionUri);
    }),
    vscode.commands.registerCommand('dshCode.attachSelection', () => attach('selection')),
    vscode.commands.registerCommand('dshCode.attachActiveFile', () => attach('activeFile')),
    vscode.commands.registerCommand('dshCode.attachExplorerFile', (uri?: vscode.Uri) => attach('explorerFile', uri)),
    vscode.workspace.onDidGrantWorkspaceTrust(updateToolScope),
    vscode.workspace.onDidChangeWorkspaceFolders(updateToolScope),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (affectsWorkspaceToolSettings((section) => event.affectsConfiguration(section))) updateToolScope();
    }),
  );
  if (readLaunch) void promptRuntimeOnboarding(readLaunch, context.extensionUri);
}

/** 扩展退出时先回收 SDK，再将待保存的聊天记录写入磁盘。 */
export async function deactivate(): Promise<void> {
  await disposeSession?.();
  disposeSession = undefined;
}

/** 先恢复界面记录，再决定是否允许 SDK 续用保存的标识。 */
async function restoreConversation(
  conversation: ChatConversation, store?: ChatSessionStore, runner?: HarnessConversationRunner,
): Promise<void> {
  try {
    const saved = await store?.load();
    if (!saved) return;
    const adopted = saved.runtimeSession ? await runner?.adoptSession(saved.runtimeSession) : undefined;
    conversation.restore(saved, saved.runtimeSession !== undefined && adopted !== true);
  } catch {
    void vscode.window.showWarningMessage('无法恢复本地聊天记录，将打开空白对话。');
  }
}

function localStoragePath(context: vscode.ExtensionContext): string | undefined {
  if (vscode.env.uiKind !== vscode.UIKind.Desktop || vscode.env.remoteName) return;
  const storage = context.storageUri ?? context.globalStorageUri;
  if (!storage.authority && (storage.scheme === 'file' || storage.scheme === 'vscode-userdata')) return storage.fsPath;
}

/** 两个入口共用启动路径解析，诊断不会读凭据或启动 Harness CLI。 */
function createHarnessLaunchReader(context: vscode.ExtensionContext, storagePath?: string) {
  return () => {
    if (vscode.env.uiKind !== vscode.UIKind.Desktop || vscode.env.remoteName) {
      throw new Error('Harness SDK 目前仅支持本地桌面版 VS Code。');
    }
    if (!storagePath) throw new Error('Harness SDK 需要本地 VS Code 数据存储目录。');

    const userSettings = vscode.workspace.getConfiguration('dshCode');
    return readHarnessLaunch({
      extensionPath: context.extensionUri.fsPath,
      storagePath,
      workspace: harnessWorkspace(),
      // 仅信任用户级设置，仓库不能通过 .vscode/settings.json 选择可执行文件。
      nodeExecutable: userSettings.inspect<string>('harness.nodeExecutable')?.globalValue,
      cliEntry: userSettings.inspect<string>('harness.cliEntry')?.globalValue,
    });
  };
}

function harnessWorkspace() {
  return {
    trusted: vscode.workspace.isTrusted,
    ...readWorkspaceToolSettings(),
    folders: (vscode.workspace.workspaceFolders ?? []).map(({ name, uri }) => ({
      name,
      path: uri.scheme === 'file' && !uri.authority ? uri.fsPath : undefined,
    })),
  };
}
