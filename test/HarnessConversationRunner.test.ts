import { HarnessCliMismatchError } from '../src/extension/harness/readHarnessLaunch.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';

const originalEnvironment = {
  SystemRoot: process.env.SystemRoot,
  DEEPSEEK_API_KEY: 'fixture-api-key',
  DEEPSEEK_BASE_URL: 'https://first.example.test',
};
const restored = {
  sessionId: 'restored-session',
  credentialIdentity: createHash('sha256')
    .update(JSON.stringify([originalEnvironment.DEEPSEEK_API_KEY, originalEnvironment.DEEPSEEK_BASE_URL]))
    .digest('hex'),
};

test('只在凭据和端点匹配时采用 SDK 会话，恢复绑定不会准备进程', async () => {
  const makeRunner = (env: NodeJS.ProcessEnv | undefined) => new HarnessConversationRunner(
    () => { assert.fail('恢复绑定时启动运行时'); },
    async () => {
      if (!env) throw new Error('fixture-unreadable-secrets');
      return env;
    },
  );
  const matching = makeRunner(originalEnvironment);
  assert.equal(await matching.adoptSession(restored), true);
  assert.deepEqual(matching.resumableSession, restored);
  matching.resetSession();
  assert.equal(matching.resumableSession, undefined);

  for (const env of [
    { ...originalEnvironment, DEEPSEEK_API_KEY: 'new-key' },
    { ...originalEnvironment, DEEPSEEK_BASE_URL: 'https://changed.example.test' },
    { ...originalEnvironment, DEEPSEEK_API_KEY: undefined },
    undefined,
  ]) {
    const runner = makeRunner(env);
    assert.equal(await runner.adoptSession(restored), false);
    assert.equal(runner.resumableSession, undefined);
  }
});

test('发送前重新核对凭据变化，已失效绑定与新会话正确分开', { timeout: 6_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-runner-resume-'));
  const workerEntry = join(cwd, 'worker.mjs');
  await writeFile(workerEntry, `
    process.once('message', ({ sessionId, reasoningEffort }) => {
      const id = sessionId ?? 'new-session';
      process.send({ type: 'accepted', sessionId: id });
      process.send({ ok: true, sessionId: id, answer: JSON.stringify([sessionId, reasoningEffort]) },
        () => process.disconnect());
    });
  `, { flag: 'wx' });
  t.after(async () => {
    await unlink(workerEntry);
    await rmdir(cwd);
  });
  let currentEnv = originalEnvironment;
  const runner = new HarnessConversationRunner(async () => ({
    nodeExecutable: process.execPath,
    nodeVersion: process.version,
    cliEntry: workerEntry,
    cliVersion: '0.2.2-rc.5',
    workerEntry,
    cwd,
    dshHome: cwd,
  }), async () => currentEnv);
  assert.equal(await runner.adoptSession(restored), true);
  const input = { prompt: 'fixture', modelId: 'deepseek-flash', reasoningEffort: 'low', files: [] } as const;
  const signal = new AbortController().signal;
  const resets: (true | undefined)[] = [];
  let accepted = 0;
  const accept = () => { accepted += 1; };
  const reset = (lost?: true) => { resets.push(lost); };
  const resumed = await runner.run(input, accept, reset, signal);
  assert.ok(resumed.ok);
  assert.deepEqual(JSON.parse(resumed.answer), ['restored-session', 'low']);
  assert.deepEqual(resets, []);

  currentEnv = { ...originalEnvironment, DEEPSEEK_API_KEY: 'new-fixture-api-key' };
  const restarted = await runner.run(input, accept, reset, signal);
  assert.ok(restarted.ok);
  assert.deepEqual(JSON.parse(restarted.answer), [null, 'low']);
  assert.deepEqual(resets, [true]);
  assert.equal(accepted, 2);
  assert.equal(runner.resumableSession?.sessionId, 'new-session');
  assert.notEqual(runner.resumableSession?.credentialIdentity, restored.credentialIdentity);
  await runner.dispose();
});

test('CLI 配置错误时不伪装为演示回复并保留失败草稿', async () => {
  let readCredentials = 0;
  const runner = new HarnessConversationRunner(async () => {
    throw new HarnessCliMismatchError('Harness CLI 版本不匹配（检测到 0.0.0）。');
  }, async () => {
    readCredentials++;
    return originalEnvironment;
  });
  assert.equal(await runner.adoptSession(restored), true);
  const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
  await conversation.submit('cli-mismatch', 'fixture', () => {});
  const state = conversation.snapshot;
  assert.equal(state.status, 'error');
  assert.deepEqual(state.submission, { id: 'cli-mismatch', accepted: false });
  assert.equal(state.messages.length, 0);
  assert.equal(state.error, 'Harness CLI 版本不匹配（检测到 0.0.0）。');
  assert.equal(runner.resumableSession?.sessionId, restored.sessionId);
  assert.equal(readCredentials, 1, '只有恢复会话读取过凭据，发送时未再次读取。');
  await runner.dispose();
});
