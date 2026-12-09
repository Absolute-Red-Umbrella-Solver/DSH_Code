import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ChatConversation, type PromptEvents, type PromptResult,
} from '../src/extension/chat/ChatConversation.ts';
import type { WorkspaceToolScope } from '../src/shared/protocol/chat.ts';
import type {
  ToolApprovalDecision, ToolApprovalRequest, ToolApprovalStatus,
} from '../src/shared/protocol/toolApproval.ts';

const SCOPE: WorkspaceToolScope = { mode: 'workspace', folderName: 'fixture', writeEnabled: true };
const REQUEST_ID = 'request-fixture';
const WRITE: ToolApprovalRequest = {
  id: 'approval-write', callId: 'call-write', toolName: 'write',
  paths: ['test.txt'], reason: 'Update the fixture.', expiresAt: 0,
};
const COMMAND: ToolApprovalRequest = {
  id: 'approval-command', callId: 'call-command', toolName: 'run_command',
  command: { text: 'echo fixture', directory: '.' }, paths: [],
  reason: 'Check the fixture.', expiresAt: 0,
};
const publish = () => {};

async function startTurn(scope: WorkspaceToolScope = SCOPE) {
  const proposed: ToolApprovalStatus[] = [];
  let events: PromptEvents | undefined;
  let finish!: (result: PromptResult) => void;
  const result = new Promise<PromptResult>((resolve) => {
    finish = resolve;
  });
  const conversation = new ChatConversation((_input, accept, _reset, _signal, handlers) => {
    events = handlers;
    accept();
    return result;
  }, { runtime: 'harness', toolScope: scope });
  const running = conversation.submit(REQUEST_ID, '检查', publish);
  await Promise.resolve();
  assert.ok(events?.approval && events.approvalClosed);

  return {
    conversation, proposed,
    offer(request: ToolApprovalRequest, eligible = true) {
      events?.approval?.({ ...request, expiresAt: Date.now() + 60_000 }, (status) => proposed.push(status), eligible);
    },
    offerRaw(request: ToolApprovalRequest) {
      events?.approval?.(request, (status) => proposed.push(status));
    },
    close(request: ToolApprovalRequest, status: ToolApprovalStatus) {
      events?.approvalClosed?.({ id: request.id, toolName: request.toolName, status });
    },
    async finish() {
      finish({ ok: true, answer: '已处理' });
      await running;
    },
  };
}

test('待审批仅接收一次有效决定，收到当前工具的结算后再显示批准', async () => {
  const { conversation, proposed, offer, close, finish } = await startTurn({ ...SCOPE, commandEnabled: true });
  offer(COMMAND);
  assert.equal(conversation.snapshot.toolApproval?.id, COMMAND.id);
  assert.equal(Boolean(conversation.snapshot.toolApprovalResult), false);
  close(COMMAND, 'approved');
  assert.equal(conversation.snapshot.toolApproval?.id, COMMAND.id);

  conversation.decideToolApproval(WRITE.id, 'allow', publish);
  conversation.decideToolApproval(COMMAND.id, 'allow-always' as ToolApprovalDecision, publish);
  assert.deepEqual(proposed, []);
  conversation.decideToolApproval(COMMAND.id, 'allow', publish);
  conversation.decideToolApproval(COMMAND.id, 'deny', publish);
  assert.deepEqual(proposed, ['approved']);
  assert.equal(conversation.snapshot.toolApproval?.submitted, true);
  assert.equal(Boolean(conversation.snapshot.toolApprovalResult), false);

  close({ ...WRITE, id: COMMAND.id }, 'rejected');
  assert.equal(conversation.snapshot.toolApproval?.id, COMMAND.id);
  close(COMMAND, 'approved');
  assert.deepEqual(conversation.snapshot.toolApprovalResult, {
    id: COMMAND.id, requestId: REQUEST_ID, toolName: COMMAND.toolName, status: 'approved',
  });
  assert.equal(conversation.snapshot.toolApproval, undefined);
  conversation.decideToolApproval(COMMAND.id, 'allow', publish);
  assert.deepEqual(proposed, ['approved']);
  await finish();
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'approved');
  assert.equal('toolApprovalResult' in conversation.toPersisted(), false);
  assert.equal(conversation.startNewSession(), true);
  assert.equal(Boolean(conversation.snapshot.toolApprovalResult), false);
});

test('关闭的工具与已撤销权限直接结算为无权限，拒绝有效请求则保留拒绝结果', async () => {
  const { conversation, proposed, offer, close, finish } = await startTurn();
  offer(COMMAND);
  assert.equal(conversation.snapshot.toolApproval, undefined);
  assert.deepEqual(proposed, ['blocked']);
  close(COMMAND, 'blocked');
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'blocked');

  offer(WRITE, false);
  assert.equal(conversation.snapshot.toolApproval, undefined);
  assert.deepEqual(proposed, ['blocked', 'blocked']);
  close(WRITE, 'blocked');
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'blocked');

  const next = { ...WRITE, id: 'approval-next' };
  offer(next);
  assert.equal(Boolean(conversation.snapshot.toolApprovalResult), false);
  conversation.decideToolApproval(next.id, 'deny', publish);
  close(next, 'rejected');
  assert.deepEqual(proposed, ['blocked', 'blocked', 'rejected']);
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'rejected');
  await finish();
});

test('异常请求不展示审批，截止后批准按过期结算，停止后迟到的决定失效', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { conversation, proposed, offer, offerRaw, close, finish } = await startTurn();
  offerRaw({ ...WRITE, id: '../invalid', paths: ['../outside'], expiresAt: 10_000 });
  assert.equal(conversation.snapshot.toolApproval, undefined);
  assert.deepEqual(proposed, ['rejected']);
  offer(WRITE);
  t.mock.timers.tick(60_000);
  conversation.decideToolApproval(WRITE.id, 'allow', publish);
  assert.deepEqual(proposed, ['rejected', 'expired']);
  close(WRITE, 'expired');
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'expired');

  const next = { ...WRITE, id: 'approval-next' };
  offer(next);
  conversation.cancel(REQUEST_ID, publish);
  conversation.decideToolApproval(next.id, 'allow', publish);
  assert.equal(conversation.snapshot.toolApproval, undefined);
  assert.deepEqual(proposed, ['rejected', 'expired']);
  await finish();
  assert.equal(conversation.snapshot.toolApprovalResult?.status, 'cancelled');
  assert.deepEqual(proposed, ['rejected', 'expired', 'cancelled']);
});
