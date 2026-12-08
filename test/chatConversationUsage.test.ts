import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatConversation, type PromptResult } from '../src/extension/chat/ChatConversation.ts';
import type { ContextUsage } from '../src/shared/protocol/chat.ts';

const usage = { inputTokens: 3, outputTokens: 6, cacheReadTokens: 11, cacheWriteTokens: 2 };
const reported: ContextUsage = { usedTokens: 16, limitTokens: 100, source: 'reported', turn: usage };
const summed = { inputTokens: 6, outputTokens: 12, cacheReadTokens: 22, cacheWriteTokens: 4 };
const unavailable: ContextUsage = { usedTokens: null, limitTokens: null, source: 'unavailable' };

test('对话累计计入已上报的失败轮次，忽略无上报的失败，换模型和重载后保留', async () => {
  const replies: PromptResult[] = [
    { ok: true, answer: '第一轮', context: reported },
    { ok: false, error: '工具后失败', context: reported },
    { ok: false, error: '模型未响应' },
  ];
  const conversation = new ChatConversation(async (_input, accept) => {
    accept();
    return replies.shift()!;
  }, { runtime: 'harness' });
  for (const [index, expected] of [
    { ...reported, session: usage },
    { ...reported, session: summed },
    { usedTokens: 16, limitTokens: 100, source: 'reported', session: summed },
  ].entries()) {
    const duringTurn: ContextUsage[] = [];
    await conversation.submit(`turn-${index}`, '测试用量', () => {
      if (conversation.snapshot.status === 'running') duringTurn.push(conversation.snapshot.context);
    });
    assert.ok(duringTurn.length > 0);
    assert.ok(duringTurn.every((context) => context.turn === undefined));
    assert.deepEqual(conversation.snapshot.context, expected);
  }

  conversation.setModel('deepseek-v4-pro');
  assert.deepEqual(conversation.snapshot.context, { ...unavailable, session: summed });
  const restored = new ChatConversation(async () => assert.fail('恢复记录不应启动执行器'), { runtime: 'harness' });
  restored.restore(conversation.toPersisted(), true);
  assert.deepEqual(restored.snapshot.context, { ...unavailable, session: summed });
  assert.equal(restored.startNewSession(), true);
  assert.deepEqual(restored.snapshot.context, unavailable);
});
