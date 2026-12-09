import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatState, ContextUsage } from '../src/shared/protocol/chat.ts';
import {
  applyChatActivity, readChatActivityUpdate, readChatCapabilities, readChatState, readEditorDraft, readNewSessionResult,
} from '../src/webview/features/chat/readChatState.ts';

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

test('界面接受授权轮次标识、新建结果、图片标签和已知用量', () => {
  const usage = { inputTokens: 3, outputTokens: 6, cacheReadTokens: 11, cacheWriteTokens: 2 };
  const images = [{ id: 'image-1', name: '截图.png' }];
  const state: ChatState = {
    ...HARNESS_STATE,
    status: 'awaitingPermission',
    activeRequestId: 'turn-2',
    authorization: { id: 'approval-1', files: [{ id: 'file-1', name: 'sample.ts', path: 'sample.ts' }] },
    messages: [{ role: 'user', content: '', images }],
    context: { usedTokens: 16, limitTokens: null, source: 'reported', session: usage },
  };
  assert.strictEqual(readChatState({ type: 'state', state }), state);
  for (const invalid of [
    { ...state, activeRequestId: '../bad' },
    { ...state, messages: [{ role: 'assistant', content: '答复', images }] },
    { ...state, messages: [{ role: 'user', content: '', images: [...images, ...images] }] },
    { ...state, context: { ...state.context, session: { ...usage, outputTokens: 1.5 } } },
    { ...state, context: { ...state.context, turn: { ...usage, cacheReadTokens: -1 } } },
  ]) {
    assert.equal(readChatState({ type: 'state', state: invalid }), undefined);
  }

  const result = { type: 'newSessionResult', requestId: 'reset-1', accepted: false };
  assert.deepEqual(readNewSessionResult({ ...result, unrelated: true }), result);
  assert.equal(readNewSessionResult({ ...result, requestId: '' }), undefined);
  assert.equal(readNewSessionResult({ ...result, accepted: 'false' }), undefined);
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

test('能力握手只接收已知能力，未知消息和旧快照保持兼容', () => {
  const future = { type: 'future', capabilities: { toolActivity: true }, state: HARNESS_STATE };
  assert.deepEqual(readChatCapabilities({ type: 'ready', capabilities: { toolActivity: true, another: true } }), { toolActivity: true });
  assert.deepEqual(readChatCapabilities({ type: 'ready', capabilities: { another: true } }), { toolActivity: false });
  assert.equal(readChatCapabilities(future), undefined);
  assert.equal(readChatState(future), undefined);
  assert.equal(readChatActivityUpdate(future), undefined);
  assert.equal(readEditorDraft(future), undefined);
  assert.strictEqual(readChatState({ type: 'state', state: HARNESS_STATE }), HARNESS_STATE);
});

test('工作区策略独立于当前轮范围，并拒绝错误运行模式或无效开关', () => {
  const state = {
    ...HARNESS_STATE,
    toolScope: { mode: 'isolated', reason: '当前轮次的工具加载失败' },
    workspaceToolPolicy: { mode: 'workspace', folderName: 'fixture', commandEnabled: true },
  };
  assert.strictEqual(readChatState({ type: 'state', state }), state);
  for (const invalid of [
    { ...state, runtime: 'demo', modelId: 'deepseek-pro', toolScope: undefined },
    { ...state, workspaceToolPolicy: { ...state.workspaceToolPolicy, commandEnabled: 'true' } },
    { ...state, workspaceToolPolicy: { mode: 'isolated', reason: '' } },
  ]) {
    assert.equal(readChatState({ type: 'state', state: invalid }), undefined);
  }
});

test('工具增量仅更新当前已入队的用户消息，不接收无效路径和迟到事件', () => {
  const running: ChatState = {
    ...HARNESS_STATE, status: 'running', activeRequestId: 'turn-current',
    messages: [{ role: 'user', content: '上个问题' }, { role: 'user', content: '找入口' }],
  };
  const activity = { id: 'glob-1', tool: 'glob', status: 'running', summary: '查找入口文件' };
  const source = { type: 'activity', requestId: 'turn-current', messageIndex: 1, activity };
  const started = readChatActivityUpdate(source);
  assert.ok(started);
  const updated = applyChatActivity(running, started);
  assert.ok(updated);
  assert.strictEqual(updated.messages[0], running.messages[0]);
  assert.deepEqual(updated.messages[1].activities, [activity]);
  assert.strictEqual(applyChatActivity(running, { ...started, requestId: 'turn-old' }), running);
  assert.strictEqual(applyChatActivity(running, { ...started, messageIndex: 0 }), running);

  const done = readChatActivityUpdate({
    ...source,
    activity: { ...activity, status: 'succeeded', files: ['src\\main.ts'], extra: 'fixture-private-output' },
  });
  assert.ok(done);
  assert.deepEqual(done.activity, { ...activity, status: 'succeeded', files: ['src/main.ts'] });
  const finished = applyChatActivity(updated, done);
  assert.strictEqual(applyChatActivity(finished, started), finished);
  for (const file of ['../outside.ts', 'C:\\outside.ts', '/outside.ts', '\\\\server\\share\\outside.ts']) {
    assert.equal(readChatActivityUpdate({ ...source, activity: { ...activity, files: [file] } }), undefined);
  }
});
