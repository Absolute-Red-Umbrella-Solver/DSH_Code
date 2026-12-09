import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatState } from '../src/shared/protocol/chat.ts';
import type { ChatToolApproval as PendingToolApproval, ToolApprovalStatus } from '../src/shared/protocol/toolApproval.ts';
import { readChatState } from '../src/webview/features/chat/readChatState.ts';

const components = [
  new URL('../src/webview/features/chat/ChatToolApproval.tsx', import.meta.url).href,
  new URL('../src/webview/features/chat/ChatOperationApproval.tsx', import.meta.url).href,
];
const styles = [
  new URL('../src/webview/features/chat/chatToolApproval.css', import.meta.url).href,
  new URL('../src/webview/features/chat/chatOperationApproval.css', import.meta.url).href,
];
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (styles.includes(url)) return { format: 'module', source: '', shortCircuit: true };
    if (components.includes(url)) {
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const [{ ChatToolApproval, ChatToolApprovalResult, TOOL_APPROVAL_PANEL_ID }, { ChatOperationApproval }] = await Promise.all([
  import('../src/webview/features/chat/ChatToolApproval.tsx'),
  import('../src/webview/features/chat/ChatOperationApproval.tsx'),
]).finally(() => hooks.deregister());

const approval: PendingToolApproval = {
  id: 'approval-1', requestId: 'request-1', callId: 'toolu_write', toolName: 'write',
  paths: ['src/main.ts'], reason: '更新 <script> 示例', expiresAt: Date.now() + 60_000,
};
const running: ChatState = {
  runtime: 'harness', status: 'running', activeRequestId: approval.requestId, modelId: 'deepseek-flash',
  messages: [], attachments: [], permissionMode: 'ask', toolApproval: approval,
  toolScope: { mode: 'workspace', folderName: 'example', writeEnabled: true },
  context: { source: 'unavailable', usedTokens: null, limitTokens: null },
};

test('审批卡片用普通文字展示文件和模型理由，允许键盘触达两项决定', () => {
  const html = renderToStaticMarkup(createElement(ChatToolApproval, { approval, decide: () => {} }));
  assert.match(html, /aria-labelledby="tool-approval-heading"/u);
  assert.match(html, /<code>write<\/code>/u);
  assert.match(html, /<code>src\/main\.ts<\/code>/u);
  assert.match(html, /模型理由 更新 &lt;script&gt; 示例/u);
  assert.doesNotMatch(html, /<script/u);
  assert.match(html, /待审批<\/span>/u);
  assert.match(html, /role="timer"[^>]*>剩余 \d+ 秒<\/span>/u);
  assert.match(html, /<button[^>]*type="button"[^>]*>[\s\S]*拒绝<\/button>[\s\S]*<button[^>]*type="button"[^>]*>[\s\S]*允许一次<\/button>/u);
  assert.doesNotMatch(html, /disabled=""|autofocus/u);
});

test('缺少目标时保留工具和理由，审批已超时则禁用按钮', () => {
  const expired = { ...approval, callId: undefined, paths: [], expiresAt: Date.now() - 1000 };
  const html = renderToStaticMarkup(createElement(ChatToolApproval, { approval: expired, decide: () => {} }));
  assert.match(html, /<code>write<\/code>/u);
  assert.match(html, /未提供目标路径/u);
  assert.match(html, /role="status">审批已超时<\/span>/u);
  assert.equal(html.match(/disabled=""/gu)?.length, 2);
});

test('命令审批按原样显示完整命令和工作目录，不使用写入卡片的路径占位', () => {
  const commandApproval: PendingToolApproval = {
    id: 'approval-command', requestId: running.activeRequestId!, callId: 'toolu_command', toolName: 'run_command',
    paths: [],
    command: { text: "Write-Output  '<fixture>'", directory: 'src/tests' },
    reason: '运行验证', expiresAt: Date.now() + 60_000,
  };
  const state = readChatState({ type: 'state', state: {
    ...running, toolApproval: commandApproval,
    toolScope: { mode: 'workspace', folderName: 'example', writeEnabled: true, commandEnabled: true },
  } });
  assert.ok(state?.toolApproval);
  const html = renderToStaticMarkup(createElement(ChatToolApproval, { approval: state.toolApproval, decide: () => {} }));
  assert.match(html, /工作区命令审批/u);
  assert.match(html, /以本机用户权限运行，可访问工作区外的文件和网络。文件改动无法通过面板撤销。/u);
  assert.match(html, /<pre aria-label="待执行命令"[^>]*><code>Write-Output {2}&#x27;&lt;fixture&gt;&#x27;<\/code><\/pre><p>工作目录 <code dir="ltr">src\/tests<\/code>/u);
  assert.doesNotMatch(html, /未提供目标路径|<fixture>/u);
  assert.match(html, /拒绝<\/button>[\s\S]*允许一次<\/button>/u);
});

test('界面仅在当前 Harness 轮次接收有效的工具审批', () => {
  assert.equal(readChatState({ type: 'state', state: running }), running);
  const unknownTarget = { ...running, toolApproval: { ...approval, callId: undefined, paths: [] } };
  assert.equal(readChatState({ type: 'state', state: unknownTarget }), unknownTarget);
  for (const state of [
    { ...running, activeRequestId: undefined },
    { ...running, status: 'idle', activeRequestId: undefined },
    { ...running, runtime: 'demo', toolScope: undefined },
    { ...running, stopping: true },
    { ...running, toolScope: { mode: 'workspace', folderName: 'example', commandEnabled: true } },
    { ...running, toolScope: { mode: 'isolated', reason: '没有工作区权限' } },
    { ...running, toolApproval: { ...approval, requestId: 'other-request' } },
    { ...running, toolApproval: { ...approval, paths: ['../outside.ts'] } },
    { ...running, toolApproval: { ...approval, expiresAt: 'tomorrow' } },
    { ...running, toolApproval: { ...approval, submitted: 'yes' } },
  ]) {
    assert.equal(readChatState({ type: 'state', state }), undefined);
  }
});

test('宿主已受理的审批即使重新打开侧栏也不可重复决定', () => {
  const state = readChatState({ type: 'state', state: { ...running, toolApproval: { ...approval, submitted: true } } });
  assert.ok(state?.toolApproval);
  const html = renderToStaticMarkup(createElement(ChatToolApproval, { approval: state.toolApproval, decide: () => {} }));
  assert.match(html, /role="status">已提交决定<\/span>/u);
  assert.equal(html.match(/disabled=""/gu)?.length, 2);
  assert.doesNotMatch(html, /role="timer"/u);
});

test('终态只显示当次审批类型和结果，审批通过与操作成功分开', () => {
  const labels: Record<ToolApprovalStatus, string> = {
    approved: '已批准', rejected: '已拒绝', expired: '审批已超时',
    cancelled: '审批已取消', blocked: '权限校验未通过',
  };
  for (const [status, label] of Object.entries(labels)) {
    const state = readChatState({ type: 'state', state: {
      ...running, toolApproval: undefined,
      toolApprovalResult: {
        id: approval.id, requestId: approval.requestId, toolName: 'run_command', status,
        command: { text: 'fixture-private-command' },
      },
    } });
    assert.ok(state?.toolApprovalResult);
    const html = renderToStaticMarkup(createElement(ChatToolApprovalResult, { result: state.toolApprovalResult }));
    assert.match(html, /role="status"/u);
    assert.ok(html.includes(`命令审批 · <strong>${label}</strong>`));
    assert.doesNotMatch(html, /<button|执行成功|fixture-private-command/u);
  }
});

test('终态接受本轮完成后的回执，拒绝旧轮、未知结果和并发待审', () => {
  const toolApprovalResult = { id: approval.id, requestId: approval.requestId, toolName: 'write', status: 'rejected' };
  const state = { ...running, toolApproval: undefined, toolApprovalResult };
  assert.equal(readChatState({ type: 'state', state }), state);
  const finished = { ...state, activeRequestId: undefined, status: 'idle' };
  assert.equal(readChatState({ type: 'state', state: finished }), finished);
  for (const invalid of [
    { ...state, activeRequestId: 'other-request' },
    { ...state, toolApproval: approval },
    { ...state, toolApprovalResult: { ...toolApprovalResult, status: 'pending' } },
    { ...state, toolApprovalResult: { ...toolApprovalResult, id: '../invalid' } },
  ]) {
    assert.equal(readChatState({ type: 'state', state: invalid }), undefined);
  }
});

test('操作审批入口能区分当前策略和待审请求，无需依赖视觉图标', () => {
  const props = {
    canConfigure: true, pending: false, policy: running.toolScope,
    showApproval: () => {}, setPolicy: () => {}, triggerRef: createRef<HTMLButtonElement>(),
  };
  const idle = renderToStaticMarkup(createElement(ChatOperationApproval, props));
  assert.match(idle, /aria-label="操作审批"/u);
  assert.match(idle, /aria-haspopup="dialog"/u);
  assert.match(idle, /aria-description="文件写入逐次审批"/u);
  assert.doesNotMatch(idle, /role="dialog"/u);

  const waiting = renderToStaticMarkup(createElement(ChatOperationApproval, { ...props, pending: true }));
  assert.match(waiting, /aria-description="待审批"/u);
  assert.ok(waiting.includes(`aria-controls="${TOOL_APPROVAL_PANEL_ID}"`));
  assert.doesNotMatch(waiting, /aria-haspopup|disabled=""/u);

  const unavailable = renderToStaticMarkup(createElement(ChatOperationApproval, {
    ...props, policy: { mode: 'isolated', reason: '当前工作区未受信任' },
  }));
  assert.match(unavailable, /aria-description="操作权限不可用"/u);
});
