import { validatedSessionEvent, type NotificationSubscription } from '@deepseek-ai/dsh-sdk-client';
import type { HarnessWorkerModelContext, HarnessWorkerReply } from './workerProtocol.ts';

type SessionEvent = ReturnType<typeof validatedSessionEvent>;
type TurnEndReason = Extract<SessionEvent, { type: 'turn/end' }>['data']['reason'];
type TokenUsage = Extract<SessionEvent, { type: 'assistant/message' }>['data']['usage'];

/** 消化当前会话的通知，提取最后一条回复及与其对应的用量。 */
export function readHarnessTurn(subscription: NotificationSubscription, sessionId: string): HarnessWorkerReply {
  let answer = '';
  let usedTokens: number | undefined;
  let modelContext: HarnessWorkerModelContext | undefined;
  let reason: TurnEndReason | undefined;

  for (let next = subscription.tryNext(); next; next = subscription.tryNext()) {
    if (next.method !== 'session.event' || next.params.sessionId !== sessionId) continue;
    const event = validatedSessionEvent(next.params.event);
    if (event.type === 'assistant/message') {
      answer = readAssistantText(event.data.message.content);
      usedTokens = countModelInput(event.data.usage);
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

  if (reason?.kind === 'max-tokens' && answer.trim()) {
    answer += '\n\n本轮回复已达到输出上限。';
  } else if (reason?.kind !== 'completed' || !answer.trim()) {
    return { ok: false, accepted: true, error: describeTurnFailure(reason), sessionId };
  }

  const usage = usedTokens !== undefined ? { usedTokens } : undefined;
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

/** SDK 把未缓存输入和缓存读写单列，合计才是该请求的完整输入量。 */
function countModelInput(usage: TokenUsage): number | undefined {
  if (!usage) return undefined;
  const counts = [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) return undefined;
  const total = counts.reduce((sum, count) => sum + count, 0);
  return Number.isSafeInteger(total) ? total : undefined;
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
