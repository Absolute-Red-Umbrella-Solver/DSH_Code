import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clearHarnessApiKey,
  normalizeHarnessApiKey,
  readHarnessWorkerEnvironment,
  storeHarnessApiKey,
} from '../src/extension/harness/harnessCredentials.ts';

const pastedKey = `fixture-${'aB123_-'.repeat(10)}-end`;
const fallbackKey = 'fixture-from-env';
const inherited = {
  SystemRoot: 'fixture-system-root',
  DEEPSEEK_API_KEY: ` ${fallbackKey}\n`,
  DEEPSEEK_BASE_URL: 'https://example.invalid',
  NODE_EXTRA_CA_CERTS: 'fixture-ca.pem',
  UNRELATED_SECRET: 'fixture-unrelated',
};

function createSecrets() {
  const values = new Map<string, string>();
  return {
    get: async (name: string) => values.get(name),
    store: async (name: string, value: string) => { values.set(name, value); },
    delete: async (name: string) => { values.delete(name); },
  };
}

test('粘贴密钥只修剪首尾空白，不限制前缀或长度', () => {
  assert.equal(normalizeHarnessApiKey(` \t${pastedKey}\r\n`), pastedKey);
  assert.equal(normalizeHarnessApiKey('X'), 'X');
});

test('拒绝空值、内嵌空白、控制字符与非 ASCII 字符', () => {
  for (const input of [undefined, '', ' \t\r\n', 'a b', 'a\nb', 'a\tb', 'a\x00b', 'a\x7fb', 'a\u200bb', 'a\u00e9']) {
    assert.equal(normalizeHarnessApiKey(input), undefined, JSON.stringify(input));
  }
});

test('存入并替换完整密钥，拒绝无效替换，清除后恢复环境变量回退', async () => {
  const secrets = createSecrets();
  assert.equal(await storeHarnessApiKey(secrets, ` \t${pastedKey}\r\n`), true);
  const replacement = `${pastedKey}-replacement`;
  assert.equal(await storeHarnessApiKey(secrets, replacement), true);
  assert.equal(await storeHarnessApiKey(secrets, 'invalid pasted key'), false);
  assert.equal((await readHarnessWorkerEnvironment(secrets, inherited)).DEEPSEEK_API_KEY, replacement);
  await clearHarnessApiKey(secrets);
  assert.equal((await readHarnessWorkerEnvironment(secrets, inherited)).DEEPSEEK_API_KEY, fallbackKey);
});

test('已保存密钥优先并忽略自定义端点，只向工作进程传入许可的环境变量', async () => {
  const environment = await readHarnessWorkerEnvironment({ get: async () => pastedKey }, inherited);
  assert.equal(environment.DEEPSEEK_API_KEY, pastedKey);
  assert.equal(environment.DEEPSEEK_BASE_URL, undefined);
  assert.equal(environment.SystemRoot, inherited.SystemRoot);
  assert.equal(environment.NODE_EXTRA_CA_CERTS, inherited.NODE_EXTRA_CA_CERTS);
  assert.equal(Object.hasOwn(environment, 'UNRELATED_SECRET'), false);
});

test('未保存密钥时保留环境变量端点，仅回退到有效密钥', async () => {
  const secrets = createSecrets();
  assert.deepEqual(await readHarnessWorkerEnvironment(secrets, inherited), {
    SystemRoot: inherited.SystemRoot,
    DEEPSEEK_API_KEY: fallbackKey,
    DEEPSEEK_BASE_URL: inherited.DEEPSEEK_BASE_URL,
    NODE_EXTRA_CA_CERTS: inherited.NODE_EXTRA_CA_CERTS,
  });
  assert.equal((await readHarnessWorkerEnvironment(secrets, {})).DEEPSEEK_API_KEY, undefined);
  const invalidEnvironment = { ...inherited, DEEPSEEK_API_KEY: 'invalid env key' };
  assert.equal((await readHarnessWorkerEnvironment(secrets, invalidEnvironment)).DEEPSEEK_API_KEY, undefined);
});

test('读取保存密钥失败或内容无效时阻止环境变量回退，且错误不含敏感细节', async () => {
  const sensitiveDetail = 'fixture-private-detail';
  const safeError = (error: unknown) => error instanceof Error && !error.message.includes(sensitiveDetail);
  await assert.rejects(readHarnessWorkerEnvironment({
    get: async () => { throw new Error(sensitiveDetail); },
  }, inherited), safeError);
  await assert.rejects(readHarnessWorkerEnvironment({
    get: async () => `${sensitiveDetail}\ninvalid`,
  }, inherited), safeError);
});

test('安全存储写入失败时不报告保存成功', async () => {
  const failure = new Error('fixture-storage-failure');
  await assert.rejects(storeHarnessApiKey({
    store: async () => { throw failure; },
  }, pastedKey), (error: unknown) => error === failure);
});
