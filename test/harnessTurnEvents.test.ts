import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { readHarnessTurn } from '../src/extension/harness/harnessTurnEvents.ts';

function sessionEvent(type: string, data: object, sessionId = 'session'): HarnessNotification {
  return { method: 'session.event', params: { sessionId, event: { type, data } } } as HarnessNotification;
}

function assistant(usage?: object, text = '最终回答', sessionId?: string): HarnessNotification {
  return sessionEvent('assistant/message', { message: { content: [{ type: 'text', text }] }, usage }, sessionId);
}

function turnEnd(reason: object): HarnessNotification {
  return sessionEvent('turn/end', { reason });
}

function turn(...events: HarnessNotification[]) {
  return readHarnessTurn({ tryNext: () => events.shift() }, 'session');
}

test('用最后一次请求的输入表示窗口，工具前后的模型请求都纳入本轮用量', () => {
  const result = turn(
    sessionEvent('request/context', { provider: 'deepseek', model: 'deepseek-flash', contextWindow: 128_000 }),
    assistant({ inputTokens: 8, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 }, '工具之前'),
    assistant({ inputTokens: 100, outputTokens: 100 }, '子会话', 'descendant'),
    assistant({ inputTokens: 16, outputTokens: 5, cacheReadTokens: 9 }),
    turnEnd({ kind: 'completed' }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.answer, '最终回答');
  assert.deepEqual(result.usage, {
    usedTokens: 25,
    turn: { inputTokens: 24, outputTokens: 7, cacheReadTokens: 12, cacheWriteTokens: 1 },
  });
  assert.equal(result.modelContext?.limitTokens, 128_000);
});

test('失败仍保留已上报的用量，每次模型尝试只使用最后一份累计报告', () => {
  const result = turn(
    assistant({ inputTokens: 3, outputTokens: 1, cacheWriteTokens: 2 }, '工具之前'),
    sessionEvent('assistant/attempt', { stream: [
      { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } } },
      { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 2 } } },
      { type: 'chunk', chunk: { type: 'finish' } },
    ] }),
    turnEnd({ kind: 'error', error: { code: 'AUTH', message: 'test provider error' } }),
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.usage, {
    usedTokens: 6,
    turn: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 2 },
  });
});

test('最后一次请求缺少用量时窗口未知，仍可展示本轮已上报的分项', () => {
  const result = turn(assistant({ inputTokens: 12, outputTokens: 9 }), assistant(), turnEnd({ kind: 'completed' }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage, {
    usedTokens: undefined,
    turn: { inputTokens: 12, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  assert.equal(turn(assistant(), turnEnd({ kind: 'completed' })).usage, undefined);
});

test('忽略无效计数并停止溢出后的轮次合计', () => {
  const result = turn(
    assistant({ inputTokens: -1, outputTokens: 1 }),
    assistant({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 }),
    assistant({ inputTokens: 13, outputTokens: 0 }),
    assistant({ inputTokens: 1, outputTokens: 1 }),
    turnEnd({ kind: 'completed' }),
  );
  assert.deepEqual(result.usage, { usedTokens: 1, turn: undefined });
  assert.equal(turn(assistant({ inputTokens: 1, outputTokens: 1, cacheReadTokens: null }), turnEnd({ kind: 'completed' })).usage, undefined);
});
