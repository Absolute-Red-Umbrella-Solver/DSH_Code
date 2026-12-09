import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ChatActivity } from '../../shared/protocol/chat.ts';
import { readChatActivity } from '../../shared/protocol/toolActivity.ts';
import {
  isToolApprovalStatus, isWriteToolName, readToolApprovalRequest, toToolApprovalOutcome,
  type ToolApprovalName, type ToolApprovalRequest, type ToolApprovalResolution, type ToolApprovalStatus,
} from '../../shared/protocol/toolApproval.ts';
import { WORKSPACE_COMMAND_TOOL } from '../../shared/protocol/workspaceCommand.ts';
import { readChatTurnChanges } from '../../shared/protocol/turnChanges.ts';
import {
  isToolQuestionOutcome, readToolQuestion, readToolQuestionResponse,
  type ToolQuestion, type ToolQuestionOutcome, type ToolQuestionResponse,
} from '../../shared/protocol/userQuestion.ts';
import type { HarnessDiagnostics } from './harnessDiagnostics.ts';
import type { HarnessLaunch } from './readHarnessLaunch.ts';
import { TurnSnapshotStore } from './snapshots/turnSnapshots.ts';
import type { HarnessWorkerCommand, HarnessWorkerMessage, HarnessWorkerReply, HarnessWorkerRequest } from './workerProtocol.ts';
import { readWorkspaceVersionEntries } from './workspace/workspaceReadVersions.ts';

