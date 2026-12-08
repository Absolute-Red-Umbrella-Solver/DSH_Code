import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { countChangedLines } from '../src/extension/harness/snapshots/changedLines.ts';
import { TurnSnapshotJournal, TurnSnapshotStore } from '../src/extension/harness/snapshots/turnSnapshots.ts';
import { MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles } from '../src/extension/harness/workspace/workspaceFiles.ts';

async function fixture(t: TestContext) {
  const parent = await realpath(tmpdir());
  const base = await realpath(await mkdtemp(join(parent, 'dsh-turn-snapshot-')));
  const workspace = join(base, 'workspace');
  const privateData = join(base, 'snapshots');
  await mkdir(workspace);
  t.after(async () => {
    const child = relative(parent, await realpath(base));
    assert.match(child, /^dsh-turn-snapshot-[a-zA-Z0-9]+$/u);
    await removeFixture(base, base);
  });
  return { workspace, privateData };
}

async function removeFixture(base: string, path: string): Promise<void> {
  const child = relative(base, path);
  assert.ok(!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    for (const name of await readdir(path)) await removeFixture(base, join(path, name));
    await rmdir(path);
  } else {
    await unlink(path);
  }
}

async function publishWrite(journal: TurnSnapshotJournal, root: string, path: string, before: string | undefined, after: string) {
  const files = await WorkspaceFiles.open(root);
  const destination = join(root, path);
  await journal.prepare(path, before, after);
  await writeFile(destination, after, { flag: before === undefined ? 'wx' : 'w' });
  await journal.record(path, after, await files.inspectMutation(path));
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('同轮多次写入保留最早原文，重载后还原文件字节和移除本轮新建文件', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const id = randomUUID();
  const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
  const before = '一\r\n二\r\n';
  const later = '一\r\n三\r\n四\r\n';
  const last = '一\r\n末行\r\n';
  await writeFile(join(workspace, 'a.ts'), before);
  await writeFile(join(workspace, 'b.ts'), 'second\n');
  await publishWrite(journal, workspace, 'a.ts', before, later);
  await publishWrite(journal, workspace, 'a.ts', later, last);
  await publishWrite(journal, workspace, 'b.ts', 'second\n', 'edited\n');
  await publishWrite(journal, workspace, 'new.ts', undefined, 'created\nline two\n');
  const summary = await new TurnSnapshotStore(privateData, workspace).complete(id);
  assert.deepEqual(summary?.files, [
    { path: 'a.ts', operation: 'update', beforeHash: hash(before), afterHash: hash(last), added: 1, removed: 1 },
    { path: 'b.ts', operation: 'update', beforeHash: hash('second\n'), afterHash: hash('edited\n'), added: 1, removed: 1 },
    { path: 'new.ts', operation: 'create', afterHash: hash('created\nline two\n'), added: 2, removed: 0 },
  ]);
  assert.deepEqual((await readdir(join(privateData, id))).sort(), ['before-0.utf8', 'before-1.utf8', 'manifest.json']);
  assert.doesNotMatch(await readFile(join(privateData, id, 'manifest.json'), 'utf8'), /末行|line two|second/u);

  const restoredStore = new TurnSnapshotStore(privateData, workspace);
  assert.deepEqual(await restoredStore.latest(), summary);
  assert.equal(await restoredStore.readBefore(id, 'a.ts'), before);
  assert.equal(await restoredStore.readBefore(id, 'new.ts'), '');
  assert.deepEqual(await restoredStore.diffTarget(id, 'new.ts'), {
    absolutePath: join(workspace, 'new.ts'), changedSinceWrite: false,
  });
  assert.deepEqual(await restoredStore.revert(id), { restored: ['a.ts', 'b.ts', 'new.ts'], skipped: [] });
  assert.deepEqual(await readFile(join(workspace, 'a.ts')), Buffer.from(before));
  assert.deepEqual(await readFile(join(workspace, 'b.ts')), Buffer.from('second\n'));
  await assert.rejects(lstat(join(workspace, 'new.ts')), { code: 'ENOENT' });
  assert.equal((await restoredStore.read(id))?.reverted, true);
  assert.equal((await restoredStore.latest())?.reverted, true);
  assert.deepEqual(await restoredStore.revert(id), { restored: [], skipped: [] });
});

