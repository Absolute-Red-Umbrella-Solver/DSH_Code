import { delimiter, dirname, join, normalize } from 'node:path';
import { isToolCallId, type ToolApprovalOutcome } from '../../../shared/protocol/toolApproval.ts';
import {
  encodeWorkspaceCommandApproval, MAX_WORKSPACE_COMMAND_LENGTH, readWorkspaceCommandArgs, WORKSPACE_COMMAND_TOOL,
} from '../../../shared/protocol/workspaceCommand.ts';
import { createHarnessRedactor } from '../harnessDiagnostics.ts';
import { isLocalWorkspacePath, type WorkspaceFiles } from './workspaceFiles.ts';

const TIMEOUT_MS = 30_000;
const STOP_WAIT_MS = 4_000;
const STOP_GRACE_MS = 1_000;
const MAX_OUTPUT_BYTES = 8 * 1024;
const POWERSHELL_ENCODING = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;';
const CLEARED_ENV_NAMES = [
  'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
];

const commandErrors = {
  arguments: 'Use a single-line command, a workspace-relative working directory, and a justification.',
  directory: 'Use an existing, allowed workspace-relative directory for the command.',
  directoryChanged: 'The command working directory changed while approval was pending.',
  rejected: 'The command was not approved and did not run.',
  cancelled: 'Command approval was cancelled.',
  start: 'Cannot start or run the workspace command.',
  timeout: 'The workspace command timed out.',
  cleanup: 'The workspace command process tree could not be confirmed stopped.',
} as const;

class WorkspaceCommandError extends Error {}

type Invocation = {
  readonly agent?: { readonly session: object };
  readonly callId?: string;
  readonly signal: AbortSignal;
};
type Collect = { readonly maxBytes: number };
type CommandProcess = {
  readonly done: Promise<{ readonly exitCode: number | null }>;
  readonly collected: {
    readonly stdout?: { readFrom(offset: number): { readonly text: string; readonly lossy: boolean } };
    readonly stderr?: { readFrom(offset: number): { readonly text: string; readonly lossy: boolean } };
  };
  terminate(): void;
  waitForExit(signal: AbortSignal): Promise<boolean>;
};
type CommandSpec = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly graceMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: { readonly stdin: 'ignore'; readonly stdout: Collect; readonly stderr: Collect };
};
type CommandContext = {
  readonly approval: {
    request(input: {
      readonly agent: NonNullable<Invocation['agent']>;
      readonly callId: string;
      readonly toolName: typeof WORKSPACE_COMMAND_TOOL;
      readonly reason: string;
      readonly signal: AbortSignal;
    }): Promise<ToolApprovalOutcome>;
  };
  readonly subprocess: { spawn(spec: CommandSpec): CommandProcess };
};
type CommandResult = { readonly exitCode: number | null; readonly text: string };

/** 仅通过正式的 SDK 审批执行一次前台命令。文件权限由本机用户身份决定。 */
export function createWorkspaceCommandTool(ctx: CommandContext, files: WorkspaceFiles) {
  if (typeof ctx.approval?.request !== 'function' || typeof ctx.subprocess?.spawn !== 'function') {
    throw new WorkspaceCommandError('Workspace commands require the Harness approval and subprocess services.');
  }
  const shell = resolveShell();
  const redactCommand = createHarnessRedactor(process.env, { redactAssignments: false });
  const redactOutput = createHarnessRedactor(process.env);
  return {
    name: WORKSPACE_COMMAND_TOOL,
    description: `Run one foreground ${shell.dialect} command only after user approval. Commands run under the local user's permissions without a file or network sandbox. Timeout: 30 seconds.`,
    parameters: {
      type: 'object',
      required: ['command', 'justification'],
      additionalProperties: false,
      properties: {
        command: { type: 'string', description: `One line of ${shell.dialect}, at most ${MAX_WORKSPACE_COMMAND_LENGTH} characters.` },
        workdir: { type: 'string', description: 'Existing workspace-relative starting directory. Defaults to the workspace root.' },
        justification: { type: 'string', description: 'Explain why the user should approve this exact command.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['text', 'exitCode'],
        properties: { text: { type: 'string' }, exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] } },
      },
      render(_args: unknown, result: CommandResult) {
        return [{ type: 'text' as const, text: result.text }];
      },
      presentationMeta(_args: unknown, result: CommandResult) {
        return { exitCode: result.exitCode };
      },
    },
    async execute(value: unknown, { agent, callId, signal }: Invocation): Promise<CommandResult> {
      signal.throwIfAborted();
      const args = readWorkspaceCommandArgs(value);
      if (!args || !agent || !isToolCallId(callId) || redactCommand(args.command.text) !== args.command.text) {
        throw new WorkspaceCommandError(commandErrors.arguments);
      }
      const { command, justification } = args;
      const before = await inspectWorkingDirectory(files, command.directory);
      signal.throwIfAborted();
      const outcome = await ctx.approval.request({
        agent, callId, toolName: WORKSPACE_COMMAND_TOOL, reason: encodeWorkspaceCommandApproval(command, justification), signal,
      });
      signal.throwIfAborted();
      if (outcome !== 'allowed-once') {
        throw new WorkspaceCommandError(outcome === 'cancelled' ? commandErrors.cancelled : commandErrors.rejected);
      }
      const after = await inspectWorkingDirectory(files, command.directory, before);
      signal.throwIfAborted();
      return runCommand(ctx.subprocess, shell.argv(command.text), after.absolute, shell.env, signal, redactOutput);
    },
  };
}

