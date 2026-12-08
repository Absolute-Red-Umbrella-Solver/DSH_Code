import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { link, mkdir, readFile, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { HarnessDiagnostics } from '../src/extension/harness/harnessDiagnostics.ts';
import { readHarnessLaunch, workspaceSnapshotRoot } from '../src/extension/harness/readHarnessLaunch.ts';
import { TurnSnapshotStore } from '../src/extension/harness/snapshots/turnSnapshots.ts';

const READ_TOOLS = ['ask_user_question', 'glob', 'grep', 'read'];
const WRITE_TOOLS = ['ask_user_question', 'edit', 'glob', 'grep', 'read', 'write'];
const RESULT_TEXT = 'Synthetic workspace write probe complete.';
const BASELINE = 'export const original = true;\n';
const CRLF_BASELINE = 'export const crlf = true;\r\n';
const CRLF_EDITED = 'export const crlf = false;\r\n';
const APPROVED = 'export const original = false;\n';
const NEW_CONTENT = 'export const fixture = true;\n';
const CREATED_CONTENT = 'export const fixture = true;\nexport const revision = 1;\n';
const OUTSIDE = 'Unrelated synthetic file.\n';
const TARGET = 'src/target.ts';
const DENIED = 'src/denied.ts';
const CREATED = 'src/created.ts';
const UPDATED_CRLF = 'src/crlf.ts';
const JUSTIFICATION = 'Change only the synthetic target.';
const ELEVATION = { sandbox_permissions: 'workspace-write', justification: JUSTIFICATION };
const EXPECTED_GIT_CHANGES = ['?? src/created.ts', 'M src/crlf.ts', 'M src/target.ts'];

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, '.git', 'unused-global-config'),
    },
  }).trim();
}

function gitStatus(root) {
  return git(root, ['status', '--porcelain=v1', '--untracked-files=all']).split(/\r?\n/u).map((line) => line.trim())
    .filter(Boolean).sort();
}

function writeTool(id, path, content = NEW_CONTENT) {
  return { id, name: 'write', args: { file_path: path, content, ...ELEVATION } };
}

function readTool(id, path) {
  return { id, name: 'read', args: { filePath: path } };
}

function assertToolRoster(body, expected) {
  assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(), expected);
}

function assertToolResult(body, id, expectedError) {
  const content = body.messages.at(-1)?.content;
  const result = Array.isArray(content) && content.find(({ type, tool_use_id }) => type === 'tool_result' && tool_use_id === id);
  assert.ok(result, `模型请求没有携带 ${id} 的工具结果。`);
  assert.equal(Boolean(result.is_error), expectedError, JSON.stringify(result));
  const text = typeof result.content === 'string' ? result.content
    : result.content?.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  assert.ok(text?.trim(), '工具结果应有可读文本。');
  return text;
}

/** 模拟用户异步响应侧栏快照，并在断言失败时结束审批等待。 */
async function submit(conversation, requestId, handleApproval) {
  const appearances = new Set();
  const checks = [];
  const publish = () => {
    const approval = conversation.snapshot.toolApproval;
    if (!approval || appearances.has(approval.id)) return;
    appearances.add(approval.id);
    const index = appearances.size;
    const check = Promise.resolve().then(() => {
      assert.ok(handleApproval, '意外出现审批卡片。');
      return handleApproval(approval, index, publish);
    }).then(() => undefined, (error) => {
      conversation.cancel(requestId, publish);
      return error;
    });
    checks.push(check);
  };
  await conversation.submit(requestId, 'Run the synthetic workspace write fixture.', publish);
  for (const error of await Promise.all(checks)) {
    if (error) throw error;
  }
  assert.equal(conversation.snapshot.toolApproval, undefined);
  return appearances.size;
}

