import { randomUUID } from 'node:crypto';
import {
  DEFAULT_REASONING_EFFORT,
  MAX_CHAT_ATTACHMENTS,
  REASONING_EFFORTS,
  chatModels,
  supportsChatImages,
  type ChatActivity,
  type ChatActivityUpdate,
  type ChatAttachment,
  type ChatImageInput,
  type ChatModelId,
  type ChatRuntime,
  type ChatState,
  type ContextUsage,
  type PermissionMode,
  type ReasoningEffort,
  type WorkspaceToolScope,
} from '../../shared/protocol/chat.ts';
import { addChatTokenUsage } from '../../shared/protocol/chatUsage.ts';
import { isWorkspaceToolScope, isWriteActivity, readChatActivity, upsertChatActivity } from '../../shared/protocol/toolActivity.ts';
import type { ChatTurnChanges } from '../../shared/protocol/turnChanges.ts';
import {
  isToolApprovalDecision, isToolApprovalStatus, readToolApprovalRequest,
  type ChatToolApproval, type ChatToolApprovalResult, type ToolApprovalDecision,
  type ToolApprovalRequest, type ToolApprovalResolution, type ToolApprovalStatus,
} from '../../shared/protocol/toolApproval.ts';
import {
  readToolQuestion, readToolQuestionResponse, type ToolQuestion, type ToolQuestionOutcome, type ToolQuestionResponse,
} from '../../shared/protocol/userQuestion.ts';
import { WorkspaceChatFileError } from './readWorkspaceChatFile.ts';
import type { ChatTranscript } from './sessionStore.ts';
import type { ConversationFile } from './WorkspaceChatFiles.ts';

/** 执行器收到已经校验的输入，以及宿主在授权后读取的 UTF-8 文本。 */
export type PromptInput = {
  readonly prompt: string;
  readonly modelId: ChatModelId;
  readonly reasoningEffort?: ReasoningEffort;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly images?: readonly ChatImageInput[];
};

/** 执行器返回本轮回复及可用指标，或可以直接展示的失败提示。 */
export type PromptResult = { readonly turnChanges?: ChatTurnChanges } & (
  | { ok: true; answer: string; demo?: true; context?: ContextUsage }
  | { ok: false; error: string; shutdownFailed?: true; context?: ContextUsage }
);

/** 执行器仅上报实际工具范围和可展示的活动摘要。 */
export type PromptEvents = {
  readonly activity: (activity: ChatActivity) => void;
  readonly scope: (scope: WorkspaceToolScope) => void;
  readonly approval?: (request: ToolApprovalRequest, decide: (status: ToolApprovalStatus) => void, eligible?: boolean) => void;
  readonly approvalClosed?: (resolution: ToolApprovalResolution) => void;
  readonly question?: (question: ToolQuestion, respond: (response: ToolQuestionResponse) => void) => void;
  readonly questionClosed?: (id: string, outcome: ToolQuestionOutcome) => void;
};

/**
 * @param accept 运行时确认入队后触发，宿主据此保存消息并清除对应草稿。
 * @param resetUsage 清除旧用量。失去可续聊的上下文时，另外传入 true。
 * @param signal 用户要求停止本轮时中止，执行器须先回收资源再结算。
 * @param events 本轮工具范围及活动监听，执行器不能借此发送工具正文。
 */
export type RunPrompt = (
  input: PromptInput,
  accept: () => void,
  resetUsage: (contextLost?: true) => void,
  signal: AbortSignal,
  events?: PromptEvents,
) => Promise<PromptResult>;

