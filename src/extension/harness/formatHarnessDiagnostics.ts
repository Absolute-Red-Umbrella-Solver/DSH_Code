import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import manifest from '../../../package.json' with { type: 'json' };
import type { HarnessDiagnostics } from './harnessDiagnostics.ts';
import { buildHarnessProfilePatch } from './harnessEnvironment.ts';
import type { HarnessLaunch } from './readHarnessLaunch.ts';
import { isLocalWorkspacePath } from './workspace/workspaceFiles.ts';

/** 读取用于本轮执行的独立 Node 版本。只传必要系统变量，避免诊断执行用户的 Node 启动选项。 */
function readNodeVersion(executable: string): Promise<string> {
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

/**
 * 检查当前启动配置并报告最近一次实际启动。本命令只探测本机 Node 版本。
 */
export async function formatHarnessDiagnostics(
  diagnostics: HarnessDiagnostics, readLaunch?: () => Promise<HarnessLaunch>,
): Promise<string> {
  const sdkVersion = manifest.dependencies['@deepseek-ai/dsh-sdk-client'];
  const lines = [
    'DSH Code Harness 诊断',
    `扩展宿主 Node.js：${process.version}`,
    `要求的 Harness CLI 版本：${sdkVersion}`,
  ];
  if (readLaunch) await appendHarnessLaunchReport(lines, sdkVersion, diagnostics.lastLaunch, readLaunch);
  else lines.push('当前使用本地演示模式。');
  const stderr = diagnostics.stderr;
  const audit = diagnostics.approvalAudit;
  if (audit.length) {
    lines.push('', '本次扩展运行的审批记录',
      ...audit.map(({ at, toolName, outcome }) => `${new Date(at).toISOString()} ${toolName} ${outcome}`));
  }
  lines.push('', '最近 200 行工作进程 stderr', ...(stderr.length ? stderr : ['（无记录）']));
  return lines.join('\n');
}

/** 当前预检和最近启动分开显示，确保设置变化后仍可追查上一次回退。 */
async function appendHarnessLaunchReport(
  lines: string[], sdkVersion: string, lastLaunch: HarnessLaunch | undefined, readLaunch: () => Promise<HarnessLaunch>,
): Promise<void> {
  let configured: HarnessLaunch | undefined;
  try {
    configured = await readLaunch();
    if (configured.toolScope?.mode === 'isolated' && lastLaunch
      && (lastLaunch.toolScope?.mode !== 'isolated' || configured.toolScope.reason !== lastLaunch.toolScope.reason)) {
      lines.push(`当前运行范围：${configured.toolScope.reason}`);
    }
  } catch (error) {
    // 启动路径解析器只提供已控制的配置提示。
    lines.push(`当前启动配置不可用：${error instanceof Error ? error.message : '无法读取 Harness 配置。'}`);
  }
  const launch = lastLaunch ?? configured;
  if (!launch) return;
  lines.push(
    lastLaunch ? '最近一次 Harness 启动' : '当前启动配置',
    `独立 Node.js：${await readNodeVersion(launch.nodeExecutable)} (${launch.nodeExecutable})`,
    // 启动路径解析已核对 CLI 安装清单，无需执行 CLI 读取版本。
    `Harness CLI：${launch.cliEntry} (${sdkVersion})`,
    'Profile：sdk-minimal',
    `会话 cwd：${launch.cwd}`,
    `CLI cwd：${launch.processCwd ?? launch.cwd}`,
    ...(launch.toolScope?.mode === 'isolated' ? [`运行范围：${launch.toolScope.reason}`] : []),
    `工作区写入：${launch.workspaceWrite ? '逐次审批' : '关闭'}`,
    `命令执行：${launch.workspaceCommand ? '逐次审批' : '关闭'}`,
    `Profile 补丁：${JSON.stringify(buildHarnessProfilePatch(launch.workspacePlugin, launch.workspaceWrite, launch.workspaceCommand), null, 2)}`,
  );
}
