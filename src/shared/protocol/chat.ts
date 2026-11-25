/**
 * 宿主与 Webview 共用的聊天协议。数据限定为可序列化的对象与基本类型，
 * 便于跨进程传输，也使两端可以独立于 VS Code 和 Harness 的对象结构演进。
 */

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

/** SDK 所用的 deepseek-official 模型标识，上下文上限等待实际回传。 */
export const HARNESS_CHAT_MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
] as const;

export type ChatRuntime = 'demo' | 'harness';
export type ChatModelId = (typeof CHAT_MODELS | typeof HARNESS_CHAT_MODELS)[number]['id'];

/** @returns 当前会话运行方式支持的模型选项。 */
export function chatModels(runtime: ChatRuntime) {
  return runtime === 'demo' ? CHAT_MODELS : HARNESS_CHAT_MODELS;
}

export const PERMISSION_MODES = ['ask', 'allow', 'deny'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** SDK 缺少用量或窗口时对应值为 null，演示的用量与上限均为本地估算。 */
export type ContextUsage = {
  readonly usedTokens: number | null;
  readonly limitTokens: number | null;
  readonly source: 'estimate' | 'reported' | 'unavailable';
};

/** 引用文件的显示信息，宿主保留实际文件 URI 和读取能力。 */
export type ChatAttachment = {
  readonly id: string;
  readonly name: string;
  readonly path: string;
};

/** 仅供展示的消息。已发送的用户消息保留当时的文件标签。 */
export type ChatMessage = {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly demo?: true;
  readonly files?: readonly ChatAttachment[];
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
  readonly attachments: readonly ChatAttachment[];
  readonly permissionMode: PermissionMode;
  readonly modelId: ChatModelId;
  readonly context: ContextUsage;
  /** 等待本轮文件读取授权时展示，ID 绑定一次确认。 */
  readonly authorization?: { readonly id: string; readonly files: readonly ChatAttachment[] };
  /** 按提交 ID 确认，避免其它状态广播清空未被受理的输入草稿。 */
  readonly submission?: { readonly id: string; readonly accepted: boolean };
  /** 只包含可展示的错误说明。 */
  readonly error?: string;
};

export type WebviewToHostMessage =
  | { readonly type: 'ready' | 'pickFiles' | 'newSession' | 'configureApiKey' }
  | { readonly type: 'submit'; readonly requestId: string; readonly prompt: string }
  | { readonly type: 'cancel'; readonly requestId: string }
  | { readonly type: 'removeFile'; readonly fileId: string }
  | { readonly type: 'setPermission'; readonly mode: PermissionMode }
  | { readonly type: 'setModel'; readonly modelId: ChatModelId }
  | { readonly type: 'decidePermission'; readonly authorizationId: string; readonly allow: boolean }
  | { readonly type: 'openExternal'; readonly url: string }
  | { readonly type: 'openFile'; readonly path: string }
  | { readonly type: 'copyCode'; readonly text: string };

export type HostToWebviewMessage = { readonly type: 'state'; readonly state: ChatState };
