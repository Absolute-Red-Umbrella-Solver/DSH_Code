import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatConversation, type PromptInput, type PromptResult } from '../src/extension/chat/ChatConversation.ts';
import { WorkspaceChatFileError } from '../src/extension/chat/readWorkspaceChatFile.ts';
import type { ChatTranscript } from '../src/extension/chat/sessionStore.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import type { ChatState, ContextUsage } from '../src/shared/protocol/chat.ts';
import { readChatState } from '../src/webview/features/chat/readChatState.ts';

const ATTACHMENT = { id: 'notes-file', name: 'notes.md', path: 'docs/notes.md' };
const UNKNOWN_USAGE: ContextUsage = { usedTokens: null, limitTokens: null, source: 'unavailable' };

test('运行中不会重复执行同一轮，其他提交会收到各自的拒绝回执', async () => {
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let finish!: (result: PromptResult) => void;
  const running = new Promise<PromptResult>((resolve) => {
    finish = resolve;
  });
  const requests: PromptInput[] = [];
  const conversation = new ChatConversation((input) => {
    requests.push(input);
    signalStarted();
    return running;
  });
  const original = conversation.snapshot;
  const published: ChatState[] = [];
  const publish = () => {
    published.push(conversation.snapshot);
  };

  // 在第一轮等待执行器时发出第二轮，验证宿主侧并发约束。
  const first = conversation.submit('request-1', '第一轮', publish);
  await started;
  const accepted = conversation.snapshot;
  assert.equal(accepted.status, 'running');
  assert.deepEqual(accepted.submission, { id: 'request-1', accepted: true });

  await conversation.submit('request-1', '第一轮', publish);
  assert.strictEqual(published.at(-1), accepted);
  await conversation.submit('request-2', '第二轮', publish);
  assert.deepEqual(published.at(-1)?.submission, { id: 'request-2', accepted: false });

  finish({ ok: true, answer: '第一轮的答复' });
  await first;
  assert.deepEqual(requests, [{ prompt: '第一轮', modelId: 'deepseek-flash', files: [] }]);
  assert.equal(conversation.snapshot.status, 'idle');
  assert.deepEqual(conversation.snapshot.messages.map((message) => message.content), [
    '第一轮', '第一轮的答复',
  ]);
  assert.deepEqual(original.messages, []);
  assert.equal(original.context.usedTokens, 0);
  assert.equal(accepted.messages.length, 1);
});

test('执行器异常转换为安全提示，下一轮可正常继续', async () => {
  const conversation = new ChatConversation(async ({ prompt }) => {
    if (prompt === '触发异常') {
      throw new Error('private-token=fixture-secret');
    }
    return { ok: true, answer: '已完成' };
  });

  await conversation.submit('request-1', '触发异常', () => {});
  assert.equal(conversation.snapshot.status, 'error');
  assert.equal(conversation.snapshot.error, '执行失败，请重试。');
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: true });

  await conversation.submit('request-2', '继续聊天', () => {});
  assert.equal(conversation.snapshot.status, 'idle');
  assert.equal(conversation.snapshot.error, undefined);
  assert.deepEqual(conversation.snapshot.messages.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: '触发异常' },
    { role: 'user', content: '继续聊天' },
    { role: 'assistant', content: '已完成' },
  ]);
});

test('执行器提供的用户提示随失败状态发布', async () => {
  const conversation = new ChatConversation(async () => ({
    ok: false,
    error: '运行时未连接。',
  }));

  await conversation.submit('request-1', '你好', () => {});
  assert.equal(conversation.snapshot.status, 'error');
  assert.equal(conversation.snapshot.error, '运行时未连接。');
  assert.equal(conversation.snapshot.messages[0]?.content, '你好');
});

