import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import {
  MAX_WORKSPACE_VERSION_BYTES, readWorkspaceVersionEntries, type WorkspaceVersionEntries,
} from './workspaceReadVersions.ts';

function versionPath(ready: string): string {
  return `${ready}.versions.json`;
}

/** 在同一次 SDK 启动的私有目录中交接有界摘要，不读取工作区文件。 */
export async function readWorkspaceVersionFile(ready: string): Promise<WorkspaceVersionEntries | undefined> {
  const handle = await open(versionPath(ready), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    | (constants.O_NONBLOCK ?? 0)).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_WORKSPACE_VERSION_BYTES) {
      throw new Error('Invalid workspace version file.');
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const entries = offset === stat.size
      && readWorkspaceVersionEntries(JSON.parse(buffer.subarray(0, offset).toString('utf8')));
    if (entries) return entries;
    throw new Error('Invalid workspace version entries.');
  } finally {
    await handle.close();
  }
}

export async function writeWorkspaceVersionFile(ready: string, entries: WorkspaceVersionEntries): Promise<void> {
  const path = versionPath(ready);
  const temporary = `${path}.tmp`;
  const data = JSON.stringify(entries);
  if (Buffer.byteLength(data) > MAX_WORKSPACE_VERSION_BYTES) throw new Error('Workspace version entries are too large.');
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/** 仅在工作进程不再使用该目录时回收文件。 */
export async function removeWorkspaceVersionFile(ready: string): Promise<void> {
  const path = versionPath(ready);
  await unlink(`${path}.tmp`).catch(() => undefined);
  await unlink(path).catch(() => undefined);
}
