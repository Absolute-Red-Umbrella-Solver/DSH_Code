import { fork } from 'node:child_process';
import type { ChatActivity } from '../../shared/protocol/chat.ts';
import { readChatActivity } from '../../shared/protocol/toolActivity.ts';
import {
  isToolApprovalOutcome, readToolApprovalRequest, type ToolApprovalOutcome, type ToolApprovalRequest,
} from '../../shared/protocol/toolApproval.ts';
import type { HarnessDiagnostics } from './harnessDiagnostics.ts';
import type { HarnessLaunch } from './readHarnessLaunch.ts';
import type { HarnessWorkerCommand, HarnessWorkerMessage, HarnessWorkerReply, HarnessWorkerRequest } from './workerProtocol.ts';

const TURN_TIMEOUT_MS = 180_000;
// SDK 的 shutdown、EOF 和终止阶梯最多等待约 13 秒，需要留出关闭及 IPC 缓冲时间。
const SHUTDOWN_GRACE_MS = 20_000;
const CANCELLED = 'Harness 工作进程已取消。';
const SHUTDOWN_UNCONFIRMED = '停止时未能确认 Harness 子进程已退出。';
type WorkerTurn = Pick<HarnessWorkerRequest, 'modelId' | 'reasoningEffort' | 'prompt' | 'images' | 'sessionId'>;
type WorkerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly onAccepted: (sessionId: string) => void;
  readonly onActivity?: (activity: ChatActivity) => void;
  readonly onApproval?: (request: ToolApprovalRequest, decide: (outcome: ToolApprovalOutcome) => void) => void;
  readonly onApprovalClosed?: (id: string) => void;
  readonly signal?: AbortSignal;
  readonly diagnostics?: HarnessDiagnostics;
};

/**
 * 使用独立 Node 执行单轮 SDK 请求。先传递入队确认，再等工作进程关闭后返回。
 * @param launch 已校验的本机运行路径。
 * @param turn 本轮文本和已有会话标识。
 * @param options 用于及时传递入队确认、限制子进程环境及取消工作的选项。
 */
