import { randomUUID } from 'node:crypto';
import {
  TOOL_APPROVAL_TIMEOUT_MS,
  isToolApprovalId,
  isToolApprovalStatus,
  isToolCallId,
  isWriteToolName,
  toToolApprovalOutcome,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolApprovalStatus,
  type WriteToolName,
} from '../../shared/protocol/toolApproval.ts';
import {
  readWorkspaceCommandApproval, readWorkspaceCommandArgs, WORKSPACE_COMMAND_TOOL,
} from '../../shared/protocol/workspaceCommand.ts';
import { createHarnessRedactor } from './harnessDiagnostics.ts';
import type { HarnessWorkerMessage } from './workerProtocol.ts';
import { workspaceRelativePath } from './workspace/workspaceFiles.ts';

type ApprovalEvent = Extract<HarnessWorkerMessage, { readonly type: 'approval' | 'approvalResolved' }>;
type ToolDisplay =
  | { readonly toolName: WriteToolName; readonly paths: readonly string[] }
  | { readonly toolName: typeof WORKSPACE_COMMAND_TOOL; readonly args: ReturnType<typeof readWorkspaceCommandArgs> };
type ApprovalScope = { readonly write: boolean; readonly command: boolean };
type Pending = { readonly request: ToolApprovalRequest; readonly finish: (status: ToolApprovalStatus) => void };
const WRITE_ESCALATION = 'escalate sandbox to workspace-write: ';
const DEFAULT_REASON = '模型请求临时写入当前工作区。';
const MAX_TRACKED_CALLS = 64;

/** 每个 worker 只服务一轮，审批必须属于本轮根会话和已启用的工具。 */
export class HarnessApprovalGate {
  private readonly calls = new Map<string, ToolDisplay>();
  private readonly publish: (event: ApprovalEvent) => void;
  private readonly signal: AbortSignal;
  private readonly redact: (text: string) => string;
  private readonly redactCommand: (text: string) => string;
  private readonly scope: ApprovalScope;
  private pending?: Pending;
  private sessionId?: string;

  constructor(
    publish: (event: ApprovalEvent) => void,
    signal: AbortSignal,
    env: NodeJS.ProcessEnv = process.env,
    scope: ApprovalScope = { write: true, command: false },
  ) {
    this.publish = publish;
    this.signal = signal;
    this.scope = scope;
    this.redact = createHarnessRedactor(env);
    this.redactCommand = createHarnessRedactor(env, { redactAssignments: false });
  }

  bind(sessionId: string): void {
    this.sessionId = sessionId;
  }

  get busy(): boolean {
    return this.pending !== undefined;
  }

  /** 写入目标路径尽力匹配；命令必须与已观察到的调用完全一致。 */
  observe(event: unknown): void {
    if (!event || typeof event !== 'object' || !('type' in event) || !('data' in event)) return;
    const data = asRecord(event.data);
    if (event.type === 'tool/result') {
      const callId = asRecord(data?.message)?.toolCallId;
      if (typeof callId === 'string') this.calls.delete(callId);
    }
    if (event.type !== 'tool/call' || !data || !isToolCallId(data.callId) || this.calls.has(data.callId)
      || this.calls.size >= MAX_TRACKED_CALLS) return;
    if (isWriteToolName(data.name) && this.scope.write) {
      const args = parseToolArguments(data.arguments);
      const path = workspaceRelativePath(args?.file_path);
      this.calls.set(data.callId, { toolName: data.name, paths: path && this.redact(path) === path ? [path] : [] });
    } else if (data.name === WORKSPACE_COMMAND_TOOL && this.scope.command) {
      const args = readWorkspaceCommandArgs(parseToolArguments(data.arguments, 8_192));
      this.calls.set(data.callId, { toolName: data.name, args });
    }
  }

  async request(value: unknown): Promise<{ outcome: ToolApprovalOutcome }> {
    if (this.signal.aborted) return { outcome: 'cancelled' };
    const params = asRecord(value);
    const sessionId = this.sessionId;
    const toolName = params?.toolName;
    if (!sessionId || params?.sessionId !== sessionId || this.pending || typeof params.reason !== 'string') {
      return { outcome: 'rejected' };
    }
    const callId = isToolCallId(params.callId) ? params.callId : undefined;
    const seen = callId ? this.calls.get(callId) : undefined;
    if (seen && seen.toolName !== toolName) return { outcome: 'rejected' };
    const base = {
      id: randomUUID(),
      ...(callId && { callId }),
      expiresAt: Date.now() + TOOL_APPROVAL_TIMEOUT_MS,
    };
    let request: ToolApprovalRequest;
    if (isWriteToolName(toolName) && this.scope.write && params.reason.startsWith(WRITE_ESCALATION)) {
      request = {
        ...base, toolName, reason: this.displayReason(params.reason.slice(WRITE_ESCALATION.length)),
        paths: seen && 'paths' in seen ? seen.paths : [],
      };
    } else if (toolName === WORKSPACE_COMMAND_TOOL && this.scope.command && callId && seen?.toolName === toolName) {
      const approval = readWorkspaceCommandApproval(params.reason);
      const command = approval?.command;
      if (!command || !seen.args || seen.args.command.text !== command.text || seen.args.command.directory !== command.directory
        || seen.args.justification !== approval.justification || this.redactCommand(command.text) !== command.text
        || this.redactCommand(command.directory) !== command.directory) return { outcome: 'rejected' };
      this.calls.delete(callId);
      request = { ...base, toolName, command, paths: [], reason: this.displayReason(approval.justification, '模型请求执行命令。') };
    } else {
      return { outcome: 'rejected' };
    }
    const status = await new Promise<ToolApprovalStatus>((resolve) => {
      const finish = (decision: ToolApprovalStatus) => {
        if (this.pending?.request !== request) return;
        this.pending = undefined;
        clearTimeout(timer);
        this.signal.removeEventListener('abort', onAbort);
        this.publish({ type: 'approvalResolved', id: request.id, toolName: request.toolName, status: decision });
        resolve(decision);
      };
      const onAbort = () => finish('cancelled');
      const timer = setTimeout(() => finish('expired'), TOOL_APPROVAL_TIMEOUT_MS);
      this.pending = { request, finish };
      this.signal.addEventListener('abort', onAbort, { once: true });
      this.publish({ type: 'approval', sessionId, request });
    });
    return { outcome: toToolApprovalOutcome(status) };
  }

  decide(id: unknown, status: unknown): void {
    const current = this.pending;
    if (!current || !isToolApprovalId(id) || id !== current.request.id || !isToolApprovalStatus(status)) return;
    if (this.signal.aborted) current.finish('cancelled');
    else if (Date.now() >= current.request.expiresAt) current.finish('expired');
    else current.finish(status);
  }

  /** 传输关闭、超时及停止均使未结算的批准失效。 */
  close(): void {
    this.pending?.finish('cancelled');
    this.sessionId = undefined;
    this.calls.clear();
  }

  private displayReason(value: string, fallback = DEFAULT_REASON): string {
    if (value.length > 4_096) return fallback;
    const oneLine = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
    return this.redact(oneLine).slice(0, 360).trim() || fallback;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseToolArguments(value: unknown, maxLength = 4 * 1024 * 1024): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return asRecord(value);
  if (value.length > maxLength) return;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}
