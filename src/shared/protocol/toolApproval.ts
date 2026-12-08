import { normalizeWorkspaceRelativePath } from './chatLinks.ts';

export const TOOL_APPROVAL_TIMEOUT_MS = 60_000;
export type ToolApprovalDecision = 'allow' | 'deny';
export type ToolApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled';
export type WriteToolName = 'write' | 'edit';

export type ToolApprovalRequest = {
  readonly id: string;
  readonly toolName: WriteToolName;
  readonly callId?: string;
  readonly reason: string;
  readonly paths: readonly string[];
  readonly expiresAt: number;
};

export type ChatToolApproval = ToolApprovalRequest & { readonly requestId: string };

export function isWriteToolName(value: unknown): value is WriteToolName {
  return value === 'write' || value === 'edit';
}

export function isToolApprovalId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value);
}

export function isToolCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(value);
}

export function isToolApprovalOutcome(value: unknown): value is ToolApprovalOutcome {
  return value === 'allowed-once' || value === 'rejected' || value === 'cancelled';
}

/** 提取 IPC 中允许展示的元数据，拒绝原始工具参数和越界路径。 */
export function readToolApprovalRequest(value: unknown): ToolApprovalRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, toolName, callId, reason, paths, expiresAt } = value as Record<string, unknown>;
  if (!isToolApprovalId(id) || !isWriteToolName(toolName) || (callId !== undefined && !isToolCallId(callId))
    || typeof reason !== 'string' || !reason || reason.length > 360 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0
    || !Array.isArray(paths) || paths.length > 10 || !paths.every(isApprovalPath)) return;
  return { id, toolName, ...(callId && { callId }), reason, paths: [...new Set<string>(paths)], expiresAt };
}

export function readChatToolApproval(value: unknown): ChatToolApproval | undefined {
  const request = readToolApprovalRequest(value);
  if (request && value && typeof value === 'object' && 'requestId' in value && isToolApprovalId(value.requestId)) {
    return { ...request, requestId: value.requestId };
  }
}

function isApprovalPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && normalizeWorkspaceRelativePath(value) === value;
}