export async function runHarnessWorker(
  launch: HarnessLaunch,
  turn: WorkerTurn,
  { env = process.env, onAccepted, onActivity, onApproval, onApprovalClosed, signal, diagnostics }: WorkerOptions,
): Promise<HarnessWorkerReply> {
  if (signal?.aborted) return { ok: false, error: CANCELLED };
  if (!env.DEEPSEEK_API_KEY?.trim()) {
    return { ok: false, error: '请在侧栏设置 DeepSeek API Key，或在启动 VS Code 前设置 DEEPSEEK_API_KEY。' };
  }

  const { nodeExecutable, workerEntry, cwd, dshHome, cliEntry, processCwd, workspacePlugin, workspaceWrite } = launch;
  const request: HarnessWorkerRequest = { ...turn, cwd, dshHome, cliEntry, processCwd, workspacePlugin, workspaceWrite };
  const workerEnv = pickWorkerEnv(env);
  diagnostics?.recordLaunch(launch);
  const child = fork(workerEntry, [], {
    cwd: processCwd ?? cwd,
    execPath: nodeExecutable,
    execArgv: [],
    env: workerEnv,
    stdio: ['ignore', 'ignore', diagnostics ? 'pipe' : 'ignore', 'ipc'],
    windowsHide: true,
  });
  if (child.stderr) diagnostics?.captureStderr(child.stderr, workerEnv);

  return new Promise<HarnessWorkerReply>((resolve) => {
    let sessionId: string | undefined;
    let reply: HarnessWorkerReply | undefined;
    let stopReason: string | undefined;
    let forceStop: NodeJS.Timeout | undefined;
    let closed = false;
    let pendingApproval: ToolApprovalRequest | undefined;
    let approvalAnswered = false;

    function closeApproval(outcome: ToolApprovalOutcome): void {
      const pending = pendingApproval;
      if (!pending) return;
      pendingApproval = undefined;
      diagnostics?.recordApproval(pending.toolName, outcome);
      onApprovalClosed?.(pending.id);
    }

    function receiveApproval(approval: ToolApprovalRequest): void {
      if (pendingApproval || stopReason || !child.connected) return;
      pendingApproval = approval;
      approvalAnswered = false;
      const decide = (outcome: ToolApprovalOutcome) => {
        if (pendingApproval !== approval || approvalAnswered || !child.connected || stopReason) return;
        approvalAnswered = true;
        const command: HarnessWorkerCommand = {
          type: 'approvalDecision',
          id: approval.id,
          outcome: signal?.aborted ? 'cancelled' : Date.now() >= approval.expiresAt ? 'rejected' : outcome,
        };
        child.send(command, (error) => {
          if (error) stop('无法将审批结果发送给 Harness 工作进程。');
        });
      };
      if (onApproval) onApproval(approval, decide);
      else decide('rejected');
    }

    function stop(reason: string, preserveReceipts = false): void {
      if (closed || stopReason) return;
      stopReason = reason;
      if (child.connected) {
        if (preserveReceipts) {
          // SDK 入队回执可能与停止交错。保持 IPC 直到工作进程关闭，以便保留会话。
          const command: HarnessWorkerCommand = { type: 'cancel' };
          child.send(command, (error) => {
            if (error && child.connected) child.disconnect();
          });
        } else {
          // 通道故障或超时仍以 IPC 断开通知子进程调用 SDK.close。
          child.disconnect();
        }
      }
      forceStop = setTimeout(() => child.kill(), SHUTDOWN_GRACE_MS);
    }

    const deadline = setTimeout(() => stop('Harness 响应超时，请检查模型服务后再试。'), TURN_TIMEOUT_MS);
    const abort = () => stop(CANCELLED, true);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop('无法启动或关闭 Harness 工作进程，请检查本机 Node.js 配置。'));
    child.on('message', (message: HarnessWorkerMessage) => {
      if (!message || typeof message !== 'object') return;
      if ('type' in message) {
        if (message.type === 'activity') {
          if (!workspacePlugin || stopReason || signal?.aborted || !onActivity) return;
          const activity = readChatActivity(message.activity);
          if (activity) onActivity(activity);
          return;
        }
        if (message.type === 'approval') {
          if (workspaceWrite && workspacePlugin && typeof message.sessionId === 'string' && message.sessionId
            && (sessionId === undefined || sessionId === message.sessionId)) {
            const approval = readToolApprovalRequest(message.request);
            if (approval) receiveApproval(approval);
          }
          return;
        }
        if (message.type === 'approvalResolved') {
          if (pendingApproval?.id === message.id && pendingApproval.toolName === message.toolName
            && isToolApprovalOutcome(message.outcome)) closeApproval(message.outcome);
          return;
        }
        if (message.type !== 'accepted' || typeof message.sessionId !== 'string'
          || !message.sessionId || sessionId !== undefined) return;
        sessionId = message.sessionId;
        onAccepted(sessionId);
      } else if (typeof message.ok === 'boolean') {
        reply = message;
      }
    });
    child.once('close', (code) => {
      closed = true;
      closeApproval('cancelled');
      clearTimeout(deadline);
      clearTimeout(forceStop);
      signal?.removeEventListener('abort', abort);
      if (!stopReason && code === 0 && reply) {
        resolve(reply);
      } else {
        const acknowledged = sessionId ?? (reply?.ok || reply?.accepted ? reply.sessionId : undefined);
        const shutdownFailed = Boolean(stopReason && child.pid && code !== 0)
          || reply?.ok === false && reply.shutdownFailed === true;
        resolve({
          ok: false,
          error: shutdownFailed
            ? SHUTDOWN_UNCONFIRMED
            : stopReason ?? 'Harness 工作进程意外结束，请检查 Node.js 与 CLI 版本。',
          shutdownFailed: shutdownFailed ? true : undefined,
          sessionId: acknowledged,
          accepted: acknowledged ? true : undefined,
          ...(reply?.usage && { usage: reply.usage }),
          ...(reply?.modelContext && { modelContext: reply.modelContext }),
        });
      }
    });

    child.send(request, (error) => {
      if (error) stop('无法将请求发送给 Harness 工作进程。');
    });
  });
}

/** 不把工作区环境、浏览器令牌、NODE_OPTIONS 或其他应用凭据传给工作进程。 */
function pickWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    SystemRoot: env.SystemRoot,
    DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
    DEEPSEEK_BASE_URL: env.DEEPSEEK_BASE_URL,
    NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS,
  };
}
