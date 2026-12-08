import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatConversation, type PromptEvents, type PromptResult } from '../src/extension/chat/ChatConversation.ts';
import type { ChatActivity, ChatActivityUpdate, ChatState } from '../src/shared/protocol/chat.ts';
import { applyChatActivity, readChatActivityUpdate, readChatState } from '../src/webview/features/chat/readChatState.ts';

const SEARCH = { id: 'search-1', tool: 'grep', summary: '搜索入口', status: 'running' } satisfies ChatActivity;
const READ = { id: 'read-1', tool: 'read', summary: '读取文件', status: 'running' } satisfies ChatActivity;
const READ_DONE = { ...READ, status: 'succeeded', files: ['src/main.ts'], durationMs: 61 } satisfies ChatActivity;
const SEARCH_FAILED = { ...SEARCH, status: 'failed', reason: '路径不在当前工作区。' } satisfies ChatActivity;

test('按启动顺序合并活动，入队前暂存，宿主增量与可恢复快照一致', async () => {
  const conversation = new ChatConversation(async (_input, accept, _reset, _signal, events) => {
    assert.ok(events);
    events.scope({ mode: 'workspace', folderName: 'example', multiRoot: true });
    events.activity(SEARCH);
    assert.equal(conversation.snapshot.messages.length, 0);
    accept();
    events.activity(READ);
    const reply = { ...READ_DONE, output: 'fixture-private-tool-text' };
    events.activity(reply);
    events.activity(SEARCH_FAILED);
    events.activity(READ);
    return { ok: true, answer: '入口见 `src/main.ts:4`。' };
  }, { runtime: 'harness' });
  let view: ChatState | null = null;
  const changes: ChatActivityUpdate[] = [];
  const publish = () => { view = readChatState({ type: 'state', state: conversation.snapshot }) ?? view; };
  const publishActivity = (update: ChatActivityUpdate) => {
    changes.push(update);
    const safe = readChatActivityUpdate(update);
    assert.ok(safe);
    view = applyChatActivity(view, safe);
    assert.deepEqual(view?.messages, conversation.snapshot.messages);
  };

  await conversation.submit('turn-1', '入口在哪？', publish, publishActivity);
  assert.deepEqual(conversation.snapshot.toolScope, { mode: 'workspace', folderName: 'example', multiRoot: true });
  assert.deepEqual(changes.map(({ activity }) => activity), [SEARCH, READ, READ_DONE, SEARCH_FAILED]);
  assert.ok(changes.every((event) => event.requestId === 'turn-1' && event.messageIndex === 0));
  assert.deepEqual(conversation.snapshot.messages[0]?.activities, [SEARCH_FAILED, READ_DONE]);
  assert.deepEqual(conversation.snapshot.messages[1]?.activities, undefined);
  assert.doesNotMatch(JSON.stringify({ view, changes, persisted: conversation.toPersisted() }), /fixture-private/);
});

test('停止立即取消进行中的工具，迟来的工具结果不能改写卡片或下一轮', async () => {
  let receiveEvents!: (events: PromptEvents) => void;
  const started = new Promise<PromptEvents>((resolve) => { receiveEvents = resolve; });
  let finishTurn!: (result: PromptResult) => void;
  const running = new Promise<PromptResult>((resolve) => { finishTurn = resolve; });
  const isolated = { mode: 'isolated', reason: '工作区不受信任。' } as const;
  const conversation = new ChatConversation(async ({ prompt }, accept, _reset, _signal, events) => {
    accept();
    if (prompt !== '先搜索') return { ok: true, answer: '已继续。' };
    assert.ok(events);
    events.activity(SEARCH);
    events.activity(READ_DONE);
    receiveEvents(events);
    return running;
  }, { runtime: 'harness', toolScope: isolated });
  const changes: ChatActivityUpdate[] = [];
  const publish = () => {};
  const pending = conversation.submit('turn-1', '先搜索', publish, (update) => changes.push(update));
  const events = await started;
  conversation.cancel('turn-1', publish);
  const cancelled = { ...SEARCH, status: 'cancelled', reason: '本轮已停止。' };
  assert.equal(conversation.snapshot.stopping, true);
  assert.deepEqual(changes.at(-1)?.activity, cancelled);
  assert.deepEqual(conversation.snapshot.messages[0].activities, [cancelled, READ_DONE]);
  events.activity(SEARCH_FAILED);
  finishTurn({ ok: true, answer: '迟到的答案。' });
  await pending;

  await conversation.submit('turn-2', '继续问', publish);
  events.activity(READ);
  assert.deepEqual(conversation.snapshot.messages[0].activities, [cancelled, READ_DONE]);
  assert.equal(conversation.snapshot.messages[1].activities, undefined);
  assert.equal(conversation.startNewSession(), true);
  assert.deepEqual(conversation.snapshot.messages, []);
  assert.deepEqual(conversation.snapshot.toolScope, isolated);
});

test('停止等待已落盘写入的确认，其余写卡片结算为取消', async () => {
  let receiveEvents!: (events: PromptEvents) => void;
  const started = new Promise<PromptEvents>((resolve) => { receiveEvents = resolve; });
  let finishTurn!: (result: PromptResult) => void;
  const running = new Promise<PromptResult>((resolve) => { finishTurn = resolve; });
  const write = { id: 'write-1', tool: 'write', summary: '写入文件', files: ['new.ts'], status: 'running' } satisfies ChatActivity;
  const edit = { ...write, id: 'edit-1', tool: 'edit', summary: '编辑文件' } satisfies ChatActivity;
  const written = { ...write, status: 'succeeded', change: { operation: 'create', added: 2, removed: 0 } } satisfies ChatActivity;
  const conversation = new ChatConversation(async (_input, accept, _reset, _signal, events) => {
    accept();
    assert.ok(events);
    events.activity(write);
    events.activity(edit);
    receiveEvents(events);
    return running;
  }, { runtime: 'harness' });
  const pending = conversation.submit('turn-1', '写入文件', () => {});
  const events = await started;
  conversation.cancel('turn-1', () => {});
  assert.deepEqual(conversation.snapshot.messages[0].activities, [write, edit]);
  events.activity(written);
  events.activity({ ...edit, status: 'succeeded' });
  events.activity({ ...written, id: 'another-turn' });
  finishTurn({ ok: false, error: '本轮已停止。' });
  await pending;

  assert.equal(conversation.snapshot.stopping, undefined);
  assert.deepEqual(conversation.snapshot.messages[0].activities, [
    written, { ...edit, status: 'cancelled', reason: '本轮已停止。' },
  ]);
});

test('执行器退出时将无结果的活动结算为失败并保留聊天错误', async () => {
  const conversation = new ChatConversation(async (_input, accept, _reset, _signal, events) => {
    accept();
    events?.activity(READ);
    throw new Error('fixture-private-worker-output');
  }, { runtime: 'harness' });
  await conversation.submit('turn-1', '找代码', () => {});
  assert.equal(conversation.snapshot.status, 'error');
  assert.equal(conversation.snapshot.error, '执行失败，请重试。');
  assert.deepEqual(conversation.snapshot.messages[0].activities, [
    { ...READ, status: 'failed', reason: '工具未返回完成状态。' },
  ]);
});
