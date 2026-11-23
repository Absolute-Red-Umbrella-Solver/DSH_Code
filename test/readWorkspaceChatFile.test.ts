import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readWorkspaceChatFile, WorkspaceChatFileError } from '../src/extension/chat/readWorkspaceChatFile.ts';

test('工作区附件读取 UTF-8 文本并拒绝超限或二进制内容', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-chat-file-'));
  const file = join(workspace, 'example.txt');
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(workspace);
  });

  await writeFile(file, '\uFEFF聊天附件\n\t内容');
  assert.equal(await readWorkspaceChatFile(workspace, file), '聊天附件\n\t内容');
  await writeFile(file, 'a'.repeat(32 * 1024));
  assert.equal((await readWorkspaceChatFile(workspace, file)).length, 32 * 1024);
  await writeFile(file, 'a'.repeat(32 * 1024 + 1));
  await assert.rejects(readWorkspaceChatFile(workspace, file), {
    message: '单个附件不能超过 32 KiB。',
  });

  for (const binary of [Buffer.from([0]), Buffer.from([0xff])]) {
    await writeFile(file, binary);
    await assert.rejects(readWorkspaceChatFile(workspace, file), {
      message: '附件须为 UTF-8 文本。',
    });
  }
});

test('工作区目录联接无法读取同名前缀的工作区外文件', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-chat-file-'));
  const workspace = join(sandbox, 'workspace');
  const outside = join(sandbox, 'workspace-backup');
  const link = join(workspace, 'linked');
  const file = join(outside, 'outside.txt');
  let linked = false;
  t.after(async () => {
    // 显式删除联接和测试数据，避免对带联接的目录做递归清理。
    if (linked) {
      await unlink(link);
    }
    await rm(file, { force: true });
    await rmdir(outside);
    await rmdir(workspace);
    await rmdir(sandbox);
  });
  await mkdir(workspace);
  await mkdir(outside);
  await writeFile(file, '工作区外的测试内容');
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  linked = true;

  await assert.rejects(readWorkspaceChatFile(workspace, join(link, 'outside.txt')), (error: unknown) =>
    error instanceof WorkspaceChatFileError && error.message === '附件必须位于所选工作区文件夹内。');
});
