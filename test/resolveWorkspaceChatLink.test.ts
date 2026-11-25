import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveWorkspaceChatLink } from '../src/extension/chat/resolveWorkspaceChatLink.ts';

test('只打开存在的工作区普通文件，拒绝多根同名目标和目录', async (t) => {
  const first = await mkdtemp(join(tmpdir(), 'dsh-chat-link-'));
  const firstFile = join(first, 'README.md');
  const directory = join(first, 'directory.md');
  const second = await mkdtemp(join(tmpdir(), 'dsh-chat-link-'));
  const secondFile = join(second, 'README.md');
  await writeFile(firstFile, 'first');
  await writeFile(secondFile, 'second');
  await mkdir(directory);
  t.after(async () => {
    await unlink(firstFile);
    await unlink(secondFile);
    await rmdir(directory);
    await rmdir(first);
    await rmdir(second);
  });

  const canonical = await realpath(firstFile);
  assert.equal(await resolveWorkspaceChatLink([first], 'README.md'), canonical);
  assert.equal(await resolveWorkspaceChatLink([first, first], 'README.md'), canonical);
  assert.equal(await resolveWorkspaceChatLink([first, second], 'README.md'), undefined);
  assert.equal(await resolveWorkspaceChatLink([first], 'directory.md'), undefined);
  assert.equal(await resolveWorkspaceChatLink([first], 'missing.md'), undefined);
  assert.equal(await resolveWorkspaceChatLink([first], firstFile), undefined);
  assert.equal(await resolveWorkspaceChatLink([first], '../README.md'), undefined);
});

test('实际路径检查拒绝指向同名前缀兄弟目录的联接', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-chat-link-'));
  const root = join(sandbox, 'workspace');
  const outside = join(sandbox, 'workspace-neighbor');
  const file = join(outside, 'outside.md');
  const link = join(root, 'linked');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(file, 'outside');
  let linked = false;
  t.after(async () => {
    // 先移除联接本身，再清理本测试创建的文件与空目录。
    if (linked) await unlink(link);
    await unlink(file);
    await rmdir(outside);
    await rmdir(root);
    await rmdir(sandbox);
  });
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  linked = true;

  assert.equal(await resolveWorkspaceChatLink([root], 'linked/outside.md'), undefined);
});
