/**
 * 宿主与 Webview 共用的聊天协议。数据限定为可序列化的对象与基本类型，
 * 便于跨进程传输，也使两端可以独立于 VS Code 和 Harness 的对象结构演进。
 */

import type { ChatActivity, ChatActivityUpdate, WorkspaceToolScope } from './toolActivity.ts';
import type { ChatImageInput, ChatImageLabel } from './chatImages.ts';
import type { ChatTokenUsage } from './chatUsage.ts';
import type { ChatToolApproval, ChatToolApprovalResult, ToolApprovalDecision } from './toolApproval.ts';
import type { ChatToolQuestion, ToolQuestionResponse } from './userQuestion.ts';
import type { ChatTurnChanges } from './turnChanges.ts';
export type { ChatActivity, ChatActivityUpdate, WorkspaceToolScope } from './toolActivity.ts';
export {
  CHAT_IMAGE_MIME_TYPES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_NAME_LENGTH, MAX_CHAT_IMAGES,
  matchesChatImageMimeType, sanitizeChatImageName,
  type ChatImageInput, type ChatImageLabel, type ChatImageMimeType,
} from './chatImages.ts';
export type { ChatTokenUsage } from './chatUsage.ts';

/** 单条输入的 UTF-16 码元上限，与 Webview 文本框的 maxLength 一致。 */
export const MAX_PROMPT_LENGTH = 16_000;

/** 剪贴板回退请求的 UTF-16 码元上限。 */
export const MAX_CLIPBOARD_TEXT_LENGTH = 4_000_000;

/** 每轮随消息传给执行器的引用数量上限。 */
export const MAX_CHAT_ATTACHMENTS = 6;

/** 界面联调用的模型目录，上限为演示参数。 */
export const CHAT_MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek Flash', contextLimit: 128_000 },
  { id: 'deepseek-pro', label: 'DeepSeek Pro', contextLimit: 256_000 },
] as const;

export const REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high';
const HARNESS_CONTEXT_LIMIT = 1_048_576;

/** 与锁定的 SDK 所附 deepseek-official 模型目录一致。 */
export const HARNESS_CHAT_MODELS = [
  {
    id: 'deepseek-flash', label: 'DeepSeek Flash', contextLimit: HARNESS_CONTEXT_LIMIT,
    capabilities: { image: true }, reasoningEfforts: REASONING_EFFORTS,
  },
  {
    id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', contextLimit: HARNESS_CONTEXT_LIMIT,
    capabilities: { image: false }, reasoningEfforts: REASONING_EFFORTS,
  },
] as const;

export type ChatRuntime = 'demo' | 'harness';
export type ChatModelId = (typeof CHAT_MODELS | typeof HARNESS_CHAT_MODELS)[number]['id'];

/** @returns 当前会话运行方式支持的模型选项。 */
export function chatModels(runtime: ChatRuntime) {
  return runtime === 'demo' ? CHAT_MODELS : HARNESS_CHAT_MODELS;
}

/** 图片能力取自锁定版 Harness 模型目录。 */
export function supportsChatImages(runtime: ChatRuntime | undefined, modelId: string | undefined): boolean {
  return runtime === 'harness' && HARNESS_CHAT_MODELS.some((model) => model.id === modelId && model.capabilities.image);
}

