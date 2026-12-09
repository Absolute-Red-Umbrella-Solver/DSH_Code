import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const stub = `data:text/javascript,${encodeURIComponent(`
  export const ConfigurationTarget = { Global: 1 };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop, remoteName: undefined };
  export const window = {
    async showQuickPick(items) {
      window.picks += 1;
      return items.find(({ key }) => key === window.key);
    },
    async showWarningMessage(...args) {
      window.warnings.push(args);
      return window.confirm?.();
    },
  };
  export const workspace = {
    load: {},
    changes: [],
    getConfiguration() {
      return {
        inspect(key) { return { globalValue: workspace.load[key], workspaceValue: true }; },
        async update(key, value, target) {
          workspace.changes.push([key, value, target]);
          workspace.load[key] = value;
        },
      };
    },
  };
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { configureWorkspaceTools, readWorkspaceToolSettings } =
  await import('../src/extension/webview/workspaceToolSettings.ts').finally(() => hooks.deregister());
const { ConfigurationTarget, UIKind, env, window, workspace } = await import(stub);

function folder(name: string) {
  const fsPath = join(tmpdir(), name);
  return { uri: { scheme: 'file', authority: '', fsPath, toString: () => fsPath } };
}

function reset() {
  env.uiKind = UIKind.Desktop;
  env.remoteName = undefined;
  workspace.isTrusted = true;
  workspace.workspaceFolders = [folder('dsh-tool-settings-first')];
  workspace.load = {};
  workspace.changes = [];
  window.key = 'workspace.command';
  window.picks = 0;
  window.warnings = [];
  window.confirm = undefined;
}

test('工具权限忽略工作区值，只有原生确认后才单独更新选中的用户设置', async () => {
  reset();
  assert.deepEqual(readWorkspaceToolSettings(), { writeEnabled: false, commandEnabled: false });
  await configureWorkspaceTools(() => true);
  assert.deepEqual(workspace.changes, []);
  assert.equal(window.warnings[0][1].modal, true);
  assert.match(window.warnings[0][1].detail, /本机用户权限运行，不受文件或网络沙箱约束/u);

  window.confirm = () => '开启';
  await configureWorkspaceTools(() => true);
  assert.deepEqual(workspace.changes, [['workspace.command', true, ConfigurationTarget.Global]]);
  assert.deepEqual(readWorkspaceToolSettings(), { writeEnabled: false, commandEnabled: true });

  window.warnings = [];
  await configureWorkspaceTools(() => true);
  assert.deepEqual(workspace.changes[1], ['workspace.command', false, ConfigurationTarget.Global]);
  assert.deepEqual(window.warnings, []);
});

test('工具权限设置只在受信任的本地桌面工作区打开', async () => {
  const unsupportedWindows = [
    () => { workspace.isTrusted = false; },
    () => { workspace.workspaceFolders = []; },
    () => { env.remoteName = 'test-remote'; },
    () => { env.uiKind = UIKind.Web; },
  ];
  for (const setup of unsupportedWindows) {
    reset();
    setup();
    window.confirm = () => '开启';
    await configureWorkspaceTools(() => true);
    assert.equal(window.picks, 0);
    assert.deepEqual(workspace.changes, []);
  }
});

test('工具权限在忙碌、工作区变化或失去信任后不会保存', async () => {
  reset();
  await configureWorkspaceTools(() => false);
  assert.equal(window.picks, 0);

  let idle = true;
  window.confirm = () => {
    idle = false;
    return '开启';
  };
  await configureWorkspaceTools(() => idle);
  window.confirm = () => {
    workspace.workspaceFolders = [folder('dsh-tool-settings-replacement')];
    return '开启';
  };
  await configureWorkspaceTools(() => true);
  window.confirm = () => {
    workspace.isTrusted = false;
    return '开启';
  };
  await configureWorkspaceTools(() => true);
  assert.equal(window.picks, 3);
  assert.deepEqual(workspace.changes, []);
});

test('输入栏指定工具和目标状态，开启须原生确认，重复设置不再次提示', async () => {
  reset();
  const change = { tool: 'write', enabled: true } as const;
  await configureWorkspaceTools(() => true, change);
  assert.deepEqual(workspace.changes, []);
  assert.equal(window.warnings[0][0], '开启文件写入？');
  assert.equal(window.warnings[0][1].modal, true);

  window.confirm = () => '开启';
  await configureWorkspaceTools(() => true, change);
  await configureWorkspaceTools(() => true, change);
  assert.deepEqual(workspace.changes, [['workspace.write', true, ConfigurationTarget.Global]]);
  assert.deepEqual(readWorkspaceToolSettings(), { writeEnabled: true, commandEnabled: false });
  assert.equal(window.picks, 0);
  assert.equal(window.warnings.length, 2);

  await configureWorkspaceTools(() => true, { ...change, enabled: false });
  assert.deepEqual(workspace.changes[1], ['workspace.write', false, ConfigurationTarget.Global]);
  assert.equal(window.warnings.length, 2);
});

test('输入栏无法绕过本机信任、会话有效性或修改冲突检查', async () => {
  reset();
  const change = { tool: 'command', enabled: true } as const;
  workspace.isTrusted = false;
  await configureWorkspaceTools(() => true, change);
  assert.equal(window.warnings.length, 0);

  workspace.isTrusted = true;
  let valid = true;
  window.confirm = () => {
    valid = false;
    return '开启';
  };
  await configureWorkspaceTools(() => valid, change);
  window.confirm = () => {
    // 确认框打开期间，用户从 VS Code 设置中改变了同一档位。
    workspace.load['workspace.command'] = true;
    return '开启';
  };
  await configureWorkspaceTools(() => true, change);
  assert.deepEqual(workspace.changes, []);
});
