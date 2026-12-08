import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessApprovalGate } from '../src/extension/harness/harnessApprovalGate.ts';
import type { HarnessWorkerMessage } from '../src/extension/harness/workerProtocol.ts';
import { TOOL_APPROVAL_TIMEOUT_MS } from '../src/shared/protocol/toolApproval.ts';

const SESSION = 'session-fixture';
const CALL = {
  sessionId: SESSION, toolName: 'write', callId: 'toolu_known',
  reason: 'escalate sandbox to workspace-write: Update the fixture.',
};
type ApprovalEvent = Extract<HarnessWorkerMessage, { readonly type: 'approval' | 'approvalResolved' }>;

function fixture() {
  const controller = new AbortController();
  const events: ApprovalEvent[] = [];
  const gate = new HarnessApprovalGate((event) => events.push(event), controller.signal, {
    DEEPSEEK_API_KEY: 'fixture-private-key',
  });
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
  gate.observe({
    type: 'tool/call',
    data: {
      callId: CALL.callId, name: 'write',
      arguments: JSON.stringify({ file_path: 'src/main.ts', content: 'fixture-private-file' }),
    },
  });
  const first = gate.request({ ...CALL, reason: `${CALL.reason}\nfixture-private-key` });
  const approval = sentApproval(events);
  assert.equal(approval.callId, CALL.callId);
  assert.deepEqual(approval.paths, ['src/main.ts']);
  assert.equal(approval.reason, 'Update the fixture. [已脱敏]');
  assert.doesNotMatch(JSON.stringify(approval), /fixture-private/);
  gate.decide('unrelated-approval', 'allowed-once');
  assert.equal(events.length, 1);
  gate.decide(approval.id, 'allowed-once');
  gate.decide(approval.id, 'rejected');
  assert.deepEqual(await first, { outcome: 'allowed-once' });
  assert.deepEqual(events.at(-1), {
    type: 'approvalResolved', id: approval.id, toolName: 'write', outcome: 'allowed-once',
  });

  const second = gate.request({ ...CALL, callId: 'toolu_unknown' });
  const uncorrelated = sentApproval(events);
  assert.notEqual(uncorrelated.id, approval.id);
  assert.deepEqual(uncorrelated.paths, []);
  assert.equal(uncorrelated.reason, 'Update the fixture.');
  gate.decide(approval.id, 'allowed-once');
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
  gate.decide(approval.id, 'allowed-once');
  assert.equal(events.length, 2);

  const stopping = gate.request(CALL);
  const last = sentApproval(events);
  controller.abort();
  gate.decide(last.id, 'allowed-once');
  assert.deepEqual(await stopping, { outcome: 'cancelled' });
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
