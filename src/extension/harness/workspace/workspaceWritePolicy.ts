import {
  MAX_WORKSPACE_FILE_BYTES, WorkspaceFiles, WorkspaceToolError, sameMutationTarget, workspaceRelativePath,
  type WorkspaceMutationTarget,
} from './workspaceFiles.ts';

const MAX_FILES_PER_TURN = 10;
const MAX_JUSTIFICATION_LENGTH = 320;
const BINARY_OR_INVALID_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uD800-\uDFFF]/u;

type WriteTool = 'write' | 'edit';
type Execution = {
  readonly name: string;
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
  on(event: 'tools/result', listener: (execution: Execution) => undefined): void;
  on(event: 'fs/write-intent', listener: (target: FsTarget, actor: unknown) => Promise<WriteIntent>): void;
  on(event: 'fs/edit-intent', listener: (target: FsTarget, actor: unknown) => Promise<Freshness>): void;
};

/** 每次 SDK 进程只处理一轮，限制写入目标并沿用原生写入和一次性审批。 */
export function installWorkspaceWritePolicy(ctx: WorkspaceWriteContext, files: WorkspaceFiles): void {
  if (ctx.fs?.sandboxMode !== 'read-only' || typeof ctx.sandboxPolicy?.resolve !== 'function') {
    throw new WorkspaceToolError('Workspace writes require the read-only standing sandbox.');
  }
  const pending = new Map<symbol, MutationPlan>();
  const changedTargets = new Set<string>();
  ctx.on('tools/pre-execute', async (execution, next) => {
    if (!isWriteTool(execution.name)) return next();
    try {
      const session = execution.agent?.session;
      if (!session) throw new WorkspaceToolError('Workspace writes require an active read-only session.');
      requireReadOnlySession(session);
      const plan = await prepareMutation(files, ctx.fs, execution, execution.name, session);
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
  ctx.on('tools/result', (execution) => {
    pending.delete(execution.token);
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
    pending.delete(actor.token);
    if (!plan || plan.tool !== tool || target.targetKey !== plan.target.absolute || target.displayPath !== plan.target.absolute) {
      throw new WorkspaceToolError('The approved workspace target changed.');
    }
    const current = await files.inspectMutation(plan.path).catch(() => undefined);
    actor.signal.throwIfAborted();
    requireReadOnlySession(plan.session);
    if (!current || !sameMutationTarget(plan.target, current)) {
      throw new WorkspaceToolError('The workspace file or directory changed while approval was pending.');
    }
    if (exceedsFileBudget(changedTargets, current.absolute)) throw new WorkspaceToolError(fileBudgetMessage());
    changedTargets.add(current.absolute);
    return plan;
  }
}

async function prepareMutation(
  files: WorkspaceFiles, fs: WorkspaceWriteContext['fs'], execution: Execution, tool: WriteTool, session: object,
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
  const original = target.stats ? await files.readForMutation(path, signal) : undefined;
  if (tool === 'write') validateWrite(original, content);
  else validateEdit(original, old_string, new_string, replace_all);

  const current = await fs.stat({ targetKey: target.absolute, displayPath: target.absolute }, signal);
  const checked = await files.inspectMutation(path);
  signal.throwIfAborted();
  if (!sameMutationTarget(target, checked) || Boolean(target.stats) !== Boolean(current)
    || (current && !current.version)) {
    throw new WorkspaceToolError('The workspace file or directory changed while it was checked.');
  }
  return { tool, path, target, version: current?.version, session };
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

function validateWrite(original: string | undefined, value: unknown): void {
  const content = checkedText(value);
  const oldStyle = original === undefined ? undefined : lineEndingStyle(original);
  const newStyle = lineEndingStyle(content);
  if (oldStyle && newStyle && oldStyle !== newStyle) {
    throw new WorkspaceToolError('Preserve the existing file line endings in write content.');
  }
}

function validateEdit(original: string | undefined, oldValue: unknown, newValue: unknown, replaceAll: unknown): void {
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
