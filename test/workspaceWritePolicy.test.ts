import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles, workspaceRelativePath } from '../src/extension/harness/workspace/workspaceFiles.ts';
import { installWorkspaceWritePolicy, type WorkspaceWriteContext } from '../src/extension/harness/workspace/workspaceWritePolicy.ts';

type Execution = {
  readonly name: string;
  readonly arguments: object;
  readonly token: symbol;
  readonly signal: AbortSignal;
  readonly agent?: { readonly session: object };
};
type Decision = { readonly kind: string; readonly reason?: string };
type Target = { readonly targetKey: string; readonly displayPath: string };
type Intent = { readonly kind?: string; readonly version?: string };
const ALLOW = async () => ({ kind: 'allow' });
const write = (file_path: string, content = 'approved\n') => ({
  file_path, content, sandbox_permissions: 'workspace-write', justification: 'Apply the fixture change.',
});

function execution(name: string, args: object, signal = new AbortController().signal): Execution {
  return { name, arguments: args, signal, token: Symbol(name), agent: { session: {} } };
}

function mockRegistry(sandboxMode: string) {
  const listeners = new Map<string, unknown>();
  let standingMode = sandboxMode;
  let guard: (value: Execution) => string | undefined = () => assert.fail('Expected installed guard');
  const ctx: WorkspaceWriteContext = {
    fs: {
      sandboxMode,
      async stat({ targetKey }) {
        try {
          const file = await stat(targetKey, { bigint: true });
          return { version: `${file.ino}:${file.size}:${file.mtimeNs}` };
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
          throw error;
        }
      },
    },
    sandboxPolicy: { resolve: () => ({ mode: standingMode }) },
    tools: {
      guard(listener) {
        guard = listener;
        return () => {};
      },
    },
    on: (event, listener: unknown) => { listeners.set(event, listener); },
  };
  return {
    ctx,
    pre(value: Execution): Promise<Decision> {
      const listener = listeners.get('tools/pre-execute') as (exec: Execution, next: typeof ALLOW) => Promise<Decision>;
      return listener(value, ALLOW);
    },
    intent(value: Execution, actual: Target): Promise<Intent> {
      const listener = listeners.get(`fs/${value.name}-intent`) as (target: Target, actor: Execution) => Promise<Intent>;
      return listener(actual, value);
    },
    guard(value: Execution): string | undefined { return guard(value); },
    setStandingMode(mode: string): void { standingMode = mode; },
  };
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-write-policy-')));
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await rmdir(root);
  });
  const target = (path: string): Target => ({ targetKey: join(root, path), displayPath: join(root, path) });
  const files = await WorkspaceFiles.open(root);
  const registry = mockRegistry('read-only');
  installWorkspaceWritePolicy(registry.ctx, files);
  return {
    root, target, registry, files, cleanups,
    async addFile(path: string, value: string | Buffer) {
      const absolute = join(root, path);
      await writeFile(absolute, value, { flag: 'wx' });
      cleanups.push(() => unlink(absolute));
      return absolute;
    },
  };
}

test('原生工具必须以只读模式启动，且仅能请求一次 workspace-write', async (t) => {
  const { files, registry, target } = await fixture(t);
  assert.throws(() => installWorkspaceWritePolicy(mockRegistry('workspace-write').ctx, files), /read-only/);
  const safe = write('next.ts');
  const read = execution('read', { filePath: 'next.ts' });
  assert.equal((await registry.pre(read)).kind, 'allow');
  assert.equal(registry.guard(read), undefined);
  for (const value of [
    { ...safe, sandbox_permissions: 'danger-full-access' },
    { ...safe, sandbox_permissions: undefined },
    { ...safe, justification: ' ' },
    { ...safe, justification: 'line 1\nline 2' },
  ]) {
    const denied = execution('write', value);
    assert.equal((await registry.pre(denied)).kind, 'deny');
    assert.match(registry.guard(denied) ?? '', /unavailable/);
  }
  const elevated = execution('write', safe);
  registry.setStandingMode('workspace-write');
  assert.match((await registry.pre(elevated)).reason ?? '', /read-only session/);
  registry.setStandingMode('read-only');
  assert.match((await registry.pre({ ...elevated, agent: undefined })).reason ?? '', /active read-only session/);
  assert.equal((await registry.pre(elevated)).kind, 'allow');
  registry.setStandingMode('workspace-write');
  await assert.rejects(registry.intent(elevated, target('next.ts')), /read-only session/);
});