async function inspectWorkingDirectory(
  files: WorkspaceFiles, directory: string, expected?: Awaited<ReturnType<WorkspaceFiles['inspectDirectory']>>,
) {
  try {
    return await files.inspectDirectory(directory, expected);
  } catch {
    throw new WorkspaceCommandError(expected ? commandErrors.directoryChanged : commandErrors.directory);
  }
}

function resolveShell() {
  if (process.platform !== 'win32') {
    return {
      dialect: 'Bash',
      argv: (command: string) => ['/bin/bash', '--noprofile', '--norc', '-c', command],
      env: commandEnvironment({}, ['/usr/bin', '/bin']),
    };
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isLocalWorkspacePath(systemRoot)) {
    throw new WorkspaceCommandError('Cannot locate Windows PowerShell.');
  }
  const system32 = join(systemRoot, 'System32');
  const executable = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    dialect: 'Windows PowerShell',
    // 先编码再作为单个参数传入，不让 Windows 的命令行拆分改变用户批准的字面命令。
    argv: (command: string) => [executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(`${POWERSHELL_ENCODING}\n${command}`, 'utf16le').toString('base64')],
    env: commandEnvironment({ SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: join(system32, 'cmd.exe'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD' }, [system32, systemRoot]),
  };
}

/** SDK 从父进程环境合并覆盖项。用 undefined 删除非白名单项，包括 SDK 单独附加的代理变量。 */
function commandEnvironment(system: NodeJS.ProcessEnv, systemPaths: readonly string[]): NodeJS.ProcessEnv {
  const configuredPaths = (process.env.DSH_CODE_COMMAND_PATH ?? '').split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.+)"$/u, '$1'))
    .filter((entry) => isLocalWorkspacePath(entry) && !/^\/\//u.test(entry) && !/["\x7f]/u.test(entry)
      && (process.platform !== 'win32' || !entry.slice(2).includes(':')))
    .map((entry) => normalize(entry));
  const paths = configuredPaths.length ? configuredPaths : [dirname(process.execPath), ...systemPaths];
  const retained = { ...system, PATH: [...new Set(paths)].join(delimiter) };
  const names = [...Object.keys(process.env), ...CLEARED_ENV_NAMES];
  const normalizeEnvName = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;
  const keep = new Set(Object.keys(retained).map(normalizeEnvName));
  return {
    ...Object.fromEntries(names.filter((name) => !keep.has(normalizeEnvName(name))).map((name) => [name, undefined])),
    ...retained,
  };
}

async function runCommand(
  subprocess: CommandContext['subprocess'], argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv,
  caller: AbortSignal, redact: (text: string) => string,
): Promise<CommandResult> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), TIMEOUT_MS);
  const signal = AbortSignal.any([caller, timeout.signal]);
  try {
    const collect = { maxBytes: MAX_OUTPUT_BYTES };
    const child = subprocess.spawn({
      argv, cwd, signal, env, graceMs: STOP_GRACE_MS, stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
    });
    const { exitCode } = await settleCommand(child, signal);
    signal.throwIfAborted();
    const status = exitCode === null ? 'Command exited without an exit code.' : `Exit code: ${exitCode}`;
    const stdout = presentOutput('stdout', child.collected.stdout?.readFrom(0), redact);
    const stderr = presentOutput('stderr', child.collected.stderr?.readFrom(0), redact);
    return { exitCode, text: [status, stdout, stderr].filter(Boolean).join('\n\n') };
  } catch (error) {
    if (error instanceof WorkspaceCommandError) throw error;
    caller.throwIfAborted();
    throw new WorkspaceCommandError(timeout.signal.aborted ? commandErrors.timeout : commandErrors.start);
  } finally {
    clearTimeout(timer);
  }
}

/** 直接子进程退出后仍回收其运行范围，包括命令自行启动的后代。 */
async function settleCommand(child: CommandProcess, signal: AbortSignal) {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([child.done, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      child.terminate();
      if (!await child.waitForExit(AbortSignal.timeout(STOP_WAIT_MS))) throw new WorkspaceCommandError(commandErrors.cleanup);
    } catch {
      throw new WorkspaceCommandError(commandErrors.cleanup);
    }
  }
}

function presentOutput(
  stream: 'stdout' | 'stderr', output: { readonly text: string; readonly lossy: boolean } | undefined,
  redact: (text: string) => string,
): string | undefined {
  if (!output?.text && !output?.lossy) return;
  const bytes = Buffer.from(output.text.replace(/[^\r\n]+/gu, redact), 'utf8');
  const clipped = bytes.length > MAX_OUTPUT_BYTES;
  const text = clipped ? bytes.subarray(-MAX_OUTPUT_BYTES).toString('utf8').replace(/^\uFFFD+/u, '') : bytes.toString('utf8');
  return `${stream}${clipped || output.lossy ? ' (truncated)' : ''}:\n${text}`;
}
