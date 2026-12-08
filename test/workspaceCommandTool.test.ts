import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createWorkspaceCommandTool } from '../src/extension/harness/workspace/workspaceCommandTool.ts';
import { WorkspaceFiles } from '../src/extension/harness/workspace/workspaceFiles.ts';
import { readWorkspaceCommandApproval } from '../src/shared/protocol/workspaceCommand.ts';

type Context = Parameters<typeof createWorkspaceCommandTool>[0];
type ApprovalRequest = Parameters<Context['approval']['request']>[0];
type Spec = Parameters<Context['subprocess']['spawn']>[0];
type Child = ReturnType<Context['subprocess']['spawn']>;

const agent = { session: {} };
const callId = 'fixture-command-1';
const args = { command: 'echo marker', justification: 'Collect a synthetic marker' };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tool-command-')));
  const nested = join(root, 'nested');
  await mkdir(nested);
  t.after(async () => {
    await rmdir(nested);
    await rmdir(root);
  });
  return { root, nested, files: await WorkspaceFiles.open(root) };
}

function environment(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function deferred<T>() {
  let resolve = (_value: T): void => { assert.fail('Deferred promise was not initialized'); };
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function output(value: string, capacity: number) {
  const bytes = Buffer.from(value);
  return {
    readFrom(offset: number) {
      assert.equal(offset, 0);
      return { text: bytes.subarray(-capacity).toString('utf8'), lossy: bytes.length > capacity };
    },
  };
}

test('命令审批绑定调用身份、准确命令及起始目录，只传递过滤后的执行环境', async (t) => {
  const { root, nested, files } = await fixture(t);
  const localBin = join(root, 'test-bin');
  environment(t, 'DEEPSEEK_API_KEY', 'synthetic-model-credential');
  environment(t, 'DSH_COMMAND_TEST_SECRET', 'synthetic-parent-credential');
  const networkPath = process.platform === 'win32' ? '\\\\server\\share' : '//server/share';
  environment(t, 'DSH_CODE_COMMAND_PATH', ['.', 'relative/bin', networkPath, `"${localBin}"`, ''].join(delimiter));
  const received = deferred<ApprovalRequest>();
  const approval = deferred<'allowed-once'>();
  const spawned: Spec[] = [];
  const cleanup: string[] = [];
  const tool = createWorkspaceCommandTool({
    approval: { request(request) { received.resolve(request); return approval.promise; } },
    subprocess: { spawn(spec) {
      spawned.push(spec);
      return {
        done: Promise.resolve({ exitCode: 7 }),
        collected: {
          stdout: output('head-marker\n' + 'x'.repeat(9_000) + '\ntail-marker', spec.stdio.stdout.maxBytes),
          stderr: output('build started\r\nCI=true\r\nsynthetic-model-credential\r\nfixture compilation failed', spec.stdio.stderr.maxBytes),
        },
        terminate() { cleanup.push('terminate'); },
        async waitForExit() { cleanup.push('wait'); return true; },
      };
    } },
  }, files);
  const signal = new AbortController().signal;
  const text = process.platform === 'win32' ? '  $env:FIXTURE = "value"; Write-Output $env:FIXTURE  ' : '  FIXTURE="value"; printf "%s" "$FIXTURE"  ';
  const done = tool.execute({ ...args, command: text, workdir: '.\\nested' }, { agent, callId, signal });
  const request = await received.promise;
  assert.equal(request.agent, agent);
  assert.equal(request.callId, callId);
  assert.equal(request.signal, signal);
  assert.equal(request.toolName, 'run_command');
  assert.deepEqual(readWorkspaceCommandApproval(request.reason), {
    command: { text, directory: 'nested' }, justification: args.justification,
  });
  assert.equal(spawned.length, 0);
  approval.resolve('allowed-once');

  const result = await done;
  assert.equal(spawned.length, 1);
  const [spec] = spawned;
  assert.equal(spec.cwd, nested);
  assert.deepEqual(spec.stdio, { stdin: 'ignore', stdout: { maxBytes: 8_192 }, stderr: { maxBytes: 8_192 } });
  assert.equal(spec.env.PATH, localBin);
  for (const name of ['DEEPSEEK_API_KEY', 'DSH_COMMAND_TEST_SECRET', 'DSH_CODE_COMMAND_PATH', 'HTTP_PROXY']) {
    assert.ok(Object.hasOwn(spec.env, name));
    assert.equal(spec.env[name], undefined);
  }
  const script = spec.argv.at(-1);
  assert.ok(script);
  if (process.platform === 'win32') {
    assert.deepEqual(spec.argv.slice(1, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    assert.equal(Buffer.from(script, 'base64').toString('utf16le').split('\n').at(-1), text);
  } else {
    assert.deepEqual(spec.argv.slice(0, -1), ['/bin/bash', '--noprofile', '--norc', '-c']);
    assert.equal(script, text);
  }
  assert.deepEqual(cleanup, ['terminate', 'wait']);
  assert.match(result.text, /^Exit code: 7\n\nstdout \(truncated\):\n/);
  assert.match(result.text, /tail-marker\n\nstderr:\nbuild started\r\n\[已脱敏\]\r\n\[已脱敏\]\r\nfixture compilation failed$/u);
  assert.doesNotMatch(result.text, /head-marker|CI=true|synthetic-model-credential/u);
  assert.deepEqual(tool.output.presentationMeta(args, result), { exitCode: 7 });
  assert.deepEqual(tool.output.render(args, result), [{ type: 'text', text: result.text }]);
});

test('拒绝无效请求与未获批准的命令，批准后再次复核目录身份', async (t) => {
  const { root, nested, files } = await fixture(t);
  const requests: string[] = [];
  let outcome: Awaited<ReturnType<Context['approval']['request']>> = 'rejected';
  const tool = createWorkspaceCommandTool({
    approval: { async request(request) {
      requests.push(request.reason);
      if (outcome === 'allowed-once') {
        const replaced = join(root, 'original');
        await rename(nested, replaced);
        await mkdir(nested);
      }
      return outcome;
    } },
    subprocess: { spawn() { assert.fail('Unapproved commands must not spawn'); } },
  }, files);
  const invocation = { agent, callId, signal: new AbortController().signal };
  await assert.rejects(tool.execute({ ...args, command: 'echo first\necho second' }, invocation), /single-line command/);
  await assert.rejects(tool.execute({ ...args, command: 'echo sk-synthetic_only' }, invocation), /single-line command/);
  await assert.rejects(tool.execute(args, { ...invocation, callId: undefined }), /single-line command/);
  await assert.rejects(tool.execute({ ...args, workdir: '../' }, invocation), /workspace-relative/);
  await assert.rejects(tool.execute({ ...args, workdir: 'missing' }, invocation), /existing, allowed/);
  assert.equal(requests.length, 0);
  await assert.rejects(tool.execute(args, invocation), /was not approved/);
  outcome = 'cancelled';
  await assert.rejects(tool.execute(args, invocation), /approval was cancelled/);
  outcome = 'allowed-once';
  try {
    await assert.rejects(tool.execute({ ...args, workdir: 'nested' }, invocation), /directory changed/);
  } finally {
    // 先回收换出的目录，保证 fixture 的根目录清理不依赖 after 的注册顺序。
    const replaced = join(root, 'original');
    await rmdir(replaced).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
  assert.equal(requests.length, 3);
});

test('取消或达到前台执行上限后，等待 SDK 回收命令进程', async (t) => {
  const { root, files } = await fixture(t);
  environment(t, 'DSH_CODE_COMMAND_PATH', '.');
  for (const mode of ['cancel', 'timeout'] as const) {
    if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = deferred<Spec>();
    const caller = new AbortController();
    const cleanup: string[] = [];
    const tool = createWorkspaceCommandTool({
      approval: { async request() { return 'allowed-once'; } },
      subprocess: { spawn(spec) {
        started.resolve(spec);
        return {
          done: new Promise<Awaited<Child['done']>>(() => {}),
          collected: {},
          terminate() { cleanup.push('terminate'); },
          async waitForExit() { cleanup.push('wait'); return true; },
        };
      } },
    }, files);
    const done = tool.execute(args, { agent, callId, signal: caller.signal });
    const spec = await started.promise;
    assert.equal(spec.cwd, root);
    const paths = (spec.env.PATH ?? '').split(delimiter);
    assert.ok(paths.includes(dirname(process.execPath)));
    assert.ok(paths.length >= 2);
    assert.equal(spec.signal.aborted, false);

    if (mode === 'cancel') {
      const reason = new Error('synthetic cancellation');
      caller.abort(reason);
      await assert.rejects(done, (error) => error === reason);
    } else {
      t.mock.timers.tick(30_000);
      await assert.rejects(done, /timed out/);
    }
    assert.equal(spec.signal.aborted, true);
    assert.deepEqual(cleanup, ['terminate', 'wait']);
  }
});
