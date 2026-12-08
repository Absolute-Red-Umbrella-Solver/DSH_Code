import { randomUUID } from 'node:crypto';
import type { HarnessClient } from '@deepseek-ai/dsh-sdk-client';
import type { ChatActivity } from '../../shared/protocol/chat.ts';
import { MAX_TURN_ACTIVITIES } from '../../shared/protocol/toolActivity.ts';
import { workspaceRelativePath } from './workspace/workspaceFiles.ts';

const toolNames = {
  read: '读取文件',
  glob: '查找文件',
  grep: '搜索内容',
} as const;

/** 观察当前轮的工具通知，投影为有限的元数据。工具正文和原始错误留在 SDK 内。 */
export function observeHarnessActivities(
  client: HarnessClient, sessionId: string, publish: (activity: ChatActivity) => void,
  observe?: (event: unknown) => void,
) {
  const pending = new Map<string, { activity: ChatActivity; start: number }>();
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  let calls = 0;
  const subscription = client.subscribe((notification) => {
    if (notification.method !== 'session.event' || notification.params.sessionId !== sessionId) return false;
    const event = record(notification.params.event);
    observe?.(event);
    const data = record(event?.data);
    if (!data) return false;

    if (event?.type === 'tool/call') {
      const callId = data.callId;
      const tool = data.name;
      if (!isTool(tool) || typeof callId !== 'string' || callId.length > 512
        || pending.has(callId) || calls >= MAX_TURN_ACTIVITIES) return false;
      const selected = readSelection(tool, data.arguments, key);
      const activity: ChatActivity = {
        id: randomUUID(),
        tool,
        status: 'running',
        summary: selected ? `${toolNames[tool]} · ${selected}` : toolNames[tool],
        ...(selected && tool === 'read' && { files: [selected] }),
      };
      pending.set(callId, { activity, start: performance.now() });
      calls++;
      publish(activity);
    } else if (event?.type === 'tool/result') {
      const message = record(data.message);
      const callId = message?.toolCallId;
      if (typeof callId !== 'string') return false;
      const entry = pending.get(callId);
      if (!entry) return false;
      pending.delete(callId);
      const { activity, start } = entry;
      const durationMs = Math.round(performance.now() - start);
      if (message?.isError === true) {
        publish({ ...activity, status: 'failed', durationMs, reason: '无法完成请求的工作区操作。' });
      } else {
        const meta = record(data.meta);
        const files = Array.isArray(meta?.files) ? meta.files.slice(0, 20)
          .map((value: unknown) => displayPath(value, key))
          .filter((value): value is string => value !== undefined) : [];
        const count = meta?.count;
        const summary = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && count <= 40
          ? `${activity.summary} · ${count} 个文件` : activity.summary;
        publish({ ...activity, status: 'succeeded', summary, files, durationMs });
      }
    }
    // 观察器只在分派时读取通知，不另存 SDK 原始事件。
    return false;
  });
  return subscription;
}

function readSelection(tool: ChatActivity['tool'], value: unknown, key?: string): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const args = record(JSON.parse(value));
    if (tool === 'read') return displayPath(args?.filePath, key, 180);
    const pattern = typeof args?.pattern === 'string' ? args.pattern.trim() : '';
    if (pattern && pattern.length <= 80
      && /^[\p{L}\p{M}\p{N}._*?[\]/ -]+$/u.test(pattern)
      && !pattern.startsWith('/') && !pattern.split('/').includes('..')
      && !/\b(?:sk-|bearer\b)/i.test(pattern) && (!key || !pattern.includes(key))) {
      return pattern;
    }
  } catch {
    // 模型可能返回不完整的 JSON，仍可显示工具名称。
  }
}

function displayPath(value: unknown, key?: string, limit = 512): string | undefined {
  const path = workspaceRelativePath(value);
  if (path && path.length <= limit && (!key || !path.includes(key))) return path;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function isTool(value: unknown): value is ChatActivity['tool'] {
  return value === 'read' || value === 'glob' || value === 'grep';
}