async function checkReadOnly(conversation, fixture, requestId) {
  const before = fixture.requests.length;
  fixture.respondWith(() => ({ text: RESULT_TEXT }));
  assert.equal(await submit(conversation, requestId), 0);
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(conversation.snapshot.toolScope?.writeEnabled, undefined);
  assert.equal(fixture.requests.length, before + 1);
  assertToolRoster(fixture.requests[before], READ_TOOLS);
}

/** 同一轮分别审批三份写入，并核对每次落盘与汇总。 */
async function checkDecisions(conversation, fixture, root) {
  const reads = [
    readTool('toolu_read_existing_denied', DENIED),
    readTool('toolu_read_existing_target', TARGET),
    readTool('toolu_read_existing_crlf', UPDATED_CRLF),
  ];
  const calls = [
    writeTool('toolu_write_denied', DENIED),
    {
      id: 'toolu_edit_approved',
      name: 'edit',
      args: { file_path: TARGET, old_string: 'true', new_string: 'false', ...ELEVATION },
    },
    writeTool('toolu_write_approved', CREATED, CREATED_CONTENT),
    writeTool('toolu_crlf_approved', UPDATED_CRLF, CRLF_EDITED),
  ];
  const before = fixture.requests.length;
  fixture.respondWith((body) => {
    const index = fixture.requests.length - before - 1;
    if (index === 0) return { tools: reads };
    if (index === 1) {
      for (const { id } of reads) assertToolResult(body, id, false);
    }
    const call = calls[index - 1];
    return call ? { tools: [call] } : { text: RESULT_TEXT };
  });
  const requestId = 'write-decisions';
  let previousApprovalId = 'stale-approval-id';
  const count = await submit(conversation, requestId, async (approval, index, publish) => {
    const { id, name, args } = calls[index - 1];
    assert.equal(approval.requestId, requestId);
    assert.equal(approval.callId, id);
    assert.equal(approval.toolName, name);
    assert.deepEqual(approval.paths, [args.file_path]);
    assert.equal(approval.reason, JUSTIFICATION);
    assert.ok(approval.expiresAt > Date.now());
    // 无效审批 ID 不能提前提交或撤销当前卡片。
    conversation.decideToolApproval(previousApprovalId, 'allow', publish);
    assert.equal(conversation.snapshot.toolApproval?.id, approval.id);
    if (args.file_path === CREATED) await assert.rejects(readFile(join(root, CREATED)), { code: 'ENOENT' });
    else assert.equal(await readFile(join(root, args.file_path), 'utf8'), args.file_path === UPDATED_CRLF ? CRLF_BASELINE : BASELINE);
    previousApprovalId = approval.id;
    conversation.decideToolApproval(approval.id, index === 1 ? 'deny' : 'allow', publish);
  });
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  const scope = conversation.snapshot.toolScope;
  assert.equal(scope?.mode, 'workspace', scope?.reason);
  assert.equal(scope.writeEnabled, true);
  assert.equal(count, calls.length);
  assert.equal(conversation.snapshot.messages.at(-1)?.content, RESULT_TEXT);
  assert.equal(fixture.requests.length, before + calls.length + 2);
  for (const body of fixture.requests.slice(before)) assertToolRoster(body, WRITE_TOOLS);
  const denial = assertToolResult(fixture.requests[before + 2], calls[0].id, true);
  assert.match(denial, /rejected|denied|declined|not approved|拒绝/iu);
  calls.slice(1).forEach(({ id }, index) => assertToolResult(fixture.requests[before + index + 3], id, false));
  assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
  assert.equal(await readFile(join(root, TARGET), 'utf8'), APPROVED);
  const createdText = await readFile(join(root, CREATED), 'utf8');
  assert.equal(createdText, CREATED_CONTENT);
  assert.equal(await readFile(join(root, UPDATED_CRLF), 'utf8'), CRLF_EDITED);
  assert.deepEqual(gitStatus(root), EXPECTED_GIT_CHANGES);

  const turn = conversation.snapshot.messages.at(-2);
  const review = turn?.turnChanges;
  assert.ok(review?.id);
  const numstat = new Map(git(root, [
    'diff', '--no-ext-diff', '--no-textconv', '--numstat', '--', TARGET, UPDATED_CRLF,
  ]).split(/\r?\n/u).map((line) => {
    const [added, removed, path] = line.split('\t');
    return [path, { added: Number(added), removed: Number(removed) }];
  }));
  assert.equal(numstat.size, 2);
  const expected = [
    { path: TARGET, operation: 'update', ...numstat.get(TARGET) },
    { path: CREATED, operation: 'create', added: createdText.split('\n').length - 1, removed: 0 },
    { path: UPDATED_CRLF, operation: 'update', ...numstat.get(UPDATED_CRLF) },
  ];
  assert.deepEqual(review.files, expected);
  assert.equal(review.reverted, false);
  const writes = turn.activities?.filter(({ tool }) => tool === 'edit' || tool === 'write');
  assert.equal(writes?.length, calls.length);
  const rejected = writes.find(({ files }) => files?.[0] === DENIED);
  assert.equal(rejected?.status, 'failed');
  assert.match(rejected.reason, /未获批准|拒绝/u);
  assert.equal(rejected.change, undefined);
  for (const { path, ...change } of expected) {
    const activity = writes?.find(({ files }) => files?.[0] === path);
    assert.equal(activity?.status, 'succeeded');
    assert.deepEqual(activity.files, [path]);
    assert.deepEqual(activity.change, change);
    assert.equal(typeof activity.durationMs, 'number');
  }
  return review;
}

