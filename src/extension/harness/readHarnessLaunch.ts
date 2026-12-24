import { access, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import semver from 'semver';
import type { WorkspaceToolScope } from '../../shared/protocol/chat.ts';
import { checkNodeCompatibility } from './harnessRuntimeProbe.ts';
import { readNodeVersion } from './readNodeVersion.ts';
import { isLocalWorkspacePath } from './workspace/workspaceFiles.ts';

type LaunchWorkspace = {
  readonly trusted: boolean;
  readonly writeEnabled?: boolean;
  readonly commandEnabled?: boolean;
  readonly folders: readonly { readonly path?: string; readonly name: string }[];
};

type LaunchOptions = {
  readonly extensionPath: string;
  readonly storagePath: string;
  readonly nodeExecutable?: string;
  readonly cliEntry?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: LaunchWorkspace;
};

export type HarnessLaunch = {
  readonly nodeExecutable: string;
  readonly nodeVersion: string;
  readonly cliEntry: string;
  readonly cliVersion: string;
  readonly cliNodeRange?: string;
  readonly workerEntry: string;
  readonly cwd: string;
  readonly dshHome: string;
  readonly processCwd?: string;
  readonly isolatedCwd?: string;
  readonly workspacePlugin?: string;
  readonly workspaceWrite?: true;
  readonly workspaceCommand?: true;
  readonly snapshotRoot?: string;
  readonly toolScope?: WorkspaceToolScope;
};

const sdkPackage = '@deepseek-ai/dsh-sdk-client';
const cliPackage = '@deepseek-ai/dsh';
/** 最低支持的上游 CLI 版本；更高版本前向兼容接受，不再要求与固定 SDK 版本完全相等。 */
export const MIN_HARNESS_CLI_VERSION = '0.2.2-rc.5';
/** 与 npm 安装命令一致的安装说明片段，供错误提示与运行环境引导共用。 */
export const HARNESS_CLI_INSTALL_COMMAND = `npm install -g ${cliPackage}@${MIN_HARNESS_CLI_VERSION}`;

/** 开发环境可尝试 SDK 依赖中的 CLI；没有匹配版本时向用户报告原因。 */
export class HarnessCliMismatchError extends Error {}

export function initialWorkspaceToolScope(workspace?: LaunchWorkspace): WorkspaceToolScope {
  const first = workspace?.folders[0];
  if (workspace && !workspace.trusted) return { mode: 'isolated', reason: '工作区未受信任，已关闭文件工具。' };
  if (!first) return { mode: 'isolated', reason: '未打开工作区，已关闭文件工具。' };
  if (!first.path || !isLocalWorkspacePath(first.path)) {
    return { mode: 'isolated', reason: '首个工作区文件夹不是受支持的本机目录，已关闭文件工具。' };
  }
  const folderName = first.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 256) || '首个文件夹';
  return {
    mode: 'workspace', folderName,
    ...(workspace.folders.length > 1 && { multiRoot: true }),
    ...(workspace.writeEnabled === true && { writeEnabled: true }),
    ...(workspace.commandEnabled === true && { commandEnabled: true }),
  };
}

/**
 * 定位 SDK 工作进程和满足最低版本要求的 CLI。配置仅来自用户设置或启动环境。
 * @param options 扩展安装路径、VS Code 私有存储路径与可选的本机可执行文件配置。
 * @returns 校验后的绝对路径。不使用 Web 地址、全局 dsh 命令或工作区配置。
 */
