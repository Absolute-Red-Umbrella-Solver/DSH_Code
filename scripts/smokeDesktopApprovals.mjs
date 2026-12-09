import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarnessModelFixture } from './fixtures/harnessModelFixture.mjs';
import { desktopTimeout, launchDesktopFixture, resizeDesktopChat } from './fixtures/vscodeDesktopFixture.mjs';

const [editor, playwright] = process.argv.slice(2);
if (!editor) throw new Error('用法：node scripts/smokeDesktopApprovals.mjs <VS Code executable> [playwright-core entry]');
const extensionPath = fileURLToPath(new URL('..', import.meta.url));
const fixtureRoot = await mkdtemp(join(extensionPath, 'dist', '_desktop-operation-approvals-'));
const key = 'dsh-code-desktop-approval-fixture-key';
const fixture = await startHarnessModelFixture({ key });
const options = { editor: resolve(editor), playwright, extensionPath, key, baseURL: fixture.baseURL };

const READ_TOOLS = ['ask_user_question', 'glob', 'grep', 'read'];
const WRITE_TOOLS = [...READ_TOOLS, 'edit', 'write'].sort();
const COMMAND_TOOLS = [...READ_TOOLS, 'run_command'].sort();
const WRITE_CONTENT = 'Created after one synthetic approval.\n';
const WRITE_TARGET = `src/${'operation-approval-'.repeat(5)}fixture.txt`;
const DENIED_TARGET = 'src/denied.txt';
const WRITE_JUSTIFICATION = 'Create an isolated fixture file.';

/** 每个阶段仅执行事先定义的合成模型输出，并保留实际请求用于断言。 */
function phase(...responses) {
  const start = fixture.requests.length;
  fixture.respondWith(() => {
    const index = fixture.requests.length - start - 1;
    assert.ok(responses[index], `桌面回环收到意外的第 ${index + 1} 个请求。`);
    return responses[index];
  });
  return (tools) => {
    const requests = fixture.requests.slice(start);
    assert.equal(requests.length, responses.length);
    for (const body of requests) assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(), tools);
    return requests.at(-1);
  };
}

function writeCall(id, path) {
  return { id, name: 'write', args: {
    file_path: path, content: WRITE_CONTENT, sandbox_permissions: 'workspace-write', justification: WRITE_JUSTIFICATION,
  } };
}

function assertToolResult(body, callId, isError) {
  const result = body.messages.at(-1)?.content?.find?.(
    ({ type, tool_use_id }) => type === 'tool_result' && tool_use_id === callId,
  );
  assert.ok(result, `缺少 ${callId} 的工具结果`);
  assert.equal(Boolean(result.is_error), isError, JSON.stringify(result));
  return typeof result.content === 'string'
    ? result.content : result.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
}

async function send(chat, prompt) {
  const input = chat.locator('#chat-prompt');
  await input.fill(prompt, desktopTimeout);
  await chat.locator('button[aria-label="发送"]:enabled').waitFor(desktopTimeout);
  await input.press('Enter', desktopTimeout);
}

function approvals(chat) {
  return {
    trigger: chat.getByRole('button', { name: '操作审批', exact: true }),
    panel: chat.getByRole('dialog', { name: '工作区操作权限' }),
    write: chat.getByRole('switch', { name: '文件写入', exact: true }),
    command: chat.getByRole('switch', { name: '命令执行', exact: true }),
    request: chat.getByRole('region', { name: '工作区写入审批', exact: true }),
    receipt: chat.locator('.chat-tool-approval-result[role="status"]'),
  };
}

async function openPolicies({ trigger, panel }) {
  if (!await panel.isVisible()) await trigger.press('Enter', desktopTimeout);
  await panel.waitFor(desktopTimeout);
}

async function setPolicy(desktop, controls, tool, enabled) {
  const control = controls[tool];
  await openPolicies(controls);
  await control.press('Space', desktopTimeout);
  if (enabled) {
    const confirm = desktop.page.getByRole('dialog').filter({ hasText: tool === 'write' ? '开启文件写入？' : '开启命令执行？' });
    await confirm.getByRole('button', { name: '开启', exact: true }).press('Enter', desktopTimeout);
    await confirm.waitFor({ state: 'hidden', ...desktopTimeout });
  }
  await openPolicies(controls);
  await control.and(desktop.chat.locator(`[aria-checked="${enabled}"]`)).waitFor(desktopTimeout);
  const settings = JSON.parse(await readFile(desktop.settings, 'utf8'));
  assert.equal(settings[`dshCode.workspace.${tool}`], enabled);
  assert.equal(await controls[tool === 'write' ? 'command' : 'write'].getAttribute('aria-checked'), 'false');
  await controls.trigger.press('Enter', desktopTimeout);
  await controls.panel.waitFor({ state: 'hidden', ...desktopTimeout });
}

