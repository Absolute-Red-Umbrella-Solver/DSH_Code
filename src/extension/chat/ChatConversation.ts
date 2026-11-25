import { randomUUID } from 'node:crypto';
import {
  MAX_CHAT_ATTACHMENTS,
  chatModels,
  type ChatAttachment,
  type ChatModelId,
  type ChatRuntime,
  type ChatState,
  type ContextUsage,
  type PermissionMode,
} from '../../shared/protocol/chat.ts';
import { WorkspaceChatFileError } from './readWorkspaceChatFile.ts';
import type { ConversationFile } from './WorkspaceChatFiles.ts';

/** 执行器收到已经校验的输入，以及宿主在授权后读取的 UTF-8 文本。 */
export type PromptInput = {
  readonly prompt: string;
  readonly modelId: ChatModelId;
  readonly files: readonly { readonly path: string; readonly content: string }[];
};

/** 执行器返回本轮回复及可用指标，或可以直接展示的失败提示。 */
export type PromptResult =
  | { ok: true; answer: string; demo?: true; context?: ContextUsage }
  | { ok: false; error: string; shutdownFailed?: true };

/**
 * @param accept 运行时确认入队后触发，宿主据此保存消息并清除对应草稿。
 * @param resetUsage 运行时改用新上下文时触发，避免继续展示旧会话的用量。
 * @param signal 用户要求停止本轮时中止，执行器须先回收资源再结算。
 */
export type RunPrompt = (
  input: PromptInput,
  accept: () => void,
  resetUsage: () => void,
  signal: AbortSignal,
) => Promise<PromptResult>;

type Turn = {
  readonly requestId: string;
  readonly prompt: string;
  readonly controller: AbortController;
  executorStarted: boolean;
};
type PublishState = () => void;
type ConversationOptions = { runtime?: ChatRuntime; resetRuntimeSession?: () => void };
const UNKNOWN_CONTEXT: ContextUsage = { usedTokens: null, limitTokens: null, source: 'unavailable' };

function initialState(runtime: ChatRuntime): ChatState {
  const model = chatModels(runtime)[0];
  return {
    runtime,
    messages: [],
    status: 'idle',
    attachments: [],
    permissionMode: 'ask',
    modelId: model.id,
    context: 'contextLimit' in model
      ? { usedTokens: 0, limitTokens: model.contextLimit, source: 'estimate' }
      : UNKNOWN_CONTEXT,
  };
}

/**
 * 管理扩展宿主内的一个会话，包括展示快照、模型选项、引用和单轮授权。
 * 忙碌期间锁定设置及引用，授权提示的文件列表与执行器实际收到的内容保持一致。
 */
export class ChatConversation {
  private state: ChatState;
  private files: readonly ConversationFile[] = [];
  private activeTurn: Turn | undefined;
  private readonly runPrompt: RunPrompt;
  private readonly resetRuntimeSession?: () => void;

  /**
   * @param runPrompt 处理一轮已校验输入的执行器，由扩展入口注入。
   * @param options 运行方式及调用方清除旧运行时会话标识的回调。
   */
  constructor(runPrompt: RunPrompt, options: ConversationOptions = {}) {
    this.runPrompt = runPrompt;
    this.resetRuntimeSession = options.resetRuntimeSession;
    this.state = initialState(options.runtime ?? 'demo');
  }

  /** 返回可以跨进程传输的快照。私有文件读取闭包不会放进快照。 */
  get snapshot(): ChatState {
    return this.state;
  }

  get busy(): boolean {
    return this.activeTurn !== undefined;
  }

  /** 演示保留累计用量。SDK 下次发送时使用新模型的独立上下文。 */
  setModel(modelId: ChatModelId): void {
    if (this.busy || this.state.modelId === modelId) return;
    const model = chatModels(this.state.runtime).find((option) => option.id === modelId);
    if (!model) return;
    if ('contextLimit' in model) {
      this.update({ modelId, context: { ...this.state.context, limitTokens: model.contextLimit } });
      return;
    }
    this.resetRuntimeSession?.();
    this.update({ modelId, context: UNKNOWN_CONTEXT });
  }

  /** 设置后续轮次读取项目引用的权限，不改变进行中的授权。 */
  setPermission(permissionMode: PermissionMode): void {
    if (!this.busy) this.update({ permissionMode, error: undefined, status: 'idle' });
  }