export async function readHarnessLaunch(options: LaunchOptions): Promise<HarnessLaunch> {
  const { extensionPath, storagePath, env = process.env } = options;
  if (!isFullyQualified(extensionPath) || !isFullyQualified(storagePath)) {
    throw new Error('Harness SDK 需要本地扩展和数据存储目录。');
  }

  const workerEntry = join(extensionPath, 'dist', 'harness-worker.mjs');
  if (!await isFile(workerEntry)) throw new Error('未找到 Harness SDK 产物，请先运行 pnpm build 或重新安装扩展。');

  const explicitCli = configured(options.cliEntry, env.DSH_CODE_CLI_ENTRY);
  const [nodeExecutable, cli] = await Promise.all([
    findNode(configured(options.nodeExecutable, env.DSH_CODE_NODE_EXECUTABLE), env),
    selectCli(explicitCli, extensionPath),
  ]);
  const nodeVersion = await readNodeVersion(nodeExecutable);
  const cliNodeRange = checkNodeCompatibility(nodeVersion, cli.version, cli.nodeRange);
  const isolatedCwd = join(storagePath, 'harness-workspace');
  const dshHome = join(storagePath, 'harness-home');
  try {
    // CLI 进程和日志始终留在私有目录，工作区只作为 SDK 的会话 cwd。
    await Promise.all([mkdir(isolatedCwd, { recursive: true }), mkdir(dshHome, { recursive: true })]);
  } catch {
    throw new Error('无法创建 Harness SDK 专用目录，请检查 VS Code 数据目录的权限。');
  }
  const base = {
    nodeExecutable, nodeVersion, cliEntry: cli.entry, cliVersion: cli.version, cliNodeRange,
    workerEntry, cwd: isolatedCwd, dshHome,
  };
  const scope = initialWorkspaceToolScope(options.workspace);
  if (cli.mismatch) {
    return isolateHarnessLaunch(base, `${cli.mismatch} 已使用匹配 CLI，当前轮次关闭文件工具。`);
  }
  if (scope.mode === 'isolated') return options.workspace ? { ...base, toolScope: scope } : base;

  const workspacePath = options.workspace?.folders[0].path;
  const workspacePlugin = join(extensionPath, 'dist', 'harness-workspace-tools.mjs');
  if (!await isFile(workspacePlugin)) {
    return isolateHarnessLaunch(base, '未找到工作区工具产物，已关闭文件工具。');
  }
  try {
    const cwd = workspacePath && await realpath(workspacePath);
    if (cwd && isLocalWorkspacePath(cwd) && (await stat(cwd)).isDirectory()) {
      return {
        ...base, cwd, processCwd: isolatedCwd, isolatedCwd, workspacePlugin,
        ...(scope.writeEnabled && { workspaceWrite: true, snapshotRoot: workspaceSnapshotRoot(storagePath) }),
        ...(scope.commandEnabled && { workspaceCommand: true }),
        toolScope: scope,
      };
    }
  } catch {
    // 首根不可访问时保持会话可用，不检查其他工作区文件夹。
  }
  return isolateHarnessLaunch(base, '首个工作区文件夹不可用，已关闭文件工具。');
}

/** 保留同一套 CLI 和用户数据，退出工作区 cwd 后关闭工作区工具。 */
export function isolateHarnessLaunch(launch: HarnessLaunch, reason: string): HarnessLaunch {
  return {
    ...launch,
    cwd: launch.isolatedCwd ?? launch.cwd,
    workspacePlugin: undefined,
    workspaceWrite: undefined,
    workspaceCommand: undefined,
    snapshotRoot: undefined,
    toolScope: { mode: 'isolated', reason },
  };
}

/** 快照与 SDK 数据并列，按 VS Code 工作区存放。 */
export function workspaceSnapshotRoot(storagePath: string): string {
  return join(storagePath, 'turn-snapshots');
}

function configured(setting: unknown, environment: string | undefined): string | undefined {
  if (setting !== undefined && typeof setting !== 'string') {
    throw new Error('Harness SDK 的本机路径设置必须是字符串。');
  }
  return setting?.trim() || environment?.trim() || undefined;
}

/** Windows 的 \node.exe 仍依赖当前盘符，不作为独立的绝对路径使用。 */
function isFullyQualified(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1);
}

