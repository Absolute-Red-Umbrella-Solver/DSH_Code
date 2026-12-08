import { normalizeWorkspaceRelativePath } from './chatLinks.ts';
import { readWorkspaceCommand, WORKSPACE_COMMAND_TOOL, type WorkspaceCommand } from './workspaceCommand.ts';

export const TOOL_APPROVAL_TIMEOUT_MS = 60_000;
export type ToolApprovalDecision = 'allow' | 'deny';
export type ToolApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled';
export type WriteToolName = 'write' | 'edit';
export type ToolApprovalName = WriteToolName | typeof WORKSPACE_COMMAND_TOOL;

export type ToolApprovalRequest = {
  readonly id: string;
  readonly callId?: string;
  readonly reason: string;
  readonly expiresAt: number;
} & (
  | { readonly toolName: WriteToolName; readonly paths: readonly string[] }
  | { readonly toolName: typeof WORKSPACE_COMMAND_TOOL; readonly paths: readonly []; readonly command: WorkspaceCommand }
);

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

/** 提取 IPC 中可展示的审批数据，只在待审批的命令中保留完整文本。 */
export function readToolApprovalRequest(value: unknown): ToolApprovalRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, toolName, callId, reason, paths, expiresAt, command: commandValue } = value as Record<string, unknown>;
  if (!isToolApprovalId(id) || (callId !== undefined && !isToolCallId(callId))
    || typeof reason !== 'string' || !reason || reason.length > 360 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0
    || !Array.isArray(paths) || paths.length > 10 || !paths.every(isApprovalPath)) return;
  const base = { id, ...(callId && { callId }), reason, expiresAt };
  if (isWriteToolName(toolName)) return { ...base, toolName, paths: [...new Set<string>(paths)] };
  if (toolName === WORKSPACE_COMMAND_TOOL && callId && paths.length === 0) {
    const command = readWorkspaceCommand(commandValue);
    if (command) return { ...base, toolName, paths: [], command };
  }
}

export function readChatToolApproval(value: unknown): ChatToolApproval | undefined {
  const request = readToolApprovalRequest(value);
  if (request && value && typeof value === 'object' && 'requestId' in value && isToolApprovalId(value.requestId)) {
    return { ...request, requestId: value.requestId };
  }
}

function isApprovalPath(value: unknown): value is string {
  return typeof value === 'string' && normalizeWorkspaceRelativePath(value) === value;
}
