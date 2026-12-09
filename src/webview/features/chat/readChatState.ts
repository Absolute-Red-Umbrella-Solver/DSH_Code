import {
  MAX_PROMPT_LENGTH,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  chatModels,
  type ChatActivityUpdate,
  type ChatAttachment,
  type ChatMessage,
  type ChatState,
  type ContextUsage,
  type HostToWebviewMessage,
} from "../../../shared/protocol/chat.ts";
import { readChatImageLabels } from "../../../shared/protocol/chatImages.ts";
import { readChatTokenUsage } from "../../../shared/protocol/chatUsage.ts";
import { readChatTurnChanges } from "../../../shared/protocol/turnChanges.ts";
import { MAX_TURN_ACTIVITIES, isWorkspaceToolScope, readChatActivity, upsertChatActivity } from "../../../shared/protocol/toolActivity.ts";
import { readChatToolApproval, readChatToolApprovalResult } from "../../../shared/protocol/toolApproval.ts";
import { readChatToolQuestion } from "../../../shared/protocol/userQuestion.ts";

/**
 * 校验宿主到界面的消息及嵌套数据。无法识别的快照不替换当前界面状态。
 * @param value 浏览器消息事件的原始载荷。
 * @returns 校验后的聊天状态，或者 undefined。
 */
export function readChatState(value: unknown): ChatState | undefined {
  if (!isRecord(value) || value.type !== "state" || !isChatState(value.state)) return;
  return value.state;
}

/** 快捷操作只允许宿主填入一段待用户确认的消息。 */
export function readEditorDraft(value: unknown): string | undefined {
  if (isRecord(value) && value.type === "editorDraft" && typeof value.prompt === "string"
    && value.prompt.length <= MAX_PROMPT_LENGTH && value.prompt.trim()) return value.prompt;
}

/** 新建会话有独立回执，只有关联请求才能处理草稿。 */
export function readNewSessionResult(value: unknown): Extract<HostToWebviewMessage, { type: "newSessionResult" }> | undefined {
  if (isRecord(value) && value.type === "newSessionResult" && isRequestId(value.requestId)
    && typeof value.accepted === "boolean") {
    return { type: "newSessionResult", requestId: value.requestId, accepted: value.accepted };
  }
}

/** 能力位独立于会话快照，旧宿主和未知消息均可静默跳过。 */
export function readChatCapabilities(value: unknown): Extract<HostToWebviewMessage, { type: "ready" }>["capabilities"] | undefined {
  if (isRecord(value) && value.type === "ready" && isRecord(value.capabilities)) {
    return { toolActivity: value.capabilities.toolActivity === true };
  }
}

export function readChatActivityUpdate(value: unknown): ChatActivityUpdate | undefined {
  if (!isRecord(value) || value.type !== "activity") return;
  const { requestId, messageIndex } = value;
  if (!isRequestId(requestId) || !isCount(messageIndex, 0)) return;
  const activity = readChatActivity(value.activity);
  if (activity) return { type: "activity", requestId, messageIndex, activity };
}

/** 活动增量只更新当前轮的用户消息，迟到的旧轮或已结算事件不改界面。 */
export function applyChatActivity(state: ChatState | null, update: ChatActivityUpdate): ChatState | null {
  if (!state || state.runtime !== "harness" || state.activeRequestId !== update.requestId
    || update.messageIndex !== state.messages.length - 1) return state;
  const message = state.messages[update.messageIndex];
  if (message?.role !== "user") return state;
  const activities = message.activities ?? [];
  const updated = upsertChatActivity(activities, update.activity);
  if (activities === updated) return state;
  const messages = [...state.messages];
  messages[update.messageIndex] = { ...message, activities: updated };
  return { ...state, messages };
}

