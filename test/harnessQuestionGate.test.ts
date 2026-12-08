import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessQuestionGate } from '../src/extension/harness/harnessQuestionGate.ts';
import type { HarnessWorkerMessage } from '../src/extension/harness/workerProtocol.ts';
import { readChatRequest } from '../src/extension/webview/readChatRequest.ts';
import { TOOL_QUESTION_TIMEOUT_MS, readToolQuestionResponse } from '../src/shared/protocol/userQuestion.ts';

type QuestionEvent = Extract<HarnessWorkerMessage, { type: 'question' | 'questionResolved' }>;
const REQUEST = {
  sessionId: 'session-question', requestId: 'ask-fixture',
  questions: [
    { id: 'pick', question: 'Choose a format.', options: [{ label: 'A' }, { label: 'B', description: 'Format B' }] },
    { id: 'details', question: 'Provide details.' },
  ],
};
const ANSWERS = [
  { id: 'pick', selected: ['B'] },
  { id: 'details', selected: [], custom: 'Selected details' },
];

function fixture() {
  const worker = new AbortController();
  const sdk = new AbortController();
  const events: QuestionEvent[] = [];
  const calls: string[] = [];
  const gate = new HarnessQuestionGate(worker.signal, (event) => events.push(event), () => {
    calls.push('stop');
    worker.abort();
  });
  gate.bind(REQUEST.sessionId);
  return { gate, worker, sdk, events, calls };
}

test('澄清按当前 SDK 请求标识和完整题目结算一次', async () => {
  const { gate, sdk, events, calls } = fixture();
  const pending = gate.ask(REQUEST, sdk.signal);
  assert.equal(gate.busy, true);
  const first = events.at(-1);
  assert.equal(first?.type, 'question');
  assert.deepEqual(events, [{
    type: 'question', sessionId: REQUEST.sessionId,
    question: { id: REQUEST.requestId, questions: REQUEST.questions, expiresAt: first.question.expiresAt },
  }]);
  gate.decide('stale-question', { cancelled: true });
  gate.decide(REQUEST.requestId, { answers: [ANSWERS[1]] });
  assert.equal(events.length, 1);
  assert.equal(gate.busy, true);
  gate.decide(REQUEST.requestId, { answers: [{ ...ANSWERS[1], custom: ' Selected details ' }, ANSWERS[0]] });
  gate.decide(REQUEST.requestId, { cancelled: true });
  assert.deepEqual(await pending, { answers: ANSWERS });
  assert.equal(gate.busy, false);
  assert.deepEqual(events.at(-1), { type: 'questionResolved', id: REQUEST.requestId, outcome: 'answered' });
  assert.deepEqual(calls, []);
});

test('取消和 60 秒超时同步停止本轮，迟到的答案失效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 28) });
  const timed = fixture();
  const waiting = timed.gate.ask(REQUEST, timed.sdk.signal);
  t.mock.timers.tick(TOOL_QUESTION_TIMEOUT_MS - 1);
  assert.equal(timed.gate.busy, true);
  t.mock.timers.tick(1);
  timed.gate.decide(REQUEST.requestId, { answers: ANSWERS });
  assert.deepEqual(timed.calls, ['stop']);
  assert.deepEqual(await waiting, { cancelled: true });
  assert.deepEqual(timed.events.at(-1), { type: 'questionResolved', id: REQUEST.requestId, outcome: 'timeout' });

  const cancelled = fixture();
  const pending = cancelled.gate.ask(REQUEST, cancelled.sdk.signal);
  cancelled.gate.decide(REQUEST.requestId, { cancelled: true });
  assert.deepEqual(cancelled.calls, ['stop']);
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(cancelled.events.at(-1), { type: 'questionResolved', id: REQUEST.requestId, outcome: 'cancelled' });
});

test('其他会话、重复和原生计划意图不会进入澄清卡片，停止后清理等待', async () => {
  const { gate, sdk, events, calls } = fixture();
  for (const request of [
    { ...REQUEST, sessionId: 'different-session' },
    { ...REQUEST, questions: [REQUEST.questions[0], REQUEST.questions[0]] },
    { ...REQUEST, questions: [{
      ...REQUEST.questions[0], detail: 'Synthetic plan', intent: { kind: 'plan-review' as const, approve: 'A' },
    }] },
  ]) {
    assert.deepEqual(await gate.ask(request, sdk.signal), { cancelled: true });
  }
  assert.deepEqual(events, []);
  const pending = gate.ask(REQUEST, sdk.signal);
  assert.deepEqual(await gate.ask(REQUEST, sdk.signal), { cancelled: true });
  sdk.abort();
  gate.close();
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(events.at(-1), { type: 'questionResolved', id: REQUEST.requestId, outcome: 'cancelled' });
  assert.deepEqual(calls, []);
});

test('Webview 回答限于普通选项和自由回答，拒绝选项伪造和空值', () => {
  const { requestId, questions } = REQUEST;
  assert.deepEqual(readChatRequest({
    type: 'answerToolQuestion', questionId: requestId,
    response: { answers: ANSWERS, path: 'unused' }, path: 'unused',
  }), { type: 'answerToolQuestion', questionId: requestId, response: { answers: ANSWERS } });
  assert.equal(readChatRequest({ type: 'answerToolQuestion', questionId: '../fixture', response: { cancelled: true } }), undefined);
  for (const invalidPick of [
    { selected: ['Other'] }, { selected: ['A', 'B'] }, { selected: ['B'], custom: 'Other' },
    { selected: ['B', 'B'] }, { selected: new Array(1) }, { selected: [], custom: '  ' },
  ]) {
    assert.equal(readToolQuestionResponse({ answers: [{ id: 'pick', ...invalidPick }, ANSWERS[1]] }, questions), undefined);
  }
  assert.equal(readToolQuestionResponse({ answers: ANSWERS, cancelled: true }), undefined);
});
