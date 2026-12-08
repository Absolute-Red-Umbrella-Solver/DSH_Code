import { normalizeWorkspaceRelativePath } from './chatLinks.ts';

export type ChatFileChange = {
  readonly path: string;
  readonly operation: 'create' | 'update';
  readonly added: number;
  readonly removed: number;
  readonly approximate?: true;
};

/** 消息只保存本轮变更的展示摘要。原文、哈希及磁盘路径留在扩展私有区。 */
export type ChatTurnChanges = {
  readonly id: string;
  readonly files: readonly ChatFileChange[];
  readonly reverted: boolean;
};

export function isTurnReviewId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value);
}

export function isTurnChangePath(value: unknown): value is string {
  return typeof value === 'string' && normalizeWorkspaceRelativePath(value) === value;
}

export function readChatTurnChanges(value: unknown): ChatTurnChanges | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, files, reverted } = value as Record<string, unknown>;
  if (!isTurnReviewId(id) || typeof reverted !== 'boolean' || !Array.isArray(files)
    || !files.length || files.length > 10) return;
  const changes: ChatFileChange[] = [];
  for (const item of files) {
    const change = readChatFileChange(item);
    if (!change || changes.some(({ path }) => path === change.path)) return;
    changes.push(change);
  }
  return { id, files: changes, reverted };
}

function readChatFileChange(value: unknown): ChatFileChange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { path, operation, added, removed, approximate } = value as Record<string, unknown>;
  if (!isTurnChangePath(path) || (operation !== 'create' && operation !== 'update')
    || !isLineCount(added) || !isLineCount(removed) || (operation === 'create' && removed !== 0)
    || (approximate !== undefined && approximate !== true)) return;
  return { path, operation, added, removed, ...(approximate && { approximate: true }) };
}

function isLineCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_048_576;
}
