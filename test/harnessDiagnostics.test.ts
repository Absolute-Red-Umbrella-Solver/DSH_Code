import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { formatHarnessDiagnostics } from '../src/extension/harness/formatHarnessDiagnostics.ts';
import { HarnessDiagnostics } from '../src/extension/harness/harnessDiagnostics.ts';
import { runHarnessWorker } from '../src/extension/harness/runHarnessWorker.ts';

test('stderr 只保留最近 200 行，合并 UTF-8 分块且丢弃超长行', async () => {
  const diagnostics = new HarnessDiagnostics();
  const stream = new PassThrough();
  diagnostics.captureStderr(stream, { DEEPSEEK_API_KEY: 'split-key-fixture' });
  for (let index = 0; index < 200; index += 1) stream.write(`line ${index}\r\n`);
  stream.write('contains split-');
  stream.write('key-fixture\n');
  stream.write(`${'x'.repeat(8_200)}split-key-fixture\n`);
  const word = Buffer.from('字段');
  stream.write(word.subarray(0, 2));
  const closed = once(stream, 'end');
  stream.end(word.subarray(2));
  await closed;
  assert.equal(diagnostics.stderr.length, 200);
  assert.equal(diagnostics.stderr[0], 'line 3');
  assert.deepEqual(diagnostics.stderr.slice(-3), ['contains [已脱敏]', '[已省略过长的 stderr 行]', '字段']);
});

test('诊断显示 CLI 补丁错误和启动配置，保留脱敏后的工作进程 stderr', { timeout: 10_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-worker-diagnostics-'));
  const workerEntry = join(cwd, 'worker.mjs');
  const secret = 'abcd/diagnostic-fixture';
  const baseURL = 'https://private-endpoint.invalid';
  const extraCerts = 'fixture-native-ca-env';
  await writeFile(workerEntry, `
    process.once('message', () => {
      process.stderr.write('Profile patch: sandbox-policy.config.mockTypo is invalid\\n');
      process.stderr.write('Known key: ' + encodeURIComponent(process.env.DEEPSEEK_API_KEY) + '\\n');
      process.stderr.write('Endpoint: ' + process.env.DEEPSEEK_BASE_URL + '\\n');
      process.stderr.write('DSH_OTHER_SETTING=fixture-environment-value\\n');
      process.stderr.write('Authorization: Bearer fixture-header-value\\n');
      process.stderr.write('{"OTHER_SETTING":"fixture-json-value"}\\n');
      process.stderr.write('Signed URL: ' + process.env.DEEPSEEK_BASE_URL + '/?private=fixture-query-value\\n');
      process.send({ ok: false, error: 'generic worker start error' }, () => process.disconnect());
    });
  `, { flag: 'wx' });
  t.after(async () => {
    await unlink(workerEntry);
    await rmdir(cwd);
  });

  const cliEntry = join(cwd, 'fixture-cli.mjs');
  const diagnostics = new HarnessDiagnostics();
  const launch = {
    nodeExecutable: process.execPath, nodeVersion: process.version, workerEntry, cwd, dshHome: cwd,
    cliEntry, cliVersion: '0.2.2-rc.5', cliNodeRange: '>=24.9.0',
  };
  const result = await runHarnessWorker(launch, { modelId: 'deepseek-flash', prompt: 'fixture' }, {
    env: { SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: secret, DEEPSEEK_BASE_URL: baseURL, NODE_EXTRA_CA_CERTS: extraCerts },
    onAccepted: () => assert.fail('startup failed before prompt admission'),
    diagnostics,
  });
  assert.deepEqual(result, { ok: false, error: 'generic worker start error' });
  const report = await formatHarnessDiagnostics(diagnostics, async () => {
    throw new Error('Harness CLI 路径或版本不匹配（检测到 0.0.0）。');
  });
  assert.match(report, /sandbox-policy\.config\.mockTypo is invalid/);
  assert.match(report, /当前启动配置不可用：Harness CLI 路径或版本不匹配（检测到 0\.0\.0）/);
  assert.match(report, /最近一次 Harness 启动/);
  assert.match(report, /Profile：sdk-minimal/);
  assert.ok(report.includes(`独立 Node.js：${process.version}`));
  assert.ok(report.includes(`会话 cwd：${cwd}`));
  assert.ok(report.includes(`Harness CLI：${cliEntry} (0.2.2-rc.5)`));
  assert.ok(report.includes('CLI engines.node：>=24.9.0'));
  for (const privateValue of [
    secret, encodeURIComponent(secret), baseURL, extraCerts, 'fixture-environment-value', 'fixture-header-value',
    'fixture-json-value', 'fixture-query-value',
  ]) assert.ok(!report.includes(privateValue));
});

test('尚未启动时报告当前配置错误，并保留 stderr 区块', async () => {
  const report = await formatHarnessDiagnostics(new HarnessDiagnostics(), async () => {
    throw new Error('Harness CLI 路径或版本不匹配。');
  });
  assert.match(report, /启动配置不可用：Harness CLI 路径或版本不匹配/);
  assert.match(report, /最近 200 行工作进程 stderr\n（无记录）/);
});
