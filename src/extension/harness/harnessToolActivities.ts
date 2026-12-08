import { randomUUID } from 'node:crypto';
import type { HarnessClient } from '@deepseek-ai/dsh-sdk-client';
import type { ChatActivity } from '../../shared/protocol/chat.ts';
import { MAX_TURN_ACTIVITIES, isWorkspaceCommandExitCode, isWriteActivity } from '../../shared/protocol/toolActivity.ts';
import { WORKSPACE_COMMAND_TOOL } from '../../shared/protocol/workspaceCommand.ts';
import { WORKSPACE_TOOL_TIMEOUT_MESSAGE, workspaceRelativePath } from './workspace/workspaceFiles.ts';
import { isActivityCallId, readWorkspaceWriteActivity } from './workspace/workspaceWriteActivity.ts';

const toolNames = {
  read: '读取文件',
  glob: '查找文件',
  grep: '搜索内容',
  write: '写入文件',
  edit: '编辑文件',
  [WORKSPACE_COMMAND_TOOL]: '执行命令',
} as const;

/** 观察当前轮的工具通知，投影为有限的元数据。工具正文和原始错误留在 SDK 内。 */
export function observeHarnessActivities(
  client: HarnessClient, sessionId: string, publish: (activity: ChatActivity) => void,
  observe?: (event: unknown) => void,
  workspaceReady?: string,
) {
  const pending = new Map<string, { activity: ChatActivity; start: number }>();
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  let readCalls = 0;
  let writeCalls = 0;
  let commandCalls = 0;
  const subscription = client.subscribe((notification) => {
    if (notification.method !== 'session.event' || notification.params.sessionId !== sessionId) return false;
    const event = record(notification.params.event);
    observe?.(event);
    const data = record(event?.data);
    if (!data) return false;

    if (event?.type === 'tool/call') {
      const callId = data.callId;
      const tool = data.name;
      if (!isTool(tool) || !isActivityCallId(callId) || pending.has(callId)) return false;
      const writing = isWriteActivity(tool);
      if ((writing ? writeCalls : tool === WORKSPACE_COMMAND_TOOL ? commandCalls : readCalls) >= MAX_TURN_ACTIVITIES) return false;
      if (writing) writeCalls++;
      else if (tool === WORKSPACE_COMMAND_TOOL) commandCalls++;
      else readCalls++;
      const selected = tool === WORKSPACE_COMMAND_TOOL ? undefined : readSelection(tool, data.arguments, key);
      const activity: ChatActivity = {
        id: randomUUID(),
        tool,
        status: 'running',
        summary: selected ? `${toolNames[tool]} · ${shortLabel(selected)}` : toolNames[tool],
        ...(selected && (tool === 'read' || writing) && { files: [selected] }),
      };
      pending.set(callId, { activity, start: performance.now() });
      publish(activity);
    } else if (event?.type === 'tool/result') {
      const message = record(data.message);
      const callId = message?.toolCallId;
      if (!isActivityCallId(callId)) return false;
      const entry = pending.get(callId);
      if (!entry) return false;
      pending.delete(callId);
      const { activity, start } = entry;
      const durationMs = Math.round(performance.now() - start);
      if (isWriteActivity(activity.tool)) {
        const recorded = confirmedWrite(callId, activity, durationMs);
        if (recorded) publish(recorded);
        else if (message?.isError === true) {
          publish({ ...activity, status: 'failed', durationMs, reason: writeFailureReason(data.error, message.content) });
        } else {
          publish({ ...activity, status: 'succeeded', durationMs, reason: '写入已完成，增删行数不可用。' });
        }
      } else if (activity.tool === WORKSPACE_COMMAND_TOOL) {
        const exitCode = record(data.meta)?.exitCode;
        if (isWorkspaceCommandExitCode(exitCode)) {
          publish({ ...activity, status: exitCode === 0 ? 'succeeded' : 'failed', durationMs, exitCode });
        } else {
          publish({ ...activity, status: 'failed', durationMs, reason: commandFailureReason(message?.content) });
        }
      } else if (message?.isError === true) {
        publish({ ...activity, status: 'failed', durationMs, reason: readFailureReason(activity.tool, message.content) });
      } else {
        const meta = record(data.meta);
        const files = Array.isArray(meta?.files) ? meta.files.slice(0, 20)
          .map((value: unknown) => displayPath(activity.tool, value, key))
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
  return {
    close: () => subscription.close(),
    /** CLI 已关闭时结算来不及发送结果通知、但已验证落盘的写入。 */
    publishCompletedWrites() {
      for (const [callId, { activity, start }] of pending) {
        if (!isWriteActivity(activity.tool)) continue;
        const recorded = confirmedWrite(callId, activity, Math.round(performance.now() - start));
        if (!recorded) continue;
        pending.delete(callId);
        publish(recorded);
      }
    },
  };

  function confirmedWrite(callId: string, activity: ChatActivity, durationMs: number): ChatActivity | undefined {
    const written = workspaceReady ? readWorkspaceWriteActivity(workspaceReady, callId) : undefined;
    const path = displayPath(activity.tool, written?.path, key);
    if (written && path && (!activity.files?.length || activity.files[0] === path)) {
      return { ...activity, status: 'succeeded', durationMs, files: [path], change: written.change };
    }
  }
}

function readSelection(tool: ChatActivity['tool'], value: unknown, key?: string): string | undefined {
  if (typeof value === 'string' && value.length > (isWriteActivity(tool) ? 8 * 1024 * 1024 : 4096)) return;
  try {
    const args = record(typeof value === 'string' ? JSON.parse(value) : value);
    if (tool === 'read') return displayPath(tool, args?.filePath, key);
    if (isWriteActivity(tool)) return displayPath(tool, args?.file_path, key);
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

function shortLabel(value: string): string {
  return value.length <= 180 ? value : `...${value.slice(-177)}`;
}

/** 只按已知结果分类，不把原生错误中的绝对路径和参数发给界面。 */
function writeFailureReason(error: unknown, content: unknown): string {
  const code = record(error)?.code;
  const detail = toolErrorText(content);
  if (/changed after the model wrote it/u.test(detail)) return '目标在本轮写入后又有修改，请开启新一轮再编辑。';
  if (code === 'FS_STALE_VERSION' || /file(?: or directory)? changed (?:since|while|after|before)/iu.test(detail)) {
    return '目标在读取或审批后已修改，请重新读取。';
  }
  if (/read the existing workspace file before editing/iu.test(detail)) return '请先读取已有文件，再申请写入。';
  if (/old_string was not found/iu.test(detail)) return '没有找到要替换的内容，请重新读取文件。';
  if (/old_string must match exactly once/iu.test(detail)) return '找到了多处相同内容，请缩小编辑范围。';
  if (/workspace-relative file path|only canonical regular files/iu.test(detail)) return '请使用工作区内允许写入的普通文件。';
  if (/pre-write snapshot/u.test(detail)) return '保存写入前的快照失败，文件未修改。';
  if (/resulting version could not be verified/u.test(detail)) return '无法确认写入后的文件版本。';
  if (code === 'APPROVAL_REJECTED' || code === 'SANDBOX_ESCALATION_REJECTED'
    || /(?:escalation|approval).*rejected|user rejected escalating/iu.test(detail)) return '本次写入未获批准。';
  if (code === 'SANDBOX_ESCALATION_CANCELLED' || /approval for escalating.*cancelled/iu.test(detail)) {
    return '本次写入审批已取消。';
  }
  return '无法完成请求的工作区写入。';
}

function readFailureReason(tool: 'read' | 'glob' | 'grep', content: unknown): string {
  if (toolErrorText(content) === `Error: ${WORKSPACE_TOOL_TIMEOUT_MESSAGE}`) {
    return tool === 'read' ? '读取文件超时，请重试。' : '工作区搜索超时，请缩小目录或匹配范围。';
  }
  return '无法完成请求的工作区操作。';
}

function commandFailureReason(content: unknown): string {
  const detail = toolErrorText(content);
  if (/approval.*(?:declined|denied|rejected)|not approved/iu.test(detail)) return '本次命令未获批准。';
  if (/approval was cancelled/iu.test(detail)) return '本次命令审批已取消。';
  if (/timed out|execution time limit/iu.test(detail)) return '命令执行超时。';
  if (/directory changed/iu.test(detail)) return '工作目录在审批期间发生变化，命令未执行。';
  if (/workspace-relative directory/iu.test(detail)) return '请指定工作区内的现有目录。';
  if (/could not be confirmed stopped/iu.test(detail)) return '未能确认命令进程已退出。';
  return '无法完成请求的命令。';
}

function toolErrorText(content: unknown): string {
  const line = Array.isArray(content) && content.length === 1 ? record(content[0])?.text : undefined;
  return typeof line === 'string' && line.length <= 1_024 ? line : '';
}

function displayPath(tool: ChatActivity['tool'], value: unknown, key?: string): string | undefined {
  const path = workspaceRelativePath(value);
  if (path && (isWriteActivity(tool) || path.length <= 512) && (!key || !path.includes(key))) return path;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function isTool(value: unknown): value is ChatActivity['tool'] {
  return typeof value === 'string' && Object.hasOwn(toolNames, value);
}
