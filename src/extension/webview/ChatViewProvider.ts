import { window, type Uri, type WebviewView, type WebviewViewProvider } from 'vscode';
import type {
  EditorContextAction, HostToWebviewMessage, WorkspaceToolPolicyChange, WorkspaceToolScope,
} from '../../shared/protocol/chat.ts';
import type { ChatConversation } from '../chat/ChatConversation.ts';
import { createEditorChatFile } from '../chat/EditorChatContext.ts';
import { pickWorkspaceChatFiles, WorkspaceChatFileError } from '../chat/WorkspaceChatFiles.ts';
import { copyChatCode, openChatExternalLink, openChatWorkspaceFile } from './chatMessageActions.ts';
import { readChatRequest } from './readChatRequest.ts';
import { renderChatPage } from './renderChatPage.ts';
import type { TurnReviewActions } from './turnReviewActions.ts';

const EDITOR_DRAFTS = {
  explainSelection: { source: 'selection', prompt: '请解释引用的代码选区。' },
  reviewFile: { source: 'activeFile', prompt: '请审阅引用的文件，指出值得修正的问题。' },
  suggestSelection: { source: 'selection', prompt: '请为引用的代码选区给出修复建议。' },
} as const satisfies Record<EditorContextAction, { source: 'selection' | 'activeFile'; prompt: string }>;

type HostSettings = {
  readonly configureApiKey?: () => Promise<void>;
  readonly configureWorkspaceTools?: (canApply: () => boolean, change?: WorkspaceToolPolicyChange) => Promise<void>;
  readonly readWorkspaceToolPolicy?: () => WorkspaceToolScope;
};

/** 负责聊天 Webview 的装载、消息路由和视图生命周期。会话状态由 ChatConversation 持有。 */
export class ChatViewProvider implements WebviewViewProvider {
  private view: WebviewView | undefined;
  private pickingFiles = false;
  private configuringApiKey = false;
  private configuringWorkspaceTools = false;
  private confirmingExternalLink = false;
  private sessionVersion = 0;
  private readonly assetsRoot: Uri;
  private readonly conversation: ChatConversation;
  private readonly settings: HostSettings;
  private turnReview?: TurnReviewActions;

  /**
   * @param assetsRoot 构建好的 Webview 资源目录。
   * @param conversation 由扩展宿主持有的单会话实例。
   * @param settings Harness 模式的宿主设置入口；Webview 不接收密钥或直接更改工具权限。
   */
  constructor(assetsRoot: Uri, conversation: ChatConversation, settings: HostSettings = {}) {
    this.assetsRoot = assetsRoot;
    this.conversation = conversation;
    this.settings = settings;
  }

  setTurnReview(actions: TurnReviewActions): void {
    this.turnReview = actions;
  }