const TURN_TIMEOUT_MS = 180_000;
// SDK 的 shutdown、EOF 和终止阶梯最多等待约 13 秒，需要留出关闭及 IPC 缓冲时间。
const SHUTDOWN_GRACE_MS = 20_000;
const CANCELLED = 'Harness 工作进程已取消。';
const SHUTDOWN_UNCONFIRMED = '停止时未能确认 Harness 子进程已退出。';
type WorkerTurn = Pick<HarnessWorkerRequest, 'modelId' | 'reasoningEffort' | 'prompt' | 'images' | 'sessionId' | 'workspaceVersions'>;
type WorkerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly onAccepted: (sessionId: string) => void;
  readonly onActivity?: (activity: ChatActivity) => void;
  readonly onApproval?: (request: ToolApprovalRequest, decide: (status: ToolApprovalStatus) => void, eligible: boolean) => void;
  readonly onApprovalClosed?: (resolution: ToolApprovalResolution) => void;
  readonly canApprove?: (root: string, tool: ToolApprovalName) => boolean;
  readonly approveTargets?: (root: string, paths: readonly string[]) => boolean;
  readonly onQuestion?: (question: ToolQuestion, respond: (response: ToolQuestionResponse) => void) => void;
  readonly onQuestionClosed?: (id: string, outcome: ToolQuestionOutcome) => void;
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
  { env = process.env, onAccepted, onActivity, onApproval, onApprovalClosed, canApprove, approveTargets,
    onQuestion, onQuestionClosed, signal, diagnostics }: WorkerOptions,
): Promise<HarnessWorkerReply> {
  if (signal?.aborted) return { ok: false, error: CANCELLED };
  if (!env.DEEPSEEK_API_KEY?.trim()) {
    return { ok: false, error: '请在侧栏设置 DeepSeek API Key，或在启动 VS Code 前设置 DEEPSEEK_API_KEY。' };
  }

  const {
    nodeExecutable, workerEntry, cwd, dshHome, cliEntry, processCwd, workspacePlugin, workspaceWrite, workspaceCommand, snapshotRoot,
  } = launch;
  if (workspaceWrite && !snapshotRoot) return { ok: false, error: '缺少本轮快照目录，工作区写入未开启。' };
  const snapshot = workspaceWrite && snapshotRoot ? { root: snapshotRoot, id: randomUUID() } : undefined;
  const request: HarnessWorkerRequest = {
    ...turn, cwd, dshHome, cliEntry, processCwd, workspacePlugin, workspaceWrite, workspaceCommand, snapshot,
  };
  const workerEnv = pickWorkerEnv(env, workspaceCommand);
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
    let earlyApproval: { readonly sessionId: string; readonly request: ToolApprovalRequest } | undefined;
    let pendingApproval: ToolApprovalRequest | undefined;
    let submittedApproval: ToolApprovalStatus | undefined;
    let pendingQuestion: ToolQuestion | undefined;
    let questionAnswered = false;

    function closeQuestion(outcome: ToolQuestionOutcome): void {
      const pending = pendingQuestion;
      if (!pending) return;
      pendingQuestion = undefined;
      onQuestionClosed?.(pending.id, outcome);
    }

    function receiveQuestion(question: ToolQuestion): void {
      if (pendingQuestion || stopReason || !child.connected) return;
      pendingQuestion = question;
      questionAnswered = false;
      const respond = (value: ToolQuestionResponse) => {
        if (pendingQuestion !== question || questionAnswered || !child.connected || stopReason) return;
        const response = readToolQuestionResponse(value, question.questions);
        if (!response) return;
        questionAnswered = true;
        const command: HarnessWorkerCommand = {
          type: 'questionDecision', id: question.id,
          response: signal?.aborted || Date.now() >= question.expiresAt ? { cancelled: true } : response,
        };
        child.send(command, (error) => {
          if (error) stop('无法将澄清答案发送给 Harness 工作进程。');
        });
      };
      if (onQuestion && !pendingApproval) onQuestion(question, respond);
      else respond({ cancelled: true });
    }

    function closeApproval(status: ToolApprovalStatus): void {
      const pending = pendingApproval;
      if (!pending) return;
      pendingApproval = undefined;
      diagnostics?.recordApproval(pending.toolName, toToolApprovalOutcome(status));
      onApprovalClosed?.({ id: pending.id, toolName: pending.toolName, status });
    }

    function receiveApproval(approval: ToolApprovalRequest): void {
      if (pendingApproval || stopReason || !child.connected) return;
      pendingApproval = approval;
      submittedApproval = undefined;

      function allowed(checkTargets = false): boolean {
        try {
          if (canApprove && !canApprove(cwd, approval.toolName)) return false;
          return !checkTargets || !isWriteToolName(approval.toolName) || !approveTargets || approveTargets(cwd, approval.paths);
        } catch {
          return false;
        }
      }

      const decide = (status: ToolApprovalStatus) => {
        if (pendingApproval !== approval || submittedApproval || !child.connected || stopReason || !isToolApprovalStatus(status)) return;
        if (signal?.aborted) status = 'cancelled';
        else if (Date.now() >= approval.expiresAt) status = 'expired';
        else if (status === 'approved' && !allowed(true)) status = 'blocked';
        submittedApproval = status;
        const command: HarnessWorkerCommand = {
          type: 'approvalDecision', id: approval.id, status,
        };
        child.send(command, (error) => {
          if (error) stop('无法将审批结果发送给 Harness 工作进程。');
        });
      };
      if (onApproval && !pendingQuestion) onApproval(approval, decide, allowed());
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
          if (!workspacePlugin || !onActivity) return;
          const activity = readChatActivity(message.activity);
          if (activity?.tool === WORKSPACE_COMMAND_TOOL && !workspaceCommand) return;
          if (activity && (!stopReason || stopReason === CANCELLED && workspaceWrite && activity.change)) {
            onActivity(activity);
          }
          return;
        }
        if (message.type === 'approval') {
          if (!workspacePlugin || typeof message.sessionId !== 'string' || !message.sessionId) return;
          const approval = readToolApprovalRequest(message.request);
          if (!approval || !(approval.toolName === WORKSPACE_COMMAND_TOOL ? workspaceCommand : workspaceWrite)) return;
          if (sessionId === message.sessionId) receiveApproval(approval);
          // 审批可能先于队列回执到达。等会话标识确认后才交给界面。
          else if (sessionId === undefined && !earlyApproval && (!turn.sessionId || turn.sessionId === message.sessionId)) {
            earlyApproval = { sessionId: message.sessionId, request: approval };
          }
          return;
        }
        if (message.type === 'approvalResolved') {
          if (!isToolApprovalStatus(message.status)) return;
          if (earlyApproval?.request.id === message.id && earlyApproval.request.toolName === message.toolName) earlyApproval = undefined;
          if (pendingApproval?.id === message.id && pendingApproval.toolName === message.toolName
            && (message.status !== 'approved' || submittedApproval === 'approved')) closeApproval(message.status);
          return;
        }
        if (message.type === 'question') {
          if (workspacePlugin && typeof message.sessionId === 'string' && message.sessionId
            && (sessionId === undefined || sessionId === message.sessionId)) {
            const question = readToolQuestion(message.question);
            if (question) receiveQuestion(question);
          }
          return;
        }
        if (message.type === 'questionResolved') {
          if (pendingQuestion?.id === message.id && isToolQuestionOutcome(message.outcome)) closeQuestion(message.outcome);
          return;
        }
        if (message.type !== 'accepted' || typeof message.sessionId !== 'string'
          || !message.sessionId || sessionId !== undefined) return;
        sessionId = message.sessionId;
        onAccepted(sessionId);
        const queued = earlyApproval;
        earlyApproval = undefined;
        if (queued?.sessionId === sessionId) receiveApproval(queued.request);
      } else if (typeof message.ok === 'boolean') {
        const { workspaceVersions, ...result } = message;
        const entries = workspacePlugin && message.ok && message.sessionId === sessionId
          ? readWorkspaceVersionEntries(workspaceVersions) : undefined;
        reply = entries?.length ? { ...result, workspaceVersions: entries } : result;
      }
    });
    child.once('close', async (code) => {
      closed = true;
      closeApproval('cancelled');
      closeQuestion('cancelled');
      clearTimeout(deadline);
      clearTimeout(forceStop);
      signal?.removeEventListener('abort', abort);
      const shutdownFailed = Boolean(stopReason && child.pid && code !== 0)
        || reply?.ok === false && reply.shutdownFailed === true;
      // 即使模型回复失败或用户停止，本轮已确认的落盘操作也必须可审阅。
      const turnChanges = snapshot && await finalizeTurnReview(snapshot, cwd, shutdownFailed);
      if (!stopReason && code === 0 && reply) {
        resolve(turnChanges ? { ...reply, turnChanges } : reply);
      } else {
        const acknowledged = sessionId ?? (reply?.ok || reply?.accepted ? reply.sessionId : undefined);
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
          ...(turnChanges && { turnChanges }),
        });
      }
    });

    child.send(request, (error) => {
      if (error) stop('无法将请求发送给 Harness 工作进程。');
    });
  });
}

async function finalizeTurnReview(snapshot: NonNullable<HarnessWorkerRequest['snapshot']>, cwd: string, shutdownFailed: boolean) {
  const store = new TurnSnapshotStore(snapshot.root, cwd);
  const summary = await (shutdownFailed ? store.read(snapshot.id) : store.complete(snapshot.id))
    .catch(() => store.read(snapshot.id).catch(() => undefined));
  return readChatTurnChanges(summary);
}

/** 不把工作区环境、浏览器令牌、NODE_OPTIONS 或其他应用凭据传给工作进程。 */
function pickWorkerEnv(env: NodeJS.ProcessEnv, commandEnabled?: true): NodeJS.ProcessEnv {
  return {
    SystemRoot: env.SystemRoot ?? process.env.SystemRoot,
    DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
    DEEPSEEK_BASE_URL: env.DEEPSEEK_BASE_URL,
    NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS,
    DSH_CODE_COMMAND_PATH: commandEnabled ? process.env.Path ?? process.env.PATH : undefined,
  };
}
