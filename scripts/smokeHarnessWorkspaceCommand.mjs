import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { HarnessDiagnostics } from '../src/extension/harness/harnessDiagnostics.ts';
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';

const READ_ONLY = ['ask_user_question', 'glob', 'grep', 'read'];
const REPLY = 'Synthetic command probe complete.';
const JUSTIFICATION = 'Run the requested synthetic check.';
const MARKER = 'dsh-command-subdirectory-fixture';

function beginCall(fixture, id, command, workdir = 'src') {
  const start = fixture.requests.length;
  fixture.respondWith(() => fixture.requests.length === start + 1
    ? { tools: [{ id, name: 'run_command', args: { command, workdir, justification: JUSTIFICATION } }] }
    : { text: REPLY });
  return start;
}

async function submit(conversation, requestId, respond) {
  const seen = new Set();
  const checks = [];
  const publish = () => {
    const approval = conversation.snapshot.toolApproval;
    if (!approval || seen.has(approval.id)) return;
    seen.add(approval.id);
    checks.push(Promise.resolve().then(() => {
      assert.ok(respond, '意外出现了命令审批。');
      return respond(approval, publish);
    }).then(() => undefined, (error) => {
      conversation.cancel(requestId, publish);
      return error;
    }));
  };
  await conversation.submit(requestId, 'Run the synthetic command probe.', publish);
  for (const error of await Promise.all(checks)) if (error) throw error;
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(conversation.snapshot.toolApproval, undefined);
  return seen.size;
}

function approve(conversation, command, action = 'allow') {
  return (approval, publish) => {
    assert.equal(approval.toolName, 'run_command');
    assert.deepEqual(approval.command, { text: command, directory: 'src' });
    assert.equal(approval.reason, JUSTIFICATION);
    conversation.decideToolApproval(approval.id, action, publish);
  };
}

function assertTools(body, { command = false, write = false } = {}) {
  assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(),
    [...READ_ONLY, ...(command ? ['run_command'] : []), ...(write ? ['write', 'edit'] : [])].sort());
}

function checkResult(body, callId, error = false) {
  const result = body?.messages.at(-1)?.content?.find?.(
    (block) => block.type === 'tool_result' && block.tool_use_id === callId,
  );
  assert.ok(result, `模型未收到 ${callId} 的结果。`);
  assert.equal(Boolean(result.is_error), error, JSON.stringify(result));
  return typeof result.content === 'string'
    ? result.content : result.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
}

function assertActivity(conversation, status, exitCode) {
  const activities = conversation.snapshot.messages.findLast(({ role }) => role === 'user')?.activities;
  assert.equal(activities?.length, 1);
  assert.equal(activities[0].tool, 'run_command');
  assert.equal(activities[0].summary, '执行命令');
  assert.equal(activities[0].status, status, JSON.stringify(activities[0]));
  assert.equal(activities[0].exitCode, exitCode);
}

async function checkStoppedProcess(conversation, fixture, src) {
  const command = `node -e "const fs = require('node:fs'); fs.writeFileSync('started.flag', 'ready'); setTimeout(() => fs.writeFileSync('late.flag','unexpected'), 3500)"`;
  beginCall(fixture, 'toolu_command_stop', command);
  assert.equal(await submit(conversation, 'command-stop', async (approval, publish) => {
    approve(conversation, command)(approval, publish);
    const deadline = Date.now() + 12_000;
    while (!await access(join(src, 'started.flag')).then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, '批准后的合成子进程未启动。');
      await setTimeout(30);
    }
    conversation.cancel('command-stop', publish);
  }), 1);
  assert.equal(conversation.snapshot.stopped, true);
  assertActivity(conversation, 'cancelled');
  await setTimeout(3_600);
  await assert.rejects(access(join(src, 'late.flag')), { code: 'ENOENT' });
}