test('禁止权限与用户拒绝均保留引用，且不读取文件或调用执行器', async () => {
  let reads = 0;
  let executions = 0;
  const read = async () => {
    reads += 1;
    return '文件内容';
  };
  const conversation = new ChatConversation(async () => {
    executions += 1;
    return { ok: true, answer: '已执行' };
  });
  conversation.addFiles([{ ...ATTACHMENT, read }]);

  conversation.setPermission('deny');
  await conversation.submit('denied-by-mode', '概要', () => {});
  assert.deepEqual(conversation.snapshot.submission, { id: 'denied-by-mode', accepted: false });
  assert.match(conversation.snapshot.error ?? '', /禁止读取/);

  conversation.setPermission('ask');
  await conversation.submit('denied-by-user', '概要', () => {});
  const permission = conversation.snapshot.authorization;
  assert.ok(permission);
  await conversation.decidePermission(permission.id, false, () => {});
  assert.deepEqual(conversation.snapshot.submission, { id: 'denied-by-user', accepted: false });
  assert.match(conversation.snapshot.error ?? '', /已拒绝/);
  assert.equal(conversation.snapshot.authorization, undefined);
  assert.deepEqual(conversation.snapshot.attachments, [ATTACHMENT]);
  assert.deepEqual(conversation.snapshot.messages, []);
  assert.equal(reads, 0);
  assert.equal(executions, 0);
});

test('一次授权只允许读取去重后的附件，原文和选定模型随提示提交', async () => {
  let finishRead!: (content: string) => void;
  const fileReady = new Promise<string>((resolve) => {
    finishRead = resolve;
  });
  let reads = 0;
  const read = () => {
    reads += 1;
    return fileReady;
  };
  const requests: PromptInput[] = [];
  const conversation = new ChatConversation(async (input) => {
    requests.push(input);
    return { ok: true, answer: '已读', demo: true };
  });
  const file = { ...ATTACHMENT, read };
  conversation.addFiles([file, file]);
  conversation.setModel('deepseek-pro');
  await conversation.submit('request-1', '概要', () => {});

  const waiting = conversation.snapshot;
  assert.equal(waiting.status, 'awaitingPermission');
  assert.equal(waiting.submission, undefined);
  assert.ok(waiting.authorization);
  const { id, files } = waiting.authorization;
  assert.deepEqual(files, [ATTACHMENT]);
  assert.equal(reads, 0);

  // 错过当前回合的确认无效，等待授权时也不能切换本轮的文件和模型。
  await conversation.decidePermission('stale-authorization', true, () => {});
  conversation.removeFile(file.id);
  conversation.setModel('deepseek-flash');
  assert.strictEqual(conversation.snapshot, waiting);
  assert.equal(reads, 0);

  const allowed = conversation.decidePermission(id, true, () => {});
  await conversation.decidePermission(id, true, () => {});
  assert.equal(conversation.snapshot.status, 'running');
  assert.equal(conversation.snapshot.authorization, undefined);
  assert.equal(conversation.snapshot.submission, undefined);
  assert.equal(reads, 1);
  assert.deepEqual(requests, []);

  finishRead('目录\n');
  await allowed;
  assert.deepEqual(requests, [{
    prompt: '概要',
    modelId: 'deepseek-pro',
    files: [{ path: ATTACHMENT.path, content: '目录\n' }],
  }]);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: true });
  assert.deepEqual(conversation.snapshot.messages[0]?.files, [ATTACHMENT]);
  assert.equal(conversation.snapshot.messages[1]?.demo, true);
  // 提示、文件和回复分别占 6、7、6 字节，每段各估算 2 个 token。
  assert.deepEqual(conversation.snapshot.context, { usedTokens: 6, limitTokens: 256_000, source: 'estimate' });
});

test('授权后读取失败也保留草稿，不会把不完整的请求交给执行器', async () => {
  let executions = 0;
  const conversation = new ChatConversation(async () => {
    executions += 1;
    return { ok: true, answer: '已执行' };
  });
  const invalid = { id: 'binary-file', name: 'binary.dat', path: 'binary.dat' };
  conversation.setPermission('allow');
  conversation.addFiles([
    { ...ATTACHMENT, read: async () => '文件内容' },
    {
      ...invalid,
      read: async () => {
        throw new WorkspaceChatFileError('附件须为 UTF-8 文本。');
      },
    },
  ]);

  await conversation.submit('request-1', '概要', () => {});
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: false });
  assert.equal(conversation.snapshot.error, '附件须为 UTF-8 文本。');
  assert.deepEqual(conversation.snapshot.attachments, [ATTACHMENT, invalid]);
  assert.deepEqual(conversation.snapshot.messages, []);
  assert.equal(executions, 0);
});