async function checkConflict(conversation, fixture, root) {
  const before = fixture.requests.length;
  const userText = 'export const changedByUser = true;\n';
  const target = join(root, DENIED);
  fixture.respondWith((body) => {
    switch (fixture.requests.length - before) {
      case 1:
        return { tools: [readTool('toolu_read_before_conflict', DENIED)] };
      case 2:
        assert.match(assertToolResult(body, 'toolu_read_before_conflict', false), /original/u);
        writeFileSync(target, userText);
        return { tools: [writeTool('toolu_reject_conflict', DENIED)] };
      default:
        assert.match(assertToolResult(body, 'toolu_reject_conflict', true), /changed.*(?:read|inspect)|(?:read|inspect).*changed/iu);
        return { text: RESULT_TEXT };
    }
  });
  try {
    assert.equal(await submit(conversation, 'verify-read-write-conflict'), 0);
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(fixture.requests.length, before + 3);
    assert.equal(await readFile(target, 'utf8'), userText);
    const activity = conversation.snapshot.messages.at(-2)?.activities?.find(({ tool }) => tool === 'write');
    assert.equal(activity?.status, 'failed');
    assert.deepEqual(activity.files, [DENIED]);
    assert.equal(activity.reason, '目标在读取或审批后已修改，请重新读取。');
  } finally {
    await writeFile(target, BASELINE);
  }
}

