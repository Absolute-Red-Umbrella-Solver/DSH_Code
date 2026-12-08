import {
  MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles, WorkspaceToolError, sameMutationTarget,
  sameWorkspaceFileVersion, workspaceRelativePath, type WorkspaceMutationTarget,
} from './workspaceFiles.ts';
import { projectChatWriteChange, type ChatWriteChange } from '../../../shared/protocol/toolActivity.ts';
import { countChangedLines } from '../snapshots/changedLines.ts';
import { WorkspaceReadVersions } from './workspaceReadVersions.ts';

const MAX_FILES_PER_TURN = 10;
const MAX_JUSTIFICATION_LENGTH = 320;
const BINARY_OR_INVALID_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uD800-\uDFFF]/u;

type WriteTool = 'write' | 'edit';
type Execution = {
  readonly name: string;
  readonly callId?: string;
  readonly arguments: unknown;
  readonly token: symbol;
  readonly signal: AbortSignal;
  readonly agent?: { readonly session: object };
};
type FsTarget = { readonly targetKey: string; readonly displayPath: string };
type Freshness = { readonly version: string };
type WriteIntent = { readonly kind: 'createIfAbsent' } | ({ readonly kind: 'replaceIfVersion' } & Freshness);
type ReadyDecision =
  | { readonly kind: 'allow' | 'cancel' }
  | { readonly kind: 'deny'; readonly reason: string };
type MutationPlan = {
  readonly tool: WriteTool;
  readonly path: string;
  readonly target: WorkspaceMutationTarget;
  readonly version?: string;
  readonly session: object;
  readonly original?: string;
  readonly expectedAfter: string;
  intentGranted?: true;
  observedVersion?: string;
};
type PostDecision = { readonly kind: 'accept' }
  | { readonly kind: 'block'; readonly feedback: readonly { readonly type: 'text'; readonly text: string }[] };
type ToolResult = { readonly isError: boolean };
type WriteRecording = {
  readonly journal: {
    prepare(path: string, original: string | undefined, expectedAfter: string): Promise<unknown>;
    record(path: string, after: string, target: WorkspaceMutationTarget): Promise<unknown>;
  };
  activity(callId: string, path: string, change: ChatWriteChange): Promise<void>;
};

/** 锁定版 Cordis 中原生写工具使用的执行及文件意图接口。 */
export type WorkspaceWriteContext = {
  readonly fs: {
    readonly sandboxMode?: string;
    stat(target: FsTarget, signal: AbortSignal): Promise<Freshness | undefined>;
  };
  readonly sandboxPolicy: { resolve(request: { readonly session: object }): { readonly mode: string } };
  readonly tools: { guard(guard: (execution: Execution) => string | undefined): () => void };
  on(event: 'tools/pre-execute',
    listener: (execution: Execution, next: () => Promise<ReadyDecision>) => Promise<ReadyDecision>): void;
  on(event: 'tools/post-execute',
    listener: (execution: Execution, result: ToolResult, next: () => Promise<PostDecision>) => Promise<PostDecision>): void;
  on(event: 'tools/result', listener: (execution: Execution) => undefined): void;
  on(event: 'fs/observed',
    listener: (target: FsTarget, observation: unknown, actor: unknown) => undefined): void;
  on(event: 'fs/write-intent', listener: (target: FsTarget, actor: unknown) => Promise<WriteIntent>): void;
  on(event: 'fs/edit-intent', listener: (target: FsTarget, actor: unknown) => Promise<Freshness>): void;
};

