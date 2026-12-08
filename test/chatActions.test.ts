import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatConversation, type PromptInput } from '../src/extension/chat/ChatConversation.ts';
import type { ChatImageInput } from '../src/shared/protocol/chat.ts';
import { CHAT_ACK_TIMEOUT_MS, ChatActionGate } from '../src/webview/features/chat/chatActionGate.ts';

const TURN = { kind: 'turn', id: 'turn-1' } as const;
const RESET = { kind: 'newSession', id: 'reset-1' } as const;
const NOOP = () => {};

test('十秒内未收到匹配回执时解锁，并忽略上一次迟到的结果', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new ChatActionGate<typeof TURN | typeof RESET>();
  const lost: string[] = [];
  assert.equal(gate.start(TURN, ({ id }) => lost.push(id)), true);
  assert.equal(gate.start(RESET, NOOP), false);
  assert.equal(gate.confirm('newSession', TURN.id, true), undefined);
  assert.equal(gate.confirm('turn', 'stale-turn', true), undefined);
  t.mock.timers.tick(CHAT_ACK_TIMEOUT_MS - 1);
  assert.equal(gate.busy, true);
  assert.deepEqual(lost, []);
  t.mock.timers.tick(1);
  assert.equal(gate.busy, false);
  assert.deepEqual(lost, [TURN.id]);

  assert.equal(gate.start(RESET, NOOP), true);
  assert.equal(gate.confirm('turn', TURN.id, true), undefined);
  assert.equal(gate.confirm('newSession', RESET.id, true), RESET);
  assert.equal(gate.busy, false);
});

test('收到宿主受理时停下计时，等待随后对应的入队回执', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new ChatActionGate<typeof TURN>();
  gate.start(TURN, () => assert.fail('已受理的轮次不应超时'));
  assert.equal(gate.confirm('turn', TURN.id, false), TURN);
  t.mock.timers.tick(CHAT_ACK_TIMEOUT_MS * 2);
  assert.equal(gate.busy, true);
  assert.equal(gate.confirm('turn', TURN.id, false), undefined);
  assert.equal(gate.confirm('turn', TURN.id, true), TURN);
  assert.equal(gate.busy, false);
});

test('销毁界面时取消正在等待的回执计时', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new ChatActionGate<typeof RESET>();
  gate.start(RESET, () => assert.fail('清理后不应触发超时通知'));
  gate.clear();
  t.mock.timers.tick(CHAT_ACK_TIMEOUT_MS);
  assert.equal(gate.busy, false);
});

test('超时后复用提交 ID 能重放已入队回执，即使其他忙碌请求曾覆盖快照', async () => {
  let announceStart!: () => void;
  const started = new Promise<void>((resolve) => { announceStart = resolve; });
  let finish!: (reply: { ok: true; answer: string }) => void;
  const reply = new Promise<{ ok: true; answer: string }>((resolve) => { finish = resolve; });
  let runs = 0;
  const conversation = new ChatConversation(async (_input, accept) => {
    runs += 1;
    accept();
    announceStart();
    return reply;
  }, { runtime: 'harness' });
  const pending = conversation.submit('original-id', '原问题', NOOP);
  await started;
  assert.equal(conversation.startNewSession(), false);
  await conversation.submit('concurrent', '另一轮', NOOP);
  assert.deepEqual(conversation.snapshot.submission, { id: 'concurrent', accepted: false });
  finish({ ok: true, answer: '回复' });
  await pending;
  assert.deepEqual(conversation.snapshot.submission, { id: 'original-id', accepted: true });
  await conversation.submit('original-id', '原问题', NOOP);
  assert.equal(runs, 1);
  assert.deepEqual(conversation.snapshot.messages.map(({ content }) => content), ['原问题', '回复']);
});

test('重试只使用原提问、引用和图片，并重新征求原引用的读取授权', async () => {
  const original = { id: 'file-1', name: 'old.txt', path: 'old.txt' };
  const replacement = { id: 'file-2', name: 'new.txt', path: 'new.txt' };
  const image: ChatImageInput = {
    type: 'image', id: 'image-1', name: '报错截图.png', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
  };
  const requests: PromptInput[] = [];
  let originalReads = 0;
  const conversation = new ChatConversation(async (input, accept) => {
    requests.push(input);
    accept();
    return requests.length === 1 ? { ok: false, error: '模型暂不可用。' } : { ok: true, answer: '完成。' };
  }, { runtime: 'harness' });
  conversation.addFiles([{ ...original, read: async () => `文件读取 ${++originalReads}` }]);
  await conversation.submit('failed-turn', '原问题', NOOP, undefined, [image]);
  const first = conversation.snapshot;
  assert.equal(first.activeRequestId, 'failed-turn');
  assert.ok(first.authorization);
  await conversation.decidePermission(first.authorization.id, true, NOOP);
  assert.deepEqual(conversation.snapshot.retry, { requestId: 'failed-turn' });

  conversation.removeFile(original.id);
  conversation.addFiles([{ ...replacement, read: async () => assert.fail('重试不应读取待发的新附件') }]);
  await conversation.retry('stale-retry', 'unknown-turn', NOOP);
  assert.deepEqual(conversation.snapshot.submission, { id: 'stale-retry', accepted: false });
  assert.equal(requests.length, 1);
  await conversation.retry('retry-turn', 'failed-turn', NOOP);
  const pending = conversation.snapshot.authorization;
  assert.equal(conversation.snapshot.activeRequestId, 'retry-turn');
  assert.equal(pending?.files[0]?.id, original.id);
  assert.notEqual(pending?.id, first.authorization.id);
  assert.equal(originalReads, 1);
  await conversation.decidePermission(pending!.id, true, NOOP);

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], {
    ...requests[0], files: [{ path: original.path, content: '文件读取 2' }], images: [image],
  });
  assert.deepEqual(conversation.snapshot.attachments, [replacement]);
  assert.deepEqual(conversation.snapshot.messages[1]?.images, [{ id: image.id, name: image.name }]);
  assert.equal(conversation.snapshot.retry, undefined);
  assert.ok(!JSON.stringify(conversation.toPersisted()).includes(image.data));
});

test('重试遵守当前禁止读取设置，新建后拒绝旧失败轮次的重试', async () => {
  let reads = 0;
  const conversation = new ChatConversation(async () => ({ ok: false, error: '模型暂不可用。' }), { runtime: 'harness' });
  conversation.setPermission('allow');
  conversation.addFiles([{ id: 'file-1', name: 'x.txt', path: 'x.txt', read: async () => `${++reads}` }]);
  await conversation.submit('failed', '旧问题', NOOP);
  assert.deepEqual(conversation.snapshot.retry, { requestId: 'failed' });
  conversation.setPermission('deny');
  await conversation.retry('denied', 'failed', NOOP);
  assert.match(conversation.snapshot.error ?? '', /禁止读取/);
  assert.equal(reads, 1);

  assert.equal(conversation.startNewSession(), true);
  await conversation.retry('stale', 'denied', NOOP);
  assert.deepEqual(conversation.snapshot.submission, { id: 'stale', accepted: false });
  assert.equal(conversation.snapshot.retry, undefined);
  assert.deepEqual(conversation.snapshot.messages, []);
});