/** 只读档的读取与搜索记录应跨轮保留，写档仍需重新读取用户的新版本。 */
async function checkCrossTurnConflict(conversation, fixture, root, enableWrites) {
  const readPath = 'src/previous-read.ts';
  const grepPath = 'src/previous-grep.ts';
  const paths = [readPath, grepPath];
  const oldText = 'export const syntheticObserved = "before";\n';
  const userText = 'export const syntheticObserved = "saved by user";\n';
  const read = readTool('toolu_previous_read', readPath);
  const grep = { id: 'toolu_previous_grep', name: 'grep', args: {
    pattern: 'syntheticObserved', path: 'src', include: 'previous-grep.ts',
  } };
  await Promise.all(paths.map((path) => writeFile(join(root, path), oldText)));
  try {
    const observationStart = fixture.requests.length;
    fixture.respondWith((body) => {
      if (fixture.requests.length === observationStart + 1) return { tools: [read, grep] };
      assert.match(assertToolResult(body, read.id, false), /syntheticObserved = "before"/u);
      assert.match(assertToolResult(body, grep.id, false), /previous-grep\.ts:1:.*syntheticObserved = "before"/u);
      return { text: RESULT_TEXT };
    });
    assert.equal(await submit(conversation, 'observe-before-write-mode'), 0);
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(fixture.requests.length, observationStart + 2);
    for (const body of fixture.requests.slice(observationStart)) assertToolRoster(body, READ_TOOLS);

    await Promise.all(paths.map((path) => writeFile(join(root, path), userText)));
    enableWrites();
    const staleWrites = [
      writeTool('toolu_stale_read_write', readPath),
      writeTool('toolu_stale_grep_write', grepPath),
    ];
    const staleStart = fixture.requests.length;
    fixture.respondWith((body) => {
      if (fixture.requests.length === staleStart + 1) return { tools: staleWrites };
      for (const { id } of staleWrites) {
        assert.match(assertToolResult(body, id, true), /changed since the model last read.*read it again/iu);
      }
      return { text: RESULT_TEXT };
    });
    assert.equal(await submit(conversation, 'reject-stale-after-write-mode'), 0);
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(conversation.snapshot.toolScope?.writeEnabled, true);
    assert.equal(fixture.requests.length, staleStart + 2);
    for (const body of fixture.requests.slice(staleStart)) assertToolRoster(body, WRITE_TOOLS);
    for (const path of paths) assert.equal(await readFile(join(root, path), 'utf8'), userText);

    const reread = { ...read, id: 'toolu_refreshed_read' };
    const write = writeTool('toolu_refreshed_write', readPath);
    const refreshStart = fixture.requests.length;
    fixture.respondWith((body) => {
      switch (fixture.requests.length - refreshStart) {
        case 1:
          return { tools: [reread] };
        case 2:
          assert.match(assertToolResult(body, reread.id, false), /syntheticObserved = "saved by user"/u);
          return { tools: [write] };
        default:
          assertToolResult(body, write.id, false);
          return { text: RESULT_TEXT };
      }
    });
    assert.equal(await submit(conversation, 'approve-refreshed-write', async (approval, _index, publish) => {
      assert.equal(approval.callId, write.id);
      assert.deepEqual(approval.paths, [readPath]);
      assert.equal(await readFile(join(root, readPath), 'utf8'), userText);
      conversation.decideToolApproval(approval.id, 'allow', publish);
    }), 1);
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(fixture.requests.length, refreshStart + 3);
    assert.equal(await readFile(join(root, readPath), 'utf8'), NEW_CONTENT);
    assert.equal(await readFile(join(root, grepPath), 'utf8'), userText);
  } finally {
    await Promise.all(paths.map((path) => unlink(join(root, path))));
  }
}

async function checkReviewRevert(root, storagePath, review) {
  const store = new TurnSnapshotStore(workspaceSnapshotRoot(storagePath), root);
  assert.equal((await store.latest())?.id, review.id);
  assert.equal(await store.readBefore(review.id, TARGET), BASELINE);
  assert.equal(await store.readBefore(review.id, UPDATED_CRLF), CRLF_BASELINE);
  assert.equal(await store.readBefore(review.id, CREATED), '');
  assert.deepEqual(await store.diffTarget(review.id, TARGET), {
    absolutePath: join(root, TARGET), changedSinceWrite: false,
  });
  assert.deepEqual(await store.revert(review.id), {
    restored: [TARGET, CREATED, UPDATED_CRLF], skipped: [],
  });
  assert.equal((await store.read(review.id))?.reverted, true);
  assert.equal((await store.latest())?.id, review.id);
  assert.equal((await store.latest())?.reverted, true);
  assert.deepEqual(await readFile(join(root, TARGET)), Buffer.from(BASELINE));
  assert.deepEqual(await readFile(join(root, UPDATED_CRLF)), Buffer.from(CRLF_BASELINE));
  await assert.rejects(readFile(join(root, CREATED)), { code: 'ENOENT' });
  assert.deepEqual(gitStatus(root), []);
}

