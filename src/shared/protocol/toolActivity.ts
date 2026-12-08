/** 宿主和 Webview 只交换名称、状态等显示信息，不携带工具输出。 */
export type ChatActivity = {
  readonly id: string;
  readonly tool: 'read' | 'glob' | 'grep';
  readonly summary: string;
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly files?: readonly string[];
  readonly reason?: string;
  readonly durationMs?: number;
};

export type WorkspaceToolScope =
  | { readonly mode: 'workspace'; readonly folderName: string; readonly multiRoot?: true; readonly writeEnabled?: true }
  | { readonly mode: 'isolated'; readonly reason: string };

export type ChatActivityUpdate = {
  readonly type: 'activity';
  readonly requestId: string;
  readonly messageIndex: number;
  readonly activity: ChatActivity;
};

export const MAX_TURN_ACTIVITIES = 64;
const MAX_ACTIVITY_FILES = 20;

/** 增量与本地记录使用同一显示白名单，额外字段不会被复制。 */
export function readChatActivity(value: unknown): ChatActivity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, tool, summary, status, files, reason, durationMs } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)
    || (tool !== 'read' && tool !== 'glob' && tool !== 'grep')
    || !isDisplayLine(summary, 240)
    || (status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'cancelled')
    || (reason !== undefined && !isDisplayLine(reason, 240))
    || (durationMs !== undefined && !isNonnegativeInteger(durationMs))) return;

  if (files !== undefined && (!Array.isArray(files) || files.length > MAX_ACTIVITY_FILES
    || !files.every(isRelativePathLabel))) return;
  return {
    id, tool, summary, status,
    ...(files !== undefined && { files: [...new Set(files.map((file) => file.replaceAll('\\', '/')))] }),
    ...(reason !== undefined && { reason }),
    ...(durationMs !== undefined && { durationMs }),
  };
}

/** 插入顺序即开始顺序。同一活动结算后不接收重复或迟到的状态。 */
export function upsertChatActivity(
  activities: readonly ChatActivity[], activity: ChatActivity,
): readonly ChatActivity[] {
  const index = activities.findIndex(({ id }) => id === activity.id);
  if (index < 0) return activities.length < MAX_TURN_ACTIVITIES ? [...activities, activity] : activities;
  const previous = activities[index];
  if (previous.status !== 'running' || previous.tool !== activity.tool || activity.status === 'running') return activities;
  return activities.map((current, position) => position === index ? activity : current);
}

export function isWorkspaceToolScope(value: unknown): value is WorkspaceToolScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { mode, folderName, multiRoot, reason, writeEnabled } = value as Record<string, unknown>;
  if (mode === 'workspace') return isDisplayLine(folderName, 256) && (multiRoot === undefined || multiRoot === true)
    && (writeEnabled === undefined || writeEnabled === true);
  return mode === 'isolated' && isDisplayLine(reason, 256);
}

function isRelativePathLabel(value: unknown): value is string {
  return isDisplayLine(value, 512) && !value.includes(':')
    && value.split(/[\\/]/u).every((part) => part !== '' && part !== '.' && part !== '..');
}

function isDisplayLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && !/[\x00-\x1f\x7f\u2028\u2029]/u.test(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