export const PERMISSION_MODES = ['ask', 'allow', 'deny'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const EDITOR_CONTEXT_ACTIONS = ['explainSelection', 'reviewFile', 'suggestSelection'] as const;
export type EditorContextAction = (typeof EDITOR_CONTEXT_ACTIONS)[number];

/** SDK 缺少用量或窗口时对应值为 null，演示的用量与上限均为本地估算。 */
export type ContextUsage = {
  readonly usedTokens: number | null;
  readonly limitTokens: number | null;
  readonly source: 'estimate' | 'reported' | 'unavailable';
  /** 本轮已上报的模型请求明细，以及当前本地对话的累计用量。 */
  readonly turn?: ChatTokenUsage;
  readonly session?: ChatTokenUsage;
};

/** 引用文件的显示信息，宿主保留实际文件 URI 和读取能力。 */
export type ChatAttachment = {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind?: 'file' | 'selection';
  readonly detail?: string;
  /** 引用指向尚未保存的编辑器版本，授权时展示这一区别。 */
  readonly unsaved?: true;
};

/** 仅供展示的消息。已发送的用户消息保留当时的文件标签。 */
export type ChatMessage = {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly demo?: true;
  readonly files?: readonly ChatAttachment[];
  readonly images?: readonly ChatImageLabel[];
  /** 用户消息与回复之间展示本轮的工具活动。 */
  readonly activities?: readonly ChatActivity[];
  readonly turnChanges?: ChatTurnChanges;
};

/** 操作权限设置仅接受已知工具和明确的目标状态。 */
export type WorkspaceToolPolicyChange = {
  readonly tool: 'write' | 'command';
  readonly enabled: boolean;
};

/** 聊天视图的完整快照。Webview 重建时可用它恢复渲染。 */
export type ChatState = {
  readonly runtime: ChatRuntime;
  readonly messages: readonly ChatMessage[];
  readonly status: 'idle' | 'awaitingPermission' | 'running' | 'error';
  /** 停止请求绑定正在执行的提交，避免旧操作中断新一轮。 */
  readonly activeRequestId?: string;
  /** 回收运行时期间仍保持 running，结束后在 idle 展示停止结果。 */
  readonly stopping?: true;
  readonly stopped?: true;
  /** Harness 本轮实际使用的工具范围。 */
  readonly toolScope?: WorkspaceToolScope;
  /** 宿主当前的用户级配置和可用范围，供下一轮的审批工具设置使用。 */
  readonly workspaceToolPolicy?: WorkspaceToolScope;
  readonly attachments: readonly ChatAttachment[];
  readonly permissionMode: PermissionMode;
  readonly modelId: ChatModelId;
  readonly reasoningEffort?: ReasoningEffort;
  /** 上下文重置前的消息数，界面在对应位置插入分隔。 */
  readonly contextResetAt?: number;
  readonly context: ContextUsage;
  /** 等待本轮文件读取授权时展示，ID 绑定一次确认。 */
  readonly authorization?: { readonly id: string; readonly files: readonly ChatAttachment[] };
  /** 模型写入或命令的一次性审批，与手动引用授权独立。 */
  readonly toolApproval?: ChatToolApproval;
  /** 最近一次审批结算，不进入聊天记录。 */
  readonly toolApprovalResult?: ChatToolApprovalResult;
  /** 当前轮等待用户回答的澄清，不进入聊天记录。 */
  readonly toolQuestion?: ChatToolQuestion;
  /** 按提交 ID 确认，避免其它状态广播清空未被受理的输入草稿。 */
  readonly submission?: { readonly id: string; readonly accepted: boolean };
  /** 当前可使用原输入重试的失败轮次。 */
  readonly retry?: { readonly requestId: string };
  /** 只包含可展示的错误说明。 */
  readonly error?: string;
};

export type WebviewToHostMessage =
  | { readonly type: 'ready' | 'pickFiles' | 'configureApiKey' | 'configureWorkspaceTools' }
  | { readonly type: 'newSession'; readonly requestId: string }
  | { readonly type: 'submit'; readonly requestId: string; readonly prompt: string; readonly images?: readonly ChatImageInput[] }
  | { readonly type: 'retry'; readonly requestId: string; readonly failedRequestId: string }
  | { readonly type: 'cancel'; readonly requestId: string }
  | { readonly type: 'removeFile'; readonly fileId: string }
  | { readonly type: 'openAttachment'; readonly fileId: string }
  | { readonly type: 'prepareEditorContext'; readonly action: EditorContextAction }
  | { readonly type: 'setPermission'; readonly mode: PermissionMode }
  | ({ readonly type: 'setWorkspaceToolPolicy' } & WorkspaceToolPolicyChange)
  | { readonly type: 'setModel'; readonly modelId: ChatModelId }
  | { readonly type: 'setReasoningEffort'; readonly effort: ReasoningEffort }
  | { readonly type: 'decidePermission'; readonly authorizationId: string; readonly allow: boolean }
  | { readonly type: 'decideToolApproval'; readonly approvalId: string; readonly decision: ToolApprovalDecision }
  | { readonly type: 'answerToolQuestion'; readonly questionId: string; readonly response: ToolQuestionResponse }
  | { readonly type: 'openExternal'; readonly url: string }
  | { readonly type: 'openFile'; readonly path: string }
  | { readonly type: 'openTurnDiff'; readonly reviewId: string; readonly path: string }
  | { readonly type: 'revertTurn'; readonly reviewId: string }
  | { readonly type: 'copyCode'; readonly text: string };

export type HostToWebviewMessage =
  | { readonly type: 'ready'; readonly capabilities: { readonly toolActivity: boolean } }
  | { readonly type: 'state'; readonly state: ChatState }
  | ChatActivityUpdate
  | { readonly type: 'newSessionResult'; readonly requestId: string; readonly accepted: boolean }
  | { readonly type: 'editorDraft'; readonly prompt: string };
