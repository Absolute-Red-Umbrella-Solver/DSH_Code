import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { sep } from 'node:path';
import { TextDecoder } from 'node:util';

/** 限制单个附件的读取量，避免选择过大的文件时占用过多内存和模型上下文。 */
const MAX_FILE_BYTES = 32 * 1024;

/** 附件模块允许显示给用户的提示。底层异常可能包含绝对路径，因此在读取边界统一转换。 */
export class WorkspaceChatFileError extends Error {}

/**
 * 读取用户授权的本地工作区文本。
 * @param workspacePath VS Code 提供的本地工作区根目录。
 * @param filePath 从宿主文件选择器获得的本地路径。
 * @returns 最多 32 KiB 的 UTF-8 文本，UTF-8 BOM 在解码时会被移除。
 * @throws WorkspaceChatFileError 文件超限、无法安全打开或无法按文本解码时。
 */
export async function readWorkspaceChatFile(workspacePath: string, filePath: string): Promise<string> {
  try {
    const root = await realpath(workspacePath);
    const file = await resolveWorkspacePath(root, filePath);
    const selected = await lstat(file, { bigint: true });
    if (!selected.isFile()) {
      throw new WorkspaceChatFileError('附件必须是普通文件。');
    }

    // 某些平台支持拒绝最终路径上的符号链接和非阻塞打开。Windows 仍通过实际路径和句柄身份校验目录联接。
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(file, flags);
    try {
      const opened = await verifyOpenedFile(handle, selected, { workspacePath, root, filePath, file });
      if (opened.size > BigInt(MAX_FILE_BYTES)) {
        throw new WorkspaceChatFileError('单个附件不能超过 32 KiB。');
      }
      return await readBoundedText(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof WorkspaceChatFileError) {
      throw error;
    }
    throw new WorkspaceChatFileError('无法读取附件，请检查文件是否存在且可访问。');
  }
}

/**
 * 判断文件的实际路径是否位于规范化后的工作区根目录内。
 * 使用完整目录段作前缀，避免同名开头的兄弟目录被当作工作区。
 */
async function resolveWorkspacePath(root: string, filePath: string): Promise<string> {
  const file = await realpath(filePath);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (file === root || !file.startsWith(prefix)) {
    throw new WorkspaceChatFileError('附件必须位于所选工作区文件夹内。');
  }
  return file;
}

/**
 * 在读取前比对句柄与路径指向的文件，降低工作区或候选文件被并发替换时读取到错误目标的风险。
 * @returns 验证后的句柄元数据，调用方以它检查文件大小。
 */
async function verifyOpenedFile(
  handle: FileHandle,
  selected: BigIntStats,
  paths: { workspacePath: string; root: string; filePath: string; file: string },
): Promise<BigIntStats> {
  const { workspacePath, root, filePath, file } = paths;
  const opened = await handle.stat({ bigint: true });
  if (
    !opened.isFile()
    || opened.dev !== selected.dev
    || opened.ino !== selected.ino
    || await realpath(workspacePath) !== root
    || await resolveWorkspacePath(root, filePath) !== file
  ) {
    throw new WorkspaceChatFileError('附件在打开时发生变化，请重新选择。');
  }
  const current = await lstat(file, { bigint: true });
  if (!current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) {
    throw new WorkspaceChatFileError('附件在打开时发生变化，请重新选择。');
  }
  return opened;
}

/** 只从同一个句柄读取有限的字节，额外探测一字节以拒绝读取期间增长的文件。 */
async function readBoundedText(handle: FileHandle): Promise<string> {
  const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) {
      break;
    }
    offset += bytesRead;
  }
  if (offset > MAX_FILE_BYTES) {
    throw new WorkspaceChatFileError('单个附件不能超过 32 KiB。');
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } catch {
    throw new WorkspaceChatFileError('附件须为 UTF-8 文本。');
  }
  // 合法 UTF-8 也可能是二进制数据。允许常用文本换行和制表符，其余控制码作为二进制判据。
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) {
    throw new WorkspaceChatFileError('附件须为 UTF-8 文本。');
  }
  return text;
}
