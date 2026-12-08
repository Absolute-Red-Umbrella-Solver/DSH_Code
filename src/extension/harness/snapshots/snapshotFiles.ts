import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isLocalWorkspacePath, WorkspaceToolError } from '../workspace/workspaceFiles.ts';

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MANIFEST = 'manifest.json';
const PRIVATE_FILE = /^(?:manifest\.json|before-[0-9]\.utf8|manifest-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp)$/u;
type CheckedDirectory = { readonly path: string; readonly stats: BigIntStats };

export function sameFileIdentity(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** 私有目录必须是直接路径，不经符号链接或目录联接。 */
export async function snapshotDirectory(path: string, create = false): Promise<CheckedDirectory | undefined> {
  if (!isLocalWorkspacePath(path) || resolve(path) !== path) {
    throw new WorkspaceToolError('A private local snapshot directory is required.');
  }
  if (create) {
    if (!await snapshotDirectory(dirname(path))) throw new WorkspaceToolError('The private storage is unavailable.');
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    });
  }
  const stats = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!stats) return;
  const canonical = await realpath(path);
  if (!stats.isDirectory() || !equalLocalPath(canonical, path)) {
    throw new WorkspaceToolError('The snapshot directory is not a canonical local directory.');
  }
  return { path, stats };
}

export async function readSnapshotFile(
  directory: CheckedDirectory, name: string, limit: number,
): Promise<Buffer | undefined> {
  await assertDirectory(directory);
  const path = filePath(directory, name);
  const before = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1n || before.size > limit) {
    throw new WorkspaceToolError('The snapshot file is not a bounded regular file.');
  }
  const handle = await open(path, READ_FLAGS);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameFileIdentity(before, opened) || opened.size > limit) {
      throw new WorkspaceToolError('The snapshot file changed while opening.');
    }
    const length = Number(opened.size);
    const bytes = Buffer.alloc(length + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const end = await handle.stat({ bigint: true });
    await assertDirectory(directory);
    if (offset !== length || end.mtimeNs !== opened.mtimeNs || end.ctimeNs !== opened.ctimeNs) {
      throw new WorkspaceToolError('The snapshot file changed while reading.');
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** 原文先以独占方式保存，更新清单时用临时文件原子替换。 */
export async function writeSnapshotFile(directory: CheckedDirectory, name: string, bytes: string): Promise<void> {
  await assertDirectory(directory);
  const path = filePath(directory, name);
  if (name !== MANIFEST) {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
    return;
  }
  const temporary = filePath(directory, `manifest-${randomUUID()}.tmp`);
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try {
    await assertDirectory(directory);
    await rename(temporary, path);
  } finally {
    await cleanupTemporary(directory, temporary);
  }
}

/** 只移除已校验目录内属于快照格式的普通文件，路径不会交给其他 shell。 */
export async function removeSnapshotDirectory(
  directory: CheckedDirectory, mode: 'retention' | 'incomplete' = 'retention',
): Promise<void> {
  await assertDirectory(directory);
  const entries = await readdir(directory.path, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !PRIVATE_FILE.test(entry.name)
    || (mode === 'incomplete' && entry.name === MANIFEST))) return;
  const files: { path: string; stat: BigIntStats }[] = [];
  for (const entry of entries) {
    await assertDirectory(directory);
    const path = filePath(directory, entry.name);
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return;
    files.push({ path, stat });
  }
  for (const { path, stat } of files) {
    await assertDirectory(directory);
    if (mode === 'incomplete' && await lstat(filePath(directory, MANIFEST)).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    })) return;
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || !sameFileIdentity(stat, current)) return;
    await unlink(path);
  }
  await assertDirectory(directory);
  await rmdir(directory.path);
}

async function assertDirectory(expected: CheckedDirectory): Promise<void> {
  const current = await snapshotDirectory(expected.path);
  if (!current || !sameFileIdentity(expected.stats, current.stats)) {
    throw new WorkspaceToolError('The snapshot directory changed.');
  }
}

async function cleanupTemporary(directory: CheckedDirectory, path: string): Promise<void> {
  try {
    await assertDirectory(directory);
    await unlink(path);
  } catch (error) {
    if (!isMissing(error)) return;
  }
}

function equalLocalPath(first: string, second: string): boolean {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function filePath(directory: CheckedDirectory, name: string): string {
  if (!PRIVATE_FILE.test(name)) throw new WorkspaceToolError('Invalid snapshot storage file.');
  return join(directory.path, name);
}