test('最新一轮已撤销时，默认入口不会自动选中更早的一轮', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const store = new TurnSnapshotStore(privateData, workspace);
  const previousId = randomUUID();
  await publishWrite(await TurnSnapshotJournal.open(privateData, previousId, workspace),
    workspace, 'previous.txt', undefined, 'previous');
  const currentId = randomUUID();
  await publishWrite(await TurnSnapshotJournal.open(privateData, currentId, workspace),
    workspace, 'current.txt', undefined, 'current');
  assert.deepEqual(await store.revert(currentId), { restored: ['current.txt'], skipped: [] });
  assert.equal((await store.latest())?.id, currentId);
  assert.equal((await store.latest())?.reverted, true);
  assert.equal((await store.read(previousId))?.reverted, false);
  assert.equal(await readFile(join(workspace, 'previous.txt'), 'utf8'), 'previous');
});

test('跳过磁盘版本已变和含未保存修改的文件，继续恢复其余文件', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const id = randomUUID();
  const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
  for (const file of ['changed.txt', 'dirty.txt', 'untouched.txt']) {
    await writeFile(join(workspace, file), 'old\n');
    await publishWrite(journal, workspace, file, 'old\n', 'model\n');
  }
  const store = new TurnSnapshotStore(privateData, workspace);
  await store.complete(id);
  await writeFile(join(workspace, 'changed.txt'), 'user\n');
  assert.equal((await store.diffTarget(id, 'changed.txt'))?.changedSinceWrite, true);
  const result = await store.revert(id, (path) => path === join(workspace, 'dirty.txt'));
  assert.deepEqual(result.restored, ['untouched.txt']);
  assert.deepEqual(result.skipped, [
    { path: 'changed.txt', reason: '文件在模型写入后已发生变化。' },
    { path: 'dirty.txt', reason: '文件包含未保存的修改。' },
  ]);
  assert.equal(await readFile(join(workspace, 'changed.txt'), 'utf8'), 'user\n');
  assert.equal(await readFile(join(workspace, 'dirty.txt'), 'utf8'), 'model\n');
  assert.equal(await readFile(join(workspace, 'untouched.txt'), 'utf8'), 'old\n');
});

test('待确认写入不会被恢复，跨根或异常快照路径无法取回内容', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const id = randomUUID();
  const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
  await journal.prepare('pending.txt', undefined, 'same as planned\n');
  await writeFile(join(workspace, 'pending.txt'), 'same as planned\n');
  const store = new TurnSnapshotStore(privateData, workspace);
  assert.equal(await store.complete(id), undefined);
  assert.equal(await store.readBefore(id, 'pending.txt'), undefined);
  assert.deepEqual(await store.revert(id), { restored: [], skipped: [] });
  assert.equal(await readFile(join(workspace, 'pending.txt'), 'utf8'), 'same as planned\n');

  const nextId = randomUUID();
  const next = await TurnSnapshotJournal.open(privateData, nextId, workspace);
  await publishWrite(next, workspace, 'published.txt', undefined, 'content\n');
  await store.complete(nextId);
  assert.equal(await store.readBefore('../outside', 'published.txt'), undefined);
  const other = join(workspace, 'other-root');
  await mkdir(other);
  assert.equal(await new TurnSnapshotStore(privateData, other).read(nextId), undefined);
  await assert.rejects(TurnSnapshotJournal.open(join(workspace, 'corrupt'), randomUUID(), workspace), /outside the workspace/u);
});

test('快照写入不可用或文件过大时在申请写意图前失败', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const id = randomUUID();
  const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
  await writeFile(privateData, 'occupied');
  await assert.rejects(journal.prepare('file.txt', undefined, 'x'), /cannot save the workspace snapshot/iu);
  await assert.rejects(lstat(join(workspace, 'file.txt')), { code: 'ENOENT' });
  await unlink(privateData);
  const second = await TurnSnapshotJournal.open(privateData, randomUUID(), workspace);
  await assert.rejects(second.prepare('large.txt', undefined, 'a'.repeat(MAX_WORKSPACE_FILE_BYTES + 1)), /exceeds 1 MiB/u);
  await assert.rejects(lstat(privateData), { code: 'ENOENT' });
});