test('SDK 未确认入队时保留草稿、引用和空历史', async () => {
  const requests: PromptInput[] = [];
  const conversation = new ChatConversation(async (input) => {
    requests.push(input);
    return { ok: false, error: 'Harness SDK 握手超时。' };
  }, { runtime: 'harness' });
  conversation.addFiles([{ ...ATTACHMENT, read: async () => '目录\n' }]);

  await conversation.submit('request-1', '概要', () => {});
  const authorization = conversation.snapshot.authorization;
  assert.ok(authorization);
  assert.deepEqual(requests, []);

  await conversation.decidePermission(authorization.id, true, () => {});
  assert.deepEqual(requests, [{
    modelId: 'deepseek-flash',
    prompt: '概要',
    files: [{ path: ATTACHMENT.path, content: '目录\n' }],
    reasoningEffort: 'high',
  }]);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: false });
  assert.equal(conversation.snapshot.status, 'error');
  assert.equal(conversation.snapshot.error, 'Harness SDK 握手超时。');
  assert.deepEqual(conversation.snapshot.attachments, [ATTACHMENT]);
  assert.deepEqual(conversation.snapshot.messages, []);
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
});

test('SDK 确认入队后即保留用户消息，后续失败也不撤回或重复确认', async () => {
  const conversation = new ChatConversation(async (_input, accept) => {
    accept();
    accept();
    return { ok: false, error: '模型认证失败。' };
  }, { runtime: 'harness' });
  const published: ChatState[] = [];
  await conversation.submit('request-1', '你好', () => published.push(conversation.snapshot));

  assert.deepEqual(published.map(({ status, submission, messages }) => [status, submission?.accepted, messages.length]), [
    ['running', undefined, 0],
    ['running', true, 1],
    ['error', true, 1],
  ]);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: true });
  assert.equal(conversation.snapshot.error, '模型认证失败。');
  assert.deepEqual(conversation.snapshot.messages.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: '你好' },
  ]);
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
});

test('停止请求只影响对应轮次，保留清理期间收到的入队回执并忽略迟到的答复', async () => {
  let started!: (turn: { signal: AbortSignal; accept: () => void }) => void;
  const active = new Promise<{ signal: AbortSignal; accept: () => void }>((resolve) => { started = resolve; });
  let finish!: (result: PromptResult) => void;
  const running = new Promise<PromptResult>((resolve) => { finish = resolve; });
  const conversation = new ChatConversation(async ({ prompt }, accept, _resetUsage, signal) => {
    if (prompt === '长轮次') {
      started({ accept, signal });
      return running;
    }
    accept();
    return { ok: true, answer: '下一轮答复' };
  }, { runtime: 'harness' });
  const snapshots: ChatState[] = [];
  const publish = () => snapshots.push(conversation.snapshot);

  const first = conversation.submit('request-1', '长轮次', publish);
  const { signal, accept } = await active;
  conversation.cancel('stale-request', publish);
  assert.equal(signal.aborted, false);
  conversation.cancel('request-1', publish);
  conversation.cancel('request-1', publish);
  assert.equal(signal.aborted, true);
  assert.equal(conversation.snapshot.stopping, true);
  assert.equal(conversation.snapshot.activeRequestId, 'request-1');
  assert.equal(conversation.startNewSession(), false);

  accept();
  finish({ ok: true, answer: '不再显示的答复' });
  await first;
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: true });
  assert.deepEqual(conversation.snapshot.messages, [{ role: 'user', content: '长轮次', files: undefined }]);
  assert.equal(conversation.snapshot.activeRequestId, undefined);
  assert.equal(conversation.snapshot.stopping, undefined);
  assert.equal(conversation.snapshot.stopped, true);
  assert.equal(conversation.snapshot.status, 'idle');
  assert.equal(conversation.snapshot.error, undefined);

  await conversation.submit('request-2', '继续聊天', publish);
  assert.deepEqual(conversation.snapshot.messages.map(({ content }) => content), ['长轮次', '继续聊天', '下一轮答复']);
  assert.equal(conversation.snapshot.stopped, undefined);
  for (const state of snapshots) assert.strictEqual(readChatState({ type: 'state', state }), state);
});

