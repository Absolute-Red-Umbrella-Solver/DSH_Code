import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import manifest from '../package.json' with { type: 'json' };
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';

const sdkVersion = manifest.dependencies['@deepseek-ai/dsh-sdk-client'];

/** 只测试路径与版本选择。测试入口是空文件，绝不执行或安装 CLI。 */
async function createLaunchFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-launch-'));
  const extensionPath = join(root, 'extension');
  const storagePath = join(root, 'storage');
  const cliPath = join(root, 'cli');
  const cliEntry = join(cliPath, 'lib', 'bin.js');
  const cliManifest = join(cliPath, 'package.json');
  const workerEntry = join(extensionPath, 'dist', 'harness-worker.mjs');

  await mkdir(dirname(workerEntry), { recursive: true });
  await mkdir(dirname(cliEntry), { recursive: true });
  await Promise.all([writeFile(workerEntry, ''), writeFile(cliEntry, '')]);
  const writeCliVersion = (version: string, nodeRange?: unknown) => writeFile(cliManifest, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version,
    bin: { dsh: 'lib/bin.js' },
    ...(nodeRange !== undefined && { engines: { node: nodeRange } }),
  }));
  await writeCliVersion(sdkVersion);
  t.after(async () => {
    // 固定文件和空目录逐项回收，不遍历可能出现目录联接的测试路径。
    await Promise.all([workerEntry, cliEntry, cliManifest].map(unlink));
    for (const directory of [
      join(storagePath, 'harness-workspace'), join(storagePath, 'harness-home'), storagePath,
      dirname(workerEntry), extensionPath, dirname(cliEntry), cliPath, root,
    ]) {
      const result = await rmdir(directory).catch((error: NodeJS.ErrnoException) => error);
      if (result && result.code !== 'ENOENT') throw result;
    }
  });
  return { extensionPath, storagePath, cliEntry, workerEntry, writeCliVersion };
}

test('从启动环境读取 SDK 路径，使用专用目录且不执行 CLI', async (t) => {
  const { extensionPath, storagePath, cliEntry, workerEntry } = await createLaunchFixture(t);
  const result = await readHarnessLaunch({
    extensionPath,
    storagePath,
    env: { DSH_CODE_NODE_EXECUTABLE: process.execPath, DSH_CODE_CLI_ENTRY: cliEntry },
  });

  assert.deepEqual(result, {
    nodeExecutable: await realpath(process.execPath),
    nodeVersion: process.version,
    cliEntry: await realpath(cliEntry),
    cliVersion: sdkVersion,
    cliNodeRange: undefined,
    workerEntry,
    cwd: join(storagePath, 'harness-workspace'),
    dshHome: join(storagePath, 'harness-home'),
  });
  assert.equal(await readFile(result.cliEntry, 'utf8'), '');
});

test('拒绝错误的 CLI 版本及相对路径，不回退到其他安装', async (t) => {
  const { extensionPath, storagePath, cliEntry, writeCliVersion } = await createLaunchFixture(t);
  const options = {
    extensionPath,
    storagePath,
    nodeExecutable: process.execPath,
    env: { DSH_CODE_CLI_ENTRY: cliEntry },
  };
  await assert.rejects(readHarnessLaunch({ ...options, cliEntry: 'lib/bin.js' }), /CLI.*绝对路径/);
  if (process.platform === 'win32') {
    await assert.rejects(readHarnessLaunch({ ...options, cliEntry: '\\lib\\bin.js' }), /CLI.*绝对路径/);
  }
  assert.equal((await readHarnessLaunch({ ...options, cliEntry })).cliEntry, await realpath(cliEntry));
  await writeCliVersion('0.2.2-rc.4');
  await assert.rejects(readHarnessLaunch({ ...options, cliEntry }), /CLI 路径或版本不匹配（检测到 0\.2\.2-rc\.4）/);
});

test('拒绝不兼容或无效的 CLI Node 引擎范围', async (t) => {
  const { extensionPath, storagePath, cliEntry, writeCliVersion } = await createLaunchFixture(t);
  const options = {
    extensionPath,
    storagePath,
    nodeExecutable: process.execPath,
    env: { DSH_CODE_CLI_ENTRY: cliEntry },
  };
  await writeCliVersion(sdkVersion, '>=999.0.0');
  await assert.rejects(readHarnessLaunch(options), /engines\.node/);
  await writeCliVersion(sdkVersion, 42);
  await assert.rejects(readHarnessLaunch(options), /engines\.node 无效/);
});

test('接受最低版本及更高的 CLI 版本，拒绝更低或无法识别的版本', async (t) => {
  const { extensionPath, storagePath, cliEntry, writeCliVersion } = await createLaunchFixture(t);
  const options = {
    extensionPath,
    storagePath,
    nodeExecutable: process.execPath,
    env: { DSH_CODE_CLI_ENTRY: cliEntry },
  };
  for (const version of ['0.2.2-rc.5', '0.2.2-rc.5+build.7', '0.2.2-rc.6', '0.2.2-rc.10', '0.2.2', '0.2.3-rc.1', '0.3.0', '1.0.0']) {
    await writeCliVersion(version);
    assert.equal((await readHarnessLaunch(options)).cliEntry, await realpath(cliEntry), `应接受 ${version}`);
  }
  for (const version of ['0.2.2-rc.4', '0.2.2-0', '0.2.2-alpha.1', '0.2.1', '0.1.99', '0.2', '0.3.0-01', 'not-a-version']) {
    await writeCliVersion(version);
    await assert.rejects(readHarnessLaunch(options), /CLI 路径或版本不匹配/, `应拒绝 ${version}`);
  }
});
