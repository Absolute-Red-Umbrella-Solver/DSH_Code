import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const desktopTimeout = { timeout: 30_000 };

/** 使用独立 VS Code 配置和合成凭据启动真实的扩展宿主。 */
export async function launchDesktopFixture({ editor, playwright, root, extensionPath, key, baseURL, restricted = false }) {
  const { _electron } = await import(playwright ? pathToFileURL(resolve(playwright)).href : 'playwright-core');
  const require = createRequire(import.meta.url);
  const fromSdk = createRequire(require.resolve('@deepseek-ai/dsh-sdk-client/package.json'));
  const cliEntry = fromSdk.resolve('@deepseek-ai/dsh/lib/bin.js');
  const workspace = join(root, 'workspace');
  const profile = join(root, 'profile');
  const user = join(profile, 'User');
  const settings = join(user, 'settings.json');
  await Promise.all([mkdir(join(workspace, 'src'), { recursive: true }), mkdir(user, { recursive: true })]);
  await writeFile(settings, JSON.stringify({
    'dshCode.harness.nodeExecutable': process.execPath,
    'dshCode.harness.cliEntry': cliEntry,
    ...(restricted && { 'dshCode.workspace.write': true, 'dshCode.workspace.command': true }),
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'window.dialogStyle': 'custom',
    'window.restoreWindows': 'none',
    'security.workspace.trust.startupPrompt': 'always',
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': 'off',
    'telemetry.telemetryLevel': 'off',
  }, null, 2));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(VSCODE.*|ELECTRON_RUN_AS_NODE|DEEPSEEK.*|DSH_CODE_.*)$/iu.test(name)));
  const app = await _electron.launch({
    executablePath: editor,
    args: ['--user-data-dir', profile, '--shared-data-dir', join(root, 'shared-data'),
      '--extensions-dir', join(root, 'extensions'), `--extensionDevelopmentPath=${resolve(extensionPath)}`,
      '--locale', 'en-US', '--skip-welcome', '--skip-release-notes', '--new-window', '--disable-updates', workspace],
    ...desktopTimeout,
    env: { ...env, DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: baseURL },
  });
  try {
    const page = await app.firstWindow(desktopTimeout);
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(1330, 850);
      window.setSkipTaskbar(true);
      window.hide();
    });
    await page.locator('.monaco-workbench').waitFor(desktopTimeout);
    const trust = restricted ? /No, I don.t trust the authors|Open in Restricted Mode/iu
      : /^(?:Yes, I trust the authors|Trust Folder & Continue)$/iu;
    await page.getByRole('button', { name: trust }).first().press('Enter', desktopTimeout);
    const chat = await openChatView(page);
    return { app, page, chat, workspace, settings };
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}

/** 通过 VS Code 命令面板打开侧栏，以正常的 Webview 挂载流程获取聊天视图。 */
async function openChatView(page) {
  const command = 'Focus on 聊天 View';
  const quickInput = page.locator('.quick-input-widget:visible');
  const input = quickInput.locator('input').first();
  await page.locator('.monaco-workbench').evaluate((workbench) => {
    workbench.tabIndex = -1;
    workbench.focus();
  });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+P' : 'Control+Shift+P');
  await input.fill(`>${command}`, desktopTimeout);
  await quickInput.locator('.monaco-list-row').filter({ hasText: command }).first().click(desktopTimeout);
  const deadline = Date.now() + desktopTimeout.timeout;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (await frame.locator('#chat-prompt').count().catch(() => 0)) return frame;
    }
    await page.waitForTimeout(100);
  }
  throw new Error('VS Code 聊天 Webview 未挂载。');
}

/** 拖动 VS Code 辅助侧栏的分隔条，返回 Webview 的实际 CSS 宽度。 */
export async function resizeDesktopChat(page, chat, targetWidth) {
  const main = chat.locator('main.chat');
  const current = await main.boundingBox();
  if (Math.abs(current.width - targetWidth) <= 2) return Math.round(current.width);
  const sidebar = await page.locator('.part.auxiliarybar:visible').boundingBox();
  const workbench = await page.locator('.monaco-workbench').boundingBox();
  const onRight = sidebar.x + sidebar.width / 2 > workbench.width / 2;
  const boundary = onRight ? sidebar.x : sidebar.x + sidebar.width;
  const middleY = sidebar.y + sidebar.height / 2;
  const sash = await page.locator('.monaco-sash.vertical:visible').evaluateAll((elements, point) => {
    const positions = elements.map((element) => element.getBoundingClientRect())
      .filter(({ top, bottom }) => top <= point.y && bottom >= point.y)
      .map(({ left, width }) => left + width / 2);
    return positions.find((x) => Math.abs(x - point.x) <= 4);
  }, { x: boundary, y: middleY });
  assert.ok(sash !== undefined, `未找到辅助侧栏分隔条 x=${boundary}。`);
  const delta = (targetWidth - current.width) * (onRight ? -1 : 1);
  await page.mouse.move(sash, middleY);
  await page.mouse.down();
  await page.mouse.move(sash + delta, middleY, { steps: 10 });
  await page.mouse.up();
  const resized = await main.boundingBox();
  assert.ok(Math.abs(resized.width - targetWidth) <= 2, `期望侧栏宽度 ${targetWidth}px，实际 ${resized.width}px`);
  return Math.round(resized.width);
}