/** 在真实桌面侧栏验证菜单和详情的布局。 */
async function checkLayouts(desktop, subject, prepare) {
  const main = desktop.chat.locator('main.chat');
  for (const targetWidth of [180, 720]) {
    const width = await resizeDesktopChat(desktop.page, desktop.chat, targetWidth);
    await prepare?.();
    const overflow = await main.evaluate((element) => ({
      viewport: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      chat: element.scrollWidth - element.clientWidth,
    }));
    assert.ok(overflow.viewport <= 1 && overflow.chat <= 1, `侧栏 ${width}px 横向溢出 ${JSON.stringify(overflow)}`);
    const bounds = await main.boundingBox();
    const subjectBounds = await subject.boundingBox();
    assert.ok(subjectBounds.x >= bounds.x - 1 && subjectBounds.x + subjectBounds.width <= bounds.x + bounds.width + 1,
      `侧栏 ${width}px 控件超出可见范围`);
  }
}

async function checkTrustedDesktop(desktop) {
  const { chat, workspace } = desktop;
  const controls = approvals(chat);
  const { trigger, panel, write, command, request, receipt } = controls;
  await openPolicies(controls);
  assert.equal(await write.getAttribute('aria-checked'), 'false');
  assert.equal(await command.getAttribute('aria-checked'), 'false');
  assert.equal(await trigger.evaluate((element) => Boolean(element.parentElement.previousElementSibling
    ?.querySelector('button[aria-label="引用权限"]'))), true, '操作审批入口位于引用权限之后');
  await checkLayouts(desktop, panel, () => openPolicies(controls));
  const panelBox = await panel.boundingBox();
  const buttonBox = await trigger.boundingBox();
  assert.ok(panelBox.y + panelBox.height <= buttonBox.y + 2, '权限面板应向上展开');
  await write.press('Escape', desktopTimeout);
  await panel.waitFor({ state: 'hidden', ...desktopTimeout });
  assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);

  const initial = phase({ text: 'Desktop default read-only verified.' });
  await send(chat, 'Check default operation policy.');
  await chat.getByText('Desktop default read-only verified.', { exact: true }).waitFor(desktopTimeout);
  initial(READ_TOOLS);
  await setPolicy(desktop, controls, 'write', true);

  const deny = writeCall('toolu_desktop_denied', DENIED_TARGET);
  const denyPhase = phase({ tools: [deny] }, { text: 'Desktop rejection verified.' });
  await send(chat, 'Try one synthetic write for rejection.');
  await request.getByText(DENIED_TARGET, { exact: true }).waitFor(desktopTimeout);
  const deniedFile = join(workspace, DENIED_TARGET);
  await assert.rejects(access(deniedFile), { code: 'ENOENT' });
  await trigger.press('Enter', desktopTimeout);
  assert.equal(await request.evaluate((element) => element.contains(document.activeElement)), true);
  await request.getByRole('button', { name: '拒绝', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await receipt.filter({ hasText: '已拒绝' }).waitFor(desktopTimeout);
  assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
  await chat.getByText('Desktop rejection verified.', { exact: true }).waitFor(desktopTimeout);
  assertToolResult(denyPhase(WRITE_TOOLS), deny.id, true);
  await assert.rejects(access(deniedFile), { code: 'ENOENT' });

  const allow = writeCall('toolu_desktop_approved', WRITE_TARGET);
  const allowPhase = phase({ tools: [allow] }, { text: 'Desktop one-time approval verified.' });
  await send(chat, 'Try one synthetic write for approval.');
  await request.getByText(WRITE_TARGET, { exact: true }).waitFor(desktopTimeout);
  await request.getByText('待审批', { exact: true }).waitFor(desktopTimeout);
  const approvedFile = join(workspace, WRITE_TARGET);
  await assert.rejects(access(approvedFile), { code: 'ENOENT' });
  await checkLayouts(desktop, request);
  await request.getByRole('button', { name: '允许一次', exact: true }).press('Space', desktopTimeout);
  await receipt.filter({ hasText: '已批准' }).waitFor(desktopTimeout);
  await chat.getByText('Desktop one-time approval verified.', { exact: true }).waitFor(desktopTimeout);
  assertToolResult(allowPhase(WRITE_TOOLS), allow.id, false);
  assert.equal(await readFile(approvedFile, 'utf8'), WRITE_CONTENT);

  const invalid = writeCall('toolu_desktop_invalid', '');
  const invalidPhase = phase({ tools: [invalid] }, { text: 'Desktop invalid tool input verified.' });
  await send(chat, 'Check rejection of an empty synthetic target.');
  await chat.getByText('Desktop invalid tool input verified.', { exact: true }).waitFor(desktopTimeout);
  assert.equal(await request.count(), 0);
  assertToolResult(invalidPhase(WRITE_TOOLS), invalid.id, true);
  assert.equal(await readFile(approvedFile, 'utf8'), WRITE_CONTENT);

  const cancel = writeCall('toolu_desktop_cancelled', 'src/cancelled.txt');
  const cancelled = phase({ tools: [cancel] });
  await send(chat, 'Check stopping a pending synthetic write.');
  await request.getByText(cancel.args.file_path, { exact: true }).waitFor(desktopTimeout);
  await chat.getByRole('button', { name: '停止生成', exact: true }).press('Enter', desktopTimeout);
  await receipt.filter({ hasText: '审批已取消' }).waitFor(desktopTimeout);
  await chat.getByText('已停止', { exact: true }).waitFor(desktopTimeout);
  await assert.rejects(access(join(workspace, cancel.args.file_path)), { code: 'ENOENT' });
  cancelled(WRITE_TOOLS);

  await setPolicy(desktop, controls, 'write', false);
  const disabled = phase({ text: 'Desktop write policy disabled.' });
  await send(chat, 'Check the next turn after disabling writes.');
  await chat.getByText('Desktop write policy disabled.', { exact: true }).waitFor(desktopTimeout);
  disabled(READ_TOOLS);

  await checkCommandApproval(desktop, controls);
}

async function checkCommandApproval(desktop, controls) {
  const { chat } = desktop;
  await setPolicy(desktop, controls, 'command', true);
  const marker = 'dsh-desktop-approved-command';
  const args = { command: `echo ${marker}`, workdir: 'src', justification: 'Print an isolated test marker.' };
  const call = { id: 'toolu_desktop_command', name: 'run_command', args };
  const complete = 'Desktop command approval verified.';
  const verify = phase({ tools: [call] }, { text: complete });
  await send(chat, 'Check the isolated foreground command approval.');
  const request = chat.getByRole('region', { name: '工作区命令审批', exact: true });
  await request.getByText(args.command, { exact: true }).waitFor(desktopTimeout);
  assert.equal(await request.getByText(args.workdir, { exact: true }).count(), 1);
  assert.equal(await request.getByText(/本机用户权限/u).count(), 1);
  await request.getByRole('button', { name: '允许一次', exact: true }).press('Enter', desktopTimeout);
  await controls.receipt.filter({ hasText: '已批准' }).waitFor(desktopTimeout);
  await chat.getByText(complete, { exact: true }).waitFor(desktopTimeout);
  const result = assertToolResult(verify(COMMAND_TOOLS), call.id, false);
  assert.ok(result.includes(marker));
  assert.match(result, /Exit code: 0/u);
}

async function checkRestrictedDesktop({ chat }) {
  const { trigger, panel } = approvals(chat);
  await openPolicies({ trigger, panel });
  await panel.getByText(/工作区未受信任/u).waitFor(desktopTimeout);
  assert.equal(await panel.getByRole('switch').count(), 0);
  await trigger.press('Enter', desktopTimeout);
  const restricted = phase({ text: 'Desktop restricted mode verified.' });
  await send(chat, 'Check the restricted scope with enabled global test preferences.');
  await chat.getByText('Desktop restricted mode verified.', { exact: true }).waitFor(desktopTimeout);
  restricted([]);
}

try {
  for (const restricted of [false, true]) {
    const root = join(fixtureRoot, restricted ? 'restricted' : 'trusted');
    const desktop = await launchDesktopFixture({ ...options, root, restricted });
    try {
      await (restricted ? checkRestrictedDesktop(desktop) : checkTrustedDesktop(desktop));
    } catch (error) {
      console.error(await desktop.chat.locator('main.chat').innerText({ timeout: 1_000 }).catch(() => ''));
      throw error;
    } finally {
      await desktop.app.close();
    }
  }
  assert.deepEqual(fixture.errors, []);
  console.log('桌面审批通过：工具栏、键盘、180/720px 布局、默认只读、未受信任、拒绝和重复点击、批准后落盘、空路径、停止、独立命令权限。');
} finally {
  await fixture.close();
}
