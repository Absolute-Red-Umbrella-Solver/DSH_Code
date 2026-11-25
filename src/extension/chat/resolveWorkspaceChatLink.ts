import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { normalizeWorkspaceRelativePath } from '../../shared/protocol/chatLinks.ts';

/**
 * 在宿主信任的本地工作区目录中查找唯一的普通文件。
 * 找不到、越界或多个根目录下存在不同目标时返回 undefined，避免打开错误的文件。
 */
export async function resolveWorkspaceChatLink(
  roots: readonly string[],
  relativePath: string,
): Promise<string | undefined> {
  const normalized = normalizeWorkspaceRelativePath(relativePath);
  if (!normalized) return;

  let match: string | undefined;
  for (const root of roots) {
    if (!isAbsolute(root)) continue;
    const file = await resolveWithinRoot(root, normalized);
    if (!file) continue;
    if (match !== undefined && match !== file) return;
    match = file;
  }
  return match;
}

async function resolveWithinRoot(workspacePath: string, relativePath: string): Promise<string | undefined> {
  try {
    const root = await realpath(workspacePath);
    const file = await realpath(resolve(root, relativePath));
    const child = relative(root, file);
    if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) return;
    // Windows 的 relative 忽略大小写，额外核对实际路径，避免误入仅大小写不同的目录。
    if (resolve(root, child) !== file) return;
    if ((await lstat(file)).isFile()) return file;
  } catch {
    // 缺失或不可访问的文件不会打开，也不将本机路径和系统异常发给 Webview。
  }
}
