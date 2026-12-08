import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { buildHarnessProfilePatch, prepareHarnessEnvironment } from '../src/extension/harness/harnessEnvironment.ts';

test('工作区补丁保留沙箱及工具禁用，只增加扩展工具和本轮就绪文件', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-environment-'));
  const plugin = join(home, 'test tools #fixture.mjs');
  const root = join(home, 'workspace');
  const runtime = await prepareHarnessEnvironment(home, { plugin, root });
  t.after(async () => {
    await runtime.dispose();
    await rmdir(join(home, 'tmp'));
    await rmdir(join(home, 'user'));
    await rmdir(home);
  });
  const isolated = buildHarnessProfilePatch();
  const workspace = JSON.parse(await readFile(runtime.patch, 'utf8'));
  assert.deepEqual(workspace, buildHarnessProfilePatch(plugin));
  assert.deepEqual(workspace.find((entry: object) => 'insert' in entry)?.insert, [
    { id: 'user-questions', name: '@deepseek-ai/dsh-user-questions' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'legacy' } },
    { id: 'dsh-code-workspace-tools', name: pathToFileURL(plugin).href, inject: ['tools'] },
  ]);
  assert.doesNotMatch(JSON.stringify(isolated), /dsh-user-questions|dsh-tool-ask-user/u);
  assert.match(JSON.stringify(workspace), /before making changes when a key requirement is missing/u);
  for (const id of ['tool-fs', 'terminal-pwsh', 'terminal-bash', 'tool-working-directory', 'mcp-resources']) {
    assert.ok(isolated.some((entry) => 'id' in entry && entry.id === id && 'disabled' in entry && entry.disabled));
  }
  assert.ok(runtime.workspaceReady);
  assert.equal(runtime.env.DSH_CODE_WORKSPACE_ROOT, root);
  assert.equal(runtime.env.DSH_CODE_WORKSPACE_READY, runtime.workspaceReady);
  await writeFile(runtime.workspaceReady, 'ready', { flag: 'wx' });
  await runtime.dispose();
  await assert.rejects(access(runtime.workspaceReady), { code: 'ENOENT' });
  await assert.rejects(access(runtime.patch), { code: 'ENOENT' });
});

test('写档位仍保持 standing read-only，启用原生写入和替换且保持其余变更工具关闭', () => {
  const plugin = join(tmpdir(), 'test tools #fixture.mjs');
  const steps = buildHarnessProfilePatch(plugin, true);
  const field = (id: string) => steps.find((entry) => 'id' in entry && entry.id === id);
  assert.deepEqual(field('sandbox-policy'), { id: 'sandbox-policy', config: { mode: 'read-only' } });
  assert.deepEqual(field('filesystem'), { id: 'filesystem', disabled: true });
  assert.deepEqual(field('tool-fs'), {
    id: 'tool-fs', config: { read: false, readImage: false, write: true, edit: true, applyPatch: false },
  });
  const insertion = steps.find((entry) => 'insert' in entry);
  assert.match(JSON.stringify(insertion), /"name":"@deepseek-ai\/dsh-user-approval","config":\{"policy":"ask"\}/u);
  assert.match(JSON.stringify(insertion), /"name":"@deepseek-ai\/dsh-fs-sandbox"/u);
  assert.deepEqual(buildHarnessProfilePatch(undefined, true), buildHarnessProfilePatch());
});

test('命令档位独立启用审批及子进程依赖，保持原生终端和持久 Shell 关闭', () => {
  const plugin = join(tmpdir(), 'test commands.mjs');
  for (const writable of [false, true]) {
    const steps = buildHarnessProfilePatch(plugin, writable, true);
    for (const id of ['persistent-pwsh', 'persistent-bash', 'terminal-pwsh', 'terminal-bash']) {
      assert.ok(steps.some((entry) => 'id' in entry && entry.id === id && 'disabled' in entry && entry.disabled));
    }
    const insertion = JSON.stringify(steps.find((entry) => 'insert' in entry));
    assert.equal(insertion.match(/dsh-user-approval/gu)?.length, 1);
    assert.match(insertion, writable
      ? /"inject":\["tools","fs","approval","sandboxPolicy","subprocess"\]/u
      : /"inject":\["tools","approval","subprocess"\]/u);
    assert.equal(insertion.includes('dsh-fs-sandbox'), writable);
    assert.match(JSON.stringify(steps), /Use run_command for user-approved foreground commands/u);
  }
  assert.deepEqual(buildHarnessProfilePatch(undefined, true, true), buildHarnessProfilePatch());
});
