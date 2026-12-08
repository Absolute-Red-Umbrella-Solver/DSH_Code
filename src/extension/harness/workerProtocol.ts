import type { ChatActivity, ChatImageInput, ChatTokenUsage, ReasoningEffort } from '../../shared/protocol/chat.ts';
import type { ToolApprovalName, ToolApprovalOutcome, ToolApprovalRequest } from '../../shared/protocol/toolApproval.ts';
import type { ChatTurnChanges } from '../../shared/protocol/turnChanges.ts';
import type { ToolQuestion, ToolQuestionOutcome, ToolQuestionResponse } from '../../shared/protocol/userQuestion.ts';
import type { WorkspaceVersionEntries } from './workspace/workspaceReadVersions.ts';

/** 扩展宿主与 SDK 工作进程之间的私有 IPC 数据。 */
export type HarnessWorkerRequest = {
  readonly cwd: string;
  readonly processCwd?: string;
  readonly workspacePlugin?: string;
  readonly workspaceWrite?: true;
  readonly workspaceCommand?: true;
  readonly snapshot?: { readonly root: string; readonly id: string };
  readonly workspaceVersions?: WorkspaceVersionEntries;
  readonly cliEntry: string;
  readonly dshHome: string;
  readonly modelId: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly prompt: string;
  readonly images?: readonly ChatImageInput[];
  readonly sessionId?: string;
};

export type HarnessApprovalDecision = {
  readonly type: 'approvalDecision';
  readonly id: string;
  readonly outcome: ToolApprovalOutcome;
};

export type HarnessQuestionDecision = {
  readonly type: 'questionDecision';
  readonly id: string;
  readonly response: ToolQuestionResponse;
};

/** 保持 IPC 连通以便回复审批，以及在取消期间接收已入队的回执。 */
export type HarnessWorkerCommand =
  | HarnessWorkerRequest | HarnessApprovalDecision | HarnessQuestionDecision | { readonly type: 'cancel' };

/** 窗口显示最近请求的输入量，本轮明细累计实际收到的模型请求用量。 */
export type HarnessWorkerUsage = {
  readonly usedTokens?: number;
  readonly turn?: ChatTokenUsage;
};

export type HarnessWorkerModelContext = {
  readonly provider: string;
  readonly model: string;
  readonly limitTokens?: number;
};

/** 只在 SDK 完成关闭后发送最终结果。 */
export type HarnessWorkerReply = {
  readonly usage?: HarnessWorkerUsage;
  readonly modelContext?: HarnessWorkerModelContext;
  readonly turnChanges?: ChatTurnChanges;
  readonly workspaceVersions?: WorkspaceVersionEntries;
} & (
  | {
      readonly ok: true;
      readonly answer: string;
      readonly sessionId: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly accepted?: true;
      readonly sessionId?: string;
      /** SDK 确认旧会话不存在或工作目录不匹配，并且尚未提交本轮提示。 */
      readonly resumeUnavailable?: true;
      /** 工作区工具尚未就绪且本轮未提交，可重试隔离会话。 */
      readonly workspaceStartupFailed?: true;
      /** SDK 关闭未确认 CLI 已退出，停止操作不能按成功反馈。 */
      readonly shutdownFailed?: true;
    }
);

/** 排队确认先于结果发送，宿主可据此清空草稿并继续等待回复。 */
export type HarnessWorkerMessage =
  | HarnessWorkerReply
  | { readonly type: 'accepted'; readonly sessionId: string }
  | { readonly type: 'activity'; readonly activity: ChatActivity }
  | { readonly type: 'approval'; readonly sessionId: string; readonly request: ToolApprovalRequest }
  | { readonly type: 'question'; readonly sessionId: string; readonly question: ToolQuestion }
  | { readonly type: 'questionResolved'; readonly id: string; readonly outcome: ToolQuestionOutcome }
  | {
    readonly type: 'approvalResolved';
    readonly id: string;
    readonly toolName: ToolApprovalName;
    readonly outcome: ToolApprovalOutcome;
  };