  /** 合并由宿主选中的文件。选择超出总上限时保留已有引用，便于重新选择。 */
  addFiles(files: readonly ConversationFile[]): void {
    if (this.busy) return;
    const next = new Map(this.files.map((file) => [file.id, file]));
    for (const file of files) next.set(file.id, file);
    if (next.size > MAX_CHAT_ATTACHMENTS) {
      this.reportFileError(`会话最多可引用 ${MAX_CHAT_ATTACHMENTS} 个文件。`);
      return;
    }
    this.replaceFiles([...next.values()]);
  }

  /** 移除草稿区的一个引用，历史消息中的文件标签保持原样。 */
  removeFile(fileId: string): void {
    if (!this.busy) this.replaceFiles(this.files.filter((file) => file.id !== fileId));
  }

  /** 新会话从默认权限和模型开始。返回是否实际重置，用于丢弃旧文件选择结果。 */
  startNewSession(): boolean {
    if (this.busy) return false;
    this.files = [];
    this.resetRuntimeSession?.();
    this.state = initialState(this.state.runtime);
    return true;
  }

  /** 在空闲时反馈选择文件的失败，避免覆盖正在确认或执行的轮次。 */
  reportFileError(error: string): void {
    if (!this.busy) this.update({ status: 'error', stopped: undefined, error });
  }

  /** 只停止对应的运行中轮次。已启动执行器的轮次须等资源回收后才可继续。 */
  cancel(requestId: string, publish: PublishState): void {
    const turn = this.activeTurn;
    if (!turn || turn.requestId !== requestId || this.state.status !== 'running' || this.state.stopping) return;
    this.update({ stopping: true });
    publish();
    turn.controller.abort();
    // 附件读取还没有启动运行时，迟到的文本可直接丢弃。
    if (!turn.executorStarted) this.stopTurn(turn, false, publish);
  }

  /**
   * 受理提交，根据当前权限直接执行、请求一次确认或拒绝读取。
   * @param requestId Webview 生成的提交标识，用于精确确认草稿。
   * @param prompt 已校验长度并清理首尾空白的输入。
   * @param publish 发布最新快照，等待确认时会结束本次调用。
   */
  async submit(requestId: string, prompt: string, publish: PublishState): Promise<void> {
    if (this.activeTurn?.requestId === requestId || this.state.submission?.id === requestId) {
      publish();
      return;
    }
    if (this.busy) {
      this.update({ submission: { id: requestId, accepted: false } });
      publish();
      return;
    }

    const turn: Turn = { requestId, prompt, controller: new AbortController(), executorStarted: false };
    const hasFiles = this.files.length > 0;
    if (hasFiles && this.state.permissionMode === 'deny') {
      this.rejectTurn(turn, '当前会话禁止读取引用文件。移除引用或切换权限后可重新发送。', publish);
      return;
    }
    this.activeTurn = turn;
    if (hasFiles && this.state.permissionMode === 'ask') {
      this.update({
        status: 'awaitingPermission',
        stopped: undefined,
        error: undefined,
        authorization: { id: randomUUID(), files: this.state.attachments },
      });
      publish();
      return;
    }
    await this.runTurn(turn, publish);
  }

