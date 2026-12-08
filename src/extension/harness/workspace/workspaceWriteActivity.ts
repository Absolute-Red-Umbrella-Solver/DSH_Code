import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MAX_TURN_ACTIVITIES, readChatWriteChange, type ChatWriteChange } from '../../../shared/protocol/toolActivity.ts';
import { workspaceRelativePath } from './workspaceFiles.ts';

const MAX_ACTIVITY_ENTRY_BYTES = 4_096;
const MAX_ACTIVITY_LOG_BYTES = MAX_TURN_ACTIVITIES * MAX_ACTIVITY_ENTRY_BYTES;
type WriteActivity = { readonly path: string; readonly change: ChatWriteChange };

export function workspaceWriteActivityPath(ready: string): string {
  return join(dirname(ready), 'write-activities.jsonl');
}

export function isActivityCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

/** CLI 在结果事件提交前写入有界的活动元数据，不向 worker 转交任何文件内容。 */
export function createWorkspaceWriteActivityLog(ready: string) {
  const activityLog = workspaceWriteActivityPath(ready);
  let written = 0;
  return async (callId: string, path: string, change: ChatWriteChange): Promise<void> => {
    if (written >= MAX_TURN_ACTIVITIES || !isActivityCallId(callId) || workspaceRelativePath(path) !== path) return;
    const entry = `${JSON.stringify({ callKey: callIdDigest(callId), path, change })}\n`;
    if (Buffer.byteLength(entry, 'utf8') > MAX_ACTIVITY_ENTRY_BYTES) return;
    written++;
    await appendFile(activityLog, entry, { encoding: 'utf8', mode: 0o600 });
  };
}

/** 读同轮的私有短日志，使活动结算在对应 SDK 工具结果后立即发布。 */
export function readWorkspaceWriteActivity(ready: string, callId: string): WriteActivity | undefined {
  if (!isActivityCallId(callId)) return;
  const callKey = callIdDigest(callId);
  try {
    const handle = openSync(workspaceWriteActivityPath(ready), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(handle);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ACTIVITY_LOG_BYTES) return;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = readSync(handle, bytes, offset, bytes.length - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      const entries = bytes.subarray(0, offset).toString('utf8').trimEnd().split('\n');
      for (let index = entries.length - 1; index >= 0; index--) {
        const activity = readEntry(entries[index], callKey);
        if (activity) return activity;
      }
    } finally {
      closeSync(handle);
    }
  } catch {
    // 文件缺失或不可读时仍保留原生工具状态。
  }
}

/** SDK 调用标识仅用于私有关联，日志使用定长摘要。 */
function callIdDigest(callId: string): string {
  return createHash('sha256').update(callId, 'utf16le').digest('hex');
}

function readEntry(line: string, callKey: string): WriteActivity | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== 'object' || !('callKey' in value) || value.callKey !== callKey
      || !('path' in value) || typeof value.path !== 'string'
      || workspaceRelativePath(value.path) !== value.path || !('change' in value)) return;
    const change = readChatWriteChange(value.change);
    if (change) return { path: value.path, change };
  } catch {
    // 单条损坏不影响同轮其他活动。
  }
}
