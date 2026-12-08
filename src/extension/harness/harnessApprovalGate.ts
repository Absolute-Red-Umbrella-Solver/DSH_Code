import { randomUUID } from 'node:crypto';
import {
  TOOL_APPROVAL_TIMEOUT_MS,
  isToolApprovalId,
  isToolApprovalOutcome,
  isToolCallId,
  isWriteToolName,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type WriteToolName,
} from '../../shared/protocol/toolApproval.ts';
import { createHarnessRedactor } from './harnessDiagnostics.ts';
import type { HarnessWorkerMessage } from './workerProtocol.ts';
import { workspaceRelativePath } from './workspace/workspaceFiles.ts';

type ApprovalEvent = Extract<HarnessWorkerMessage, { readonly type: 'approval' | 'approvalResolved' }>;
type ToolDisplay = { readonly toolName: WriteToolName; readonly paths: readonly string[] };
type Pending = { readonly request: ToolApprovalRequest; readonly finish: (outcome: ToolApprovalOutcome) => void };
const WRITE_ESCALATION = 'escalate sandbox to workspace-write: ';
const DEFAULT_REASON = '模型请求临时写入当前工作区。';
const MAX_TRACKED_CALLS = 64;

/** 每个 worker 只服务一轮，审批必须属于本轮根会话和已启用的写工具。 */
export class HarnessApprovalGate {
  private readonly calls = new Map<string, ToolDisplay>();
  private readonly publish: (event: ApprovalEvent) => void;
  private readonly signal: AbortSignal;
  private readonly redact: (text: string) => string;
  private pending?: Pending;
  private sessionId?: string;

  constructor(
    publish: (event: ApprovalEvent) => void,
    signal: AbortSignal,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.publish = publish;
    this.signal = signal;
    this.redact = createHarnessRedactor(env);
  }

  bind(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** SDK 有时先送询问再送调用事件。目标路径尽力匹配，不缓存工具的文件内容。 */
  observe(event: unknown): void {
    if (!event || typeof event !== 'object' || !('type' in event) || !('data' in event)) return;
    const data = asRecord(event.data);
    if (event.type === 'tool/result') {
      const callId = asRecord(data?.message)?.toolCallId;
      if (typeof callId === 'string') this.calls.delete(callId);
    }
    if (event.type !== 'tool/call' || !data || !isToolCallId(data.callId) || !isWriteToolName(data.name)
      || this.calls.size >= MAX_TRACKED_CALLS) return;
    const args = parseToolArguments(data.arguments);
    const path = workspaceRelativePath(args?.file_path);
    const paths = path && path.length <= 512 && this.redact(path) === path ? [path] : [];
    this.calls.set(data.callId, { toolName: data.name, paths });
  }

  async request(value: unknown): Promise<{ outcome: ToolApprovalOutcome }> {
    if (this.signal.aborted) return { outcome: 'cancelled' };
    const params = asRecord(value);
    const sessionId = this.sessionId;
    const toolName = params?.toolName;
    if (!sessionId || params?.sessionId !== sessionId || !isWriteToolName(toolName) || this.pending
      || typeof params.reason !== 'string' || !params.reason.startsWith(WRITE_ESCALATION)) {
      return { outcome: 'rejected' };
    }
    const callId = isToolCallId(params.callId) ? params.callId : undefined;
    const seen = callId ? this.calls.get(callId) : undefined;
    if (seen && seen.toolName !== toolName) return { outcome: 'rejected' };
    const request: ToolApprovalRequest = {
      id: randomUUID(),
      toolName,
      ...(callId && { callId }),
      reason: this.displayReason(params.reason.slice(WRITE_ESCALATION.length)),
      paths: seen?.paths ?? [],
      expiresAt: Date.now() + TOOL_APPROVAL_TIMEOUT_MS,
    };
    const outcome = await new Promise<ToolApprovalOutcome>((resolve) => {
      const finish = (decision: ToolApprovalOutcome) => {
        if (this.pending?.request !== request) return;
        this.pending = undefined;
        clearTimeout(timer);
        this.signal.removeEventListener('abort', onAbort);
        this.publish({ type: 'approvalResolved', id: request.id, toolName, outcome: decision });
        resolve(decision);
      };
      const onAbort = () => finish('cancelled');
      const timer = setTimeout(() => finish('rejected'), TOOL_APPROVAL_TIMEOUT_MS);
      this.pending = { request, finish };
      this.signal.addEventListener('abort', onAbort, { once: true });
      this.publish({ type: 'approval', sessionId, request });
    });
    return { outcome };
  }

  decide(id: unknown, outcome: unknown): void {
    const current = this.pending;
    if (!current || !isToolApprovalId(id) || id !== current.request.id || !isToolApprovalOutcome(outcome)) return;
    if (this.signal.aborted) current.finish('cancelled');
    else if (Date.now() >= current.request.expiresAt) current.finish('rejected');
    else current.finish(outcome);
  }

  /** 传输关闭、超时及停止均使未结算的批准失效。 */
  close(): void {
    this.pending?.finish('cancelled');
    this.sessionId = undefined;
    this.calls.clear();
  }

  private displayReason(value: string): string {
    if (value.length > 4_096) return DEFAULT_REASON;
    const oneLine = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
    return this.redact(oneLine).slice(0, 360).trim() || DEFAULT_REASON;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseToolArguments(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return asRecord(value);
  if (value.length > 4 * 1024 * 1024) return;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}
