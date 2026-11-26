import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChatSessionStore, type StoredChatSession } from '../src/extension/chat/sessionStore.ts';

const binding = { sessionId: 'persisted-session', credentialIdentity: 'a'.repeat(64) };
const session = {
  runtime: 'harness',
  modelId: 'deepseek-flash',
  reasoningEffort: 'low',
  messages: [{ role: 'assistant', content: '旧回复' }],
  runtimeSession: binding,
} satisfies StoredChatSession;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-test-'));
  t.after(async () => {
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  });
  return {
    directory,
    path: join(directory, 'chat-session-harness.json'),
    store: new ChatSessionStore(directory, 'harness'),
  };
}

test('重启后恢复模型、消息和附件标签，只落盘白名单字段', async (t) => {
  const { directory, path, store } = await fixture(t);
  assert.equal(await store.load(), undefined);
  const file = {
    id: 'selection-fixture',
    kind: 'selection' as const,
    name: '示例.ts',
    path: 'src/示例.ts',
    detail: 'src/示例.ts:5-7',
    unsaved: true as const,
    content: 'fixture-private-file-text',
  };
  const submitted = {
    ...session,
    draft: 'fixture-private-draft',
    permissionMode: 'allow',
    contextResetAt: 1,
    messages: [...session.messages, { role: 'user' as const, content: '继续', files: [file] }],
    runtimeSession: { ...binding, key: 'fixture-private-key' },
  };
  store.save(submitted);
  await store.flush();

  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /fixture-private|permissionMode/u);
  const { content: _fileContent, ...label } = file;
  const restarted = await new ChatSessionStore(directory, 'harness').load();
  assert.deepEqual(JSON.parse(JSON.stringify(restarted)), {
    ...session,
    contextResetAt: 1,
    messages: [...session.messages, { role: 'user', content: '继续', files: [label] }],
  });
  assert.equal(await new ChatSessionStore(directory, 'demo').load(), undefined);
});

test('多次写入按顺序替换，合并更新和清除操作不会恢复旧记录', async (t) => {
  const { directory, store } = await fixture(t);
  store.save(session);
  const firstWrite = store.flush();
  store.save({ ...session, modelId: 'deepseek-v4-pro' });
  store.save({ ...session, reasoningEffort: 'max' });
  const lastWrite = store.flush();
  await Promise.all([firstWrite, lastWrite]);
  assert.equal((await store.load())?.reasoningEffort, 'max');
  assert.deepEqual(await readdir(directory), ['chat-session-harness.json']);

  store.save(session);
  const replacing = store.flush();
  store.save(undefined);
  await Promise.all([replacing, store.flush()]);
  assert.equal(await store.load(), undefined);
});

test('拒绝损坏或越界的本地记录', async (t) => {
  const { path, store } = await fixture(t);
  const valid = { version: 1, updatedAt: 1, ...session };
  const invalidRecords = [
    '{broken',
    Buffer.from([255]),
    JSON.stringify({ ...valid, version: 99 }),
    JSON.stringify({ ...valid, updatedAt: -1 }),
    JSON.stringify({ ...valid, runtime: 'demo' }),
    JSON.stringify({ ...valid, modelId: 'deepseek-pro' }),
    JSON.stringify({ ...valid, reasoningEffort: 'unknown' }),
    JSON.stringify({ ...valid, contextResetAt: 0 }),
    JSON.stringify({ ...valid, contextResetAt: 2 }),
    JSON.stringify({ ...valid, runtimeSession: { ...binding, sessionId: '../other' } }),
    JSON.stringify({ ...valid, runtimeSession: { ...binding, credentialIdentity: 'invalid' } }),
    JSON.stringify({ ...valid, messages: [{ role: 'system', content: 'fixture' }] }),
    JSON.stringify({ ...valid, messages: Array.from({ length: 201 }, () => session.messages[0]) }),
    Buffer.alloc(4 * 1024 * 1024 + 1),
  ];
  for (const raw of invalidRecords) {
    await writeFile(path, raw);
    await assert.rejects(store.load());
  }
});

test('保留最近 200 条并调整上下文分隔，UTF-8 序列化也受 4 MiB 上限约束', async (t) => {
  const { path, store } = await fixture(t);
  const messages = Array.from({ length: 205 }, (_, index) => ({ role: 'assistant' as const, content: `消息 ${index}` }));
  store.save({ ...session, messages, contextResetAt: 7 });
  await store.flush();
  const latest = await store.load();
  assert.equal(latest?.messages.length, 200);
  assert.equal(latest.messages[0].content, '消息 5');
  assert.equal(latest.messages.at(-1)?.content, '消息 204');
  assert.equal(latest.contextResetAt, 2);

  const large = { role: 'assistant' as const, content: '例'.repeat(1_000_000) };
  store.save({ ...session, messages: [large, large, messages[0]], contextResetAt: 2 });
  await store.flush();
  const bounded = await store.load();
  assert.ok((await stat(path)).size <= 4 * 1024 * 1024);
  assert.equal(bounded?.messages.length, 2);
  assert.equal(bounded.messages[0].content.length, large.content.length);
  assert.equal(bounded.messages[1].content, '消息 0');
  assert.equal(bounded.contextResetAt, 1);
});

test('后台保存失败会通知宿主，后续保存仍可继续', { timeout: 4_000 }, async (t) => {
  const { directory } = await fixture(t);
  let notify!: () => void;
  const notified = new Promise<void>((resolve) => { notify = resolve; });
  // 用文件占住目标目录，制造一次可重复的写入失败。
  const blocked = join(directory, 'blocked');
  await writeFile(blocked, 'fixture', { flag: 'wx' });
  const store = new ChatSessionStore(blocked, 'harness', notify);
  store.save(session);
  await notified;
  await assert.rejects(store.flush());
  await unlink(blocked);
  try {
    store.save(session);
    await store.flush();
    assert.equal((await store.load())?.runtimeSession?.sessionId, binding.sessionId);
  } finally {
    store.save(undefined);
    await store.flush();
    await rmdir(blocked);
  }
});
