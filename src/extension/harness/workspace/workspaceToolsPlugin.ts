import { writeFile } from 'node:fs/promises';
import { WorkspaceFiles, WorkspaceToolError, WORKSPACE_TOOL_TIMEOUT_MESSAGE } from './workspaceFiles.ts';
import { glob, grep, MAX_READ_LINES, read, type WorkspaceToolArgs, type WorkspaceToolResult } from './workspaceToolOperations.ts';
import { installWorkspaceWritePolicy, type WorkspaceWriteContext } from './workspaceWritePolicy.ts';
import { TurnSnapshotJournal } from '../snapshots/turnSnapshots.ts';
import { WorkspaceReadVersions } from './workspaceReadVersions.ts';
import { createWorkspaceWriteActivityLog } from './workspaceWriteActivity.ts';
import { readWorkspaceVersionFile, writeWorkspaceVersionFile } from './workspaceVersionFile.ts';
import { createWorkspaceCommandTool } from './workspaceCommandTool.ts';

type Operation = (
  files: WorkspaceFiles, args: WorkspaceToolArgs, signal: AbortSignal, versions?: WorkspaceReadVersions,
) => Promise<WorkspaceToolResult>;
type Parameter = { readonly type: 'string' | 'integer'; readonly description: string };
type ToolDefinition = ReturnType<typeof buildTool> | ReturnType<typeof createWorkspaceCommandTool>;
type ToolContext = WorkspaceWriteContext & Parameters<typeof createWorkspaceCommandTool>[0]
  & { readonly tools: { register(definition: ToolDefinition): () => void } };
const TOOL_TIMEOUT_MS = 8_000;

/** 注册只读工具，以及用户在本轮显式启用的写入和命令工具。 */
export async function apply(ctx: ToolContext): Promise<void> {
  const { DSH_CODE_WORKSPACE_ROOT: root, DSH_CODE_WORKSPACE_READY: ready } = process.env;
  if (!root || !ready) throw new Error('dsh-code-workspace-tools: workspace launch settings are missing.');
  const files = await WorkspaceFiles.open(root);
  const writable = process.env.DSH_CODE_WORKSPACE_WRITE === '1';
  const versions = new WorkspaceReadVersions({
    previous: await readWorkspaceVersionFile(ready),
    persist: (entries) => writeWorkspaceVersionFile(ready, entries),
    resumed: process.env.DSH_CODE_WORKSPACE_RESUME === '1',
  });
  if (writable) {
    const { DSH_CODE_SNAPSHOT_ROOT: snapshotRoot, DSH_CODE_SNAPSHOT_ID: reviewId } = process.env;
    if (!snapshotRoot || !reviewId) throw new Error('dsh-code-workspace-tools: snapshot launch settings are missing.');
    const journal = await TurnSnapshotJournal.open(snapshotRoot, reviewId, root);
    installWorkspaceWritePolicy(ctx, files, versions, {
      journal,
      activity: createWorkspaceWriteActivityLog(ready),
    });
  }
  const path = { type: 'string', description: 'Search directory relative to the workspace. Use the smallest relevant directory. Defaults to the root.' } as const;
  ctx.tools.register(buildTool(files, 'read', 'Read a UTF-8 workspace file with 1-based line numbers.', {
    filePath: { type: 'string', description: 'Workspace-relative file path.' },
    offset: { type: 'integer', description: 'First line, 1 based. Defaults to 1.' },
    limit: { type: 'integer', description: `Maximum lines, up to ${MAX_READ_LINES}.` },
  }, ['filePath'], read, versions));
  ctx.tools.register(buildTool(files, 'glob', 'Find workspace file paths by glob. Use read directly if the file path is already known.', {
    pattern: { type: 'string', description: 'Glob relative to the search directory, such as src/*.ts.' }, path,
  }, ['pattern'], glob));
  ctx.tools.register(buildTool(files, 'grep', 'Search workspace files for literal text and return file paths and line numbers.', {
    pattern: { type: 'string', description: 'Literal, case-sensitive search text.' }, path,
    include: { type: 'string', description: 'Optional glob that filters filenames.' },
  }, ['pattern'], grep, versions));
  if (process.env.DSH_CODE_WORKSPACE_COMMAND === '1') {
    ctx.tools.register(createWorkspaceCommandTool(ctx, files));
  }
  // SDK 握手成功后由 worker 检查，防止插件加载失败时实际以空工具集提交。
  await writeFile(ready, '', { flag: 'wx' });
}

function buildTool(
  files: WorkspaceFiles, name: 'read' | 'glob' | 'grep', description: string,
  properties: Readonly<Record<string, Parameter>>, required: readonly string[], operation: Operation,
  versions?: WorkspaceReadVersions,
) {
  return {
    name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['text', 'files'],
        properties: { text: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
      },
      render(_args: unknown, value: WorkspaceToolResult) {
        return [{ type: 'text' as const, text: value.text }];
      },
      presentationMeta(_args: unknown, value: WorkspaceToolResult) {
        return { count: value.files.length, files: value.files.slice(0, 20) };
      },
    },
    async execute(value: unknown, { signal }: { readonly signal: AbortSignal }): Promise<WorkspaceToolResult> {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new WorkspaceToolError('Tool arguments must be an object.');
      }
      const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(TOOL_TIMEOUT_MS)]);
      try {
        const result = await operation(files, value as WorkspaceToolArgs, boundedSignal, versions);
        await versions?.flush();
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof WorkspaceToolError) throw error;
        if (boundedSignal.aborted) throw new WorkspaceToolError(WORKSPACE_TOOL_TIMEOUT_MESSAGE);
        throw new WorkspaceToolError('Cannot access the requested workspace file or directory.');
      }
    },
  };
}
