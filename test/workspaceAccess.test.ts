import assert from 'node:assert/strict';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const stub = `data:text/javascript,${encodeURIComponent(`
  export const ConfigurationTarget = { Global: 1 };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop, remoteName: undefined };
  export const window = {};
  export const workspace = {
    isTrusted: true,
    workspaceFolders: [],
    options: {},
    getConfiguration() {
      return {
        inspect(key) { return { globalValue: workspace.options[key], workspaceValue: true }; },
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
const { canApproveWorkspaceTool } = await import('../src/extension/webview/workspaceAccess.ts').finally(() => hooks.deregister());
const { env, UIKind, workspace } = await import(stub);

test('实时审批权限只接受可信本机首根和相应的用户级开关', async (t) => {
  const first = await mkdtemp(join(tmpdir(), 'dsh-first-root-'));
  const second = await mkdtemp(join(tmpdir(), 'dsh-second-root-'));
  t.after(async () => {
    await rmdir(first);
    await rmdir(second);
  });
  const [root, other] = await Promise.all([realpath(first), realpath(second)]);
  const folder = (fsPath: string) => ({ uri: { scheme: 'file', authority: '', fsPath } });
  workspace.workspaceFolders = [folder(first), folder(second)];
  workspace.options = { 'workspace.write': true };
  assert.equal(canApproveWorkspaceTool(root, 'write'), true);
  assert.equal(canApproveWorkspaceTool(root, 'edit'), true);
  assert.equal(canApproveWorkspaceTool(other, 'write'), false);
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), false);

  workspace.options = { 'workspace.command': true };
  assert.equal(canApproveWorkspaceTool(root, 'write'), false);
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), true);
  workspace.isTrusted = false;
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), false);
  workspace.isTrusted = true;
  env.remoteName = 'remote';
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), false);
  env.remoteName = undefined;
  env.uiKind = UIKind.Web;
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), false);
  env.uiKind = UIKind.Desktop;
  workspace.workspaceFolders.reverse();
  assert.equal(canApproveWorkspaceTool(root, 'run_command'), false);
  assert.equal(canApproveWorkspaceTool(other, 'run_command'), true);
});
