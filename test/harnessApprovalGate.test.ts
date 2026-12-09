import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessApprovalGate } from '../src/extension/harness/harnessApprovalGate.ts';
import type { HarnessWorkerMessage } from '../src/extension/harness/workerProtocol.ts';
import { readToolApprovalRequest, TOOL_APPROVAL_TIMEOUT_MS } from '../src/shared/protocol/toolApproval.ts';
import { encodeWorkspaceCommandApproval } from '../src/shared/protocol/workspaceCommand.ts';

const SESSION = 'session-fixture';
const CALL = {
  sessionId: SESSION, toolName: 'write', callId: 'toolu_known',
  reason: 'escalate sandbox to workspace-write: Update the fixture.',
};
type ApprovalEvent = Extract<HarnessWorkerMessage, { readonly type: 'approval' | 'approvalResolved' }>;

function fixture(scope?: ConstructorParameters<typeof HarnessApprovalGate>[3]) {
  const controller = new AbortController();
  const events: ApprovalEvent[] = [];
  const gate = new HarnessApprovalGate((event) => events.push(event), controller.signal, {
    DEEPSEEK_API_KEY: 'fixture-private-key',
  }, scope);
  gate.bind(SESSION);
  return { gate, controller, events };
}

function sentApproval(events: ApprovalEvent[]) {
  const event = events.at(-1);
  assert.equal(event?.type, 'approval');
  return event.request;
}

test('匹配调用只投影路径、理由和标识，按本次审批 ID 结算一次', async () => {
  const { gate, events } = fixture();
  const target = `${'nested-directory/'.repeat(40)}main.ts`;
  gate.observe({
    type: 'tool/call',
    data: {
      callId: CALL.callId, name: 'write',
      arguments: JSON.stringify({ file_path: target, content: 'fixture-private-file' }),
    },
  });
  const first = gate.request({ ...CALL, reason: `${CALL.reason}\nfixture-private-key` });
  const approval = sentApproval(events);
  assert.equal(approval.callId, CALL.callId);
  assert.deepEqual(readToolApprovalRequest(approval)?.paths, [target]);
  assert.equal(approval.reason, 'Update the fixture. [已脱敏]');
  assert.doesNotMatch(JSON.stringify(approval), /fixture-private/);
  gate.decide('unrelated-approval', 'approved');
  gate.decide(approval.id, 'allow-always');
  assert.equal(events.length, 1);
  gate.decide(approval.id, 'approved');
  gate.decide(approval.id, 'rejected');
  assert.deepEqual(await first, { outcome: 'allowed-once' });
  assert.deepEqual(events.at(-1), {
    type: 'approvalResolved', id: approval.id, toolName: 'write', status: 'approved',
  });

  const second = gate.request({ ...CALL, callId: 'toolu_unknown' });
  const uncorrelated = sentApproval(events);
  assert.notEqual(uncorrelated.id, approval.id);
  assert.deepEqual(uncorrelated.paths, []);
  assert.equal(uncorrelated.reason, 'Update the fixture.');
  gate.decide(approval.id, 'approved');
  gate.decide(uncorrelated.id, 'rejected');
  assert.deepEqual(await second, { outcome: 'rejected' });
  gate.close();
});

test('缺少界面或决定时 60 秒自动拒绝，过期决定和停止无法放行', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 28) });
  const { gate, events, controller } = fixture();
  const timed = gate.request(CALL);
  const approval = sentApproval(events);
  t.mock.timers.tick(TOOL_APPROVAL_TIMEOUT_MS - 1);
  assert.equal(events.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await timed, { outcome: 'rejected' });
  gate.decide(approval.id, 'approved');
  assert.equal(events.length, 2);
  assert.deepEqual(events.at(-1), { type: 'approvalResolved', id: approval.id, toolName: 'write', status: 'expired' });

  const stopping = gate.request(CALL);
  const last = sentApproval(events);
  controller.abort();
  gate.decide(last.id, 'approved');
  assert.deepEqual(await stopping, { outcome: 'cancelled' });
  assert.deepEqual(events.at(-1), { type: 'approvalResolved', id: last.id, toolName: 'write', status: 'cancelled' });
  assert.deepEqual(await gate.request(CALL), { outcome: 'cancelled' });
  gate.close();
});

