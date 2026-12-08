import { normalizeWorkspaceRelativePath } from './chatLinks.ts';

export const WORKSPACE_COMMAND_TOOL = 'run_command';
export const MAX_WORKSPACE_COMMAND_LENGTH = 2_000;
export const MAX_WORKSPACE_COMMAND_REASON_LENGTH = 320;

export type WorkspaceCommand = { readonly text: string; readonly directory: string };
type WorkspaceCommandApproval = {
  readonly command: WorkspaceCommand;
  readonly justification: string;
};

const APPROVAL_PREFIX = 'dsh-code:run-command:';
const MAX_APPROVAL_LENGTH = 8_192;

export function readWorkspaceCommand(value: unknown): WorkspaceCommand | undefined {
  const command = asRecord(value);
  if (!command || !isSingleLine(command.text, MAX_WORKSPACE_COMMAND_LENGTH)) return;
  const directory = command.directory === '.' ? '.' : normalizeWorkspaceRelativePath(command.directory);
  if (directory) return { text: command.text, directory };
}

export function readWorkspaceCommandArgs(value: unknown): WorkspaceCommandApproval | undefined {
  const args = asRecord(value);
  if (!args || !isSingleLine(args.justification, MAX_WORKSPACE_COMMAND_REASON_LENGTH)) return;
  const command = readWorkspaceCommand({ text: args.command, directory: args.workdir === undefined ? '.' : args.workdir });
  if (command) return { command, justification: args.justification.trim() };
}

export function encodeWorkspaceCommandApproval(command: WorkspaceCommand, justification: string): string {
  return APPROVAL_PREFIX + JSON.stringify({ command, justification });
}

export function readWorkspaceCommandApproval(value: unknown): WorkspaceCommandApproval | undefined {
  if (typeof value !== 'string' || value.length > MAX_APPROVAL_LENGTH || !value.startsWith(APPROVAL_PREFIX)) return;
  try {
    const payload = asRecord(JSON.parse(value.slice(APPROVAL_PREFIX.length)));
    if (!payload || !isSingleLine(payload.justification, MAX_WORKSPACE_COMMAND_REASON_LENGTH)) return;
    const command = readWorkspaceCommand(payload.command);
    if (command) return { command, justification: payload.justification.trim() };
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function isSingleLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}
