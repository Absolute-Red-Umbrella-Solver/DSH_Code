import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkspaceVersionEntries } from './workspace/workspaceReadVersions.ts';
import { removeWorkspaceVersionFile, writeWorkspaceVersionFile } from './workspace/workspaceVersionFile.ts';
import { workspaceWriteActivityPath } from './workspace/workspaceWriteActivity.ts';

// 末层补丁为侧栏启用框架身份，并关闭原生工具和可选的服务端数据上报。
const CHAT_PROFILE_PATCH = [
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

const ASK_USER_PLUGINS = [
  { id: 'user-questions', name: '@deepseek-ai/dsh-user-questions' },
  { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'legacy' } },
];

function systemPrompt(enableQuestions: boolean, writeEnabled: boolean, commandEnabled: boolean) {
  return {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    // Cordis 按项替换整个 config，需要保留 sdk-minimal 的上下文开关和角色前缀。
    config: {
      includeHarnessIdentity: true,
      includeRuntimeContext: false,
      personaPrefix: 'You are a helpful software engineer assistant.'
        + (enableQuestions ? ' Ask a concise question before making changes when a key requirement is missing.' : '')
        + (writeEnabled ? ' Read an existing file before changing it. Use workspace-relative file_path, sandbox_permissions'
          + ' set to workspace-write, and a brief justification for each write or edit approval.' : '')
        + (commandEnabled ? ' Use run_command for user-approved foreground commands. Use a working directory relative'
          + ' to the workspace. Prefer write and edit to change files so the user can review and undo changes.' : ''),
    },
  };
}

/** 写工具与前台命令按各自的用户授权加载，原生终端保持关闭。 */
export function buildHarnessProfilePatch(workspacePlugin?: string, writeEnabled = false, commandEnabled = false): readonly object[] {
  const profile = [systemPrompt(Boolean(workspacePlugin), Boolean(workspacePlugin && writeEnabled),
    Boolean(workspacePlugin && commandEnabled)), ...CHAT_PROFILE_PATCH];
  if (!workspacePlugin) return profile;
  const workspaceTools = {
    id: 'dsh-code-workspace-tools',
    name: pathToFileURL(workspacePlugin).href,
    inject: [
      'tools',
      ...(writeEnabled ? ['fs', 'approval', 'sandboxPolicy'] : commandEnabled ? ['approval'] : []),
      ...(commandEnabled ? ['subprocess'] : []),
    ],
  };
  const approve = { id: 'user-approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } };
  if (!writeEnabled) {
    return [...profile, { insert: [...(commandEnabled ? [approve] : []), ...ASK_USER_PLUGINS, workspaceTools] }];
  }
  return [
    ...profile.filter(({ id }) => id !== 'tool-fs'),
    // Cordis 覆盖项的 name 只用于匹配，替换后端需要先禁用原条目。
    { id: 'filesystem', disabled: true },
    {
      id: 'tool-fs',
      config: { read: false, readImage: false, write: true, edit: true, applyPatch: false },
    },
    {
      insert: [
        { id: 'dsh-code-workspace-filesystem', name: '@deepseek-ai/dsh-fs-sandbox', inject: ['sandboxPolicy'] },
        approve,
        ...ASK_USER_PLUGINS,
        workspaceTools,
      ],
    },
  ];
}

type WorkspaceEnvironment = {
  readonly plugin: string;
  readonly root: string;
  readonly writeEnabled?: true;
  readonly commandEnabled?: true;
  readonly snapshot?: { readonly root: string; readonly id: string };
  readonly versions?: WorkspaceVersionEntries;
  readonly resumed?: boolean;
};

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

  async function dispose(): Promise<void> {
    // 只回收本轮的补丁文件和它的空目录。DSH 数据内可能有 Windows 目录联接。
    if (workspaceReady) {
      if (workspace?.writeEnabled) await unlink(workspaceWriteActivityPath(workspaceReady)).catch(() => {});
      await removeWorkspaceVersionFile(workspaceReady);
      await unlink(workspaceReady).catch(() => {});
    }
    await unlink(patch).catch(() => {});
    await rmdir(patchDir).catch(() => {});
  }
  try {
    // JSON 也是合法 YAML，数组结构可直接提供给 DSH 的补丁加载器。
    const profile = buildHarnessProfilePatch(workspace?.plugin, workspace?.writeEnabled, workspace?.commandEnabled);
    await writeFile(patch, JSON.stringify(profile), { flag: 'wx' });
    if (workspaceReady && workspace?.versions?.length) await writeWorkspaceVersionFile(workspaceReady, workspace.versions);
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    patch,
    env: {
      ...buildHarnessEnvironment(userDir, tempDir),
      DSH_CODE_WORKSPACE_ROOT: workspace?.root,
      DSH_CODE_WORKSPACE_READY: workspaceReady,
      DSH_CODE_WORKSPACE_WRITE: workspace?.writeEnabled ? '1' : undefined,
      DSH_CODE_WORKSPACE_COMMAND: workspace?.commandEnabled ? '1' : undefined,
      DSH_CODE_COMMAND_PATH: workspace?.commandEnabled ? process.env.DSH_CODE_COMMAND_PATH : undefined,
      DSH_CODE_WORKSPACE_RESUME: workspace?.resumed ? '1' : undefined,
      DSH_CODE_SNAPSHOT_ROOT: workspace?.writeEnabled ? workspace.snapshot?.root : undefined,
      DSH_CODE_SNAPSHOT_ID: workspace?.writeEnabled ? workspace.snapshot?.id : undefined,
    },
    workspaceReady,
    dispose,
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
