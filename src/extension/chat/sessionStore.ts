import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_PROMPT_LENGTH,
  REASONING_EFFORTS,
  chatModels,
  type ChatAttachment,
  type ChatMessage,
  type ChatRuntime,
  type ChatState,
  type ChatTokenUsage,
} from '../../shared/protocol/chat.ts';
import { readChatImageLabels } from '../../shared/protocol/chatImages.ts';
import { readChatTokenUsage } from '../../shared/protocol/chatUsage.ts';
import { MAX_TURN_ACTIVITIES, readStoredChatActivity } from '../../shared/protocol/toolActivity.ts';
import { readChatTurnChanges } from '../../shared/protocol/turnChanges.ts';
import { readWorkspaceVersionCache, type WorkspaceVersionCache } from '../harness/workspace/workspaceReadVersions.ts';

const VERSION = 1;
const SAVE_DELAY_MS = 200;
const MAX_MESSAGES = 200;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_LABEL_LENGTH = 32_768;

/** 跨窗口恢复所需的展示数据。引用只保留当时的标签。 */
export type ChatTranscript = Pick<ChatState, 'runtime' | 'modelId' | 'reasoningEffort' | 'messages' | 'contextResetAt'> & {
  readonly sessionUsage?: ChatTokenUsage;
};

export type StoredChatSession = ChatTranscript & {
  readonly runtimeSession?: {
    readonly sessionId: string;
    readonly credentialIdentity: string;
    readonly workspaceVersions?: WorkspaceVersionCache;
  };
};

/** 单个 VS Code 存储目录中的当前对话记录。 */
export class ChatSessionStore {
  private readonly path: string;
  private readonly storagePath: string;
  private readonly runtime: ChatRuntime;
  private readonly onWriteError?: () => void;
  private timer: NodeJS.Timeout | undefined;
  private pending: { session: StoredChatSession | undefined } | undefined;
  private writing: Promise<void> = Promise.resolve();

  /**
   * @param storagePath VS Code 为扩展提供的私有存储目录。
   * @param runtime 运行方式，与其他运行方式的对话记录分开。
   * @param onWriteError 后台持久化失败时用于反馈的回调。
   */
  constructor(storagePath: string, runtime: ChatRuntime, onWriteError?: () => void) {
    this.storagePath = storagePath;
    this.runtime = runtime;
    this.onWriteError = onWriteError;
    this.path = join(storagePath, `chat-session-${runtime}.json`);
  }

  /** 文件缺失时返回 undefined，打不开或格式无效时由调用方提示。 */
  async load(): Promise<StoredChatSession | undefined> {
    const text = await readBoundedRecord(this.path);
    if (text === undefined) return;
    const session = readRecord(JSON.parse(text), this.runtime);
    if (!session) throw new Error('本地对话记录无效。');
    return session;
  }