/** 校验界面实际读取的字段，包括授权界面所需的完整文件清单。 */
function isChatState(value: unknown): value is ChatState {
  if (!isRecord(value)) return false;
  const {
    runtime, status, messages, modelId, permissionMode, attachments, context,
    authorization, submission, retry, error, activeRequestId, stopping, stopped, reasoningEffort, contextResetAt,
    toolApproval, toolApprovalResult, toolQuestion, toolScope, workspaceToolPolicy,
  } = value;
  const pendingApproval = readChatToolApproval(toolApproval);
  const approvalResult = readChatToolApprovalResult(toolApprovalResult);
  const validScope = isWorkspaceToolScope(toolScope);
  return (
    (runtime === "demo" || runtime === "harness") &&
    (status === "idle" || status === "running" || status === "awaitingPermission" || status === "error") &&
    Array.isArray(messages) &&
    messages.every(isChatMessage) &&
    chatModels(runtime).some((model) => model.id === modelId) &&
    (reasoningEffort === undefined || runtime === "harness" && REASONING_EFFORTS.some((effort) => effort === reasoningEffort)) &&
    (contextResetAt === undefined || runtime === "harness" && isCount(contextResetAt, 1) && contextResetAt <= messages.length) &&
    PERMISSION_MODES.some((mode) => mode === permissionMode) &&
    isFileList(attachments) &&
    isContextUsage(context) &&
    (runtime === "demo" || context.source !== "estimate") &&
    (authorization === undefined ? status !== "awaitingPermission" : isAuthorization(authorization)) &&
    (toolApproval === undefined || runtime === "harness" && status === "running" && !stopping
      && authorization === undefined && pendingApproval !== undefined && pendingApproval.requestId === activeRequestId
      && validScope && toolScope.mode === "workspace"
      && (pendingApproval.toolName === "run_command" ? toolScope.commandEnabled === true : toolScope.writeEnabled === true)) &&
    (toolApprovalResult === undefined || runtime === "harness" && toolApproval === undefined
      && approvalResult !== undefined && (activeRequestId === undefined || approvalResult.requestId === activeRequestId)) &&
    (toolQuestion === undefined || runtime === "harness" && status === "running" && !stopping
      && validScope && toolScope.mode === "workspace"
      && toolApproval === undefined && authorization === undefined && activeRequestId !== undefined
      && readChatToolQuestion(toolQuestion)?.requestId === activeRequestId) &&
    (submission === undefined || isSubmission(submission)) &&
    (retry === undefined || status === "error" && isRecord(retry) && isRequestId(retry.requestId)) &&
    (activeRequestId === undefined || (status === "running" || status === "awaitingPermission") && isRequestId(activeRequestId)) &&
    (stopping === undefined || stopping === true && status === "running" && activeRequestId !== undefined) &&
    (stopped === undefined || stopped === true && status === "idle") &&
    (toolScope === undefined || runtime === "harness" && validScope) &&
    (workspaceToolPolicy === undefined || runtime === "harness" && isWorkspaceToolScope(workspaceToolPolicy)) &&
    (error === undefined || typeof error === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChatMessage(value: unknown): value is ChatMessage {
  return (
    isRecord(value) &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string" &&
    (value.demo === undefined || value.demo === true) &&
    (value.files === undefined || isFileList(value.files)) &&
    (value.images === undefined || value.role === "user" && readChatImageLabels(value.images) !== undefined) &&
    (value.turnChanges === undefined || value.role === "user" && readChatTurnChanges(value.turnChanges) !== undefined) &&
    (value.activities === undefined || value.role === "user" && Array.isArray(value.activities)
      && value.activities.length <= MAX_TURN_ACTIVITIES && value.activities.every(readChatActivity))
  );
}

function isFileList(value: unknown): value is readonly ChatAttachment[] {
  return Array.isArray(value) && value.every((file: unknown) => (
    isRecord(file) &&
    typeof file.id === "string" &&
    typeof file.name === "string" &&
    typeof file.path === "string" &&
    (file.kind === undefined || file.kind === "file" || file.kind === "selection") &&
    (file.detail === undefined || typeof file.detail === "string") &&
    (file.unsaved === undefined || file.unsaved === true)
  ));
}

/** 校验用量来源和已知数值，保留 SDK 只提供部分数据的快照。 */
function isContextUsage(value: unknown): value is ContextUsage {
  if (!isRecord(value)) return false;
  const { usedTokens, limitTokens, source, turn, session } = value;
  if ((turn !== undefined && !readChatTokenUsage(turn)) || (session !== undefined && !readChatTokenUsage(session))) return false;
  if (source === "estimate") return turn === undefined && session === undefined && isCount(usedTokens, 0) && isCount(limitTokens, 1);
  if (source === "unavailable") return usedTokens === null && limitTokens === null;
  return source === "reported" &&
    (usedTokens === null || isCount(usedTokens, 0)) &&
    (limitTokens === null || isCount(limitTokens, 1));
}

function isCount(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isAuthorization(value: unknown): value is NonNullable<ChatState["authorization"]> {
  return isRecord(value) && typeof value.id === "string" && isFileList(value.files);
}

function isSubmission(value: unknown): value is NonNullable<ChatState["submission"]> {
  return isRecord(value) && isRequestId(value.id) && typeof value.accepted === "boolean";
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/u.test(value);
}
