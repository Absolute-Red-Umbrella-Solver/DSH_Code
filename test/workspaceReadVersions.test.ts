import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { test } from 'node:test';
import {
  readWorkspaceVersionEntries, WorkspaceReadVersions, workspaceVersionKey, type WorkspaceVersionEntries,
} from '../src/extension/harness/workspace/workspaceReadVersions.ts';

const path = 'src/example.ts';
const stats = await lstat(import.meta.filename, { bigint: true });
const original = { text: 'original\n', stats };
const changed = { ...original, text: 'changed\n' };

test('续聊重用已读取的版本，外部修改后需重读，已有文件缺少摘要时也需先读', async () => {
  let saved: WorkspaceVersionEntries | undefined;
  const first = new WorkspaceReadVersions({ persist: async (entries) => { saved = entries; } });
  first.remember(path, original);
  await first.flush();
  assert.equal(saved?.[0]?.[0], workspaceVersionKey(path));
  assert.deepEqual(readWorkspaceVersionEntries(saved), saved);
  assert.doesNotMatch(JSON.stringify(saved), /example|original/u);

  const resumed = new WorkspaceReadVersions({ previous: saved, resumed: true });
  resumed.assertFresh(path, original);
  assert.throws(() => resumed.assertFresh(path, changed), /since the model last read/u);
  assert.throws(() => resumed.assertFresh(path, { ...original, stats: { ...stats, ctimeNs: stats.ctimeNs + 1n } }),
    /since the model last read/u);
  assert.throws(() => resumed.assertFresh(path, undefined), /since the model last read/u);
  assert.throws(() => resumed.assertFresh('unseen.ts', changed), /read the existing workspace file/iu);
  resumed.assertFresh('new.ts', undefined);
  resumed.remember(path, changed);
  resumed.assertFresh(path, changed);
});

test('本轮写入版本不能被后续读取覆盖', () => {
  const versions = new WorkspaceReadVersions();
  versions.recordWrite(path, original);
  versions.rememberAll(new Map([[path, changed]]));
  versions.assertFresh(path, original);
  assert.throws(() => versions.assertFresh(path, changed), /after the model wrote it in this turn/u);
});

test('批量观察超限时不会刷新已有基线或提交一部分新记录', () => {
  const versions = new WorkspaceReadVersions({ resumed: true });
  versions.rememberAll(new Map([
    [path, original] as const,
    ...Array.from({ length: 1022 }, (_, index) => [`known/${index}.ts`, original] as const),
  ]));
  assert.throws(() => versions.rememberAll(new Map([
    [path, changed],
    ['first-new.ts', original],
    ['second-new.ts', original],
  ])), /observation limit/u);
  versions.assertFresh(path, original);
  assert.throws(() => versions.assertFresh(path, changed), /since the model last read/u);
  assert.throws(() => versions.assertFresh('first-new.ts', original), /read the existing workspace file/iu);
  versions.remember('first-new.ts', original);
  versions.assertFresh('first-new.ts', original);
});

test('摘要提交失败后本轮不能再以其为依据读取或写入', async () => {
  const versions = new WorkspaceReadVersions({
    persist: async () => { throw new Error('fixture-persist-error'); },
  });
  versions.remember(path, original);
  await assert.rejects(versions.flush(), /cannot record the workspace file version/iu);
  assert.throws(() => versions.assertFresh(path, original), /cannot record the workspace file version/iu);
  assert.throws(() => versions.remember(path, changed), /cannot record the workspace file version/iu);
  await assert.rejects(versions.flush(), /cannot record the workspace file version/iu);
});

test('摘要解析拒绝重复键、非法哈希和超量记录', () => {
  const entry = ['a'.repeat(64), 'b'.repeat(64)];
  assert.deepEqual(readWorkspaceVersionEntries([entry]), [entry]);
  assert.equal(readWorkspaceVersionEntries([entry, entry]), undefined);
  assert.equal(readWorkspaceVersionEntries([[path, entry[1]]]), undefined);
  assert.equal(readWorkspaceVersionEntries([[...entry, 'extra']]), undefined);
  assert.equal(readWorkspaceVersionEntries(Array.from({ length: 1025 }, () => entry)), undefined);
});