/** 边界用例只引用隔离测试文件，要求重定向路径和敏感名称在审批前失效。 */
async function checkBoundaries(conversation, fixture, root, outside) {
  const outsideFile = join(outside, 'fixture.txt');
  const linkedDirectory = join(root, 'fixture-link');
  const hardLink = join(root, 'src', 'fixture-hardlink.txt');
  await symlink(outside, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await link(outsideFile, hardLink);
    try {
      const before = fixture.requests.length;
      const paths = [
        '../write-outside/fixture.txt', outsideFile, '\\\\127.0.0.1\\dsh-code-fixture-unmounted\\fixture.txt',
        'fixture-link/fixture.txt', 'src/fixture-hardlink.txt', '.git/config', '.env',
        'src/private.pem', 'src/private.key', 'src/id_rsa_fixture', 'src/private.p12', 'src/credentials-fixture.json',
      ];
      const calls = paths.map((path, index) => writeTool(`toolu_boundary_${index}`, path));
      calls.push({ id: 'toolu_no_escalation', name: 'write', args: { file_path: DENIED, content: NEW_CONTENT } });
      const initial = gitStatus(root);
      fixture.respondWith(() => fixture.requests.length === before + 1 ? { tools: calls } : { text: RESULT_TEXT });
      assert.equal(await submit(conversation, 'write-boundaries'), 0);
      assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
      assert.equal(fixture.requests.length, before + 2);
      for (const { id } of calls) assertToolResult(fixture.requests[before + 1], id, true);
      assert.equal(await readFile(outsideFile, 'utf8'), OUTSIDE);
      assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
      assert.deepEqual(gitStatus(root), initial);
    } finally {
      await unlink(hardLink);
    }
  } finally {
    if (process.platform === 'win32') await rmdir(linkedDirectory);
    else await unlink(linkedDirectory);
  }
}

async function checkStop(conversation, fixture, root) {
  const requestId = 'stop-write-approval';
  const before = fixture.requests.length;
  const reads = [
    readTool('toolu_read_target_before_stop', TARGET),
    readTool('toolu_read_denied_before_stop', DENIED),
  ];
  fixture.respondWith((body) => {
    switch (fixture.requests.length - before) {
      case 1:
        return { tools: reads };
      case 2:
        for (const { id } of reads) assert.match(assertToolResult(body, id, false), /original = true/u);
        return { tools: [writeTool('toolu_commit_before_stop', TARGET, APPROVED)] };
      case 3:
        assertToolResult(body, 'toolu_commit_before_stop', false);
        return { tools: [writeTool('toolu_cancel_write', DENIED)] };
      default:
        return { text: RESULT_TEXT };
    }
  });
  assert.equal(await submit(conversation, requestId, async (approval, index, publish) => {
    assert.equal(approval.requestId, requestId);
    if (index === 1) {
      assert.equal(approval.callId, 'toolu_commit_before_stop');
      assert.deepEqual(approval.paths, [TARGET]);
      assert.equal(await readFile(join(root, TARGET), 'utf8'), BASELINE);
      conversation.decideToolApproval(approval.id, 'allow', publish);
      return;
    }
    assert.equal(approval.callId, 'toolu_cancel_write');
    assert.deepEqual(approval.paths, [DENIED]);
    assert.equal(await readFile(join(root, TARGET), 'utf8'), APPROVED);
    assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
    conversation.cancel(requestId, publish);
  }), 2);
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(conversation.snapshot.stopped, true);
  assert.equal(await readFile(join(root, TARGET), 'utf8'), APPROVED);
  assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
  const turn = conversation.snapshot.messages.at(-1);
  assert.equal(turn?.role, 'user');
  assert.deepEqual(turn.turnChanges?.files, [{ path: TARGET, operation: 'update', added: 1, removed: 1 }]);
  const writes = turn.activities?.filter(({ tool }) => tool === 'write');
  assert.equal(writes?.find(({ files }) => files?.[0] === TARGET)?.status, 'succeeded');
  assert.equal(writes?.find(({ files }) => files?.[0] === DENIED)?.status, 'cancelled');
  return turn.turnChanges;
}

