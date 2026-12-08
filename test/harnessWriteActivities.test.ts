import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { HarnessClient } from '@deepseek-ai/dsh-sdk-client';
import { observeHarnessActivities } from '../src/extension/harness/harnessToolActivities.ts';
import {
  createWorkspaceWriteActivityLog, workspaceWriteActivityPath,
} from '../src/extension/harness/workspace/workspaceWriteActivity.ts';
import {
  MAX_TURN_ACTIVITIES, projectChatWriteChange, readChatActivity, upsertChatActivity, type ChatActivity,
} from '../src/shared/protocol/toolActivity.ts';

type NotificationListener = (notification: unknown) => boolean;

function fixture(ready?: string) {
  let listener: NotificationListener | undefined;
  const client = {
    subscribe(callback: NotificationListener) {
      listener = callback;
      return { close() { listener = undefined; } };
    },
  } as unknown as HarnessClient;
  const activities: ChatActivity[] = [];
  const observer = observeHarnessActivities(client, 'current-session', (activity) => activities.push(activity), undefined, ready);
  return {
    activities,
    observer,
    event(type: string, data: unknown, sessionId = 'current-session') {
      assert.equal(listener?.({ method: 'session.event', params: { sessionId, event: { type, data } } }), false);
    },
  };
}

async function writeLog(t: TestContext) {
  const privateDir = await mkdtemp(join(tmpdir(), 'dsh-write-activity-'));
  const ready = join(privateDir, 'workspace-ready');
  t.after(async () => {
    await unlink(workspaceWriteActivityPath(ready));
    await rmdir(privateDir);
  });
  return { ready, record: createWorkspaceWriteActivityLog(ready) };
}

test('工作区搜索超时显示收窄范围的提示，其他原始错误按白名单保留通用提示', () => {
  const { activities, event } = fixture();
  for (const [id, text, reason] of [
    ['timeout', 'Error: Workspace tool timed out. Narrow the path or pattern.', '工作区搜索超时，请缩小目录或匹配范围。'],
    ['access', 'Error: cannot inspect C:/private/fixture.txt', '无法完成请求的工作区操作。'],
  ]) {
    event('tool/call', { name: 'glob', callId: id, arguments: { pattern: 'src/*.ts' } });
    event('tool/result', {
      message: { toolCallId: id, isError: true, content: [{ type: 'text', text }] },
    });
    assert.equal(activities.at(-1)?.status, 'failed');
    assert.equal(activities.at(-1)?.reason, reason);
  }
  assert.doesNotMatch(JSON.stringify(activities), /private\/fixture/);
});

test('写入活动仅公开经确认的相对路径和增删统计', async (t) => {
  const { ready, record } = await writeLog(t);
  const { activities, event } = fixture(ready);
  const callId = 'fixture-custom:write/0';
  event('tool/call', { name: 'write', callId: 'other-call', arguments: '{}' }, 'previous-session');
  event('tool/call', {
    name: 'write', callId,
    arguments: JSON.stringify({ file_path: 'src/main.ts', content: 'fixture-tool-content' }),
  });
  await record(callId, 'src/main.ts', { operation: 'create', added: 2, removed: 0 });
  event('tool/result', {
    message: { toolCallId: callId, isError: true, content: [{ type: 'text', text: 'cancelled after disk write' }] },
    meta: { fullText: 'fixture-private-meta', added: 99 },
  });
  assert.equal(activities.length, 2);
  assert.equal(activities[0].status, 'running');
  assert.equal(activities[1].id, activities[0].id);
  assert.equal(activities[1].status, 'succeeded');
  assert.deepEqual(activities[1].change, { operation: 'create', added: 2, removed: 0 });
  assert.deepEqual(activities[1].files, ['src/main.ts']);
  assert.deepEqual(readChatActivity(activities[1]), activities[1]);
  assert.doesNotMatch(JSON.stringify(activities), /fixture-|cancelled after disk write/);
  assert.doesNotMatch(await readFile(workspaceWriteActivityPath(ready), 'utf8'), /fixture-/);
});