test('读取附件时停止会保留草稿回执和引用，已取消的读取不启动模型或覆盖下一轮', async () => {
  let rejectRead!: (reason: unknown) => void;
  const reading = new Promise<string>((_resolve, reject) => { rejectRead = reject; });
  const runs: string[] = [];
  const conversation = new ChatConversation(async ({ prompt }, accept) => {
    runs.push(prompt);
    accept();
    return { ok: true, answer: '已回复' };
  }, { runtime: 'harness' });
  const publish = () => {};
  conversation.setPermission('allow');
  conversation.addFiles([{ ...ATTACHMENT, read: () => reading }]);
  const first = conversation.submit('request-1', '仍需保留的草稿', publish);
  conversation.cancel('request-1', publish);
  assert.equal(conversation.snapshot.status, 'idle');
  assert.equal(conversation.snapshot.stopped, true);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: false });
  assert.deepEqual(conversation.snapshot.messages, []);
  assert.deepEqual(conversation.snapshot.attachments, [ATTACHMENT]);

  conversation.removeFile(ATTACHMENT.id);
  await conversation.submit('request-2', '下一轮', publish);
  const latest = conversation.snapshot;
  rejectRead(new WorkspaceChatFileError('迟到的读取错误'));
  await first;
  assert.strictEqual(conversation.snapshot, latest);
  assert.deepEqual(runs, ['下一轮']);
});

test('停止后无法确认 CLI 退出时显示错误，并保留已入队的消息', async () => {
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  let finish!: (result: PromptResult) => void;
  const runtime = new Promise<PromptResult>((resolve) => { finish = resolve; });
  const conversation = new ChatConversation(async (_input, accept) => {
    accept();
    start();
    return runtime;
  }, { runtime: 'harness' });
  const publish = () => {};
  const turn = conversation.submit('request-1', '开始', publish);
  await started;
  conversation.cancel('request-1', publish);
  finish({ ok: false, error: '未能确认进程退出。', shutdownFailed: true });
  await turn;
  assert.equal(conversation.snapshot.status, 'error');
  assert.equal(conversation.snapshot.error, '未能确认进程退出。');
  assert.equal(conversation.snapshot.stopped, undefined);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: true });
  assert.equal(conversation.snapshot.messages[0]?.content, '开始');
});

test('停止路径预检中的 SDK 轮次，不等预检结束或读取凭据', { timeout: 2_000 }, async () => {
  let startLaunch!: () => void;
  const launching = new Promise<void>((resolve) => { startLaunch = resolve; });
  let rejectLaunch!: (reason: unknown) => void;
  const launch = new Promise<never>((_resolve, reject) => { rejectLaunch = reject; });
  let credentialReads = 0;
  const runner = new HarnessConversationRunner(
    () => {
      startLaunch();
      return launch;
    },
    async () => {
      credentialReads += 1;
      return {};
    },
  );
  const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
  const publish = () => {};
  const pending = conversation.submit('request-1', '停止前的草稿', publish);
  await launching;
  conversation.cancel('request-1', publish);
  await pending;
  assert.equal(conversation.snapshot.status, 'idle');
  assert.equal(conversation.snapshot.stopped, true);
  assert.deepEqual(conversation.snapshot.submission, { id: 'request-1', accepted: false });
  assert.equal(credentialReads, 0);
  rejectLaunch(new Error('迟到的路径预检错误'));
  await runner.dispose();
});

test('SDK 只展示已回传的用量，切换模型和新建会话会重置运行时上下文', async () => {
  let resets = 0;
  const modelIds: PromptInput['modelId'][] = [];
  const reportedUsage: ContextUsage = { usedTokens: 42, limitTokens: null, source: 'reported' };
  const conversation = new ChatConversation(async ({ modelId }, accept) => {
    modelIds.push(modelId);
    accept();
    return { ok: true, answer: '已完成', context: reportedUsage };
  }, {
    runtime: 'harness',
    resetRuntimeSession: () => { resets += 1; },
  });
  assert.equal(conversation.snapshot.runtime, 'harness');
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
  await conversation.submit('request-1', '你好', () => {});
  assert.deepEqual(conversation.snapshot.context, reportedUsage);

  conversation.setModel('deepseek-pro');
  assert.equal(conversation.snapshot.modelId, 'deepseek-flash');
  assert.equal(resets, 0);

  conversation.setModel('deepseek-v4-pro');
  assert.equal(resets, 1);
  assert.equal(conversation.snapshot.modelId, 'deepseek-v4-pro');
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
  assert.equal(conversation.snapshot.messages.length, 2);
  await conversation.submit('request-2', '换用 Pro', () => {});
  assert.deepEqual(modelIds, ['deepseek-flash', 'deepseek-v4-pro']);

  assert.equal(conversation.startNewSession(), true);
  assert.equal(resets, 2);
  assert.equal(conversation.snapshot.runtime, 'harness');
  assert.equal(conversation.snapshot.modelId, 'deepseek-flash');
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
  assert.deepEqual(conversation.snapshot.messages, []);
});

