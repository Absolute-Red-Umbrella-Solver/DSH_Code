import type { ReasoningEffort } from '../../shared/protocol/chat.ts';

/** 扩展宿主与 SDK 工作进程之间的私有 IPC 数据。 */
export type HarnessWorkerRequest = {
  readonly cwd: string;
  readonly cliEntry: string;
  readonly dshHome: string;
  readonly modelId: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly prompt: string;
  readonly sessionId?: string;
};

/** 保持 IPC 连通地请求关闭当前一轮，便于继续接收入队回执。 */
export type HarnessWorkerCommand = HarnessWorkerRequest | { readonly type: 'cancel' };

/** 最近一次模型请求的输入用量，包含缓存命中与缓存写入。 */
export type HarnessWorkerUsage = {
  readonly usedTokens: number;
};

export type HarnessWorkerModelContext = {
  readonly provider: string;
  readonly model: string;
  readonly limitTokens?: number;
};

/** 只在 SDK 完成关闭后发送最终结果。 */
export type HarnessWorkerReply =
  | {
      readonly ok: true;
      readonly answer: string;
      readonly sessionId: string;
      readonly usage?: HarnessWorkerUsage;
      readonly modelContext?: HarnessWorkerModelContext;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly accepted?: true;
      readonly sessionId?: string;
      /** SDK 确认旧会话不存在或工作目录不匹配，并且尚未提交本轮提示。 */
      readonly resumeUnavailable?: true;
      /** SDK 关闭未确认 CLI 已退出，停止操作不能按成功反馈。 */
      readonly shutdownFailed?: true;
    };

/** 排队确认先于结果发送，宿主可据此清空草稿并继续等待回复。 */
export type HarnessWorkerMessage =
  | HarnessWorkerReply
  | { readonly type: 'accepted'; readonly sessionId: string };