  /**
   * 应用唯一一次的读文件确认。过期或重复的确认只会收到最新快照。
   * @param authorizationId 宿主为本轮确认生成的标识。
   * @param allow 用户是否允许读取显示的文件。
   * @param publish 发布会话状态。
   */
  async decidePermission(authorizationId: string, allow: boolean, publish: PublishState): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || this.state.authorization?.id !== authorizationId) {
      publish();
      return;
    }
    if (!allow) {
      this.rejectTurn(turn, '已拒绝读取引用文件。消息草稿已保留。', publish);
      return;
    }
    await this.runTurn(turn, publish);
  }

  /** 读取获准的引用。收到运行时确认后才保存用户消息并清空草稿。 */
  private async runTurn(turn: Turn, publish: PublishState): Promise<void> {
    this.update({
      status: 'running', activeRequestId: turn.requestId, stopped: undefined, authorization: undefined, error: undefined,
    });
    publish();
    if (this.activeTurn !== turn) return;
    let files: PromptInput['files'];
    try {
      files = await Promise.all(this.files.map(async (file) => ({ path: file.path, content: await file.read() })));
    } catch (error) {
      if (this.activeTurn !== turn) return;
      const reason = error instanceof WorkspaceChatFileError ? error.message : '无法读取引用文件。';
      this.rejectTurn(turn, reason, publish);
      return;
    }
    if (this.activeTurn !== turn) return;

    turn.executorStarted = true;
    const { signal } = turn.controller;
    let accepted = false;
    const accept = () => {
      if (accepted || this.activeTurn !== turn) return;
      accepted = true;
      this.acceptTurn(turn, files);
      publish();
    };
    if (this.state.runtime === 'demo') accept();

    const result = await this.execute({ prompt: turn.prompt, modelId: this.state.modelId, files }, accept, () => {
      if (this.activeTurn !== turn || this.state.runtime !== 'harness' || this.state.context === UNKNOWN_CONTEXT) return;
      this.update({ context: UNKNOWN_CONTEXT });
      publish();
    }, signal);
    if (result.ok && !signal.aborted) accept();
    if (signal.aborted) {
      const error = !result.ok && result.shutdownFailed ? result.error : undefined;
      this.stopTurn(turn, accepted, publish, error);
      return;
    }
    if (!result.ok && !accepted) {
      this.rejectTurn(turn, result.error, publish);
      return;
    }
    if (result.ok) {
      this.finishTurn({
        messages: [...this.state.messages, { role: 'assistant', content: result.answer, demo: result.demo }],
        status: 'idle',
        context: this.state.runtime === 'demo'
          ? this.withEstimate([result.answer])
          : result.context ?? UNKNOWN_CONTEXT,
      }, publish);
    } else {
      this.finishTurn({ status: 'error', error: result.error }, publish);
    }
  }

  /** 在确认本轮入队后，记录当时的引用标签及草稿回执。 */
  private acceptTurn(turn: Turn, files: PromptInput['files']): void {
    const attachmentLabels = this.state.attachments;
    this.update({
      messages: [...this.state.messages, {
        role: 'user',
        content: turn.prompt,
        files: attachmentLabels.length ? attachmentLabels : undefined,
      }],
      context: this.withEstimate([turn.prompt, ...files.map((file) => file.content)]),
      submission: { id: turn.requestId, accepted: true },
    });
  }

  /** 将执行器的意外异常统一转换为可展示的失败结果，避免泄露运行时异常细节。 */
  private async execute(
    input: PromptInput, accept: () => void, resetUsage: () => void, signal: AbortSignal,
  ): Promise<PromptResult> {
    try {
      return await this.runPrompt(input, accept, resetUsage, signal);
    } catch {
      return { ok: false, error: '执行失败，请重试。' };
    }
  }

  /** 拒绝或读取失败时只回传本轮结果，保留草稿及引用以便重试。 */
  private rejectTurn(turn: Turn, error: string, publish: PublishState): void {
    this.finishTurn({
      submission: { id: turn.requestId, accepted: false },
      status: 'error',
      stopped: undefined,
      error,
    }, publish);
  }

  /** 取消只忽略本轮的答复，明确回执是否入队以保留未受理的草稿。 */
  private stopTurn(turn: Turn, accepted: boolean, publish: PublishState, error?: string): void {
    this.finishTurn({
      submission: { id: turn.requestId, accepted },
      status: error ? 'error' : 'idle',
      stopped: error ? undefined : true,
      error,
    }, publish);
  }

  private finishTurn(patch: Partial<ChatState>, publish: PublishState): void {
    this.activeTurn = undefined;
    this.update({ authorization: undefined, activeRequestId: undefined, stopping: undefined, ...patch });
    publish();
  }

  private replaceFiles(files: readonly ConversationFile[]): void {
    this.files = files;
    const attachments: ChatAttachment[] = files.map(({ id, name, path }) => ({ id, name, path }));
    this.update({ attachments, status: 'idle', error: undefined });
  }

  /** 按 UTF-8 每 4 字节估算 1 token，只用于本地演示，不代表模型实际分词。 */
  private withEstimate(texts: readonly string[]): ContextUsage {
    if (this.state.context.source !== 'estimate') return this.state.context;
    const added = texts.reduce((total, text) => total + Math.ceil(Buffer.byteLength(text, 'utf8') / 4), 0);
    return { ...this.state.context, usedTokens: (this.state.context.usedTokens ?? 0) + added };
  }

  private update(patch: Partial<ChatState>): void {
    this.state = { ...this.state, ...patch };
  }
}