test('其他会话、危险权限、无理由和并发重复的审批默认拒绝', async () => {
  const { gate, events } = fixture();
  for (const value of [
    { ...CALL, sessionId: 'other-session' },
    { ...CALL, toolName: 'apply_patch' },
    { ...CALL, reason: 'escalate sandbox to danger-full-access: unrelated' },
    { ...CALL, reason: 'unvalidated approval' },
  ]) {
    assert.deepEqual(await gate.request(value), { outcome: 'rejected' });
  }
  assert.deepEqual(events, []);
  const pending = gate.request(CALL);
  assert.deepEqual(await gate.request(CALL), { outcome: 'rejected' });
  gate.close();
  assert.deepEqual(await pending, { outcome: 'cancelled' });
});

test('命令审批精确绑定本轮会话、调用、原始命令、目录与理由，并且每次调用只展示一次', async () => {
  const { gate, events } = fixture({ write: false, command: true });
  const args = { command: ' echo "fixture input" ', workdir: './src', justification: 'Check the fixture.' };
  const command = { text: args.command, directory: 'src' };
  const call = {
    sessionId: SESSION, toolName: 'run_command', callId: 'toolu_command',
    reason: encodeWorkspaceCommandApproval(command, args.justification),
  };
  assert.deepEqual(await gate.request(CALL), { outcome: 'rejected' });
  assert.deepEqual(await gate.request(call), { outcome: 'rejected' });
  gate.observe({ type: 'tool/call', data: { callId: call.callId, name: call.toolName, arguments: JSON.stringify(args) } });
  for (const value of [
    { ...call, sessionId: 'other-session' },
    { ...call, callId: 'toolu_other' },
    { ...call, reason: encodeWorkspaceCommandApproval({ ...command, text: args.command.trim() }, args.justification) },
    { ...call, reason: encodeWorkspaceCommandApproval({ ...command, directory: '.' }, args.justification) },
    { ...call, reason: encodeWorkspaceCommandApproval(command, 'Different justification.') },
  ]) assert.deepEqual(await gate.request(value), { outcome: 'rejected' });
  assert.deepEqual(events, []);

  const pending = gate.request(call);
  const approval = readToolApprovalRequest(sentApproval(events));
  assert.ok(approval?.toolName === 'run_command');
  assert.deepEqual(approval.command, command);
  assert.deepEqual(approval.paths, []);
  gate.decide(approval.id, 'approved');
  assert.deepEqual(await pending, { outcome: 'allowed-once' });
  assert.deepEqual(await gate.request(call), { outcome: 'rejected' });
  assert.deepEqual(events.at(-1), { type: 'approvalResolved', id: approval.id, toolName: 'run_command', status: 'approved' });
  gate.close();
});

test('命令关闭或文本包含运行时凭据时不会展示审批卡片', async () => {
  for (const enabled of [false, true]) {
    const { gate, events } = fixture({ write: true, command: enabled });
    const command = { text: 'echo fixture-private-key', directory: '.' };
    const call = {
      sessionId: SESSION, toolName: 'run_command', callId: 'toolu_sensitive_command',
      reason: encodeWorkspaceCommandApproval(command, 'Check the fixture.'),
    };
    gate.observe({ type: 'tool/call', data: {
      callId: call.callId, name: call.toolName, arguments: { command: command.text, justification: 'Check the fixture.' },
    } });
    assert.deepEqual(await gate.request(call), { outcome: 'rejected' });
    assert.deepEqual(events, []);
    gate.close();
  }
});