  /** 合并短时间内的更新。传入 undefined 表示清除当前记录。 */
  save(session: StoredChatSession | undefined): void {
    this.pending = { session };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.flush().catch(() => this.onWriteError?.());
    }, SAVE_DELAY_MS);
  }

  /** 退出前写入最近一次更新，等前一笔写入结束后再替换记录。 */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return this.writing;

    this.writing = this.writing.catch(() => undefined).then(() => this.write(pending.session));
    return this.writing;
  }

  private async write(session: StoredChatSession | undefined): Promise<void> {
    if (!session) {
      await removeRecord(this.path);
      return;
    }
    const record = serializeRecord(session);
    await mkdir(this.storagePath, { recursive: true, mode: 0o700 });
    const temporary = join(this.storagePath, `chat-session-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, record, { flag: 'wx', mode: 0o600 });
      await rename(temporary, this.path);
    } finally {
      await removeRecord(temporary);
    }
  }
}

/** 从一个普通文件句柄读固定上限，额外探测一字节以识别超限。 */
async function readBoundedRecord(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('本地对话记录必须为普通文件。');
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(path, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('本地对话记录无效或过大。');
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > stat.size) throw new Error('本地对话记录在读取时发生变化。');
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function removeRecord(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** 按实际 JSON 字节保留最近的完整消息，并在保留范围内移动上下文分隔线。 */
function serializeRecord(session: StoredChatSession): string {
  const { runtime, modelId, reasoningEffort, messages, contextResetAt, runtimeSession, sessionUsage } = session;
  const header = {
    version: VERSION,
    updatedAt: Date.now(),
    runtime,
    modelId,
    reasoningEffort,
    sessionUsage: runtime === 'harness' ? readChatTokenUsage(sessionUsage) : undefined,
    runtimeSession: runtimeSession && {
      sessionId: runtimeSession.sessionId,
      credentialIdentity: runtimeSession.credentialIdentity,
      workspaceVersions: readWorkspaceVersionCache(runtimeSession.workspaceVersions),
    },
  };
  const retained: ChatMessage[] = [];
  const firstCandidate = Math.max(0, messages.length - MAX_MESSAGES);
  const reserveDivider = contextResetAt === undefined ? undefined : MAX_MESSAGES;
  let budget = MAX_BYTES - Buffer.byteLength(JSON.stringify({ ...header, messages: [], contextResetAt: reserveDivider }));

  for (let index = messages.length - 1; index >= firstCandidate; index -= 1) {
    const source = messages[index];
    if (source.content.length > budget) break;
    const message = readMessage(source);
    if (!message) throw new Error('无法保存无效的对话消息。');
    const bytes = Buffer.byteLength(JSON.stringify(message)) + (retained.length > 0 ? 1 : 0);
    if (bytes > budget) break;
    budget -= bytes;
    retained.push(message);
  }

  const removed = messages.length - retained.length;
  const divider = contextResetAt === undefined || contextResetAt <= removed ? undefined : contextResetAt - removed;
  return JSON.stringify({ ...header, messages: retained.reverse(), contextResetAt: divider });
}

/** 对落盘格式校验并逐层提取允许恢复的字段。 */
function readRecord(value: unknown, runtime: ChatRuntime): StoredChatSession | undefined {
  if (!isRecord(value) || value.version !== VERSION || value.runtime !== runtime
    || !isNonnegativeInteger(value.updatedAt)) return;
  const model = chatModels(runtime).find(({ id }) => id === value.modelId);
  if (!model || !Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES) return;
  const reasoningEffort = REASONING_EFFORTS.find((effort) => effort === value.reasoningEffort);
  if (value.reasoningEffort !== undefined && (!reasoningEffort || runtime !== 'harness')) return;
  const contextResetAt = value.contextResetAt;
  if (contextResetAt !== undefined
    && (runtime !== 'harness' || !isNonnegativeInteger(contextResetAt)
      || contextResetAt === 0 || contextResetAt > value.messages.length)) return;

  const messages: ChatMessage[] = [];
  for (const item of value.messages) {
    const message = readMessage(item);
    if (!message) return;
    messages.push(message);
  }
  const runtimeSession = readRuntimeSession(value.runtimeSession);
  if (value.runtimeSession !== undefined && (!runtimeSession || runtime !== 'harness')) return;
  const sessionUsage = readChatTokenUsage(value.sessionUsage);
  if (value.sessionUsage !== undefined && (!sessionUsage || runtime !== 'harness')) return;
  return {
    runtime, modelId: model.id, reasoningEffort, messages, contextResetAt, runtimeSession,
    ...(sessionUsage && { sessionUsage }),
  };
}

function readRuntimeSession(value: unknown): StoredChatSession['runtimeSession'] {
  if (isRecord(value)
    && typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.sessionId)
    && typeof value.credentialIdentity === 'string' && /^[a-f0-9]{64}$/u.test(value.credentialIdentity)) {
    const workspaceVersions = readWorkspaceVersionCache(value.workspaceVersions);
    return { sessionId: value.sessionId, credentialIdentity: value.credentialIdentity,
      ...(workspaceVersions && { workspaceVersions }) };
  }
}

function readMessage(value: unknown): ChatMessage | undefined {
  if (!isRecord(value) || (value.role !== 'user' && value.role !== 'assistant')
    || typeof value.content !== 'string' || (value.role === 'user' && value.content.length > MAX_PROMPT_LENGTH)
    || (value.demo !== undefined && value.demo !== true)) return;
  const files = readLabels(value.files);
  if (value.files !== undefined && !files) return;
  const images = readChatImageLabels(value.images);
  if (value.images !== undefined && (!images || value.role !== 'user')) return;
  const activities = readActivities(value.activities);
  if (value.activities !== undefined && (!activities || value.role !== 'user')) return;
  const turnChanges = readChatTurnChanges(value.turnChanges);
  if (value.turnChanges !== undefined && (!turnChanges || value.role !== 'user')) return;
  return {
    role: value.role, content: value.content, demo: value.demo, files,
    ...(images?.length && { images }),
    ...(activities?.length && { activities }),
    ...(turnChanges && { turnChanges }),
  };
}

/** 工具仅保留已结算的展示数据。重载后不会出现失去执行器的进行中卡片。 */
function readActivities(value: unknown): ChatMessage['activities'] {
  if (!Array.isArray(value) || value.length > MAX_TURN_ACTIVITIES) return;
  const activities = [];
  for (const item of value) {
    const activity = readStoredChatActivity(item);
    if (!activity) return;
    if (activity.status !== 'running') activities.push(activity);
  }
  return activities;
}

function readLabels(value: unknown): ChatAttachment[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_CHAT_ATTACHMENTS) return;
  const files: ChatAttachment[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isLabel(item.id, 128) || !isLabel(item.name) || !isLabel(item.path)
      || (item.detail !== undefined && !isLabel(item.detail))
      || (item.kind !== undefined && item.kind !== 'selection' && item.kind !== 'file')
      || (item.unsaved !== undefined && item.unsaved !== true)) return;
    files.push({ id: item.id, name: item.name, path: item.path, detail: item.detail, kind: item.kind, unsaved: item.unsaved });
  }
  return files;
}

function isLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !value.includes('\0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
