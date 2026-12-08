import {
  DeepSeekHarness, JsonRpcResponseError, RequestTimeoutError, TransportClosedError,
  type DeepSeekHarnessOptions, type SdkPromptContentBlock,
} from '@deepseek-ai/dsh-sdk-client';
import { access } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { REASONING_EFFORTS, supportsChatImages } from '../../shared/protocol/chat.ts';
import { isTurnReviewId } from '../../shared/protocol/turnChanges.ts';
import { readChatImageInputs } from '../chat/readChatImageInputs.ts';
import { HarnessApprovalGate } from './harnessApprovalGate.ts';
import { prepareHarnessEnvironment } from './harnessEnvironment.ts';
import { HarnessQuestionGate } from './harnessQuestionGate.ts';
import { observeHarnessActivities } from './harnessToolActivities.ts';
import { readHarnessTurn } from './harnessTurnEvents.ts';
import { readWorkspaceVersionEntries, type WorkspaceVersionEntries } from './workspace/workspaceReadVersions.ts';
import { readWorkspaceVersionFile } from './workspace/workspaceVersionFile.ts';
import type { HarnessWorkerMessage, HarnessWorkerReply, HarnessWorkerRequest } from './workerProtocol.ts';

const INITIALIZE_TIMEOUT_MS = 45_000;
const WORKSPACE_INITIALIZE_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 120_000;
type TurnStage = 'prepare' | 'start' | 'resume' | 'prompt' | 'wait';
class SessionDirectoryMismatch extends Error {}

/**
 * 用独立 Node 工作进程驱动一轮 SDK 对话，拿到结果后回收 CLI。
 * @param request 扩展宿主校验后提供的路径、模型、本轮输入和会话标识。
 * @param signal 扩展宿主请求停止或关闭 IPC 时中止当前运行。
 */
