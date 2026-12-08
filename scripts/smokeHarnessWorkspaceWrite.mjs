import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, readFile, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { HarnessDiagnostics } from '../src/extension/harness/harnessDiagnostics.ts';
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';

const READ_TOOLS = ['glob', 'grep', 'read'];
const WRITE_TOOLS = ['edit', 'glob', 'grep', 'read', 'write'];
const RESULT_TEXT = 'Synthetic workspace write probe complete.';
const BASELINE = 'export const original = true;\n';
const APPROVED = 'export const original = false;\n';
const NEW_CONTENT = 'export const fixture = true;\n';
const OUTSIDE = 'Unrelated synthetic file.\n';
const TARGET = 'src/target.ts';
const DENIED = 'src/denied.ts';
const CREATED = 'src/created.ts';
const JUSTIFICATION = 'Change only the synthetic target.';
const ELEVATION = { sandbox_permissions: 'workspace-write', justification: JUSTIFICATION };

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

/** 同一轮逐次拒绝和批准三个调用，验证授权不会复用。 */
async function checkDecisions(conversation, fixture, root) {
  const calls = [
    writeTool('toolu_write_denied', DENIED),
    {
      id: 'toolu_edit_approved',
      name: 'edit',
      args: { file_path: TARGET, old_string: 'true', new_string: 'false', ...ELEVATION },
    },
    writeTool('toolu_write_approved', CREATED),
  ];
  const before = fixture.requests.length;
  fixture.respondWith(() => {
    const call = calls[fixture.requests.length - before - 1];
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
    if (index <= 2) assert.equal(await readFile(join(root, args.file_path), 'utf8'), BASELINE);
    else await assert.rejects(readFile(join(root, CREATED)), { code: 'ENOENT' });
    previousApprovalId = approval.id;
    conversation.decideToolApproval(approval.id, index === 1 ? 'deny' : 'allow', publish);
  });
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  const scope = conversation.snapshot.toolScope;
  assert.equal(scope?.mode, 'workspace', scope?.reason);
  assert.equal(scope.writeEnabled, true);
  assert.equal(count, 3);
  assert.equal(conversation.snapshot.messages.at(-1)?.content, RESULT_TEXT);
  assert.equal(fixture.requests.length, before + calls.length + 1);
  for (const body of fixture.requests.slice(before)) assertToolRoster(body, WRITE_TOOLS);
  const denial = assertToolResult(fixture.requests[before + 1], calls[0].id, true);
  assert.match(denial, /rejected|denied|declined|not approved|拒绝/iu);
  assertToolResult(fixture.requests[before + 2], calls[1].id, false);
  assertToolResult(fixture.requests[before + 3], calls[2].id, false);
  assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
  assert.equal(await readFile(join(root, TARGET), 'utf8'), APPROVED);
  assert.equal(await readFile(join(root, CREATED), 'utf8'), NEW_CONTENT);
  assert.deepEqual(gitStatus(root), ['?? src/created.ts', 'M src/target.ts']);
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
  fixture.respondWith(() => fixture.requests.length === before + 1
    ? { tools: [writeTool('toolu_cancel_write', DENIED)] } : { text: RESULT_TEXT });
  assert.equal(await submit(conversation, requestId, (approval, _index, publish) => {
    assert.equal(approval.callId, 'toolu_cancel_write');
    conversation.cancel(requestId, publish);
  }), 1);
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(conversation.snapshot.stopped, true);
  assert.equal(await readFile(join(root, DENIED), 'utf8'), BASELINE);
}

/** 用真实 SDK 与 CLI 验证关闭、启用和撤销写权限三种状态。 */
export async function checkWorkspaceWrites({ extensionPath, storagePath, cliEntry, fixture, key }) {
  const root = join(storagePath, 'write-project');
  const outside = join(storagePath, 'write-outside');
  await Promise.all([mkdir(join(root, 'src'), { recursive: true }), mkdir(outside)]);
  await Promise.all([
    writeFile(join(root, TARGET), BASELINE),
    writeFile(join(root, DENIED), BASELINE),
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
    writeEnabled = true;
    await checkDecisions(conversation, fixture, root);
    await checkBoundaries(conversation, fixture, root, outside);
    await checkStop(conversation, fixture, root);
    writeEnabled = false;
    await checkReadOnly(conversation, fixture, 'switched-back-read-only');
    assert.deepEqual(gitStatus(root), ['?? src/created.ts', 'M src/target.ts']);
    console.log('写沙箱回环验证通过，涵盖实际工具清单、逐次审批、拒绝和取消无写入、首根与链接边界。');
  } catch (error) {
    if (diagnostics.stderr.length) console.error(diagnostics.stderr.join('\n'));
    throw error;
  } finally {
    fixture.respondWith(undefined);
    await runner.dispose();
  }
}