/** 每次 SDK 进程只处理一轮，限制写入目标并沿用原生写入和一次性审批。 */
export function installWorkspaceWritePolicy(
  ctx: WorkspaceWriteContext, files: WorkspaceFiles, versions = new WorkspaceReadVersions(), recording?: WriteRecording,
): void {
  if (ctx.fs?.sandboxMode !== 'read-only' || typeof ctx.sandboxPolicy?.resolve !== 'function') {
    throw new WorkspaceToolError('Workspace writes require the read-only standing sandbox.');
  }
  const pending = new Map<symbol, MutationPlan>();
  const changedTargets = new Set<string>();
  let asking: symbol | undefined;
  let recordingFailed = false;
  ctx.on('tools/pre-execute', async (execution, next) => {
    if (execution.name === 'ask_user_question') {
      if (changedTargets.size || asking) {
        return { kind: 'deny', reason: 'Ask for clarification before starting any workspace write in this turn.' };
      }
      asking = execution.token;
      return next();
    }
    if (!isWriteTool(execution.name)) return next();
    if (asking || recordingFailed) {
      return { kind: 'deny', reason: asking
        ? 'Wait for the user to answer the clarification before writing.'
        : 'The last change could not be verified for review. End this turn without further writes.' };
    }
    try {
      const session = execution.agent?.session;
      if (!session) throw new WorkspaceToolError('Workspace writes require an active read-only session.');
      requireReadOnlySession(session);
      const plan = await prepareMutation(files, ctx.fs, versions, execution, execution.name, session);
      if (exceedsFileBudget(changedTargets, plan.target.absolute)) return { kind: 'deny', reason: fileBudgetMessage() };
      pending.set(execution.token, plan);
    } catch (error) {
      if (execution.signal.aborted) return { kind: 'cancel' };
      return { kind: 'deny', reason: error instanceof WorkspaceToolError
        ? error.message : 'Cannot access a regular target in an existing workspace directory.' };
    }
    return next();
  });
  // 若扩展的异步校验未登记调用，则原生工具不能进入审批或执行。
  ctx.tools.guard((execution) => isWriteTool(execution.name) && !pending.has(execution.token)
    ? 'Workspace write validation is unavailable.' : undefined);
  // 该通知只在原生后端确认落盘后发出。即使随后停止，仍须记录已写入的版本。
  ctx.on('fs/observed', (target, observation, actor) => {
    const token = executionToken(actor);
    const plan = token ? pending.get(token) : undefined;
    if (plan?.intentGranted && target.targetKey === plan.target.absolute && observation
      && typeof observation === 'object' && 'kind' in observation && observation.kind === 'present'
      && 'version' in observation && typeof observation.version === 'string') {
      plan.observedVersion = observation.version;
    }
    return undefined;
  });
  ctx.on('tools/post-execute', async (execution, result, next) => {
    const plan = pending.get(execution.token);
    if (!plan?.intentGranted || !plan.observedVersion && result.isError) return next();
    try {
      await recordMutation(plan, execution.callId);
    } catch {
      recordingFailed = true;
      return {
        kind: 'block',
        feedback: [{
          type: 'text',
          text: 'The file operation completed, but its resulting version could not be verified for review. Do not retry automatically.',
        }],
      };
    }
    return next();
  });
  ctx.on('tools/result', (execution) => {
    pending.delete(execution.token);
    if (asking === execution.token) asking = undefined;
    return undefined;
  });
  ctx.on('fs/write-intent', async (target, actor) => {
    const plan = await consumeIntent('write', target, actor);
    return plan.version === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: plan.version };
  });
  ctx.on('fs/edit-intent', async (target, actor) => {
    const { version } = await consumeIntent('edit', target, actor);
    if (version === undefined) throw new WorkspaceToolError('Edit requires an existing file.');
    return { version };
  });

  function requireReadOnlySession(session: object): void {
    if (ctx.sandboxPolicy.resolve({ session }).mode !== 'read-only') {
      throw new WorkspaceToolError('Workspace writes require a read-only session before each approval.');
    }
  }

  // 原生工具在批准后才请求写入意图。绑定原调用及校验前的目标，防止批准后换路径。
  async function consumeIntent(tool: WriteTool, target: FsTarget, actor: unknown): Promise<MutationPlan> {
    if (!actor || typeof actor !== 'object' || !('token' in actor) || typeof actor.token !== 'symbol'
      || !('signal' in actor) || !(actor.signal instanceof AbortSignal)) {
      throw new WorkspaceToolError('A validated write call is required.');
    }
    const plan = pending.get(actor.token);
    if (!plan || plan.intentGranted || plan.tool !== tool || target.targetKey !== plan.target.absolute
      || target.displayPath !== plan.target.absolute) {
      throw new WorkspaceToolError('The approved workspace target changed.');
    }
    const current = await files.inspectMutation(plan.path).catch(() => undefined);
    actor.signal.throwIfAborted();
    requireReadOnlySession(plan.session);
    await versions.flush();
    actor.signal.throwIfAborted();
    if (!current || !sameMutationTarget(plan.target, current)) {
      throw new WorkspaceToolError('The workspace file or directory changed while approval was pending.');
    }
    if (exceedsFileBudget(changedTargets, current.absolute)) throw new WorkspaceToolError(fileBudgetMessage());
    if (recording) {
      try {
        await recording.journal.prepare(plan.path, plan.original, plan.expectedAfter);
      } catch {
        throw new WorkspaceToolError('Cannot save the pre-write snapshot. The workspace file was not changed.');
      }
      const checked = await files.inspectMutation(plan.path).catch(() => undefined);
      if (!checked || !sameMutationTarget(current, checked)) {
        throw new WorkspaceToolError('The workspace file or directory changed after approval.');
      }
      actor.signal.throwIfAborted();
      requireReadOnlySession(plan.session);
    }
    plan.intentGranted = true;
    changedTargets.add(current.absolute);
    return plan;
  }

  async function recordMutation(plan: MutationPlan, callId: string | undefined): Promise<void> {
    if (!plan.observedVersion) throw new WorkspaceToolError('Write verification is unavailable.');
    const signal = AbortSignal.timeout(8_000);
    const { path, expectedAfter, original, target } = plan;
    const read = await files.readVersioned(path, signal);
    const version = await ctx.fs.stat({ targetKey: target.absolute, displayPath: target.absolute }, signal);
    const after = await files.inspectMutation(path);
    // 原生版本和实际内容均须吻合，避免把批准后的其他进程修改归到这一轮。
    if (version?.version !== plan.observedVersion || read.text !== expectedAfter || !after.stats
      || !sameWorkspaceFileVersion(read.stats, after.stats) || !sameParentDirectory(target, after)) {
      throw new WorkspaceToolError('The workspace file changed before its written version could be verified.');
    }
    await recording?.journal.record(path, read.text, after);
    versions.recordWrite(path, read);
    if (callId && recording) {
      const change = projectChatWriteChange(original === undefined ? 'create' : 'update', countChangedLines(original, read.text));
      await recording.activity(callId, path, change).catch(() => {});
    }
    await versions.flush();
  }
}

