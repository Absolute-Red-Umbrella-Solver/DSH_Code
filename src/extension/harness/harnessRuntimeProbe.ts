import semver from 'semver';
import type { HarnessLaunch } from './readHarnessLaunch.ts';

/** 与 Harness CLI 和扩展开发环境一致的最低 Node.js 版本。 */
export const MIN_HARNESS_NODE_VERSION = '24.9.0';

/** Node 需同时满足扩展基线和实际选中 CLI 的 npm 版本范围。 */
export function checkNodeCompatibility(nodeVersion: string, cliVersion: string, range: unknown): string | undefined {
  if (!semver.valid(nodeVersion)) {
    throw new Error('无法读取独立 Node.js 版本，请检查 dshCode.harness.nodeExecutable。');
  }
  if (!semver.satisfies(nodeVersion, `>=${MIN_HARNESS_NODE_VERSION}`)) {
    throw new Error(`当前 Node.js ${nodeVersion} 不满足扩展要求（>=${MIN_HARNESS_NODE_VERSION}），请检查 dshCode.harness.nodeExecutable。`);
  }
  if (range === undefined) return undefined;
  if (typeof range !== 'string' || range.length > 256 || /[^\x20-\x7e]/.test(range)
    || range.split('||').some(part => !part.trim()) || !semver.validRange(range)) {
    throw new Error(`Harness CLI ${cliVersion} 的 engines.node 无效，请检查 CLI 安装或更换版本。`);
  }
  if (!semver.satisfies(nodeVersion, range)) {
    throw new Error(`当前 Node.js ${nodeVersion} 不满足 Harness CLI ${cliVersion} 的 engines.node（${range}）。请在 dshCode.harness.nodeExecutable 指定兼容的 Node.js，或更换 CLI。`);
  }
  return range;
}

export type HarnessRuntimeProbe =
  | { readonly ok: true; readonly launch: HarnessLaunch }
  | { readonly ok: false; readonly reason: string };

/** 配置引导复用发送前的检查，不额外执行 Node 或启动 CLI。 */
export async function probeHarnessRuntime(readLaunch: () => Promise<HarnessLaunch>): Promise<HarnessRuntimeProbe> {
  try {
    return { ok: true, launch: await readLaunch() };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '无法读取 Harness 运行环境配置。' };
  }
}