test('SDK 切换到独立的运行时上下文后，失败也不会显示旧用量', async () => {
  const reported: ContextUsage = { usedTokens: 42, limitTokens: 256_000, source: 'reported' };
  const conversation = new ChatConversation(async ({ prompt }, accept, resetUsage) => {
    if (prompt === '旧凭据') {
      accept();
      return { ok: true, answer: '已完成', context: reported };
    }
    resetUsage();
    return { ok: false, error: '模型认证失败。' };
  }, { runtime: 'harness' });
  await conversation.submit('first', '旧凭据', () => {});
  assert.deepEqual(conversation.snapshot.context, reported);

  const states: ChatState[] = [];
  await conversation.submit('replaced', '新凭据', () => states.push(conversation.snapshot));
  assert.ok(states.some(({ status, context }) => status === 'running' && context.source === 'unavailable'));
  assert.deepEqual(conversation.snapshot.context, UNKNOWN_USAGE);
  assert.deepEqual(conversation.snapshot.submission, { id: 'replaced', accepted: false });
  assert.equal(conversation.snapshot.messages.length, 2);
});

test('编辑器选区的 ID 只定位登记的附件，授权后按行范围发送并保留标签', async () => {
  const selection = { ...ATTACHMENT, detail: `${ATTACHMENT.path}:3-7`, kind: 'selection', unsaved: true } as const;
  let opened = 0;
  let reads = 0;
  const requests: PromptInput[] = [];
  const conversation = new ChatConversation(async (input) => {
    requests.push(input);
    return { ok: true, answer: '完成' };
  });
  conversation.addFiles([{
    ...selection,
    open: async () => { opened += 1; },
    read: async () => { reads += 1; return '选区正文'; },
  }]);
  await conversation.openAttachment('../other.md');
  await conversation.openAttachment(selection.id);
  assert.equal(opened, 1);
  assert.equal(reads, 0);
  await conversation.submit('selection-turn', '解释选区', () => {});
  const authorization = conversation.snapshot.authorization;
  assert.ok(authorization);
  assert.deepEqual(authorization.files, [selection]);
  assert.equal(reads, 0);
  await conversation.decidePermission(authorization.id, true, () => {});
  assert.deepEqual(requests[0]?.files, [{ path: selection.detail, content: '选区正文' }]);
  assert.deepEqual(conversation.snapshot.messages[0]?.files, [selection]);
  assert.equal(reads, 1);
});

test('重载恢复模型、推理档位和消息，新会话清除可恢复记录', async () => {
  const stored: ChatTranscript = {
    runtime: 'harness',
    modelId: 'deepseek-v4-pro',
    reasoningEffort: 'max',
    messages: [{ role: 'user', content: '旧消息', files: [ATTACHMENT] }],
  };
  const updates: (ChatTranscript | undefined)[] = [];
  const requests: PromptInput[] = [];
  const conversation = new ChatConversation(async (input) => {
    requests.push(input);
    return { ok: true, answer: '新答复' };
  }, { runtime: 'harness', onTranscriptChanged: (transcript) => updates.push(transcript) });
  conversation.restore(stored, true);
  assert.equal(conversation.snapshot.permissionMode, 'ask');
  assert.deepEqual(conversation.snapshot.attachments, []);
  assert.equal(conversation.snapshot.contextResetAt, 1);
  assert.deepEqual(updates, [{ ...stored, contextResetAt: 1 }]);
  assert.equal(readChatState({ type: 'state', state: conversation.snapshot }), conversation.snapshot);

  await conversation.submit('next-turn', '继续', () => {});
  assert.equal(requests[0]?.reasoningEffort, 'max');
  assert.equal(requests[0]?.modelId, 'deepseek-v4-pro');
  assert.equal(updates.at(-1)?.messages.at(-1)?.content, '新答复');
  assert.equal(conversation.startNewSession(), true);
  assert.equal(updates.at(-1), undefined);
  assert.equal(conversation.snapshot.contextResetAt, undefined);
  assert.equal(conversation.snapshot.reasoningEffort, 'high');
});
