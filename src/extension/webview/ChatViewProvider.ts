import type { Uri, WebviewView, WebviewViewProvider } from 'vscode';
import type { HostToWebviewMessage } from '../../shared/protocol/chat.ts';
import type { ChatConversation } from '../chat/ChatConversation.ts';
import { pickWorkspaceChatFiles, WorkspaceChatFileError } from '../chat/WorkspaceChatFiles.ts';
import { copyChatCode, openChatExternalLink, openChatWorkspaceFile } from './chatMessageActions.ts';
import { readChatRequest } from './readChatRequest.ts';
import { renderChatPage } from './renderChatPage.ts';

/** 负责聊天 Webview 的装载、消息路由和视图生命周期。会话状态由 ChatConversation 持有。 */
export class ChatViewProvider implements WebviewViewProvider {
  private view: WebviewView | undefined;
  private pickingFiles = false;
  private configuringApiKey = false;
  private confirmingExternalLink = false;
  private sessionVersion = 0;
  private readonly assetsRoot: Uri;
  private readonly conversation: ChatConversation;
  private readonly configureApiKey?: () => Promise<void>;

  /**
   * @param assetsRoot 构建好的 Webview 资源目录。
   * @param conversation 由扩展宿主持有的单会话实例。
   * @param configureApiKey Harness 模式的宿主设置入口；Webview 不接收密钥。
   */
  constructor(assetsRoot: Uri, conversation: ChatConversation, configureApiKey?: () => Promise<void>) {
    this.assetsRoot = assetsRoot;
    this.conversation = conversation;
    this.configureApiKey = configureApiKey;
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

  /** 将已校验的请求路由给宿主会话。未识别的请求只会收到当前快照。 */
  private async handleMessage(raw: unknown): Promise<void> {
    const request = readChatRequest(raw);
    switch (request?.type) {
      case 'submit':
        await this.conversation.submit(request.requestId, request.prompt, () => this.publishState());
        return;
      case 'decidePermission':
        await this.conversation.decidePermission(request.authorizationId, request.allow, () => this.publishState());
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
      case 'openExternal':
        await this.confirmExternalLink(request.url);
        return;
      case 'openFile':
        await openChatWorkspaceFile(request.path);
        return;
      case 'copyCode':
        await copyChatCode(request.text);
        return;
      case 'removeFile':
        this.conversation.removeFile(request.fileId);
        break;
      case 'setModel':
        this.conversation.setModel(request.modelId);
        break;
      case 'setPermission':
        this.conversation.setPermission(request.mode);
        break;
      case 'newSession':
        if (this.conversation.startNewSession()) this.sessionVersion += 1;
        break;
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
    if (!this.configureApiKey || this.configuringApiKey || this.conversation.busy) return;
    this.configuringApiKey = true;
    try {
      await this.configureApiKey();
    } finally {
      this.configuringApiKey = false;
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
  private publishState(): void {
    if (!this.view) {
      return;
    }

    const message: HostToWebviewMessage = { type: 'state', state: this.conversation.snapshot };
    void Promise.resolve(this.view.webview.postMessage(message)).catch(() => undefined);
  }
}
