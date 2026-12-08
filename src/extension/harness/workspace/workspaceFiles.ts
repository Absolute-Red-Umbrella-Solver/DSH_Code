import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { normalizeWorkspaceRelativePath } from '../../../shared/protocol/chatLinks.ts';

export const MAX_WORKSPACE_FILE_BYTES = 1024 * 1024;
export const WORKSPACE_TOOL_TIMEOUT_MESSAGE = 'Workspace tool timed out. Narrow the path or pattern.';
const MAX_SEARCH_ENTRIES = 12_000;
const EXCLUDED_NAMES = new Set(['.git', '.hg', '.svn', '.dsh', 'node_modules']);
const RESTRICTED_FILE = /^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|id_rsa|credentials)|\.(?:pem|key|p12)$/i;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export class WorkspaceToolError extends Error {}

type Entry = { readonly absolute: string; readonly stats: BigIntStats };
export type WorkspaceMutationTarget = {
  readonly absolute: string;
  readonly parent: Entry;
  readonly stats?: BigIntStats;
};
export type WorkspaceText = { readonly text: string; readonly stats: BigIntStats };
type ReadBudget = { remainingBytes: number; truncated: boolean };
export type SearchEntryFilter = (path: string, directory: boolean) => boolean;

/** 工具参数只接受工作区相对路径，统一分隔符并排除 VCS、依赖目录和常见凭据文件。 */
export function workspaceRelativePath(value: unknown): string | undefined {
  const normalized = normalizeWorkspaceRelativePath(value);
  if (normalized && normalized.split('/').every((part) =>
    !EXCLUDED_NAMES.has(part.toLowerCase()) && !RESTRICTED_FILE.test(part))) {
    return normalized;
  }
}

/** 仅用于工作区根与工具插件的固定根，Windows 下不接收 UNC 或设备路径。 */
export function isLocalWorkspacePath(value: string): boolean {
  return isAbsolute(value) && !/[\x00-\x1f]/.test(value)
    && (process.platform !== 'win32' || /^[a-z]:[\\/](?![\\/])/i.test(value));
}

/** 以实际目录固定范围。后续操作检测根目录替换，并拒绝经过链接的任何路径。 */
export class WorkspaceFiles {
  private readonly root: string;
  private readonly identity: BigIntStats;

  private constructor(root: string, identity: BigIntStats) {
    this.root = root;
    this.identity = identity;
  }

  static async open(root: string): Promise<WorkspaceFiles> {
    if (!isLocalWorkspacePath(root) || await realpath(root) !== root) {
      throw new WorkspaceToolError('Workspace root is not a canonical local directory.');
    }
    const identity = await lstat(root, { bigint: true });
    if (!identity.isDirectory()) throw new WorkspaceToolError('Workspace root is not a directory.');
    return new WorkspaceFiles(root, identity);
  }

  /** 打开后复核文件句柄与路径的身份，再从同一个句柄读取有上限的 UTF-8 文本。 */
  read(path: string, signal: AbortSignal, budget?: ReadBudget): Promise<string> {
    return this.readText(path, signal, false, budget).then(({ text }) => text);
  }

  /** 写入校验保留 BOM，以便拒绝 SDK 无法原样编辑的编码。 */
  readForMutation(path: string, signal: AbortSignal): Promise<string> {
    return this.readVersioned(path, signal).then(({ text }) => text);
  }

  /** 提供与读取内容一致的文件身份，供本轮写冲突和快照校验复用。 */
  readVersioned(path: string, signal: AbortSignal, budget?: ReadBudget): Promise<WorkspaceText> {
    return this.readText(path, signal, true, budget);
  }

  /** 固定命令的起始目录，并可复核等待审批前后的目录身份。 */
  async inspectDirectory(path: string, expected?: Entry): Promise<Entry> {
    const current = await this.inspect(path, true);
    if (expected && (expected.absolute !== current.absolute || !sameEntry(expected.stats, current.stats))) {
      throw new WorkspaceToolError('The command working directory changed.');
    }
    return current;
  }

