import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatState } from '../src/shared/protocol/chat.ts';
import type { ChatToolQuestion as PendingToolQuestion } from '../src/shared/protocol/userQuestion.ts';
import { readChatState } from '../src/webview/features/chat/readChatState.ts';

const component = new URL('../src/webview/features/chat/ChatToolQuestion.tsx', import.meta.url);
const styles = new URL('../src/webview/features/chat/chatToolQuestion.css', import.meta.url);
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === styles.href) return { format: 'module', source: '', shortCircuit: true };
    if (url === component.href) {
      const { code } = transformSync(readFileSync(component, 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { ChatToolQuestion } = await import('../src/webview/features/chat/ChatToolQuestion.tsx')
  .finally(() => hooks.deregister());

const question: PendingToolQuestion = {
  id: 'tool-question-1', requestId: 'request-1', expiresAt: Date.now() + 60_000,
  questions: [
    { id: 'single', header: '格式', question: '选择 <script> 格式', options: [{ label: 'A', description: '选项说明' }] },
    { id: 'multi', question: '选择附加项', options: [{ label: 'B' }], multiSelect: true },
    { id: 'custom', question: '输入其他信息', detail: '具体说明' },
  ],
};
const running: ChatState = {
  runtime: 'harness', status: 'running', activeRequestId: question.requestId, modelId: 'deepseek-flash',
  messages: [], attachments: [], permissionMode: 'ask', toolQuestion: question,
  toolScope: { mode: 'workspace', folderName: 'fixture' },
  context: { source: 'unavailable', usedTokens: null, limitTokens: null },
};

test('澄清卡片展示普通文字、可键盘操作的单选多选和自由回答', () => {
  const html = renderToStaticMarkup(createElement(ChatToolQuestion, { question, respond() {} }));
  assert.match(html, /<form aria-labelledby="tool-question-heading"/u);
  assert.match(html, /<legend>.*选择 &lt;script&gt; 格式<\/legend>/u);
  assert.match(html, /选项说明/u);
  assert.match(html, /具体说明/u);
  assert.doesNotMatch(html, /<script|autofocus/u);
  assert.match(html, /type="radio" name="tool-question-single"/u);
  assert.match(html, /type="checkbox" name="tool-question-multi"/u);
  assert.match(html, /<textarea aria-label="自由回答"[^>]*maxLength="2000"/u);
  assert.match(html, /role="timer"[^>]*>剩余 \d+ 秒<\/span>/u);
  assert.match(html, /<button[^>]*type="button"[^>]*>[\s\S]*取消本轮<\/button>/u);
  assert.match(html, /<button[^>]*disabled="" type="submit"[^>]*>[\s\S]*提交回答<\/button>/u);
});

test('过期澄清禁用回答，界面只接受当前可信工作区轮次的单一提问', () => {
  const expired = { ...question, expiresAt: Date.now() - 1 };
  const html = renderToStaticMarkup(createElement(ChatToolQuestion, { question: expired, respond() {} }));
  assert.match(html, /role="status">回答已超时<\/span>/u);
  assert.equal(html.match(/<button[^>]*disabled=""/gu)?.length, 2);

  assert.equal(readChatState({ type: 'state', state: running }), running);
  for (const state of [
    { ...running, activeRequestId: 'different-turn' },
    { ...running, stopping: true },
    { ...running, runtime: 'demo', toolScope: undefined },
    { ...running, toolScope: { mode: 'isolated', reason: 'untrusted' } },
    { ...running, toolApproval: {
      id: 'concurrent-approval', requestId: question.requestId, toolName: 'write',
      paths: ['fixture.ts'], reason: 'Synthetic reason', expiresAt: question.expiresAt,
    } },
    { ...running, toolQuestion: { ...question, questions: [question.questions[0], question.questions[0]] } },
  ]) {
    assert.equal(readChatState({ type: 'state', state }), undefined);
  }
});