export async function checkWorkspaceCommands({ extensionPath, storagePath, cliEntry, fixture, key }) {
  const root = join(storagePath, 'command-project');
  const src = join(root, 'src');
  await mkdir(src, { recursive: true });
  await writeFile(join(src, 'cwd-fixture.txt'), MARKER);
  const options = { extensionPath, storagePath, cliEntry, nodeExecutable: process.execPath, env: {} };
  const folders = [{ path: root, name: 'synthetic-command-root' }];
  const diagnostics = new HarnessDiagnostics();
  let commandEnabled = false;
  let writeEnabled = false;
  const runner = new HarnessConversationRunner(
    () => readHarnessLaunch({ ...options, workspace: { trusted: true, folders, commandEnabled, writeEnabled } }),
    async () => ({ DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: fixture.baseURL }),
    diagnostics,
  );
  try {
    const isolated = await readHarnessLaunch({ ...options, workspace: { trusted: false, folders, commandEnabled: true } });
    assert.equal(isolated.toolScope?.mode, 'isolated');
    assert.equal(isolated.workspaceCommand, undefined);
    const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
    fixture.respondWith(() => ({ text: REPLY }));
    assert.equal(await submit(conversation, 'command-default'), 0);
    assertTools(fixture.requests.at(-1));

    commandEnabled = true;
    const command = `node -p "require('node:fs').readFileSync('cwd-fixture.txt','utf8') + ':' + Boolean(process.env.DEEPSEEK_API_KEY)"`;
    const first = beginCall(fixture, 'toolu_command_cwd', command);
    const appearances = await submit(conversation, 'command-cwd', approve(conversation, command));
    assert.equal(conversation.snapshot.toolScope?.commandEnabled, true, diagnostics.stderr.join('\n'));
    assertTools(fixture.requests[first], { command: true });
    assert.equal(appearances, 1, JSON.stringify(conversation.snapshot.messages.findLast(({ role }) => role === 'user')?.activities));
    assert.match(checkResult(fixture.requests.at(-1), 'toolu_command_cwd'), new RegExp(`${MARKER}:false`, 'u'));
    assertActivity(conversation, 'succeeded', 0);
    assert.ok(!JSON.stringify(conversation.toPersisted()).includes(MARKER));
    assert.ok(!JSON.stringify(conversation.toPersisted()).includes(command));

    const denied = 'echo synthetic > denied.txt';
    beginCall(fixture, 'toolu_command_deny', denied);
    assert.equal(await submit(conversation, 'command-deny', approve(conversation, denied, 'deny')), 1);
    assert.match(checkResult(fixture.requests.at(-1), 'toolu_command_deny', true), /not approved/u);
    await assert.rejects(access(join(src, 'denied.txt')), { code: 'ENOENT' });
    assertActivity(conversation, 'failed');

    beginCall(fixture, 'toolu_command_outside', 'echo synthetic', '../outside');
    assert.equal(await submit(conversation, 'command-outside'), 0);
    assertActivity(conversation, 'failed');

    writeEnabled = true;
    const both = beginCall(fixture, 'toolu_command_nonzero', 'exit 7');
    assert.equal(await submit(conversation, 'command-nonzero', approve(conversation, 'exit 7')), 1);
    assertTools(fixture.requests[both], { command: true, write: true });
    assert.match(checkResult(fixture.requests.at(-1), 'toolu_command_nonzero'), /Exit code: 7/u);
    assertActivity(conversation, 'failed', 7);
    await checkStoppedProcess(conversation, fixture, src);

    assert.deepEqual(diagnostics.approvalAudit.map(({ toolName, outcome }) => [toolName, outcome]), [
      ['run_command', 'allowed-once'], ['run_command', 'rejected'],
      ['run_command', 'allowed-once'], ['run_command', 'allowed-once'],
    ]);
    console.log('前台命令回环通过，覆盖默认关闭、独立权限、审批、子目录、不继承模型凭据、退出码和停止后进程回收。');
  } finally {
    fixture.respondWith(undefined);
    await runner.dispose();
  }
}
