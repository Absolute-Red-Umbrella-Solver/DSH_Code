import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 末层补丁为侧栏启用框架身份，并关闭原生工具和可选的服务端数据上报。
const CHAT_PROFILE_PATCH = [
  {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    // Cordis 按项替换整个 config，需要保留 sdk-minimal 的上下文开关和角色前缀。
    config: {
      includeHarnessIdentity: true,
      includeRuntimeContext: false,
      personaPrefix: 'You are a helpful software engineer assistant.',
    },
  },
  { id: 'sandbox-policy', config: { mode: 'read-only' } },
  ...[
    'persistent-pwsh',
    'persistent-bash',
    'terminal-pwsh',
    'terminal-bash',
    'tool-fs',
    'tool-working-directory',
    'mcp-resources',
    'session-log-deepseek',
    'plugin-package-inventory-deepseek',
  ].map((id) => ({ id, disabled: true })),
];

/** 只在已校验的写入档位加载审批服务和受守卫的原生写工具。 */
export function buildHarnessProfilePatch(workspacePlugin?: string, writeEnabled = false): readonly object[] {
  if (!workspacePlugin) return CHAT_PROFILE_PATCH;
  const workspaceTools = {
    id: 'dsh-code-workspace-tools',
    name: pathToFileURL(workspacePlugin).href,
    inject: writeEnabled ? ['tools', 'fs', 'approval', 'sandboxPolicy'] : ['tools'],
  };
  if (!writeEnabled) return [...CHAT_PROFILE_PATCH, { insert: [workspaceTools] }];
  return [
    ...CHAT_PROFILE_PATCH.filter(({ id }) => id !== 'tool-fs'),
    // Cordis 覆盖项的 name 只用于匹配，替换后端需要先禁用原条目。
    { id: 'filesystem', disabled: true },
    {
      id: 'tool-fs',
      config: { read: false, readImage: false, write: true, edit: true, applyPatch: false },
    },
    {
      insert: [
        { id: 'dsh-code-workspace-filesystem', name: '@deepseek-ai/dsh-fs-sandbox', inject: ['sandboxPolicy'] },
        { id: 'user-approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } },
        workspaceTools,
      ],
    },
  ];
}

type WorkspaceEnvironment = { readonly plugin: string; readonly root: string; readonly writeEnabled?: true };

/** 为本次运行准备隔离目录、启动补丁及 CLI 环境。 */
export async function prepareHarnessEnvironment(dshHome: string, workspace?: WorkspaceEnvironment): Promise<{
  patch: string;
  env: NodeJS.ProcessEnv;
  workspaceReady?: string;
  dispose(): Promise<void>;
}> {
  const userDir = join(dshHome, 'user');
  const tempDir = join(dshHome, 'tmp');
  await Promise.all([mkdir(userDir, { recursive: true }), mkdir(tempDir, { recursive: true })]);
  const patchDir = await mkdtemp(join(dshHome, 'sdk-launch-'));
  const patch = join(patchDir, 'profile.yml');
  const workspaceReady = workspace ? join(patchDir, 'workspace-ready') : undefined;

  try {
    // JSON 也是合法 YAML，数组结构可直接提供给 DSH 的补丁加载器。
    await writeFile(patch, JSON.stringify(buildHarnessProfilePatch(workspace?.plugin, workspace?.writeEnabled)), { flag: 'wx' });
  } catch (error) {
    await rmdir(patchDir).catch(() => {});
    throw error;
  }

  return {
    patch,
    env: {
      ...buildHarnessEnvironment(userDir, tempDir),
      DSH_CODE_WORKSPACE_ROOT: workspace?.root,
      DSH_CODE_WORKSPACE_READY: workspaceReady,
      DSH_CODE_WORKSPACE_WRITE: workspace?.writeEnabled ? '1' : undefined,
    },
    workspaceReady,
    async dispose() {
      // 只回收本轮的补丁文件和它的空目录。DSH 数据内可能有 Windows 目录联接。
      if (workspaceReady) await unlink(workspaceReady).catch(() => {});
      await unlink(patch).catch(() => {});
      await rmdir(patchDir).catch(() => {});
    },
  };
}

/** 限定继承的环境变量，用户路径和临时路径指向扩展专用目录。 */
function buildHarnessEnvironment(userDir: string, tempDir: string): NodeJS.ProcessEnv {
  const systemRoot = process.env.SystemRoot;
  const systemPaths = systemRoot ? [join(systemRoot, 'System32'), systemRoot] : ['/usr/bin', '/bin'];
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: systemRoot ? join(systemRoot, 'System32', 'cmd.exe') : undefined,
    PATH: [dirname(process.execPath), ...systemPaths].join(delimiter),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: userDir,
    USERPROFILE: userDir,
    APPDATA: userDir,
    LOCALAPPDATA: userDir,
    TMP: tempDir,
    TEMP: tempDir,
    TMPDIR: tempDir,
    DSH_PERMISSION_MODE: 'read-only',
    DSH_PRIMARY_RUNTIME: '',
    DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
  };
}
