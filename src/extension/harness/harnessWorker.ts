import { DeepSeekHarness, JsonRpcResponseError, RequestTimeoutError, type DeepSeekHarnessOptions } from '@deepseek-ai/dsh-sdk-client';
import { isAbsolute, relative } from 'node:path';
import { REASONING_EFFORTS } from '../../shared/protocol/chat.ts';
import { prepareHarnessEnvironment } from './harnessEnvironment.ts';
import { readHarnessTurn } from './harnessTurnEvents.ts';
import type { HarnessWorkerMessage, HarnessWorkerReply, HarnessWorkerRequest } from './workerProtocol.ts';

const INITIALIZE_TIMEOUT_MS = 45_000;
const REQUEST_TIMEOUT_MS = 120_000;
type TurnStage = 'prepare' | 'start' | 'resume' | 'prompt' | 'wait';
class SessionDirectoryMismatch extends Error {}

/**
 * 用独立 Node 工作进程驱动一轮 SDK 对话，拿到结果后回收 CLI。
 * @param request 扩展宿主校验后提供的路径、模型、提示词和会话标识。
 * @param signal 扩展宿主请求停止或关闭 IPC 时中止当前运行。
 */
async function runTurn(request: HarnessWorkerRequest, signal: AbortSignal): Promise<HarnessWorkerReply> {
  let stage: TurnStage = 'prepare';
  let acceptedSession: string | undefined;
  let runtime: DeepSeekHarness | undefined;
  let environment: Awaited<ReturnType<typeof prepareHarnessEnvironment>> | undefined;
  let reply: HarnessWorkerReply;
  const stop = () => { void runtime?.close().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });

  try {
    signal.throwIfAborted();
    environment = await prepareHarnessEnvironment(request.dshHome);
    signal.throwIfAborted();

    stage = 'start';
    runtime = new DeepSeekHarness({
      dshBin: request.cliEntry,
      profile: 'sdk-minimal',
      patches: [environment.patch],
      dshHome: request.dshHome,
      cwd: request.cwd,
      processCwd: request.cwd,
      env: environment.env,
      provider: 'deepseek-official',
      model: request.modelId,
      // IPC 已验证为适配器的四个取值。SDK 在类型上使用带品牌的字符串。
      reasoningEffort: request.reasoningEffort as DeepSeekHarnessOptions['reasoningEffort'],
      initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      approvalRequests: true,
      onUserQuestion: async () => ({ cancelled: true }),
    });

    const client = runtime.client;
    // SDK 要求先启动传输、登记审批处理器，再执行 initialize 握手。
    client.start();
    client.onRequest(async (method) => {
      if (method === 'approval/request') return { outcome: 'rejected' };
      throw new Error('Unsupported Harness request');
    });
    await runtime.start();
    signal.throwIfAborted();

    stage = 'resume';
    const session = request.sessionId ? await runtime.resumeSession(request.sessionId) : runtime.session();
    if (request.sessionId && relative(request.cwd, await session.getWorkingDirectory()) !== '') {
      throw new SessionDirectoryMismatch();
    }

    const subscription = client.subscribeSessionTree(session.id);
    try {
      stage = 'prompt';
      signal.throwIfAborted();
      // 直接发送文本块，让发送框保留文本语义并取得明确的排队回执。
      await client.prompt(session.id, [{ type: 'text', text: request.prompt }]);
      acceptedSession = session.id;
      send({ type: 'accepted', sessionId: session.id });
      signal.throwIfAborted();
      stage = 'wait';
      await client.request('session/wait', { sessionId: session.id });
      signal.throwIfAborted();
      reply = readHarnessTurn(subscription, session.id);
    } finally {
      subscription.close();
    }
  } catch (error) {
    const message = describeFailure(stage, error, signal.aborted);
    const resumeUnavailable = !signal.aborted && stage === 'resume' && request.sessionId
      && (error instanceof SessionDirectoryMismatch || isMissingSession(error, request.sessionId));
    reply = {
      ok: false,
      error: message,
      accepted: acceptedSession ? true : undefined,
      sessionId: acceptedSession,
      resumeUnavailable: resumeUnavailable ? true : undefined,
    };
  } finally {
    signal.removeEventListener('abort', stop);
    try {
      await runtime?.close();
    } catch {
      // SDK 回收失败时保留已排队状态，防止用户无意重复提交。
      reply = {
        ok: false,
        error: 'Harness 关闭时未能确认子进程已退出。',
        shutdownFailed: true,
        accepted: acceptedSession ? true : undefined,
        sessionId: acceptedSession,
      };
    } finally {
      await environment?.dispose();
    }
  }
  return reply;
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
  if (typeof received.cwd !== 'string' || !isAbsolute(received.cwd)
    || typeof received.cliEntry !== 'string' || !isAbsolute(received.cliEntry)
    || typeof received.dshHome !== 'string' || !isAbsolute(received.dshHome)
    || typeof received.modelId !== 'string' || !received.modelId
    || typeof received.prompt !== 'string' || !received.prompt.trim()
    || (received.reasoningEffort !== undefined && reasoningEffort === undefined)
    || (received.sessionId !== undefined && (typeof received.sessionId !== 'string' || !received.sessionId))) {
    return undefined;
  }
  return {
    cwd: received.cwd,
    cliEntry: received.cliEntry,
    dshHome: received.dshHome,
    modelId: received.modelId,
    prompt: received.prompt,
    sessionId: received.sessionId,
    reasoningEffort,
  };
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
process.once('disconnect', () => lifetime.abort());
process.on('message', (value: unknown) => {
  if (value && typeof value === 'object' && 'type' in value && value.type === 'cancel') {
    lifetime.abort();
    return;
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
  void runTurn(request, lifetime.signal).then(send);
});