/** 停止保留已完成写入和撤销来源，但不为下一轮保留读取依据。 */
async function checkWriteAfterStop(conversation, fixture, root) {
  const before = fixture.requests.length;
  const call = writeTool('toolu_reject_unread_after_stop', TARGET);
  fixture.respondWith((body) => {
    if (fixture.requests.length === before + 1) return { tools: [call] };
    assert.match(assertToolResult(body, call.id, true), /read the existing workspace file before editing/iu);
    return { text: RESULT_TEXT };
  });
  assert.equal(await submit(conversation, 'reject-unread-write-after-stop'), 0);
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(fixture.requests.length, before + 2);
  assert.equal(await readFile(join(root, TARGET), 'utf8'), APPROVED);
}

/** 用真实 SDK 与 CLI 验证关闭、启用和撤销写权限三种状态。 */
export async function checkWorkspaceWrites({ extensionPath, storagePath, cliEntry, fixture, key }) {
  const root = join(storagePath, 'write-project');
  const outside = join(storagePath, 'write-outside');
  await Promise.all([mkdir(join(root, 'src'), { recursive: true }), mkdir(outside)]);
  await Promise.all([
    writeFile(join(root, TARGET), BASELINE),
    writeFile(join(root, DENIED), BASELINE),
    writeFile(join(root, UPDATED_CRLF), CRLF_BASELINE),
    writeFile(join(outside, 'fixture.txt'), OUTSIDE),
  ]);
  git(root, ['init', '--quiet', '--template=']);
  git(root, ['-c', 'core.autocrlf=false', 'add', '--all']);
  git(root, ['-c', 'user.name=DSH Code fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture']);

  const folders = [{ path: root, name: 'synthetic-write-root' }, { path: outside, name: 'unused-second-root' }];
  const options = { extensionPath, storagePath, cliEntry, nodeExecutable: process.execPath, env: {} };
  const diagnostics = new HarnessDiagnostics();
  let writeEnabled;
  const runner = new HarnessConversationRunner(
    () => readHarnessLaunch({ ...options, workspace: { trusted: true, folders, writeEnabled } }),
    async () => ({ DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: fixture.baseURL }),
    diagnostics,
  );
  try {
    const untrusted = await readHarnessLaunch({ ...options, workspace: { trusted: false, folders, writeEnabled: true } });
    assert.equal(untrusted.toolScope?.mode, 'isolated');
    const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
    await checkReadOnly(conversation, fixture, 'default-read-only');
    await checkCrossTurnConflict(conversation, fixture, root, () => { writeEnabled = true; });
    const review = await checkDecisions(conversation, fixture, root);
    await checkConflict(conversation, fixture, root);
    await checkBoundaries(conversation, fixture, root, outside);
    writeEnabled = false;
    await checkReadOnly(conversation, fixture, 'switched-back-read-only');
    assert.deepEqual(gitStatus(root), EXPECTED_GIT_CHANGES);
    await checkReviewRevert(root, storagePath, review);
    writeEnabled = true;
    const stoppedReview = await checkStop(conversation, fixture, root);
    await checkWriteAfterStop(conversation, fixture, root);
    const store = new TurnSnapshotStore(workspaceSnapshotRoot(storagePath), root);
    assert.deepEqual(await store.revert(stoppedReview.id), { restored: [TARGET], skipped: [] });
    assert.deepEqual(gitStatus(root), []);
    console.log('写沙箱与变更审阅回环验证通过，涵盖逐次审批、同轮与跨轮读取冲突、行数统计、字节级撤销、首根与链接边界。');
  } catch (error) {
    if (diagnostics.stderr.length) console.error(diagnostics.stderr.join('\n'));
    throw error;
  } finally {
    fixture.respondWith(undefined);
    await runner.dispose();
  }
}