async function runTurn(
  request: HarnessWorkerRequest, signal: AbortSignal, approvals?: HarnessApprovalGate, questions?: HarnessQuestionGate,
): Promise<HarnessWorkerReply> {
  let stage: TurnStage = 'prepare';
  let acceptedSession: string | undefined;
  let runtime: DeepSeekHarness | undefined;
  let environment: Awaited<ReturnType<typeof prepareHarnessEnvironment>> | undefined;
  let activities: ReturnType<typeof observeHarnessActivities> | undefined;
  let interrupted: HarnessWorkerReply | undefined;
  let workspaceVersions: WorkspaceVersionEntries | undefined;
  let completed = false;
  let reply: HarnessWorkerReply;
  const stop = () => {
    approvals?.close();
    questions?.close();
    void runtime?.close().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });

  try {
    signal.throwIfAborted();
    environment = await prepareHarnessEnvironment(request.dshHome, request.workspacePlugin ? {
      plugin: request.workspacePlugin, root: request.cwd, writeEnabled: request.workspaceWrite,
      commandEnabled: request.workspaceCommand,
      snapshot: request.snapshot, versions: request.workspaceVersions, resumed: request.sessionId !== undefined,
    } : undefined);
    signal.throwIfAborted();

    stage = 'start';
    runtime = new DeepSeekHarness({
      dshBin: request.cliEntry,
      profile: 'sdk-minimal',
      patches: [environment.patch],
      dshHome: request.dshHome,
      cwd: request.cwd,
      processCwd: request.processCwd ?? request.cwd,
      env: environment.env,
      provider: 'deepseek-official',
      model: request.modelId,
      // IPC 已验证为适配器的四个取值。SDK 在类型上使用带品牌的字符串。
      reasoningEffort: request.reasoningEffort as DeepSeekHarnessOptions['reasoningEffort'],
      initializeTimeoutMs: request.workspacePlugin ? WORKSPACE_INITIALIZE_TIMEOUT_MS : INITIALIZE_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      approvalRequests: approvals !== undefined,
      onUserQuestion: questions ? async (question, { signal: questionSignal }) => {
        if (approvals?.busy) return { cancelled: true };
        return questions.ask(question, questionSignal);
      } : undefined,
    });

    const client = runtime.client;
    // SDK 要求先启动传输、登记审批处理器，再执行 initialize 握手。
    client.start();
    client.onRequest(async (method, params) => {
      if (method === 'approval/request') {
        if (questions?.busy) return { outcome: 'rejected' };
        return approvals?.request(params) ?? { outcome: 'rejected' };
      }
      throw new Error('Unsupported Harness request');
    });
    await runtime.start();
    signal.throwIfAborted();
    if (environment.workspaceReady) {
      await access(environment.workspaceReady).catch(() => {
        throw new Error(`Profile plugin dsh-code-workspace-tools did not become ready (${request.workspacePlugin}).`);
      });
    }

    stage = 'resume';
    const session = request.sessionId ? await runtime.resumeSession(request.sessionId) : runtime.session();
    if (request.sessionId && resolve(request.cwd) !== resolve(await session.getWorkingDirectory())) {
      throw new SessionDirectoryMismatch();
    }

    approvals?.bind(session.id);
    questions?.bind(session.id);
    const subscription = client.subscribeSessionTree(session.id);
    activities = request.workspacePlugin ? observeHarnessActivities(client, session.id,
      (activity) => { if (!signal.aborted || activity.change) send({ type: 'activity', activity }); },
      approvals && ((event) => approvals.observe(event)), environment.workspaceReady) : undefined;
    try {
      stage = 'prompt';
      signal.throwIfAborted();
      // 使用普通提示接口保留斜杠开头的文本语义，并取得明确的排队回执。
      await client.prompt(session.id, promptContent(request));
      acceptedSession = session.id;
      send({ type: 'accepted', sessionId: session.id });
      signal.throwIfAborted();
      stage = 'wait';
      await client.request('session/wait', { sessionId: session.id });
      signal.throwIfAborted();
      reply = readHarnessTurn(subscription, session.id);
      completed = reply.ok;
    } catch (error) {
      if (acceptedSession) {
        // 中断时只结算已收到的用量，保留原有的失败或取消结果。
        try {
          interrupted = readHarnessTurn(subscription, session.id);
        } catch {
          // 不完整事件无法提供可靠用量。
        }
      }
      throw error;
    } finally {
      activities?.close();
      subscription.close();
    }
  } catch (error) {
    if (!signal.aborted && (stage === 'prepare' || stage === 'start'
      || error instanceof TransportClosedError || error instanceof RequestTimeoutError)) {
      writeWorkerDiagnostic(stage, error);
    }
    const message = describeFailure(stage, error, signal.aborted);
    const resumeUnavailable = !signal.aborted && stage === 'resume' && request.sessionId
      && (error instanceof SessionDirectoryMismatch || isMissingSession(error, request.sessionId));
    reply = {
      ok: false,
      error: message,
      accepted: acceptedSession ? true : undefined,
      sessionId: acceptedSession,
      ...(interrupted?.usage && { usage: interrupted.usage }),
      ...(interrupted?.modelContext && { modelContext: interrupted.modelContext }),
      resumeUnavailable: resumeUnavailable ? true : undefined,
      workspaceStartupFailed: request.workspacePlugin && !signal.aborted && (stage === 'prepare' || stage === 'start')
        ? true : undefined,
    };
  } finally {
    signal.removeEventListener('abort', stop);
    approvals?.close();
    questions?.close();
    try {
      await runtime?.close();
      if (completed && !signal.aborted && environment?.workspaceReady) {
        workspaceVersions = await readWorkspaceVersionFile(environment.workspaceReady).catch(() => undefined);
      }
    } catch (error) {
      writeWorkerDiagnostic('shutdown', error);
      // SDK 回收失败时保留已排队状态，防止用户无意重复提交。
      reply = {
        ok: false,
        error: 'Harness 关闭时未能确认子进程已退出。',
        shutdownFailed: true,
        accepted: acceptedSession ? true : undefined,
        sessionId: acceptedSession,
      };
    } finally {
      activities?.publishCompletedWrites();
      await environment?.dispose();
    }
  }
  return workspaceVersions?.length ? { ...reply, workspaceVersions } : reply;
}

function promptContent({ prompt, images }: HarnessWorkerRequest): SdkPromptContentBlock[] {
  const blocks: SdkPromptContentBlock[] = [];
  if (prompt.trim()) blocks.push({ type: 'text', text: prompt });
  for (const { data, mimeType, name } of images ?? []) {
    blocks.push({ type: 'image', data, mimeType, name });
  }
  return blocks;
}

/** SDK 的传输和初始化异常带有 CLI stderr 尾部，交给宿主脱敏后保留。 */
function writeWorkerDiagnostic(stage: TurnStage | 'shutdown', error: unknown): void {
  const errors = error instanceof AggregateError ? error.errors : [error];
  for (const cause of errors) {
    if (cause instanceof Error) {
      process.stderr.write(`[${stage}] ${cause.name}: ${cause.message}\n`);
    }
  }
}

/** 当前 SDK 将服务端存储异常转为 JSON-RPC 的错误消息，缺失会话可按固定格式识别。 */
function isMissingSession(error: unknown, sessionId: string): boolean {
  return error instanceof JsonRpcResponseError && error.code === -32603
    && error.message === `session "${sessionId}" not found`;
}

function describeFailure(stage: TurnStage, error: unknown, cancelled: boolean): string {
  if (cancelled) return 'Harness 工作进程已取消。';
  if (stage === 'prepare') return '无法准备 Harness 专用数据目录。';
  if (stage === 'start') {
    return error instanceof RequestTimeoutError
      ? 'Harness SDK 握手超时，请检查 CLI 与模型配置。'
      : '无法初始化 Harness，请检查 CLI 版本与模型配置。';
  }
  if (stage === 'resume') return '无法恢复原来的 Harness 会话，请开始新对话。';
  if (error instanceof RequestTimeoutError) return 'Harness 回复超时，请检查模型服务。';
  return 'Harness 执行失败，请检查模型配置和网络连接。';
}