test('只清理已结束轮次无清单的已知文件，保留其他轮次、未知文件及异常清单', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const ids = { failed: randomUUID(), live: randomUUID(), unknown: randomUUID(), corrupt: randomUUID() };
  for (const id of Object.values(ids)) {
    await mkdir(join(privateData, id), { recursive: true });
    await writeFile(join(privateData, id, 'before-0.utf8'), 'original\n');
  }
  await writeFile(join(privateData, ids.failed, `manifest-${randomUUID()}.tmp`), '{}');
  await writeFile(join(privateData, ids.unknown, 'unknown.txt'), 'unrelated');
  await writeFile(join(privateData, ids.corrupt, 'manifest.json'), 'broken');

  const store = new TurnSnapshotStore(privateData, workspace);
  assert.equal(await store.read(ids.failed), undefined);
  assert.equal(await readFile(join(privateData, ids.failed, 'before-0.utf8'), 'utf8'), 'original\n');
  assert.equal(await store.complete(ids.failed), undefined);
  await assert.rejects(lstat(join(privateData, ids.failed)), { code: 'ENOENT' });

  assert.equal(await store.complete(ids.unknown), undefined);
  assert.equal(await store.complete(ids.corrupt), undefined);
  for (const id of [ids.live, ids.unknown, ids.corrupt]) {
    assert.equal(await readFile(join(privateData, id, 'before-0.utf8'), 'utf8'), 'original\n');
  }
  assert.equal(await readFile(join(privateData, ids.unknown, 'unknown.txt'), 'utf8'), 'unrelated');
  assert.equal(await readFile(join(privateData, ids.corrupt, 'manifest.json'), 'utf8'), 'broken');
});

test('最多保留最近二十轮且不清理本轮，未知文件不参与清理', async (t) => {
  const { workspace, privateData } = await fixture(t);
  let previous: string | undefined;
  let first: string | undefined;
  let latest: string | undefined;
  const store = new TurnSnapshotStore(privateData, workspace);
  for (let index = 0; index < 22; index++) {
    const id = randomUUID();
    const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
    const contents = `line ${index}\n`;
    await publishWrite(journal, workspace, 'counter.txt', previous, contents);
    if (index === 0) {
      first = id;
      await writeFile(join(privateData, 'unrelated.txt'), 'unrelated');
    }
    const summary = await store.complete(id);
    assert.equal(summary?.id, id);
    previous = contents;
    latest = id;
  }
  assert.equal(await store.read(first!), undefined);
  assert.equal((await store.latest())?.id, latest);
  const entries = await readdir(privateData, { withFileTypes: true });
  assert.equal(entries.filter((entry) => entry.isDirectory()).length, 20);
  assert.equal(await readFile(join(privateData, 'unrelated.txt'), 'utf8'), 'unrelated');
});

test('不到二十轮时也按实际原文和清单大小执行五十 MiB 保留上限', async (t) => {
  const { workspace, privateData } = await fixture(t);
  const original = 'x'.repeat(MAX_WORKSPACE_FILE_BYTES);
  const ids: string[] = [];
  const store = new TurnSnapshotStore(privateData, workspace);
  for (let turn = 0; turn < 5; turn++) {
    const id = randomUUID();
    ids.push(id);
    const journal = await TurnSnapshotJournal.open(privateData, id, workspace);
    for (let index = 0; index < 10; index++) {
      const path = `large-${turn}-${index}.txt`;
      await writeFile(join(workspace, path), original);
      await publishWrite(journal, workspace, path, original, 'edited');
    }
    await store.complete(id);
  }
  assert.equal(await store.read(ids[0]), undefined, '五轮原文已占 50 MiB，清单会超过保留上限。');
  assert.equal((await store.latest())?.id, ids[4]);
  assert.deepEqual((await readdir(privateData)).sort(), ids.slice(1).sort());
  assert.equal((await store.readBefore(ids[4], 'large-4-9.txt'))?.length, original.length);
});

test('比较实际行，支持换行边界、空文件和已知的大改动界限', () => {
  assert.deepEqual(countChangedLines('a\nb\nc\n', 'c\na\nb\n'), { added: 1, removed: 1 });
  assert.deepEqual(countChangedLines('abc\n', 'abc'), { added: 1, removed: 1 });
  assert.deepEqual(countChangedLines(undefined, ''), { added: 0, removed: 0 });
  assert.deepEqual(countChangedLines(undefined, '\na\r\n'), { added: 2, removed: 0 });
  const oldText = `old\n${'a\n'.repeat(2500)}different\n`;
  const newText = `different\n${'b\n'.repeat(2500)}new\n`;
  assert.deepEqual(countChangedLines(oldText, newText), { added: 2502, removed: 2502, approximate: true });
});
