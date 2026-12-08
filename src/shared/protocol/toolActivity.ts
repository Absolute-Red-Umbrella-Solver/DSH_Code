import { normalizeWorkspaceRelativePath } from './chatLinks.ts';
import { WORKSPACE_COMMAND_TOOL } from './workspaceCommand.ts';

type WriteOperation = 'create' | 'update';
type LineCounts = { readonly added: number; readonly removed: number };

export type ChatWriteChange = { readonly operation: WriteOperation } & (
  | (LineCounts & { readonly approximate?: never })
  | { readonly approximate: true; readonly added?: never; readonly removed?: never }
);

const TOOL_NAMES = ['read', 'glob', 'grep', 'write', 'edit', WORKSPACE_COMMAND_TOOL] as const;

/** 宿主和 Webview 只交换名称、状态等显示信息，不携带工具输出。 */
export type ChatActivity = {
  readonly id: string;
  readonly tool: (typeof TOOL_NAMES)[number];
  readonly summary: string;
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly files?: readonly string[];
  readonly reason?: string;
  readonly durationMs?: number;
  readonly change?: ChatWriteChange;
  readonly exitCode?: number;
};

export type WorkspaceToolScope =
  | {
      readonly mode: 'workspace'; readonly folderName: string; readonly multiRoot?: true;
      readonly writeEnabled?: true; readonly commandEnabled?: true;
    }
  | { readonly mode: 'isolated'; readonly reason: string };

export type ChatActivityUpdate = {
  readonly type: 'activity';
  readonly requestId: string;
  readonly messageIndex: number;
  readonly activity: ChatActivity;
};

export const MAX_TURN_ACTIVITIES = 64;
const MAX_ACTIVITY_LINE_COUNT = 99_999;
const MAX_ACTIVITY_FILES = 20;

/** 增量与本地记录使用同一显示白名单，额外字段不会被复制。 */
export function readChatActivity(value: unknown): ChatActivity | undefined {
  return readActivity(value, MAX_ACTIVITY_LINE_COUNT);
}

/** 旧记录曾保存按 1 MiB 文件上限计算的行数，重载时将超限值降级为大量修改。 */
export function readStoredChatActivity(value: unknown): ChatActivity | undefined {
  return readActivity(value, 1_048_576);
}

function readActivity(value: unknown, maxLineCount: number): ChatActivity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, tool, summary, status, files, reason, durationMs, change, exitCode } = value as Record<string, unknown>;
  const knownTool = TOOL_NAMES.find((name) => name === tool);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)
    || !knownTool
    || !isDisplayLine(summary, 240)
    || (status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'cancelled')
    || (reason !== undefined && !isDisplayLine(reason, 240))
    || (durationMs !== undefined && !isNonnegativeInteger(durationMs))) return;

  const isPathLabel = isWriteActivity(knownTool) ? isWritePathLabel : isRelativePathLabel;
  if (files !== undefined && (knownTool === WORKSPACE_COMMAND_TOOL || !Array.isArray(files) || files.length > MAX_ACTIVITY_FILES
    || !files.every(isPathLabel))) return;
  if (exitCode !== undefined && (knownTool !== WORKSPACE_COMMAND_TOOL || !isWorkspaceCommandExitCode(exitCode)
    || status !== (exitCode === 0 ? 'succeeded' : 'failed'))) return;
  const writeChange = parseWriteChange(change, maxLineCount);
  if (change !== undefined && (!writeChange || !isWriteActivity(knownTool)
    || status !== 'succeeded' || !Array.isArray(files) || files.length !== 1)) return;
  return {
    id, tool: knownTool, summary, status,
    ...(files !== undefined && { files: [...new Set(files.map((file) => file.replaceAll('\\', '/')))] }),
    ...(reason !== undefined && { reason }),
    ...(durationMs !== undefined && { durationMs }),
    ...(writeChange && { change: writeChange }),
    ...(exitCode !== undefined && { exitCode }),
  };
}

export function isWriteActivity(tool: ChatActivity['tool']): tool is 'write' | 'edit' {
  return tool === 'write' || tool === 'edit';
}

export function isWorkspaceCommandExitCode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -0x8000_0000 && value <= 0xffff_ffff;
}

function isReadActivity(tool: ChatActivity['tool']): boolean {
  return !isWriteActivity(tool) && tool !== WORKSPACE_COMMAND_TOOL;
}

/** 只在统计精确且数值适合显示时向卡片传递行数。 */
export function projectChatWriteChange(operation: WriteOperation, counts: LineCounts & { readonly approximate?: true }): ChatWriteChange {
  const { added, removed, approximate } = counts;
  if (approximate || added > MAX_ACTIVITY_LINE_COUNT || removed > MAX_ACTIVITY_LINE_COUNT) {
    return { operation, approximate: true };
  }
  return { operation, added, removed };
}

export function readChatWriteChange(value: unknown): ChatWriteChange | undefined {
  return parseWriteChange(value, MAX_ACTIVITY_LINE_COUNT);
}

function parseWriteChange(value: unknown, maxLineCount: number): ChatWriteChange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { operation, added, removed, approximate } = value as Record<string, unknown>;
  if (operation !== 'create' && operation !== 'update') return;
  if (approximate === true && added === undefined && removed === undefined) return { operation, approximate };
  if (!isNonnegativeInteger(added) || !isNonnegativeInteger(removed) || added > maxLineCount || removed > maxLineCount
    || (operation === 'create' && removed !== 0) || (approximate !== undefined && approximate !== true)) return;
  return projectChatWriteChange(operation, { added, removed, approximate });
}

/** 插入顺序即开始顺序。同一活动结算后不接收重复或迟到的状态。 */
export function upsertChatActivity(
  activities: readonly ChatActivity[], activity: ChatActivity,
): readonly ChatActivity[] {
  const index = activities.findIndex(({ id }) => id === activity.id);
  if (index < 0) {
    if (activities.length < MAX_TURN_ACTIVITIES) return [...activities, activity];
    // 同一上限内优先保留具有副作用的活动。
    if (isReadActivity(activity.tool)) return activities;
    const oldestRead = activities.findIndex(({ tool }) => isReadActivity(tool));
    if (oldestRead < 0) return activities;
    return [...activities.slice(0, oldestRead), ...activities.slice(oldestRead + 1), activity];
  }
  const previous = activities[index];
  if (previous.status !== 'running' || previous.tool !== activity.tool || activity.status === 'running') return activities;
  return activities.map((current, position) => position === index ? activity : current);
}

export function isWorkspaceToolScope(value: unknown): value is WorkspaceToolScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { mode, folderName, multiRoot, reason, writeEnabled, commandEnabled } = value as Record<string, unknown>;
  if (mode === 'workspace') return isDisplayLine(folderName, 256) && (multiRoot === undefined || multiRoot === true)
    && (writeEnabled === undefined || writeEnabled === true) && (commandEnabled === undefined || commandEnabled === true);
  return mode === 'isolated' && isDisplayLine(reason, 256);
}

function isRelativePathLabel(value: unknown): value is string {
  return isDisplayLine(value, 512) && !value.includes(':')
    && value.split(/[\\/]/u).every((part) => part !== '' && part !== '.' && part !== '..');
}

function isWritePathLabel(value: unknown): value is string {
  return typeof value === 'string' && normalizeWorkspaceRelativePath(value) === value.replaceAll('\\', '/');
}

function isDisplayLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && !/[\x00-\x1f\x7f\u2028\u2029]/u.test(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
