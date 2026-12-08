import { matchesGlob } from 'node:path';
import {
  WorkspaceFiles, WorkspaceToolError, workspaceRelativePath, type SearchEntryFilter, type WorkspaceText,
} from './workspaceFiles.ts';
import type { WorkspaceReadVersions } from './workspaceReadVersions.ts';

export const MAX_READ_LINES = 200;
const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;
const MAX_GREP_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_GREP_LINE_BYTES = 320;
const MAX_RESULTS = 40;
const MAX_PATTERN_LENGTH = 256;

export type WorkspaceToolArgs = Readonly<Record<string, unknown>>;
export type WorkspaceToolResult = { readonly text: string; readonly files: readonly string[] };

/** 返回 1 基行号，并同时限制行数和返回字节数。 */
export async function read(
  files: WorkspaceFiles, args: WorkspaceToolArgs, signal: AbortSignal,
  versions?: WorkspaceReadVersions,
): Promise<WorkspaceToolResult> {
  const path = readPath(args.filePath);
  const offset = positiveInteger(args.offset, 1, 'offset');
  const limit = positiveInteger(args.limit, MAX_READ_LINES, 'limit');
  if (limit > MAX_READ_LINES) throw new WorkspaceToolError(`limit must be at most ${MAX_READ_LINES}.`);
  const file = await files.readVersioned(path, signal);
  const lines = logicalLines(withoutBom(file));
  const output = new ToolOutput(path);
  for (let index = offset - 1; index < Math.min(lines.length, offset - 1 + limit); index++) {
    if (!output.add(`${index + 1}: ${lines[index]}`)) break;
  }
  if (offset - 1 + limit < lines.length) output.truncated = true;
  signal.throwIfAborted();
  versions?.remember(path, file);
  return { text: output.render(), files: [path] };
}

/** 在根目录或指定子目录匹配 glob，并返回工作区相对路径。 */
export async function glob(
  files: WorkspaceFiles, args: WorkspaceToolArgs, signal: AbortSignal,
): Promise<WorkspaceToolResult> {
  const pattern = readGlob(args.pattern);
  const path = readSearchPath(args.path);
  const output = new ToolOutput();
  const matches: string[] = [];
  for await (const file of files.walk(path, output, signal, globFilter(path, pattern))) {
    if (matches.length >= MAX_RESULTS) {
      output.truncated = true;
      break;
    }
    if (!output.add(file)) break;
    matches.push(file);
  }
  signal.throwIfAborted();
  return { text: output.render(), files: matches };
}

/** 按字面搜索 UTF-8 文本，匹配预览提供相对路径与行号。 */
export async function grep(
  files: WorkspaceFiles, args: WorkspaceToolArgs, signal: AbortSignal,
  versions?: WorkspaceReadVersions,
): Promise<WorkspaceToolResult> {
  const pattern = readPattern(args.pattern);
  const path = readSearchPath(args.path);
  const include = args.include === undefined ? undefined : readGlob(args.include);
  const output = new ToolOutput();
  const matchedFiles = new Map<string, WorkspaceText>();
  const budget = { remainingBytes: MAX_GREP_SCAN_BYTES, truncated: false };
  let matchedLines = 0;
  const filter = include === undefined ? undefined : globFilter(path, include);
  search: for await (const file of files.walk(path, output, signal, filter)) {
    const read = await files.readVersioned(file, signal, budget).catch(() => undefined);
    signal.throwIfAborted();
    if (budget.truncated) {
      output.truncated = true;
      break;
    }
    if (!read) continue;
    for (const [index, line] of logicalLines(withoutBom(read)).entries()) {
      if (!line.includes(pattern)) continue;
      if (matchedLines >= MAX_RESULTS) {
        output.truncated = true;
        break search;
      }
      if (!output.add(`${file}:${index + 1}: ${clipText(line, MAX_GREP_LINE_BYTES)}`)) break search;
      matchedFiles.set(file, read);
      matchedLines++;
    }
  }
  signal.throwIfAborted();
  versions?.rememberAll(matchedFiles);
  return { text: output.render(), files: [...matchedFiles.keys()] };
}

function withoutBom({ text }: WorkspaceText): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function readPath(value: unknown): string {
  const path = workspaceRelativePath(value);
  if (!path) throw new WorkspaceToolError('Use a workspace-relative path to an allowed file or directory.');
  return path;
}

function readSearchPath(value: unknown): string {
  return value === undefined || value === '.' ? '.' : readPath(value);
}

function readPattern(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATTERN_LENGTH || /[\x00-\x1f\x7f]/.test(value)) {
    throw new WorkspaceToolError(`pattern must be a single line of at most ${MAX_PATTERN_LENGTH} characters.`);
  }
  return value;
}

/** 采用 Node 的 glob 语义，限制嵌套和展开开销，并避免绝对目录、穿越及否定模式。 */
function readGlob(value: unknown): string {
  const pattern = readPattern(value);
  if (/^[!~]|[:\\{}()]/u.test(pattern)
    || pattern.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new WorkspaceToolError('Use a relative glob with *, **, ? or character ranges.');
  }
  return pattern.includes('/') ? pattern : `**/${pattern}`;
}

/** 在首个递归段之前按目录匹配，文件始终使用完整 glob 模式。 */
function globFilter(directory: string, pattern: string): SearchEntryFilter {
  const segments = pattern.split('/');
  const recursive = segments.indexOf('**');
  const prefix = recursive === -1 ? segments.slice(0, -1) : segments.slice(0, recursive);
  const directories = prefix.map((_, index) => prefix.slice(0, index + 1).join('/'));
  const offset = directory === '.' ? 0 : directory.length + 1;
  return (candidate, isDirectory) => {
    const relative = candidate.slice(offset);
    if (!isDirectory) return matchesGlob(relative, pattern);
    const expected = directories[relative.split('/').length - 1];
    // 超过固定前缀时，祖先已通过筛选，只有 ** 模式需要继续深入。
    return expected ? matchesGlob(relative, expected) : recursive !== -1;
  };
}

function positiveInteger(value: unknown, defaultValue: number, name: string): number {
  if (value === undefined) return defaultValue;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new WorkspaceToolError(`${name} must be a positive integer.`);
}

function logicalLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function clipText(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  return `${buffer.subarray(0, Math.max(0, bytes - 3)).toString('utf8').replace(/\uFFFD$/u, '')}...`;
}

class ToolOutput {
  private readonly lines: string[] = [];
  private bytes = 0;
  truncated = false;

  constructor(header?: string) {
    if (header) this.add(header);
  }

  add(line: string): boolean {
    const remaining = MAX_TOOL_OUTPUT_BYTES - this.bytes - 128;
    if (Buffer.byteLength(line, 'utf8') + 1 > remaining) {
      this.truncated = true;
      if (remaining >= 4) this.lines.push(clipText(line, remaining - 1));
      return false;
    }
    this.lines.push(line);
    this.bytes += Buffer.byteLength(line, 'utf8') + 1;
    return true;
  }

  render(): string {
    return [this.lines.length ? this.lines.join('\n') : 'No results.',
      ...(this.truncated ? ['[Limited results. Narrow the search or request another line range.]'] : [])].join('\n');
  }
}
