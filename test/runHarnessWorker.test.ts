import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHarnessWorker } from '../src/extension/harness/runHarnessWorker.ts';

// 模拟停止信号之后才到达的入队回执，以及无法确认 CLI 退出的场景。
const worker = `
process.once('message', ({ prompt }) => {
  process.once('message', ({ type }) => {
    if (type !== 'cancel') return process.disconnect();
    process.send({ type: 'accepted', sessionId: 'session-fixture' });
    process.send({
      ok: false,
      accepted: true,
      sessionId: 'session-fixture',
      error: 'fixture',
      shutdownFailed: prompt === 'shutdown-error' ? true : undefined,
    }, () => process.disconnect());
  });
});
`;

test('工作进程停止期间保留 IPC 入队回执，并反馈未确认的 CLI 关闭', { timeout: 5_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-worker-cancel-'));
  const workerEntry = join(cwd, 'worker.mjs');
  await writeFile(workerEntry, worker, { flag: 'wx' });
  t.after(async () => {
    await unlink(workerEntry);
    await rmdir(cwd);
  });

  for (const prompt of ['clean-stop', 'shutdown-error']) {
    const controller = new AbortController();
    const receipts: string[] = [];
    const running = runHarnessWorker({
      nodeExecutable: process.execPath,
      cwd,
      dshHome: cwd,
      workerEntry,
      cliEntry: join(cwd, 'fixture-not-executed.mjs'),
    }, { modelId: 'deepseek-flash', prompt }, {
      env: { SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: 'fixture' },
      onAccepted: (id) => receipts.push(id),
      signal: controller.signal,
    });
    controller.abort();
    const result = await running;
    assert.equal(result.ok, false);
    assert.deepEqual(receipts, ['session-fixture']);
    assert.equal(result.sessionId, 'session-fixture');
    assert.equal(result.accepted, true);
    if (prompt === 'shutdown-error') {
      assert.equal(result.shutdownFailed, true);
      assert.match(result.error, /未能确认/);
    } else {
      assert.equal(result.shutdownFailed, undefined);
      assert.match(result.error, /已取消/);
    }
  }
});