test('写审批前统一拒绝越界、链接、二进制和凭据文件名', async (t) => {
  const { root, registry, addFile, cleanups } = await fixture(t);
  const outside = await fixture(t);
  const protectedFile = await outside.addFile('original.txt', 'outside fixture\n');
  const hardLink = join(root, 'alias.txt');
  await link(protectedFile, hardLink);
  cleanups.push(() => unlink(hardLink));
  const linkedDirectory = join(root, 'linked-dir');
  await symlink(outside.root, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  cleanups.push(() => process.platform === 'win32' ? rmdir(linkedDirectory) : unlink(linkedDirectory));
  await addFile('binary.txt', Buffer.from([0, 255, 9]));
  await addFile('large.txt', Buffer.alloc(MAX_WORKSPACE_FILE_BYTES + 1, 65));
  for (const path of [
    protectedFile, '../outside.txt', '\\\\server\\share\\file.txt', 'alias.txt',
    'linked-dir/original.txt', 'linked-dir/new.txt', 'missing-dir/new.ts', 'binary.txt', 'large.txt',
    '.git/new.txt', '.env.local', '.npmrc', '.netrc', 'id_rsa-work', 'Credentials.Development',
    'my.pem', 'my.key', 'my.P12',
  ]) {
    assert.equal((await registry.pre(execution('write', write(path)))).kind, 'deny', path);
  }
  for (const name of ['project/id_rsa.pub', 'project/credentials-dev.json', 'project/sample.pem']) {
    assert.equal(workspaceRelativePath(name), undefined);
  }
  assert.equal(await readFile(protectedFile, 'utf8'), 'outside fixture\n');
});

test('已校验的原调用才能使用写入意图，目标变化或取消则拒绝落盘', async (t) => {
  const { root, target, registry, addFile, cleanups } = await fixture(t);
  const existing = await addFile('existing.txt', 'before\n');
  const newFile = execution('write', write('fresh.txt'));
  assert.equal((await registry.pre(newFile)).kind, 'allow');
  assert.deepEqual(await registry.intent(newFile, target('fresh.txt')), { kind: 'createIfAbsent' });
  await assert.rejects(registry.intent(newFile, target('fresh.txt')), /target changed/);

  const existingRequest = execution('write', write('existing.txt'));
  assert.equal((await registry.pre(existingRequest)).kind, 'allow');
  assert.deepEqual(await registry.intent(existingRequest, target('existing.txt')), {
    kind: 'replaceIfVersion',
    version: (await registry.ctx.fs.stat(target('existing.txt'), existingRequest.signal))?.version,
  });
  const modified = execution('write', write('existing.txt'));
  assert.equal((await registry.pre(modified)).kind, 'allow');
  await writeFile(existing, 'user changed during approval\n');
  await assert.rejects(registry.intent(modified, target('existing.txt')), /while approval was pending/);

  const other = execution('write', write('new.txt'));
  assert.equal((await registry.pre(other)).kind, 'allow');
  await assert.rejects(registry.intent(other, target('different.txt')), /target changed/);

  const directory = join(root, 'parent');
  const originalDirectory = join(root, 'parent-original');
  await mkdir(directory);
  cleanups.push(() => rmdir(directory));
  const moved = execution('write', write('parent/new.txt'));
  assert.equal((await registry.pre(moved)).kind, 'allow');
  await rename(directory, originalDirectory);
  cleanups.push(() => rmdir(originalDirectory));
  await mkdir(directory);
  await assert.rejects(registry.intent(moved, target('parent/new.txt')), /while approval was pending/);

  const controller = new AbortController();
  const cancelled = execution('write', write('later.txt'), controller.signal);
  assert.equal((await registry.pre(cancelled)).kind, 'allow');
  controller.abort();
  await assert.rejects(registry.intent(cancelled, target('later.txt')), { name: 'AbortError' });
});

test('最多批准一轮十个不同文件，重写同一目标仍须独立批准', async (t) => {
  const { target, registry } = await fixture(t);
  for (let index = 0; index < 10; index++) {
    const path = `approved-${index}.txt`;
    const call = execution('write', write(path));
    assert.equal((await registry.pre(call)).kind, 'allow');
    await registry.intent(call, target(path));
  }
  const overflow = execution('write', write('rejected-11.txt'));
  assert.match((await registry.pre(overflow)).reason ?? '', /at most 10/);
  const repeat = execution('write', write('approved-0.txt'));
  await assert.rejects(registry.intent(repeat, target('approved-0.txt')), /target changed/);
  assert.equal((await registry.pre(repeat)).kind, 'allow');
  assert.deepEqual(await registry.intent(repeat, target('approved-0.txt')), { kind: 'createIfAbsent' });
});

test('编辑只接受有界的字面替换，并保留可识别的文本格式', async (t) => {
  const { target, registry, addFile } = await fixture(t);
  await addFile('repeat.txt', 'a'.repeat(1024));
  await addFile('crlf.txt', 'initial\r\nline\r\n');
  await addFile('bom.txt', '\uFEFFtext\n');
  const edit = (path: string, oldValue: string, newValue: string, replace_all?: boolean) => execution('edit', {
    ...write(path), old_string: oldValue, new_string: newValue, replace_all,
  });
  assert.match((await registry.pre(edit('repeat.txt', 'a', 'ab'))).reason ?? '', /exactly once/);
  assert.match((await registry.pre(edit('repeat.txt', 'a', '宽'.repeat(342), true))).reason ?? '', /1 MiB/);
  assert.match((await registry.pre(edit('bom.txt', 'text', 'other'))).reason ?? '', /BOM/);
  assert.match((await registry.pre(edit('crlf.txt', 'initial', '\uFEFFreplacement'))).reason ?? '', /BOM/);
  assert.match((await registry.pre(execution('write', write('crlf.txt', 'wrong\nstyle\n')))).reason ?? '', /line endings/);
  assert.match((await registry.pre(execution('write', write('new.txt', 'x'.repeat(MAX_WORKSPACE_FILE_BYTES + 1))))).reason ?? '', /1 MiB/);
  const correct = edit('crlf.txt', 'initial\nline', 'replaced', false);
  assert.equal((await registry.pre(correct)).kind, 'allow');
  assert.ok((await registry.intent(correct, target('crlf.txt'))).version);
});
