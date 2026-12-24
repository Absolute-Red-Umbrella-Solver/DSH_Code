import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { isLocalWorkspacePath } from './workspace/workspaceFiles.ts';

/**
 * 读取用于本轮执行的独立 Node 版本字符串（如 `v24.9.0`）。
 * 只传必要系统变量，避免执行用户 Node 的启动选项；不可访问或输出无效时返回「未能读取」。
 * @param executable 候选 Node 可执行文件绝对路径。
 */
export function readNodeVersion(executable: string): Promise<string> {
  if (!isLocalWorkspacePath(executable)) return Promise.resolve('未能读取');
  return new Promise((resolve) => {
    execFile(executable, ['--version'], {
      cwd: dirname(executable),
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 3_000,
      maxBuffer: 4_096,
      windowsHide: true,
    }, (error, stdout) => {
      const version = stdout.trim();
      resolve(!error && /^v\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ? version : '未能读取');
    });
  });
}
