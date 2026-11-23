import { access, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import manifest from '../../../package.json' with { type: 'json' };

type LaunchOptions = {
  readonly extensionPath: string;
  readonly storagePath: string;
  readonly nodeExecutable?: string;
  readonly cliEntry?: string;
  readonly env?: NodeJS.ProcessEnv;
};

export type HarnessLaunch = {
  readonly nodeExecutable: string;
  readonly cliEntry: string;
  readonly workerEntry: string;
  readonly cwd: string;
  readonly dshHome: string;
};

const sdkPackage = '@deepseek-ai/dsh-sdk-client';
const cliPackage = '@deepseek-ai/dsh';
const sdkVersion = manifest.dependencies[sdkPackage];

/**
 * 定位 SDK 工作进程和与已打包 SDK 匹配的 CLI。配置仅来自用户设置或启动环境。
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

  const [nodeExecutable, cliEntry] = await Promise.all([
    findNode(configured(options.nodeExecutable, env.DSH_CODE_NODE_EXECUTABLE), env),
    findCli(configured(options.cliEntry, env.DSH_CODE_CLI_ENTRY), extensionPath),
  ]);
  const cwd = join(storagePath, 'harness-workspace');
  const dshHome = join(storagePath, 'harness-home');
  try {
    // 会话可以跨轮恢复，但 CLI 不以用户打开的项目为工作目录或配置根。
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(dshHome, { recursive: true })]);
  } catch {
    throw new Error('无法创建 Harness SDK 专用目录，请检查 VS Code 数据目录的权限。');
  }
  return { nodeExecutable, cliEntry, workerEntry, cwd, dshHome };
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
  throw new Error('未找到可执行的 Node.js，请检查 PATH 或设置 dshCode.harness.nodeExecutable 的绝对路径。');
}

/** VSIX 不带 CLI；开发时根据 SDK 自己的包依赖定位，兼容 pnpm 的嵌套目录。 */
async function findCli(explicit: string | undefined, extensionPath: string): Promise<string> {
  const candidate = explicit ?? resolveInstalledCli(extensionPath);
  if (!candidate || !isFullyQualified(candidate)) {
    throw new Error(`未找到匹配的 Harness CLI ${sdkVersion}。请安装项目依赖，或设置 dshCode.harness.cliEntry 的绝对路径。`);
  }

  try {
    const entry = await realpath(candidate);
    const root = dirname(dirname(entry));
    const info: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (matchesCli(info) && await isFile(entry)
      && await realpath(resolve(root, info.bin.dsh)) === entry) return entry;
  } catch {
    // 路径无效、版本不匹配及不可读均使用不暴露本机目录的提示。
  }
  throw new Error(`Harness CLI 路径或版本不匹配，请指向 ${cliPackage}@${sdkVersion} 的 lib/bin.js。`);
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
    && 'version' in value && value.version === sdkVersion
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
