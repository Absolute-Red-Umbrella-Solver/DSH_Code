import { validatedSessionEvent, type NotificationSubscription } from '@deepseek-ai/dsh-sdk-client';
import {
  addChatTokenUsage, readChatTokenUsage, totalChatInputTokens, type ChatTokenUsage,
} from '../../shared/protocol/chatUsage.ts';
import type { HarnessWorkerModelContext, HarnessWorkerReply, HarnessWorkerUsage } from './workerProtocol.ts';

type SessionEvent = ReturnType<typeof validatedSessionEvent>;
type TurnEndReason = Extract<SessionEvent, { type: 'turn/end' }>['data']['reason'];

/** 提取最后一条回复，以及根会话本轮所有已上报的模型请求用量。 */
export function readHarnessTurn(
  subscription: Pick<NotificationSubscription, 'tryNext'>, sessionId: string,
): HarnessWorkerReply {
  let answer = '';
  let usedTokens: number | undefined;
  let turn: ChatTokenUsage | undefined;
  let usageOverflow = false;
  let modelContext: HarnessWorkerModelContext | undefined;
  let reason: TurnEndReason | undefined;

  for (let next = subscription.tryNext(); next; next = subscription.tryNext()) {
    if (next.method !== 'session.event' || next.params.sessionId !== sessionId) continue;
    const event = validatedSessionEvent(next.params.event);
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      if (event.type === 'assistant/message') answer = readAssistantText(event.data.message.content);
      const usage = event.type === 'assistant/message'
        ? readSdkUsage(event.data.usage)
        : readAttemptUsage(event.data?.stream);
      usedTokens = usage && totalChatInputTokens(usage);
      if (usage && !usageOverflow) {
        turn = addChatTokenUsage(turn, usage);
        usageOverflow = turn === undefined;
      }
    } else if (event.type === 'request/context') {
      const { provider, model, contextWindow } = event.data;
      if (typeof provider === 'string' && typeof model === 'string') {
        modelContext = {
          provider,
          model,
          limitTokens: typeof contextWindow === 'number' && contextWindow > 0 && Number.isSafeInteger(contextWindow)
            ? contextWindow
            : undefined,
        };
      }
    } else if (event.type === 'turn/end') {
      reason = event.data.reason;
    }
  }

  const usage: HarnessWorkerUsage | undefined = usedTokens === undefined && turn === undefined
    ? undefined
    : { usedTokens, turn };
  if (reason?.kind === 'max-tokens' && answer.trim()) {
    answer += '\n\n本轮回复已达到输出上限。';
  } else if (reason?.kind !== 'completed' || !answer.trim()) {
    return { ok: false, accepted: true, error: describeTurnFailure(reason), sessionId, usage, modelContext };
  }

  return { ok: true, answer, sessionId, usage, modelContext };
}

/** SDK 校验了内容块结构，单独检查用于渲染的文本字段。 */
function readAssistantText(content: readonly unknown[]): string {
  const text: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block && block.type === 'text'
      && 'text' in block && typeof block.text === 'string') {
      text.push(block.text);
    }
  }
  return text.join('');
}

/** 锁定版 SDK 在没有缓存计数时以零计入该模型请求，缺失整份上报时仍保留未知状态。 */
function readSdkUsage(value: unknown): ChatTokenUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = value as Record<string, unknown>;
  return readChatTokenUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
}

/** 失败尝试只在流中留下用量，每项快照都是本次请求的累计值。 */
function readAttemptUsage(stream: unknown): ChatTokenUsage | undefined {
  if (!Array.isArray(stream)) return;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return readSdkUsage(record.chunk.usage);
  }
}

/** 将 SDK 的错误码映射为提示，避免把原始诊断或模型地址交给 Webview。 */
function describeTurnFailure(reason: TurnEndReason | undefined): string {
  if (reason?.kind === 'completed') return 'Harness 已完成本轮，但未返回文本。';
  if (reason?.kind === 'aborted') return 'Harness 已中断本轮回答。';
  if (reason?.kind === 'max-tokens') return '本轮达到模型输出上限，未返回文本。';
  if (reason?.kind === 'error') {
    switch (reason.error.code) {
      case 'AUTH': return '模型认证失败，请检查 DeepSeek API Key。';
      case 'QUOTA': return '模型额度不足，请检查 DeepSeek 账户。';
      case 'RATE_LIMIT': return '模型请求受到限流，请稍后重试。';
      case 'CONTEXT_WINDOW_EXCEEDED': return '本轮超过模型上下文上限，请减少引用或新建会话。';
    }
  }
  return 'Harness 未完成本轮回答，请检查模型配置和网络连接。';
}