  /**
   * 配置本地资源范围并绑定视图监听器。先注册消息监听，再载入页面，确保能收到初始化握手。
   * @param view VS Code 当前交给扩展托管的侧边栏视图。
   */
  resolveWebviewView(view: WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.assetsRoot] };

    const messages = view.webview.onDidReceiveMessage((raw: unknown) => {
      if (this.view === view) {
        void this.handleMessage(raw);
      }
    });
    const close = view.onDidDispose(() => {
      messages.dispose();
      close.dispose();
      if (this.view === view) {
        this.view = undefined;
      }
    });
    view.webview.html = renderChatPage(view.webview, this.assetsRoot);
  }

  /** 从原生命令或快捷操作登记一个文件，丢弃属于旧会话的异步结果。 */
  async attachEditorContext(
    source: Parameters<typeof createEditorChatFile>[0], uri?: Uri, draft?: string,
  ): Promise<boolean> {
    if (this.conversation.busy) {
      if (!draft) void window.showWarningMessage('当前对话正在处理消息。');
      return false;
    }

    const version = this.sessionVersion;
    try {
      const file = await createEditorChatFile(source, uri);
      if (version !== this.sessionVersion || this.conversation.busy) return false;
      const added = this.conversation.addFiles([file]);
      this.publishState();
      if (added && draft) this.post({ type: 'editorDraft', prompt: draft });
      if (!added && !draft && this.conversation.snapshot.error) {
        void window.showWarningMessage(this.conversation.snapshot.error);
      }
      return added;
    } catch (error) {
      if (version === this.sessionVersion && !this.conversation.busy) {
        const reason = error instanceof WorkspaceChatFileError ? error.message : '无法引用编辑器内容。';
        this.conversation.reportFileError(reason);
        this.publishState();
        if (!draft) void window.showWarningMessage(reason);
      }
      return false;
    }
  }

  /** 将已校验的请求路由给宿主会话，忽略未知消息。 */
  private async handleMessage(raw: unknown): Promise<void> {
    const request = readChatRequest(raw);
    if (!request) return;
    switch (request.type) {
      case 'ready':
        this.post({ type: 'ready', capabilities: { toolActivity: this.conversation.snapshot.runtime === 'harness' } });
        break;
      case 'submit':
        await this.conversation.submit(request.requestId, request.prompt,
          () => this.publishState(), (update) => this.post(update), request.images);
        return;
      case 'retry':
        await this.conversation.retry(request.requestId, request.failedRequestId,
          () => this.publishState(), (update) => this.post(update));
        return;
      case 'decidePermission':
        await this.conversation.decidePermission(request.authorizationId, request.allow, () => this.publishState());
        return;
      case 'decideToolApproval':
        this.conversation.decideToolApproval(request.approvalId, request.decision, () => this.publishState());
        return;
      case 'answerToolQuestion':
        this.conversation.respondToQuestion(request.questionId, request.response, () => this.publishState());
        return;
      case 'cancel':
        this.conversation.cancel(request.requestId, () => this.publishState());
        return;
      case 'pickFiles':
        await this.pickFiles();
        return;
      case 'configureApiKey':
        await this.openApiKeySettings();
        return;
      case 'configureWorkspaceTools':
        await this.openWorkspaceToolSettings();
        return;
      case 'setWorkspaceToolPolicy':
        await this.openWorkspaceToolSettings(request);
        return;
      case 'openExternal':
        await this.confirmExternalLink(request.url);
        return;
      case 'openFile':
        await openChatWorkspaceFile(request.path);
        return;
      case 'openTurnDiff':
        await this.turnReview?.openDiff(request.reviewId, request.path);
        return;
      case 'revertTurn':
        await this.turnReview?.revert(request.reviewId);
        return;
      case 'copyCode':
        await copyChatCode(request.text);
        return;
      case 'prepareEditorContext': {
        const { source, prompt } = EDITOR_DRAFTS[request.action];
        await this.attachEditorContext(source, undefined, prompt);
        return;
      }
      case 'openAttachment':
        try {
          await this.conversation.openAttachment(request.fileId);
        } catch (error) {
          const reason = error instanceof WorkspaceChatFileError ? error.message : '无法定位该附件。';
          void window.showWarningMessage(reason);
        }
        return;
      case 'removeFile':
        this.conversation.removeFile(request.fileId);
        break;
      case 'setModel':
        this.conversation.setModel(request.modelId);
        break;
      case 'setReasoningEffort':
        this.conversation.setReasoningEffort(request.effort);
        break;
      case 'setPermission':
        this.conversation.setPermission(request.mode);
        break;
      case 'newSession': {
        const accepted = this.conversation.startNewSession();
        if (accepted) this.sessionVersion += 1;
        this.publishState();
        this.post({ type: 'newSessionResult', requestId: request.requestId, accepted });
        return;
      }
    }
    this.publishState();
  }

  /** 确认框存在时忽略重复点击。 */
  private async confirmExternalLink(url: string): Promise<void> {
    if (this.confirmingExternalLink) return;
    this.confirmingExternalLink = true;
    try {
      await openChatExternalLink(url);
    } finally {
      this.confirmingExternalLink = false;
    }
  }

  /** 空闲时只打开一个宿主密码框，避免快速连点导致重复写入。 */
  private async openApiKeySettings(): Promise<void> {
    const { configureApiKey } = this.settings;
    if (!configureApiKey || this.configuringApiKey || this.conversation.busy) return;
    this.configuringApiKey = true;
    try {
      await configureApiKey();
    } finally {
      this.configuringApiKey = false;
    }
  }

  /** 原生确认结束时，忽略来自旧界面、旧会话或忙碌期间的请求。 */
  async openWorkspaceToolSettings(change?: WorkspaceToolPolicyChange): Promise<void> {
    const { configureWorkspaceTools } = this.settings;
    if (!configureWorkspaceTools || this.configuringWorkspaceTools || this.conversation.busy
      || this.conversation.snapshot.runtime !== 'harness'
      || this.settings.readWorkspaceToolPolicy?.().mode === 'isolated') return;
    this.configuringWorkspaceTools = true;
    const version = this.sessionVersion;
    const view = this.view;
    try {
      await configureWorkspaceTools(
        () => view === this.view && version === this.sessionVersion && !this.conversation.busy, change,
      );
    } finally {
      this.configuringWorkspaceTools = false;
      this.publishState();
    }
  }

  /** 打开宿主文件选择器，丢弃取消操作和已经离开的会话的结果。 */
  private async pickFiles(): Promise<void> {
    if (this.pickingFiles || this.conversation.busy) return;
    this.pickingFiles = true;
    const version = this.sessionVersion;
    try {
      const files = await pickWorkspaceChatFiles();
      if (files && version === this.sessionVersion) this.conversation.addFiles(files);
    } catch (error) {
      if (version === this.sessionVersion) {
        const reason = error instanceof WorkspaceChatFileError ? error.message : '无法选择项目文件。';
        this.conversation.reportFileError(reason);
      }
    } finally {
      this.pickingFiles = false;
      this.publishState();
    }
  }

  /** 向当前视图发送会话快照。视图隐藏或销毁后会在下次握手时重新同步。 */
  publishState(): void {
    const state = this.conversation.snapshot;
    const workspaceToolPolicy = this.settings.readWorkspaceToolPolicy?.();
    this.post({ type: 'state', state: workspaceToolPolicy ? { ...state, workspaceToolPolicy } : state });
  }

  private post(message: HostToWebviewMessage): void {
    if (this.view) void Promise.resolve(this.view.webview.postMessage(message)).catch(() => undefined);
  }
}