function readRequest(value: unknown): HarnessWorkerRequest | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const received = value as Record<string, unknown>;
  const reasoningEffort = REASONING_EFFORTS.find((effort) => effort === received.reasoningEffort);
  const images = received.images === undefined ? undefined : readChatImageInputs(received.images);
  const snapshot = readSnapshotLocation(received.snapshot);
  const workspaceVersions = readWorkspaceVersionEntries(received.workspaceVersions);
  if (typeof received.cwd !== 'string' || !isAbsolute(received.cwd)
    || (received.processCwd !== undefined && (typeof received.processCwd !== 'string' || !isAbsolute(received.processCwd)))
    || (received.workspacePlugin !== undefined
      && (typeof received.workspacePlugin !== 'string' || !isAbsolute(received.workspacePlugin) || !received.processCwd))
    || (received.workspaceWrite !== undefined && (received.workspaceWrite !== true || !received.workspacePlugin || !snapshot))
    || (received.workspaceCommand !== undefined && (received.workspaceCommand !== true || !received.workspacePlugin))
    || (received.snapshot !== undefined && received.workspaceWrite !== true)
    || (received.workspaceVersions !== undefined && (!workspaceVersions || !received.workspacePlugin || !received.sessionId))
    || typeof received.cliEntry !== 'string' || !isAbsolute(received.cliEntry)
    || typeof received.dshHome !== 'string' || !isAbsolute(received.dshHome)
    || typeof received.modelId !== 'string' || !received.modelId
    || typeof received.prompt !== 'string' || (!received.prompt.trim() && !images?.length)
    || (received.images !== undefined && !images)
    || (images?.length && !supportsChatImages('harness', received.modelId))
    || (received.reasoningEffort !== undefined && reasoningEffort === undefined)
    || (received.sessionId !== undefined && (typeof received.sessionId !== 'string' || !received.sessionId))) {
    return undefined;
  }
  return {
    cwd: received.cwd,
    processCwd: received.processCwd,
    workspacePlugin: received.workspacePlugin,
    workspaceWrite: received.workspaceWrite,
    workspaceCommand: received.workspaceCommand,
    snapshot,
    workspaceVersions,
    cliEntry: received.cliEntry,
    dshHome: received.dshHome,
    modelId: received.modelId,
    prompt: received.prompt,
    images,
    sessionId: received.sessionId,
    reasoningEffort,
  };
}

function readSnapshotLocation(value: unknown): HarnessWorkerRequest['snapshot'] {
  if (value && typeof value === 'object' && 'root' in value && typeof value.root === 'string'
    && isAbsolute(value.root) && 'id' in value && isTurnReviewId(value.id)) {
    return { root: value.root, id: value.id };
  }
}

/** 在同一 IPC 通道顺序派发回执与结果，发送最终结果后结束 IPC。 */
function send(message: HarnessWorkerMessage): void {
  if (!process.connected || !process.send) {
    if (!('type' in message) && !message.ok && message.shutdownFailed) process.exitCode = 1;
    return;
  }
  process.send(message, (error) => {
    if (error) process.exitCode = 1;
    if (!('type' in message) && process.connected) process.disconnect();
  });
}

const lifetime = new AbortController();
let requestReceived = false;
let approvals: HarnessApprovalGate | undefined;
let questions: HarnessQuestionGate | undefined;
process.once('disconnect', () => lifetime.abort());
process.on('message', (value: unknown) => {
  if (value && typeof value === 'object' && 'type' in value) {
    if (value.type === 'cancel') {
      lifetime.abort();
      return;
    }
    if (value.type === 'approvalDecision') {
      if ('id' in value && 'outcome' in value) approvals?.decide(value.id, value.outcome);
      return;
    }
    if (value.type === 'questionDecision') {
      if ('id' in value && 'response' in value) questions?.decide(value.id, value.response);
      return;
    }
  }
  if (requestReceived) return;
  requestReceived = true;
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.versions.electron || major < 24 || (major === 24 && minor < 9)) {
    send({ ok: false, error: '请为 Harness 配置 Node.js 24.9 或以上版本。' });
    return;
  }
  const request = readRequest(value);
  if (!request) {
    send({ ok: false, error: 'Harness 工作进程的启动配置无效。' });
    return;
  }
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    send({ ok: false, error: '请先在启动 VS Code 的环境中设置 DEEPSEEK_API_KEY。' });
    return;
  }
  if (request.workspaceWrite || request.workspaceCommand) {
    approvals = new HarnessApprovalGate(send, lifetime.signal, process.env, {
      write: request.workspaceWrite === true, command: request.workspaceCommand === true,
    });
  }
  if (request.workspacePlugin) questions = new HarnessQuestionGate(lifetime.signal, send, () => lifetime.abort());
  void runTurn(request, lifetime.signal, approvals, questions).then(send);
});
