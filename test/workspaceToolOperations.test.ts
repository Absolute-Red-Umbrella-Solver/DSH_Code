import assert from 'node:assert/strict';
import { link, mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles } from '../src/extension/harness/workspace/workspaceFiles.ts';
import { glob, grep, MAX_READ_LINES, read } from '../src/extension/harness/workspace/workspaceToolOperations.ts';

/** 只从独立目录读取合成内容，逐个回收创建的路径。 */
async function fixture(t: TestContext, records: Record<string, string | Buffer>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tool-files-')));
  const paths = Object.keys(records).map((path) => join(root, path));
  t.after(async () => {
    await Promise.all(paths.map(unlink));
    await rmdir(root);
  });
  await Promise.all(Object.entries(records).map(([path, value]) => writeFile(join(root, path), value)));
  return { root, files: await WorkspaceFiles.open(root), signal: new AbortController().signal };
}

test('读取工具保留换行编号，并限制文件体积、返回字节和行数', async (t) => {
  const { files, signal } = await fixture(t, {
    'lines.txt': Array.from({ length: MAX_READ_LINES + 2 }, (_, index) => `line ${index + 1}`).join('\r\n'),
    'wide.txt': '宽'.repeat(20_000),
    'huge.txt': Buffer.alloc(MAX_WORKSPACE_FILE_BYTES + 1, 'x'),
    'binary.txt': Buffer.from([0, 4, 255, 1]),
  });
  const page = await read(files, { filePath: 'lines.txt', offset: MAX_READ_LINES, limit: 2 }, signal);
  assert.deepEqual(page.files, ['lines.txt']);
  assert.match(page.text, new RegExp(`^lines\\.txt\\n${MAX_READ_LINES}: line ${MAX_READ_LINES}\\n`));
  assert.match(page.text, /Limited results/);
  await assert.rejects(read(files, { filePath: 'lines.txt', limit: MAX_READ_LINES + 1 }, signal), /limit/);
  const wide = await read(files, { filePath: 'wide.txt' }, signal);
  assert.ok(Buffer.byteLength(wide.text, 'utf8') <= 16 * 1024);
  assert.match(wide.text, /Limited results/);
  assert.ok(!wide.text.includes('\uFFFD'));
  await assert.rejects(read(files, { filePath: 'huge.txt' }, signal), /text limit/);
  await assert.rejects(read(files, { filePath: 'binary.txt' }, signal), /UTF-8/);
});

test('搜索只返回允许的文件，并按字面包含匹配和限制预览行数', async (t) => {
  const { files, signal } = await fixture(t, {
    '.env': 'fixture.marker',
    'sample.ts': 'fixtureXmarker\n' + 'fixture.marker\n'.repeat(60),
    'README.md': 'fixture.marker\n',
  });
  assert.deepEqual((await glob(files, { pattern: 'README.md' }, signal)).files, ['README.md']);
  await assert.rejects(read(files, { filePath: '.env' }, signal), /workspace-relative/);
  await assert.rejects(read(files, { filePath: 'README.md:stream' }, signal), /workspace-relative/);
  await assert.rejects(glob(files, { pattern: '../*.ts' }, signal), /relative glob/);
  const result = await grep(files, { pattern: 'fixture.marker', include: '*.ts' }, signal);
  assert.deepEqual(result.files, ['sample.ts']);
  assert.equal(result.text.split('\n').length, 41);
  assert.match(result.text, /^sample\.ts:2: fixture\.marker/m);
  assert.match(result.text, /Limited results/);
});

test('拒绝工作区外普通文件的硬链接，搜索也跳过别名', async (t) => {
  const { root, files, signal } = await fixture(t, {});
  const outside = await fixture(t, { 'original.txt': 'synthetic-link' });
  const alias = join(root, 'alias.txt');
  await link(join(outside.root, 'original.txt'), alias);
  try {
    await assert.rejects(read(files, { filePath: 'alias.txt' }, signal), /without links/);
    assert.deepEqual((await glob(files, { pattern: '*.txt' }, signal)).files, []);
  } finally {
    await unlink(alias);
  }
});