async function prepareMutation(
  files: WorkspaceFiles, fs: WorkspaceWriteContext['fs'], versions: WorkspaceReadVersions,
  execution: Execution, tool: WriteTool, session: object,
): Promise<MutationPlan> {
  const { arguments: args, signal } = execution;
  signal.throwIfAborted();
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new WorkspaceToolError('Write tool arguments must be an object.');
  }
  const { file_path, sandbox_permissions, justification, content, old_string, new_string, replace_all } =
    args as Record<string, unknown>;
  const path = workspaceRelativePath(file_path);
  if (!path || (process.platform !== 'win32' && typeof file_path === 'string' && file_path.includes('\\'))) {
    throw new WorkspaceToolError('Use an allowed workspace-relative file path with / separators.');
  }
  if (sandbox_permissions !== 'workspace-write' || typeof justification !== 'string' || !justification.trim()
    || justification.length > MAX_JUSTIFICATION_LENGTH || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(justification)) {
    throw new WorkspaceToolError('Set sandbox_permissions to "workspace-write" and provide a brief single-line justification.');
  }
  const target = await files.inspectMutation(path);
  const read = target.stats ? await files.readVersioned(path, signal) : undefined;
  versions.assertFresh(path, read);
  const original = read?.text;
  const expectedAfter = tool === 'write' ? validateWrite(original, content)
    : validateEdit(original, old_string, new_string, replace_all);

  const current = await fs.stat({ targetKey: target.absolute, displayPath: target.absolute }, signal);
  const checked = await files.inspectMutation(path);
  signal.throwIfAborted();
  if (!sameMutationTarget(target, checked) || Boolean(target.stats) !== Boolean(current)
    || (current && !current.version)) {
    throw new WorkspaceToolError('The workspace file or directory changed while it was checked.');
  }
  return { tool, path, target, version: current?.version, session, original, expectedAfter };
}

function executionToken(actor: unknown): symbol | undefined {
  if (actor && typeof actor === 'object' && 'token' in actor && typeof actor.token === 'symbol') return actor.token;
}