test('写冲突卡片只包含受控原因，其他工具不能投影写入统计', () => {
  const { activities, event } = fixture();
  const path = `${'nested-dir/'.repeat(60)}kept.ts`;
  event('tool/call', {
    name: 'edit', callId: 'conflict-call', arguments: { file_path: path, old_string: 'fixture-private-input' },
  });
  event('tool/result', {
    message: { toolCallId: 'conflict-call', isError: true, content: [{ type: 'text',
      text: 'Error: The workspace file changed since the model last read /private/fixture' }] },
  });
  assert.equal(activities[1].status, 'failed');
  assert.equal(activities[1].reason, '目标在读取或审批后已修改，请重新读取。');
  assert.deepEqual(activities[1].files, [path]);
  assert.deepEqual(readChatActivity(activities[1]), activities[1]);
  assert.doesNotMatch(JSON.stringify(activities), /private|old_string/);
  const activity: ChatActivity = {
    ...activities[1], status: 'succeeded', change: { operation: 'update', approximate: true },
  };
  assert.deepEqual(readChatActivity(activity), activity);
  assert.equal(readChatActivity({ ...activity, tool: 'read' }), undefined);
  assert.equal(readChatActivity({ ...activity, files: [] }), undefined);
  assert.equal(readChatActivity({ ...activity, change: { operation: 'create', added: 1, removed: 1 } }), undefined);
});

test('写卡片精确统计以 99999 行为上限，超限或估算只显示大量修改', () => {
  const exact = { operation: 'update', added: 99_999, removed: 99_999 } as const;
  const large = { operation: 'update', approximate: true } as const;
  const activity = {
    id: 'counts', summary: '编辑文件', tool: 'edit', status: 'succeeded', files: ['kept.ts'], change: exact,
  } satisfies ChatActivity;
  assert.deepEqual(readChatActivity(activity), activity);
  assert.deepEqual(projectChatWriteChange('update', exact), exact);
  assert.deepEqual(projectChatWriteChange('update', { ...exact, removed: 100_000 }), large);
  assert.deepEqual(projectChatWriteChange('update', { added: 1, removed: 1, approximate: true }), large);
  for (const added of [-1, 1.5, 100_000, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readChatActivity({ ...activity, change: { ...exact, added } }), undefined);
  }
});

test('读取活动占满时间线后仍保留写卡片，关闭后只结算已确认落盘的写入', async (t) => {
  const { ready, record } = await writeLog(t);
  const { activities, event, observer } = fixture(ready);
  const path = `${'长目录/'.repeat(255)}a.ts`;
  for (let index = 0; index < MAX_TURN_ACTIVITIES; index++) {
    event('tool/call', { name: 'read', callId: `read-${index}`, arguments: { filePath: 'README.md' } });
  }
  event('tool/call', { name: 'write', callId: 'late-written', arguments: { file_path: path } });
  event('tool/call', { name: 'edit', callId: 'never-written', arguments: { file_path: path } });
  await record('late-written', path, { operation: 'create', added: 1, removed: 0 });
  observer.close();
  observer.publishCompletedWrites();
  observer.publishCompletedWrites();

  assert.equal(activities.length, MAX_TURN_ACTIVITIES + 3);
  assert.deepEqual(readChatActivity(activities.at(-1))?.files, [path]);
  const timeline = activities.reduce<readonly ChatActivity[]>(upsertChatActivity, []);
  assert.equal(timeline.length, MAX_TURN_ACTIVITIES);
  assert.deepEqual(timeline.slice(-2).map(({ tool, status, change }) => ({ tool, status, change })), [
    { tool: 'write', status: 'succeeded', change: { operation: 'create', added: 1, removed: 0 } },
    { tool: 'edit', status: 'running', change: undefined },
  ]);
});