  /** 复用只读规则验证父目录和目标，允许在已存在的普通目录下新建文件。 */
  async inspectMutation(path: string): Promise<WorkspaceMutationTarget> {
    if (workspaceRelativePath(path) !== path) {
      throw new WorkspaceToolError('Use a workspace-relative path to an allowed file.');
    }
    const parent = await this.inspect(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.', true);
    const absolute = resolve(this.root, path);
    const stats = await lstat(absolute, { bigint: true }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stats && (!stats.isFile() || stats.nlink !== 1n || await realpath(absolute) !== absolute)) {
      throw new WorkspaceToolError('Only canonical regular files without links may be changed.');
    }
    if (stats && stats.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new WorkspaceToolError('The file exceeds the 1 MiB text limit.');
    }
    return { absolute, parent, stats };
  }

  private async readText(path: string, signal: AbortSignal, preserveBom: boolean, budget?: ReadBudget): Promise<WorkspaceText> {
    signal.throwIfAborted();
    const before = await this.inspect(path, false);
    if (before.stats.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new WorkspaceToolError('The file exceeds the 1 MiB text limit.');
    }
    const handle = await open(before.absolute, OPEN_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      const after = await this.inspect(path, false);
      if (!opened.isFile() || opened.nlink !== 1n
        || !sameWorkspaceFileVersion(before.stats, opened) || !sameWorkspaceFileVersion(after.stats, opened)) {
        throw new WorkspaceToolError('The file changed while opening.');
      }
      if (opened.size > MAX_WORKSPACE_FILE_BYTES) {
        throw new WorkspaceToolError('The file exceeds the 1 MiB text limit.');
      }
      // 扫描的字节在解码前计入预算，包含后续因二进制或编码错误跳过的文件。
      const size = Number(opened.size);
      if (budget) {
        if (size > budget.remainingBytes) {
          budget.truncated = true;
          throw new WorkspaceToolError('Search scan limit reached.');
        }
        budget.remainingBytes -= size;
      }
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const finished = await handle.stat({ bigint: true });
      if (offset !== size || !sameWorkspaceFileVersion(opened, finished) || finished.nlink !== 1n) {
        throw new WorkspaceToolError('The file changed while reading.');
      }
      return { text: decodeText(buffer.subarray(0, offset), preserveBom), stats: finished };
    } finally {
      await handle.close();
    }
  }

  /** 先筛选目录项名称，进入目录或返回文件前仍核对真实路径和文件身份。 */
  async *walk(
    path: string, budget: { truncated: boolean }, signal: AbortSignal, include?: SearchEntryFilter,
  ): AsyncGenerator<string> {
    signal.throwIfAborted();
    const root = await this.inspect(path, true);
    const pending = [{ path, entry: root }];
    let visited = 0;
    while (pending.length) {
      signal.throwIfAborted();
      const current = pending.pop()!;
      const before = await this.inspect(current.path, true);
      if (!sameEntry(current.entry.stats, before.stats)) continue;
      const directory = await opendir(before.absolute);
      try {
        const again = await this.inspect(current.path, true);
        if (!sameEntry(before.stats, again.stats)) continue;
        for await (const item of directory) {
          signal.throwIfAborted();
          if (++visited > MAX_SEARCH_ENTRIES) {
            budget.truncated = true;
            return;
          }
          const isDirectory = item.isDirectory();
          if (!isDirectory && !item.isFile()) continue;
          const candidate = current.path === '.' ? item.name : `${current.path}/${item.name}`;
          if (workspaceRelativePath(candidate) !== candidate) continue;
          if (include && !include(candidate, isDirectory)) continue;
          // 枚举结果只作提示，普通文件和真实路径仍须重新校验。
          const entry = await this.inspect(candidate, isDirectory).catch(() => undefined);
          if (!entry) continue;
          if (isDirectory) pending.push({ path: candidate, entry });
          else yield candidate;
        }
      } finally {
        await directory.close().catch(() => undefined);
      }
    }
  }

  private async inspect(path: string, directory: boolean): Promise<Entry> {
    if (!(directory && path === '.') && workspaceRelativePath(path) !== path) {
      throw new WorkspaceToolError('Use a workspace-relative path to an allowed file or directory.');
    }
    let current = await lstat(this.root, { bigint: true });
    if (!current.isDirectory() || !sameEntry(current, this.identity) || await realpath(this.root) !== this.root) {
      throw new WorkspaceToolError('The workspace root changed.');
    }
    let absolute = this.root;
    const segments = path === '.' ? [] : path.split('/');
    for (const [index, segment] of segments.entries()) {
      absolute = resolve(absolute, segment);
      current = await lstat(absolute, { bigint: true });
      const expectDirectory = directory || index < segments.length - 1;
      if (expectDirectory ? !current.isDirectory() : !current.isFile() || current.nlink !== 1n) {
        throw new WorkspaceToolError('Only regular files and directories without links are allowed.');
      }
    }
    // 再核对系统解析的实际路径，防止目录联接或祖先替换使操作越出根目录。
    if (await realpath(absolute) !== absolute) {
      throw new WorkspaceToolError('The path resolves outside its workspace location.');
    }
    return { absolute, stats: current };
  }
}

function sameEntry(first: BigIntStats, second: BigIntStats): boolean {
  return first.ino === second.ino && first.dev === second.dev;
}

/** 将批准前后的父目录身份、目标是否存在及目标版本绑定到一次文件操作。 */
export function sameMutationTarget(first: WorkspaceMutationTarget, second: WorkspaceMutationTarget): boolean {
  if (first.absolute !== second.absolute || !sameEntry(first.parent.stats, second.parent.stats)) return false;
  const { stats: before } = first;
  const { stats: after } = second;
  if (!before || !after) return before === after;
  return sameWorkspaceFileVersion(before, after);
}

export function sameWorkspaceFileVersion(first: BigIntStats, second: BigIntStats): boolean {
  return sameEntry(first, second) && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function decodeText(bytes: Buffer, preserveBom: boolean): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom }).decode(bytes);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return text;
  } catch {
    // 非 UTF-8 或二进制文件不提供给模型。
  }
  throw new WorkspaceToolError('The file is not UTF-8 text.');
}