function sameParentDirectory(first: WorkspaceMutationTarget, second: WorkspaceMutationTarget): boolean {
  return sameMutationTarget({ ...first, stats: undefined }, { ...second, stats: undefined });
}

function isWriteTool(name: string): name is WriteTool {
  return name === 'write' || name === 'edit';
}

function exceedsFileBudget(paths: Set<string>, absolute: string): boolean {
  return !paths.has(absolute) && paths.size >= MAX_FILES_PER_TURN;
}

function fileBudgetMessage(): string {
  return `A turn can change at most ${MAX_FILES_PER_TURN} distinct workspace files.`;
}

function validateWrite(original: string | undefined, value: unknown): string {
  const content = checkedText(value);
  const oldStyle = original === undefined ? undefined : lineEndingStyle(original);
  const newStyle = lineEndingStyle(content);
  if (oldStyle && newStyle && oldStyle !== newStyle) {
    throw new WorkspaceToolError('Preserve the existing file line endings in write content.');
  }
  return content;
}

function validateEdit(original: string | undefined, oldValue: unknown, newValue: unknown, replaceAll: unknown): string {
  if (original === undefined) throw new WorkspaceToolError('Edit requires an existing file.');
  if (replaceAll !== undefined && typeof replaceAll !== 'boolean') {
    throw new WorkspaceToolError('replace_all must be a boolean.');
  }
  const style = lineEndingStyle(original);
  if (style === 'CRLF' && !original.slice(0, 4096).includes('\r\n')) {
    throw new WorkspaceToolError('Cannot preserve this file line-ending style with the installed SDK.');
  }
  const source = original.replaceAll('\r\n', '\n');
  const before = checkedText(oldValue).replaceAll('\r\n', '\n');
  const after = checkedText(newValue).replaceAll('\r\n', '\n');
  if (!before || before === after) throw new WorkspaceToolError('Provide non-empty old_string and a different replacement.');
  if (after.includes('\r')) throw new WorkspaceToolError('Unsupported replacement line endings.');
  let matches = 0;
  for (let index = source.indexOf(before); index !== -1; index = source.indexOf(before, index + before.length)) {
    if (index === 0 && after.startsWith('\uFEFF')) {
      throw new WorkspaceToolError('UTF-8 BOM files are not supported for workspace writes.');
    }
    matches++;
  }
  if (matches === 0) throw new WorkspaceToolError('old_string was not found in the workspace file.');
  if (matches > 1 && !replaceAll) throw new WorkspaceToolError('old_string must match exactly once unless replace_all is true.');
  // 原生编辑按非重叠匹配及原换行形式写回。只计算体积，避免扩张过大的字符串。
  const writeBytes = (text: string) => Buffer.byteLength(text) + (style === 'CRLF' ? countNewlines(text) : 0);
  if (writeBytes(source) + matches * (writeBytes(after) - writeBytes(before)) > MAX_WORKSPACE_FILE_BYTES) {
    throw new WorkspaceToolError('The edited file would exceed the 1 MiB text limit.');
  }
  const replaced = source.split(before).join(after);
  return style === 'CRLF' ? replaced.replaceAll('\n', '\r\n') : replaced;
}

function checkedText(value: unknown): string {
  if (typeof value !== 'string' || BINARY_OR_INVALID_TEXT.test(value)) {
    throw new WorkspaceToolError('Only valid UTF-8 text is supported.');
  }
  if (Buffer.byteLength(value) > MAX_WORKSPACE_FILE_BYTES) throw new WorkspaceToolError('Text exceeds the 1 MiB limit.');
  return value;
}

function lineEndingStyle(text: string): 'CRLF' | 'LF' | undefined {
  if (text.startsWith('\uFEFF')) throw new WorkspaceToolError('UTF-8 BOM files are not supported for workspace writes.');
  if (/\r(?!\n)/u.test(text) || text.includes('\r\n') && /(^|[^\r])\n/u.test(text)) {
    throw new WorkspaceToolError('Mixed or lone-CR line endings are not supported for workspace writes.');
  }
  return text.includes('\r\n') ? 'CRLF' : text.includes('\n') ? 'LF' : undefined;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') count++;
  return count;
}