/** 在本机 PATH 的绝对目录中查找独立 Node，跳过可能指向当前工作区的相对条目。 */
async function findNode(explicit: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = explicit ? [explicit] : (env.PATH ?? env.Path ?? '').split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(isFullyQualified)
    .map((directory) => join(directory, name));

  for (const candidate of candidates) {
    if (!isFullyQualified(candidate)) continue;
    try {
      const file = await realpath(candidate);
      if (await isFile(file, constants.X_OK)) return file;
    } catch {
      // 绝对路径不存在或不可访问时继续检查下一项。
    }
  }
  throw new Error('未找到可执行的 Node.js（需要 24.9 或以上版本）。请安装后检查 PATH，或在用户设置中填写 dshCode.harness.nodeExecutable 的绝对路径。');
}

type SelectedCli = { entry: string; version: string; nodeRange?: unknown; mismatch?: string };

/** VSIX 不带 CLI；开发时根据 SDK 自己的包依赖定位，兼容 pnpm 的嵌套目录。 */
async function selectCli(explicit: string | undefined, extensionPath: string): Promise<SelectedCli> {
  try {
    return await findCli(explicit, extensionPath);
  } catch (error) {
    if (!(error instanceof HarnessCliMismatchError) || !explicit) throw error;
    try {
      return { ...await findCli(undefined, extensionPath), mismatch: error.message };
    } catch {
      throw error;
    }
  }
}

async function findCli(explicit: string | undefined, extensionPath: string): Promise<SelectedCli> {
  const candidate = explicit ?? resolveInstalledCli(extensionPath);
  if (!candidate || !isFullyQualified(candidate)) {
    throw new Error(`未找到可用的 Harness CLI（最低要求 ${cliPackage}@${MIN_HARNESS_CLI_VERSION}）。请先执行 ${HARNESS_CLI_INSTALL_COMMAND}，再把 lib/bin.js 的绝对路径填入 dshCode.harness.cliEntry。`);
  }

  let observedVersion: string | undefined;
  try {
    const entry = await realpath(candidate);
    const root = dirname(dirname(entry));
    const info: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (info && typeof info === 'object' && 'version' in info && typeof info.version === 'string'
      && info.version.length <= 40 && /^\d/.test(info.version) && !/\s/.test(info.version) && semver.valid(info.version)) {
      observedVersion = info.version;
    }
    if (observedVersion && semver.gte(observedVersion, MIN_HARNESS_CLI_VERSION)
      && matchesCli(info) && await isFile(entry) && await realpath(resolve(root, info.bin.dsh)) === entry) {
      const engines = 'engines' in info ? info.engines : undefined;
      const nodeRange = engines && typeof engines === 'object' && 'node' in engines ? engines.node : undefined;
      return { entry, version: observedVersion, nodeRange };
    }
  } catch {
    // 路径无效、版本不满足及不可读均使用不暴露本机目录的提示。
  }
  const version = observedVersion ? `（检测到 ${observedVersion}）` : '';
  throw new HarnessCliMismatchError(`Harness CLI 路径或版本不匹配${version}，最低要求 ${cliPackage}@${MIN_HARNESS_CLI_VERSION}，请检查 dshCode.harness.cliEntry 是否指向该包的 lib/bin.js。`);
}

function resolveInstalledCli(extensionPath: string): string | undefined {
  try {
    const fromExtension = createRequire(join(extensionPath, 'package.json'));
    const fromSdk = createRequire(fromExtension.resolve(`${sdkPackage}/package.json`));
    return join(dirname(fromSdk.resolve(`${cliPackage}/package.json`)), 'lib', 'bin.js');
  } catch {
    return undefined;
  }
}

function matchesCli(value: unknown): value is { bin: { dsh: 'lib/bin.js' } } {
  return Boolean(value && typeof value === 'object'
    && 'name' in value && value.name === cliPackage
    && 'bin' in value && value.bin && typeof value.bin === 'object'
    && 'dsh' in value.bin && value.bin.dsh === 'lib/bin.js');
}

async function isFile(path: string, mode = constants.F_OK): Promise<boolean> {
  try {
    await access(path, mode);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
