import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatState, ContextUsage } from '../src/shared/protocol/chat.ts';
import { readChatState, readEditorDraft } from '../src/webview/features/chat/readChatState.ts';

const HARNESS_STATE: ChatState = {
  runtime: 'harness',
  messages: [],
  status: 'idle',
  attachments: [],
  permissionMode: 'ask',
  modelId: 'deepseek-v4-pro',
  context: { usedTokens: null, limitTokens: null, source: 'unavailable' },
};

test('SDK 界面接受未知或部分已知的真实用量', () => {
  const contexts: ContextUsage[] = [
    HARNESS_STATE.context,
    { usedTokens: 38, limitTokens: null, source: 'reported' },
    { usedTokens: null, limitTokens: 1_048_576, source: 'reported' },
    { usedTokens: 0, limitTokens: 1_048_576, source: 'reported' },
  ];
  for (const context of contexts) {
    const state = { ...HARNESS_STATE, context };
    assert.strictEqual(readChatState({ type: 'state', state }), state);
  }
});

test('界面拒绝运行方式与模型不匹配、伪造的 SDK 估算和无效用量', () => {
  const demoContext: ContextUsage = { usedTokens: 12, limitTokens: 256_000, source: 'estimate' };
  const demo = { ...HARNESS_STATE, runtime: 'demo', modelId: 'deepseek-pro', context: demoContext };
  assert.strictEqual(readChatState({ type: 'state', state: demo }), demo);

  const rejected = [
    { ...HARNESS_STATE, modelId: 'deepseek-pro' },
    { ...demo, modelId: 'deepseek-v4-pro' },
    { ...HARNESS_STATE, context: demoContext },
    { ...HARNESS_STATE, context: { usedTokens: 1, limitTokens: null, source: 'unavailable' } },
    { ...HARNESS_STATE, context: { usedTokens: -1, limitTokens: 100, source: 'reported' } },
    { ...HARNESS_STATE, context: { usedTokens: 10.5, limitTokens: 100, source: 'reported' } },
    { ...HARNESS_STATE, context: { usedTokens: 0, limitTokens: 0, source: 'reported' } },
  ];
  for (const state of rejected) {
    assert.equal(readChatState({ type: 'state', state }), undefined);
  }
});

test('停止元数据须与轮次状态一致，旧快照仍可读取', () => {
  for (const state of [
    { ...HARNESS_STATE, status: 'running' },
    { ...HARNESS_STATE, status: 'running', activeRequestId: 'request-1', stopping: true },
    { ...HARNESS_STATE, stopped: true },
  ]) {
    assert.strictEqual(readChatState({ type: 'state', state }), state);
  }
  for (const state of [
    { ...HARNESS_STATE, activeRequestId: 'request-1' },
    { ...HARNESS_STATE, status: 'running', activeRequestId: '' },
    { ...HARNESS_STATE, status: 'running', stopping: true },
    { ...HARNESS_STATE, status: 'running', activeRequestId: 'request-1', stopping: 1 },
    { ...HARNESS_STATE, status: 'running', activeRequestId: 'request-1', stopped: true },
  ]) {
    assert.equal(readChatState({ type: 'state', state }), undefined);
  }
});

test('校验恢复分隔、推理档位和编辑器附件标签', () => {
  const state = {
    ...HARNESS_STATE,
    messages: [{ role: 'user', content: '上一轮' }],
    contextResetAt: 1,
    reasoningEffort: 'off',
    attachments: [{ id: 'a', path: 'src/a.ts', name: 'a.ts', kind: 'selection', detail: 'src/a.ts:2', unsaved: true }],
  };
  assert.equal(readChatState({ type: 'state', state }), state);
  for (const invalid of [
    { ...state, contextResetAt: 0 },
    { ...state, contextResetAt: 2 },
    { ...state, reasoningEffort: 'medium' },
    { ...state, attachments: [{ ...state.attachments[0], unsaved: 'yes' }] },
  ]) {
    assert.equal(readChatState({ type: 'state', state: invalid }), undefined);
  }
  assert.equal(readEditorDraft({ type: 'editorDraft', prompt: '请解释选区。' }), '请解释选区。');
  assert.equal(readEditorDraft({ type: 'editorDraft', prompt: '  ' }), undefined);
});
