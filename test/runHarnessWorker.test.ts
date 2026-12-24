import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHarnessWorker } from '../src/extension/harness/runHarnessWorker.ts';
import type { ToolApprovalResolution } from '../src/shared/protocol/toolApproval.ts';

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
      nodeVersion: process.version, cliVersion: '0.2.2-rc.5',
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

test('审批须匹配入队会话，未获授权和运行中权限失效均不能向子进程发送批准', { timeout: 5_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-worker-approval-'));
  const workerEntry = join(cwd, 'worker.mjs');
  await writeFile(workerEntry, `
process.once('message', ({ prompt }) => {
  const sessionId = 'session-fixture';
  const id = 'approval-fixture';
  const toolName = 'run_command';
  const finish = (answer) => process.send({ ok: true, answer, sessionId }, () => process.disconnect());
  process.send({
    type: 'approval',
    sessionId: prompt === 'wrong-session' ? 'foreign' : sessionId,
    request: {
      id, toolName, callId: 'call-fixture', reason: 'Check the fixture.',
      expiresAt: Date.now() + 60_000, paths: [], command: { text: 'echo fixture', directory: '.' },
    },
  });
  process.send({ type: 'accepted', sessionId });
  if (prompt === 'wrong-session') return finish('no request');
  process.once('message', (decision) => {
    const { status } = decision;
    process.send({ type: 'approvalResolved', id, toolName, status });
    finish(status);
  });
});
`, { flag: 'wx' });
  t.after(async () => {
    await unlink(workerEntry);
    await rmdir(cwd);
  });

  for (const [prompt, status] of [
    ['approved', 'approved'], ['revoked', 'blocked'], ['disabled', 'blocked'], ['wrong-session', 'no request'],
  ] as const) {
    let allowed = prompt !== 'disabled';
    const order: string[] = [];
    const results: ToolApprovalResolution[] = [];
    const result = await runHarnessWorker({
      nodeExecutable: process.execPath, cwd, dshHome: cwd, workerEntry,
      nodeVersion: process.version, cliVersion: '0.2.2-rc.5',
      cliEntry: join(cwd, 'unused-cli.mjs'), workspacePlugin: join(cwd, 'unused-plugin.mjs'), workspaceCommand: true,
    }, { modelId: 'deepseek-flash', prompt }, {
      env: { SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: 'fixture' },
      canApprove: (root, tool) => root === cwd && tool === 'run_command' && allowed,
      onAccepted: (id) => order.push(id),
      onApproval: (approval, decide, eligible) => {
        order.push(`${approval.id}:${eligible}`);
        if (prompt === 'revoked') allowed = false;
        decide(eligible ? 'approved' : 'blocked');
        decide('rejected');
      },
      onApprovalClosed: (resolution) => results.push(resolution),
    });
    assert.ok(result.ok);
    assert.equal(result.answer, status);
    if (prompt === 'wrong-session') {
      assert.deepEqual(order, ['session-fixture']);
      assert.deepEqual(results, []);
    } else {
      assert.deepEqual(order, ['session-fixture', `approval-fixture:${prompt !== 'disabled'}`]);
      assert.deepEqual(results, [{ id: 'approval-fixture', toolName: 'run_command', status }]);
    }
  }
});
