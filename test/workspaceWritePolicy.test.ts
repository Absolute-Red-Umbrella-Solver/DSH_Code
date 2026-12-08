import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles, workspaceRelativePath } from '../src/extension/harness/workspace/workspaceFiles.ts';
import { WorkspaceReadVersions } from '../src/extension/harness/workspace/workspaceReadVersions.ts';
import { grep as grepWorkspace, read as readWorkspace } from '../src/extension/harness/workspace/workspaceToolOperations.ts';
import { installWorkspaceWritePolicy, type WorkspaceWriteContext } from '../src/extension/harness/workspace/workspaceWritePolicy.ts';

type Execution = {
  readonly name: string;
  readonly callId: string;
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
  return { name, callId: `call-${name}`, arguments: args, signal, token: Symbol(name), agent: { session: {} } };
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
    observed(value: Execution, actual: Target, version: string): void {
      const listener = listeners.get('fs/observed') as (target: Target, observation: unknown, actor: Execution) => void;
      listener(actual, { kind: 'present', version }, value);
    },
    post(value: Execution, isError = false): Promise<Decision> {
      const listener = listeners.get('tools/post-execute') as (
        exec: Execution, result: { isError: boolean }, next: () => Promise<Decision>,
      ) => Promise<Decision>;
      return listener(value, { isError }, async () => ({ kind: 'accept' }));
    },
    done(value: Execution): void {
      const listener = listeners.get('tools/result') as (exec: Execution) => void;
      listener(value);
    },
    guard(value: Execution): string | undefined { return guard(value); },
    setStandingMode(mode: string): void { standingMode = mode; },
  };
}

async function fixture(t: TestContext, recording?: Parameters<typeof installWorkspaceWritePolicy>[3]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-write-policy-')));
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await rmdir(root);
  });
  const target = (path: string): Target => ({ targetKey: join(root, path), displayPath: join(root, path) });
  const files = await WorkspaceFiles.open(root);
  const registry = mockRegistry('read-only');
  const versions = new WorkspaceReadVersions();
  installWorkspaceWritePolicy(registry.ctx, files, versions, recording);
  return {
    root, target, registry, files, cleanups, versions,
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

test('写入审批前拒绝已读取或命中文件的版本变化，重新读取后可继续', async (t) => {
  const { files, registry, versions, addFile } = await fixture(t);
  const direct = await addFile('read.txt', 'read before\n');
  const searched = await addFile('grep.txt', 'grep before\n');
  const unobserved = await addFile('other.txt', 'nothing\n');
  const signal = new AbortController().signal;
  await readWorkspace(files, { filePath: 'read.txt' }, signal, versions);
  await grepWorkspace(files, { pattern: 'grep before' }, signal, versions);
  await writeFile(direct, 'read update\n');
  await writeFile(searched, 'grep update\n');
  await writeFile(unobserved, 'changed\n');
  for (const path of ['read.txt', 'grep.txt']) {
    assert.match((await registry.pre(execution('write', write(path)))).reason ?? '', /changed since the model last read/);
    await readWorkspace(files, { filePath: path }, signal, versions);
    assert.equal((await registry.pre(execution('write', write(path)))).kind, 'allow');
  }
  assert.equal((await registry.pre(execution('write', write('other.txt')))).kind, 'allow');
});

test('文件观察容量在审批前校验，已登记文件可继续写入', async (t) => {
  const { files, registry, versions, addFile } = await fixture(t);
  await addFile('seen.txt', 'original\n');
  const seen = await files.readVersioned('seen.txt', new AbortController().signal);
  versions.remember('seen.txt', seen);
  for (let index = 1; index <= 1_023; index++) versions.remember(`fixture-${index}.txt`, seen);
  assert.equal((await registry.pre(execution('write', write('seen.txt')))).kind, 'allow');
  assert.match((await registry.pre(execution('write', write('fresh.txt')))).reason ?? '', /file observation limit/);
});

test('快照失败时拒绝原生写意图并保留磁盘原文', async (t) => {
  const { registry, target, addFile } = await fixture(t, {
    journal: {
      async prepare(path, before, after) {
        assert.deepEqual([path, before, after], ['kept.txt', 'original\n', 'approved\n']);
        throw new Error('snapshot fixture unavailable');
      },
      async record() { assert.fail('No recording without a pre-write snapshot'); },
    },
    async activity() { assert.fail('No completed activity without a pre-write snapshot'); },
  });
  const file = await addFile('kept.txt', 'original\n');
  const request = execution('write', write('kept.txt'));
  assert.equal((await registry.pre(request)).kind, 'allow');
  await assert.rejects(registry.intent(request, target('kept.txt')), /Cannot save the pre-write snapshot/);
  assert.equal(await readFile(file, 'utf8'), 'original\n');
});

test('原生写入已落盘时记录准确增删行，即使 SDK 随后报告取消', async (t) => {
  const recorded: unknown[] = [];
  const { files, registry, target, versions, addFile } = await fixture(t, {
    journal: {
      async prepare(path, before, after) { recorded.push(['prepared', path, before, after]); },
      async record(path, after, actual) {
        assert.ok(actual.stats);
        recorded.push(['written', path, after, actual.absolute]);
      },
    },
    async activity(callId, path, change) { recorded.push(['activity', callId, path, change]); },
  });
  const before = 'keep\r\nbefore\r\n';
  const after = 'keep\r\nafter\r\nnew\r\n';
  const file = await addFile('changed.txt', before);
  const controller = new AbortController();
  const request = execution('write', write('changed.txt', after), controller.signal);
  await readWorkspace(files, { filePath: 'changed.txt' }, request.signal, versions);
  assert.equal((await registry.pre(request)).kind, 'allow');
  assert.deepEqual(recorded, []);
  await registry.intent(request, target('changed.txt'));
  assert.deepEqual(recorded, [['prepared', 'changed.txt', before, after]]);
  await writeFile(file, after);
  registry.observed(request, target('changed.txt'), (await registry.ctx.fs.stat(target('changed.txt'), request.signal))!.version);
  controller.abort();
  assert.equal((await registry.post(request, true)).kind, 'accept');
  registry.done(request);
  assert.deepEqual(recorded, [
    ['prepared', 'changed.txt', before, after],
    ['written', 'changed.txt', after, file],
    ['activity', 'call-write', 'changed.txt', { operation: 'update', added: 2, removed: 1 }],
  ]);
  assert.equal((await registry.pre(execution('write', write('changed.txt', 'next\r\n')))).kind, 'allow');
  await writeFile(file, 'user saved\r\n');
  assert.match((await registry.pre(execution('write', write('changed.txt', 'next\r\n')))).reason ?? '',
    /changed after the model wrote/);
  await readWorkspace(files, { filePath: 'changed.txt' }, new AbortController().signal, versions);
  assert.match((await registry.pre(execution('write', write('changed.txt', 'next\r\n')))).reason ?? '',
    /Start another turn to edit this file/);
});

test('澄清等待期间暂停写入，开始写入后不再发起澄清', async (t) => {
  const { registry, target } = await fixture(t);
  const question = execution('ask_user_question', {});
  assert.equal((await registry.pre(question)).kind, 'allow');
  const request = execution('write', write('after-question.txt'));
  assert.match((await registry.pre(request)).reason ?? '', /Wait for the user to answer/);
  registry.done(question);
  assert.equal((await registry.pre(request)).kind, 'allow');
  await registry.intent(request, target('after-question.txt'));
  assert.match((await registry.pre(execution('ask_user_question', {}))).reason ?? '', /before starting any workspace write/);
});
