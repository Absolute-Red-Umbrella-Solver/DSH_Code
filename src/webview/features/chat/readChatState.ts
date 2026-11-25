import {
  PERMISSION_MODES,
  chatModels,
  type ChatAttachment,
  type ChatMessage,
  type ChatState,
  type ContextUsage,
} from "../../../shared/protocol/chat.ts";

/**
 * 校验宿主到界面的消息及嵌套数据。无法识别的快照不替换当前界面状态。
 * @param value 浏览器消息事件的原始载荷。
 * @returns 校验后的聊天状态，或者 undefined。
 */
export function readChatState(value: unknown): ChatState | undefined {
  if (!isRecord(value) || value.type !== "state" || !isChatState(value.state)) return;
  return value.state;
}

/** 校验界面实际读取的字段，包括授权界面所需的完整文件清单。 */
function isChatState(value: unknown): value is ChatState {
  if (!isRecord(value)) return false;
  const {
    runtime, status, messages, modelId, permissionMode, attachments, context,
    authorization, submission, error, activeRequestId, stopping, stopped,
  } = value;
  return (
    (runtime === "demo" || runtime === "harness") &&
    (status === "idle" || status === "running" || status === "awaitingPermission" || status === "error") &&
    Array.isArray(messages) &&
    messages.every(isChatMessage) &&
    chatModels(runtime).some((model) => model.id === modelId) &&
    PERMISSION_MODES.some((mode) => mode === permissionMode) &&
    isFileList(attachments) &&
    isContextUsage(context) &&
    (runtime === "demo" || context.source !== "estimate") &&
    (authorization === undefined ? status !== "awaitingPermission" : isAuthorization(authorization)) &&
    (submission === undefined || isSubmission(submission)) &&
    (activeRequestId === undefined || status === "running" && typeof activeRequestId === "string" && activeRequestId.length > 0) &&
    (stopping === undefined || stopping === true && activeRequestId !== undefined) &&
    (stopped === undefined || stopped === true && status === "idle") &&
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
    (value.files === undefined || isFileList(value.files))
  );
}

function isFileList(value: unknown): value is readonly ChatAttachment[] {
  return Array.isArray(value) && value.every((file: unknown) => (
    isRecord(file) &&
    typeof file.id === "string" &&
    typeof file.name === "string" &&
    typeof file.path === "string"
  ));
}

/** 校验用量来源和已知数值，保留 SDK 只提供部分数据的快照。 */
function isContextUsage(value: unknown): value is ContextUsage {
  if (!isRecord(value)) return false;
  const { usedTokens, limitTokens, source } = value;
  if (source === "estimate") return isCount(usedTokens, 0) && isCount(limitTokens, 1);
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
  return isRecord(value) && typeof value.id === "string" && typeof value.accepted === "boolean";
}
