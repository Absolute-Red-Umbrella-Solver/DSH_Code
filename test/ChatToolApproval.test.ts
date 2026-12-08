import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatState } from '../src/shared/protocol/chat.ts';
import type { ChatToolApproval as PendingToolApproval } from '../src/shared/protocol/toolApproval.ts';
import { readChatState } from '../src/webview/features/chat/readChatState.ts';

const component = new URL('../src/webview/features/chat/ChatToolApproval.tsx', import.meta.url);
const styles = new URL('../src/webview/features/chat/chatToolApproval.css', import.meta.url);
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === styles.href) return { format: 'module', source: '', shortCircuit: true };
    if (url === component.href) {
      const { code } = transformSync(readFileSync(component, 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { ChatToolApproval } = await import('../src/webview/features/chat/ChatToolApproval.tsx')
  .finally(() => hooks.deregister());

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
    { ...running, toolApproval: { ...approval, requestId: 'other-request' } },
    { ...running, toolApproval: { ...approval, paths: ['../outside.ts'] } },
    { ...running, toolApproval: { ...approval, expiresAt: 'tomorrow' } },
  ]) {
    assert.equal(readChatState({ type: 'state', state }), undefined);
  }
});
