import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkNodeCompatibility, probeHarnessRuntime } from '../src/extension/harness/harnessRuntimeProbe.ts';
import { readNodeVersion } from '../src/extension/harness/readNodeVersion.ts';

test('启动配置解析失败时直接返回原因', async () => {
  const probe = await probeHarnessRuntime(async () => {
    throw new Error('未找到可用的 Harness CLI。');
  });
  assert.deepEqual(probe, { ok: false, reason: '未找到可用的 Harness CLI。' });
});

test('未声明引擎范围时仍检查扩展基线', () => {
  assert.equal(checkNodeCompatibility('v24.9.0', '0.2.2-rc.5', undefined), undefined);
  assert.throws(() => checkNodeCompatibility('v24.8.9', '0.2.2-rc.5', '*'), /扩展要求/);
});

test('无法访问的 Node 路径视为不满足要求', async () => {
  const version = await readNodeVersion('Z:\\nonexistent\\node.exe');
  assert.throws(() => checkNodeCompatibility(version, '0.2.2-rc.5', undefined), /无法读取/);
});

test('按实际 CLI engines.node 严格验证运行时范围', () => {
  const range = '^24.22.3 || >=26.13.1';
  assert.equal(checkNodeCompatibility('24.22.3', '0.3.0-rc.4', range), range);
  assert.equal(checkNodeCompatibility('26.13.1', '0.3.0-rc.4', range), range);
  for (const version of ['24.22.2', '25.0.0', '26.0.0', '26.12.9']) {
    assert.throws(() => checkNodeCompatibility(version, '0.3.0-rc.4', range), /engines\.node/);
  }
  assert.throws(() => checkNodeCompatibility('24.8.9', '0.2.2-rc.5', undefined), /扩展要求/);
  for (const invalid of ['not a range', '', '>=24 ||', null, 42]) {
    assert.throws(() => checkNodeCompatibility('24.22.3', '0.3.0-rc.4', invalid), /engines\.node 无效/);
  }
});