type TurnDraft = {
  readonly prompt: string;
  readonly files: readonly ConversationFile[];
  readonly images?: readonly ChatImageInput[];
};
type FailedTurn = TurnDraft & { readonly requestId: string };
type Turn = FailedTurn & {
  readonly controller: AbortController;
  readonly publishActivity?: (update: ChatActivityUpdate) => void;
  readonly bufferedActivities: ChatActivity[];
  activities: readonly ChatActivity[];
  messageIndex?: number;
  executorStarted: boolean;
};
type PublishState = () => void;
type Submission = NonNullable<ChatState['submission']>;
type PendingToolApproval = {
  readonly approval: ChatToolApproval;
  readonly decide: (status: ToolApprovalStatus) => void;
  proposed?: ToolApprovalStatus;
};
type ConversationOptions = {
  runtime?: ChatRuntime;
  toolScope?: WorkspaceToolScope;
  resetRuntimeSession?: () => void;
  onTranscriptChanged?: (transcript: ChatTranscript | undefined) => void;
};
const UNKNOWN_CONTEXT: ContextUsage = { usedTokens: null, limitTokens: null, source: 'unavailable' };
const MAX_SUBMISSION_RECEIPTS = 64;

function initialState(runtime: ChatRuntime, modelId?: ChatModelId): ChatState {
  const models = chatModels(runtime);
  const model = models.find((option) => option.id === modelId) ?? models[0];
  return {
    runtime,
    messages: [],
    status: 'idle',
    attachments: [],
    permissionMode: 'ask',
    modelId: model.id,
    reasoningEffort: runtime === 'harness' ? DEFAULT_REASONING_EFFORT : undefined,
    context: runtime === 'demo'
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
  private failedTurn: FailedTurn | undefined;
  private readonly receipts = new Map<string, Submission>();
  private activeTurn: Turn | undefined;
  private workspaceMaintenance = false;
  private pendingToolApproval?: PendingToolApproval;
  private pendingToolQuestion?: { readonly id: string; readonly respond: (response: ToolQuestionResponse) => void };
  private readonly runPrompt: RunPrompt;
  private readonly resetRuntimeSession?: () => void;
  private readonly onTranscriptChanged?: ConversationOptions['onTranscriptChanged'];

  /**
   * @param runPrompt 处理一轮已校验输入的执行器，由扩展入口注入。
   * @param options 运行方式及调用方清除旧运行时会话标识的回调。
   */
  constructor(runPrompt: RunPrompt, options: ConversationOptions = {}) {
    this.runPrompt = runPrompt;
    this.resetRuntimeSession = options.resetRuntimeSession;
    this.onTranscriptChanged = options.onTranscriptChanged;
    this.state = initialState(options.runtime ?? 'demo');
    if (options.toolScope) this.setToolScope(options.toolScope);
  }

  /** 返回可以跨进程传输的快照。私有文件读取闭包不会放进快照。 */
  get snapshot(): ChatState {
    return this.state;
  }

  get busy(): boolean {
    return this.activeTurn !== undefined || this.workspaceMaintenance;
  }

  /** 用户确认撤销后锁定会话，避免新一轮写入与恢复并发。 */
  async runWorkspaceMaintenance<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (this.busy) return;
    this.workspaceMaintenance = true;
    try {
      return await action();
    } finally {
      this.workspaceMaintenance = false;
    }
  }

  markTurnReverted(reviewId: string): void {
    const messages = this.state.messages.map((message) =>
      message.turnChanges?.id === reviewId && !message.turnChanges.reverted
        ? { ...message, turnChanges: { ...message.turnChanges, reverted: true } } : message);
    if (messages.some((message, index) => message !== this.state.messages[index])) this.update({ messages });
  }

  /** 只恢复已校验的记录和模型设置。附件读取及授权仍须在本窗口重新发起。 */
  restore(transcript: ChatTranscript, contextLost = false): void {
    if (this.busy || transcript.runtime !== this.state.runtime) return;
    const { reasoningEffort, messages, contextResetAt, sessionUsage } = transcript;
    const initial = initialState(transcript.runtime, transcript.modelId);
    this.files = [];
    this.failedTurn = undefined;
    this.receipts.clear();
    this.state = {
      ...initial,
      toolScope: this.state.toolScope,
      reasoningEffort: reasoningEffort ?? initial.reasoningEffort,
      messages,
      context: initial.runtime === 'harness' && sessionUsage
        ? { ...initial.context, session: sessionUsage }
        : initial.context,
      contextResetAt: contextLost && messages.length > 0 ? messages.length : contextResetAt,
    };
    if (contextLost) this.onTranscriptChanged?.(this.toPersisted());
  }

  /** 只导出可在重载后展示的字段，避免保存授权和草稿。 */
  toPersisted(): ChatTranscript {
    const { runtime, modelId, reasoningEffort, messages, contextResetAt, context } = this.state;
    return { runtime, modelId, reasoningEffort, messages, contextResetAt, ...(context.session && { sessionUsage: context.session }) };
  }

  /** 设置实际工具范围。它取决于运行环境，不写入对话记录。 */
  setToolScope(scope: WorkspaceToolScope): void {
    if (this.state.runtime !== 'harness' || !isWorkspaceToolScope(scope)) return;
    this.update({
      toolScope: scope.mode === 'workspace'
        ? {
          mode: scope.mode, folderName: scope.folderName,
          ...(scope.multiRoot && { multiRoot: true }),
          ...(scope.writeEnabled && { writeEnabled: true }),
          ...(scope.commandEnabled && { commandEnabled: true }),
        }
        : { mode: scope.mode, reason: scope.reason },
    });
  }

  /** 演示保留累计用量。SDK 下次发送时使用新模型的独立上下文。 */
  setModel(modelId: ChatModelId): void {
    if (this.busy || this.state.modelId === modelId) return;
    const model = chatModels(this.state.runtime).find((option) => option.id === modelId);
    if (!model) return;
    if (this.state.runtime === 'demo') {
      this.update({ modelId, context: { ...this.state.context, limitTokens: model.contextLimit } });
      return;
    }
    this.resetRuntimeSession?.();
    this.update({ modelId, ...this.resetModelContext(true) });
  }

  /** 推理档位随下一轮请求生效，同模型继续使用原 SDK 会话。 */
  setReasoningEffort(effort: ReasoningEffort): void {
    if (this.busy || this.state.runtime !== 'harness' || this.state.reasoningEffort === effort) return;
    if (REASONING_EFFORTS.includes(effort)) this.update({ reasoningEffort: effort });
  }

  /** 设置后续轮次读取项目引用的权限，不改变进行中的授权。 */
  setPermission(permissionMode: PermissionMode): void {
    if (!this.busy) this.update({ permissionMode, ...this.clearUnrelatedError() });
  }

  /** 合并由宿主选中的文件。选择超出总上限时保留已有引用，便于重新选择。 */
  addFiles(files: readonly ConversationFile[]): boolean {
    if (this.busy) return false;
    const next = new Map(this.files.map((file) => [file.id, file]));
    for (const file of files) next.set(file.id, file);
    if (next.size > MAX_CHAT_ATTACHMENTS) {
      this.reportFileError(`会话最多可引用 ${MAX_CHAT_ATTACHMENTS} 个文件。`);
      return false;
    }
    this.replaceFiles([...next.values()]);
    return true;
  }

  /** 仅通过当前宿主已登记的 ID 打开附件，不能让界面指定实际路径。 */
  async openAttachment(fileId: string): Promise<void> {
    await this.files.find((file) => file.id === fileId)?.open?.();
  }

  /** 移除草稿区的一个引用，历史消息中的文件标签保持原样。 */
  removeFile(fileId: string): void {
    if (!this.busy) this.replaceFiles(this.files.filter((file) => file.id !== fileId));
  }

  /** 新会话从默认权限和模型开始。返回是否实际重置，用于丢弃旧文件选择结果。 */
  startNewSession(): boolean {
    if (this.busy) return false;
    this.files = [];
    this.failedTurn = undefined;
    this.resetRuntimeSession?.();
    this.state = { ...initialState(this.state.runtime), toolScope: this.state.toolScope };
    this.onTranscriptChanged?.(undefined);
    return true;
  }

  /** 在空闲时反馈选择文件的失败，避免覆盖正在确认或执行的轮次。 */
  reportFileError(error: string): void {
    if (!this.busy) {
      this.failedTurn = undefined;
      this.update({ status: 'error', stopped: undefined, retry: undefined, error });
    }
  }

  /** 只停止对应的运行中轮次。已启动执行器的轮次须等资源回收后才可继续。 */
  cancel(requestId: string, publish: PublishState): void {
    const turn = this.activeTurn;
    if (!turn || turn.requestId !== requestId || this.state.status !== 'running' || this.state.stopping) return;
    this.pendingToolQuestion = undefined;
    this.update({ stopping: true, toolApproval: undefined, toolQuestion: undefined });
    this.settleActivities(turn, 'cancelled', false);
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
   * @param publishActivity 发布与已入队消息绑定的工具活动增量。未提供时使用快照。
   * @param images 显式加入本轮且已经过宿主协议校验的图片。
   */
  async submit(
    requestId: string, prompt: string, publish: PublishState, publishActivity?: Turn['publishActivity'],
    images?: readonly ChatImageInput[],
  ): Promise<void> {
    if (this.answerKnownSubmission(requestId, publish)) return;
    await this.submitTurn(requestId, { prompt, files: this.files, images }, publish, publishActivity);
  }

  /** 用最近失败轮次的原始引用重新走权限及文件检查。 */
  async retry(
    requestId: string, failedRequestId: string, publish: PublishState, publishActivity?: Turn['publishActivity'],
  ): Promise<void> {
    if (this.answerKnownSubmission(requestId, publish)) return;
    const failed = this.failedTurn;
    if (!failed || failed.requestId !== failedRequestId) {
      this.update({ submission: this.recordSubmission(requestId, false) });
      publish();
      return;
    }
    await this.submitTurn(requestId, failed, publish, publishActivity);
  }

  /** 重发相同请求只重放回执。其他忙碌中的请求各自收到拒绝结果。 */
  private answerKnownSubmission(requestId: string, publish: PublishState): boolean {
    const known = this.receipts.get(requestId);
    if (known) {
      if (this.state.submission !== known) this.update({ submission: known });
      publish();
      return true;
    }
    if (this.activeTurn?.requestId === requestId) {
      publish();
      return true;
    }
    if (this.busy) {
      this.update({ submission: this.recordSubmission(requestId, false) });
      publish();
      return true;
    }
    return false;
  }

  private async submitTurn(
    requestId: string, draft: TurnDraft, publish: PublishState, publishActivity?: Turn['publishActivity'],
  ): Promise<void> {
    const turn: Turn = {
      ...draft, requestId, controller: new AbortController(), executorStarted: false,
      activities: [], bufferedActivities: [], publishActivity,
    };
    const previousFailure = this.failedTurn;
    this.failedTurn = undefined;
    this.update({ toolApprovalResult: undefined });
    const { runtime, modelId, permissionMode } = this.state;
    if (turn.images?.length && !supportsChatImages(runtime, modelId)) {
      this.rejectTurn(turn, '当前模型不支持图片。请选择支持图片的模型，或移除图片后发送。', publish,
        draft === previousFailure);
      return;
    }
    const hasFiles = turn.files.length > 0;
    if (hasFiles && permissionMode === 'deny') {
      this.rejectTurn(turn, '当前会话禁止读取引用文件。移除引用或切换权限后可重新发送。', publish,
        draft === previousFailure);
      return;
    }
    this.activeTurn = turn;
    if (hasFiles && permissionMode === 'ask') {
      this.update({
        status: 'awaitingPermission',
        activeRequestId: requestId,
        stopped: undefined,
        error: undefined,
        retry: undefined,
        authorization: { id: randomUUID(), files: attachmentLabels(turn.files) },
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

  /** 仅提交当前审批的一次决定，等待工作进程返回实际结算。 */
  decideToolApproval(approvalId: string, decision: ToolApprovalDecision, publish: PublishState): void {
    const pending = this.pendingToolApproval;
    const approval = this.state.toolApproval;
    if (!pending || pending.proposed || pending.approval.id !== approvalId || approval?.id !== approvalId
      || !isToolApprovalDecision(decision) || this.state.stopping || this.activeTurn?.requestId !== approval.requestId) return;

    const status = Date.now() >= approval.expiresAt ? 'expired' : decision === 'allow' ? 'approved' : 'rejected';
    pending.proposed = status;
    this.update({ toolApproval: { ...approval, submitted: true } });
    pending.decide(status);
    if (this.pendingToolApproval === pending) publish();
  }

  private receiveToolApproval(
    turn: Turn, value: ToolApprovalRequest, decide: PendingToolApproval['decide'], publish: PublishState, eligible: boolean,
  ): void {
    const { status, toolScope, stopping, runtime } = this.state;
    if (this.activeTurn !== turn || turn.controller.signal.aborted || stopping) {
      decide('cancelled');
      return;
    }
    const request = readToolApprovalRequest(value);
    if (!request || this.pendingToolApproval || this.pendingToolQuestion || status !== 'running' || runtime !== 'harness') {
      decide('rejected');
      return;
    }

    const approval = { ...request, requestId: turn.requestId };
    const pending: PendingToolApproval = { approval, decide };
    this.pendingToolApproval = pending;
    const enabled = eligible && toolScope?.mode === 'workspace'
      && (approval.toolName === 'run_command' ? toolScope.commandEnabled : toolScope.writeEnabled);
    if (request.expiresAt <= Date.now() || !enabled) {
      pending.proposed = request.expiresAt <= Date.now() ? 'expired' : 'blocked';
      // 校验失败的请求直接结算，不把命令正文或确认按钮交给界面。
      decide(pending.proposed);
      return;
    }
    this.update({ toolApproval: approval, toolApprovalResult: undefined });
    publish();
  }

  private closeToolApproval(turn: Turn, resolution: ToolApprovalResolution, publish: PublishState): void {
    const pending = this.pendingToolApproval;
    const { id, toolName, status } = resolution;
    if (this.activeTurn !== turn || pending?.approval.id !== id || pending.approval.toolName !== toolName
      || !isToolApprovalStatus(status) || (status === 'approved' && pending.proposed !== 'approved')) return;
    this.pendingToolApproval = undefined;
    this.update({ toolApproval: undefined, toolApprovalResult: approvalResult(pending.approval, status) });
    publish();
  }

  /** 只处理本轮、当前澄清的答案。取消通过停止流程终结本轮。 */
  respondToQuestion(questionId: string, value: ToolQuestionResponse, publish: PublishState): void {
    const pending = this.pendingToolQuestion;
    const question = this.state.toolQuestion;
    const turn = this.activeTurn;
    if (pending?.id !== questionId || question?.id !== questionId || turn?.requestId !== question.requestId
      || this.state.stopping) return;
    if (Date.now() >= question.expiresAt) {
      this.cancel(turn.requestId, publish);
      return;
    }
    const response = readToolQuestionResponse(value, question.questions);
    if (!response) return;
    if ('cancelled' in response) {
      this.cancel(turn.requestId, publish);
      return;
    }
    this.update({ toolQuestion: undefined });
    pending.respond(response);
    publish();
  }

  private receiveToolQuestion(
    turn: Turn, value: ToolQuestion, respond: (response: ToolQuestionResponse) => void, publish: PublishState,
  ): void {
    const { status, toolScope, stopping, runtime } = this.state;
    const question = readToolQuestion(value);
    if (this.activeTurn !== turn || stopping || turn.controller.signal.aborted || !question
      || question.expiresAt <= Date.now() || this.pendingToolApproval || this.pendingToolQuestion
      || status !== 'running' || runtime !== 'harness' || toolScope?.mode !== 'workspace') {
      respond({ cancelled: true });
      return;
    }
    this.pendingToolQuestion = { id: question.id, respond };
    this.update({ toolQuestion: { ...question, requestId: turn.requestId } });
    publish();
  }

  private closeToolQuestion(turn: Turn, id: string, outcome: ToolQuestionOutcome, publish: PublishState): void {
    if (this.activeTurn !== turn || this.pendingToolQuestion?.id !== id) return;
    this.pendingToolQuestion = undefined;
    if (outcome !== 'answered') {
      this.cancel(turn.requestId, publish);
      return;
    }
    if (this.state.toolQuestion?.id === id) {
      this.update({ toolQuestion: undefined });
      publish();
    }
  }

  /** 读取获准的引用。收到运行时确认后才保存用户消息并清空草稿。 */
  private async runTurn(turn: Turn, publish: PublishState): Promise<void> {
    const { turn: priorTurnUsage, ...contextWithoutTurn } = this.state.context;
    this.update({
      status: 'running', activeRequestId: turn.requestId, stopped: undefined, authorization: undefined, error: undefined, retry: undefined,
      ...(priorTurnUsage && { context: contextWithoutTurn }),
    });
    publish();
    if (this.activeTurn !== turn) return;
    let files: PromptInput['files'];
    try {
      files = await Promise.all(turn.files.map(async (file) => ({
        path: file.detail ?? file.path,
        content: await file.read(),
      })));
    } catch (error) {
      if (this.activeTurn !== turn) return;
      const reason = error instanceof WorkspaceChatFileError ? error.message : '无法读取引用文件。';
      this.rejectTurn(turn, reason, publish, true);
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
      // 入队前的活动等用户消息位置确定后再发增量，快照仍可独立恢复此时的状态。
      for (const activity of turn.bufferedActivities.splice(0)) this.publishActivity(turn, activity);
    };
    if (this.state.runtime === 'demo') accept();

    const { modelId, reasoningEffort } = this.state;
    const input: PromptInput = {
      prompt: turn.prompt, modelId, files,
      ...(reasoningEffort && { reasoningEffort }),
      ...(turn.images?.length && { images: turn.images }),
    };
    const result = await this.execute(input, accept, (contextLost) => {
      if (this.activeTurn !== turn || this.state.runtime !== 'harness') return;
      if (!contextLost && this.state.context.source === 'unavailable') return;
      this.update(this.resetModelContext(contextLost === true));
      publish();
    }, signal, {
      activity: (activity) => this.receiveActivity(turn, activity, publish),
      scope: (scope) => {
        if (this.activeTurn !== turn || this.state.stopping) return;
        this.setToolScope(scope);
        publish();
      },
      approval: (request, decide, eligible = true) => this.receiveToolApproval(turn, request, decide, publish, eligible),
      approvalClosed: (resolution) => this.closeToolApproval(turn, resolution, publish),
      question: (question, respond) => this.receiveToolQuestion(turn, question, respond, publish),
      questionClosed: (id, outcome) => this.closeToolQuestion(turn, id, outcome, publish),
    });
    if (result.ok && !signal.aborted) accept();
    if (result.turnChanges && turn.messageIndex !== undefined) {
      const messages = [...this.state.messages];
      messages[turn.messageIndex] = { ...messages[turn.messageIndex], turnChanges: result.turnChanges };
      this.update({ messages });
    }
    const context = this.state.runtime === 'harness'
      ? this.settleModelUsage(result.context ?? (result.ok ? UNKNOWN_CONTEXT : undefined))
      : undefined;
    if (signal.aborted) {
      const error = !result.ok && result.shutdownFailed ? result.error : undefined;
      this.stopTurn(turn, accepted, publish, error, context);
      return;
    }
    if (!result.ok && !accepted) {
      this.rejectTurn(turn, result.error, publish, !result.shutdownFailed, context);
      return;
    }
    this.settleActivities(turn, 'failed');
    if (result.ok) {
      this.finishTurn({
        messages: [...this.state.messages, { role: 'assistant', content: result.answer, demo: result.demo }],
        status: 'idle',
        context: context ?? this.withEstimate([result.answer]),
      }, publish);
    } else {
      this.finishTurn({
        status: 'error', error: result.error, retry: result.shutdownFailed ? undefined : this.rememberFailure(turn),
        ...(context && { context }),
      }, publish);
    }
  }

  /** 在确认本轮入队后，记录当时的引用标签及草稿回执。 */
  private acceptTurn(turn: Turn, files: PromptInput['files']): void {
    const labels = attachmentLabels(turn.files);
    turn.messageIndex = this.state.messages.length;
    this.update({
      messages: [...this.state.messages, {
        role: 'user',
        content: turn.prompt,
        files: labels.length ? labels : undefined,
        ...(turn.images?.length && { images: turn.images.map(({ id, name }) => ({ id, name })) }),
        ...(turn.activities.length && { activities: turn.activities }),
      }],
      context: this.withEstimate([turn.prompt, ...files.map((file) => file.content)]),
      submission: this.recordSubmission(turn.requestId, true),
    });
  }

  /** 将执行器的意外异常统一转换为可展示的失败结果，避免泄露运行时异常细节。 */
  private async execute(
    input: PromptInput, accept: () => void, resetUsage: Parameters<RunPrompt>[2], signal: AbortSignal,
    events: PromptEvents,
  ): Promise<PromptResult> {
    try {
      return await this.runPrompt(input, accept, resetUsage, signal, events);
    } catch {
      return { ok: false, error: '执行失败，请重试。' };
    }
  }

  /** 仅处理当前轮次，并在入队前暂存活动，避免使用未确认的历史位置。 */
  private receiveActivity(turn: Turn, value: ChatActivity, publish: PublishState): void {
    if (this.activeTurn !== turn || this.state.runtime !== 'harness') return;
    const activity = readChatActivity(value);
    if (!activity) return;
    // 停止期间只结算已存在且有落盘记录的写入卡片。
    if (this.state.stopping && (!activity.change
      || !turn.activities.some(({ id, status }) => id === activity.id && status === 'running'))) return;
    const next = upsertChatActivity(turn.activities, activity);
    if (next === turn.activities) return;
    this.setTurnActivities(turn, next);
    if (!this.publishActivity(turn, activity) && turn.messageIndex !== undefined) publish();
  }

  /** 停止或异常结束时结算全部尚无结果的活动。 */
  private settleActivities(turn: Turn, status: 'cancelled' | 'failed', includeWrites = true): void {
    const settled: ChatActivity[] = [];
    const activities = turn.activities.map((activity) => {
      if (activity.status !== 'running' || (!includeWrites && isWriteActivity(activity.tool))) return activity;
      const terminal = {
        ...activity,
        status,
        reason: status === 'cancelled' ? '本轮已停止。' : '工具未返回完成状态。',
      };
      settled.push(terminal);
      return terminal;
    });
    if (!settled.length) return;
    this.setTurnActivities(turn, activities);
    for (const activity of settled) this.publishActivity(turn, activity);
  }

  private setTurnActivities(turn: Turn, activities: readonly ChatActivity[]): void {
    turn.activities = activities;
    if (turn.messageIndex === undefined) return;
    const messages = [...this.state.messages];
    messages[turn.messageIndex] = { ...messages[turn.messageIndex], activities };
    this.update({ messages });
  }

  private publishActivity(turn: Turn, activity: ChatActivity): boolean {
    const { messageIndex, publishActivity, requestId } = turn;
    if (!publishActivity) return false;
    if (messageIndex === undefined) turn.bufferedActivities.push(activity);
    else publishActivity({ type: 'activity', requestId, messageIndex, activity });
    return true;
  }

  /** 拒绝或读取失败时只回传本轮结果，保留草稿及引用以便重试。 */
  private rejectTurn(turn: Turn, error: string, publish: PublishState, retryable = false, context?: ContextUsage): void {
    this.finishTurn({
      submission: this.recordSubmission(turn.requestId, false),
      status: 'error',
      stopped: undefined,
      retry: retryable ? this.rememberFailure(turn) : undefined,
      ...(context && { context }),
      error,
    }, publish);
  }

  private rememberFailure({ requestId, prompt, files, images }: Turn): NonNullable<ChatState['retry']> {
    this.failedTurn = { requestId, prompt, files, images };
    return { requestId };
  }

  private recordSubmission(id: string, accepted: boolean): Submission {
    const receipt = { id, accepted };
    this.receipts.set(id, receipt);
    if (this.receipts.size > MAX_SUBMISSION_RECEIPTS) {
      this.receipts.delete(this.receipts.keys().next().value!);
    }
    return receipt;
  }

  /** 取消只忽略本轮的答复，明确回执是否入队以保留未受理的草稿。 */
  private stopTurn(turn: Turn, accepted: boolean, publish: PublishState, error?: string, context?: ContextUsage): void {
    this.settleActivities(turn, 'cancelled');
    this.finishTurn({
      submission: this.recordSubmission(turn.requestId, accepted),
      status: error ? 'error' : 'idle',
      stopped: error ? undefined : true,
      ...(context && { context }),
      error,
    }, publish);
  }

  private finishTurn(patch: Partial<ChatState>, publish: PublishState): void {
    const accepted = this.activeTurn && this.receipts.get(this.activeTurn.requestId);
    this.activeTurn = undefined;
    const pending = this.pendingToolApproval;
    this.pendingToolApproval = undefined;
    if (pending && !pending.proposed) pending.decide('cancelled');
    const question = this.pendingToolQuestion;
    this.pendingToolQuestion = undefined;
    question?.respond({ cancelled: true });
    this.update({
      authorization: undefined, toolApproval: undefined, toolQuestion: undefined, activeRequestId: undefined, stopping: undefined,
      ...(pending && { toolApprovalResult: approvalResult(pending.approval, 'cancelled') }),
      ...(accepted && { submission: accepted }),
      ...patch,
    });
    publish();
  }

  private replaceFiles(files: readonly ConversationFile[]): void {
    this.files = files;
    this.update({ attachments: attachmentLabels(files), ...this.clearUnrelatedError() });
  }

  /** 修改下一轮的附件或权限时，原失败轮次仍可用原输入重试。 */
  private clearUnrelatedError(): Partial<ChatState> {
    return this.failedTurn ? {} : { status: 'idle', error: undefined };
  }

  private resetModelContext(contextLost: boolean): Partial<ChatState> {
    const count = this.state.messages.length;
    const { session } = this.state.context;
    const context = session ? { ...UNKNOWN_CONTEXT, session } : UNKNOWN_CONTEXT;
    return { context, ...(contextLost && count > 0 && { contextResetAt: count }) };
  }

  /** 每轮结束时累计一次 SDK 已上报用量。模型窗口只取最近一次上报。 */
  private settleModelUsage(reported?: ContextUsage): ContextUsage {
    const current = this.state.context;
    if (!reported) return current;
    const { usedTokens, limitTokens, source, turn } = reported;
    const session = (turn && addChatTokenUsage(current.session, turn)) ?? current.session;
    return {
      usedTokens, limitTokens, source,
      ...(turn && { turn }),
      ...(session && { session }),
    };
  }

  /** 按 UTF-8 每 4 字节估算 1 token，只用于本地演示，不代表模型实际分词。 */
  private withEstimate(texts: readonly string[]): ContextUsage {
    if (this.state.context.source !== 'estimate') return this.state.context;
    const added = texts.reduce((total, text) => total + Math.ceil(Buffer.byteLength(text, 'utf8') / 4), 0);
    return { ...this.state.context, usedTokens: (this.state.context.usedTokens ?? 0) + added };
  }

  private update(patch: Partial<ChatState>): void {
    const usageChanged = patch.context !== undefined && patch.context.session !== this.state.context.session;
    this.state = { ...this.state, ...patch };
    if (usageChanged || 'messages' in patch || 'modelId' in patch || 'reasoningEffort' in patch || 'contextResetAt' in patch) {
      this.onTranscriptChanged?.(this.toPersisted());
    }
  }
}

function approvalResult(
  { id, requestId, toolName }: ChatToolApproval, status: ToolApprovalStatus,
): ChatToolApprovalResult {
  return { id, requestId, toolName, status };
}

/** 文件读取函数仅留在宿主，状态和历史只带显示标签。 */
function attachmentLabels(files: readonly ConversationFile[]): ChatAttachment[] {
  return files.map(({ id, name, path, kind, detail, unsaved }) => ({
    id, name, path,
    ...(kind && { kind }), ...(detail && { detail }), ...(unsaved && { unsaved }),
  }));
}
