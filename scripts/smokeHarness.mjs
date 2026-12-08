import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { readHarnessWorkerEnvironment, storeHarnessApiKey } from '../src/extension/harness/harnessCredentials.ts';
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';
import { MAX_CHAT_IMAGE_BYTES } from '../src/shared/protocol/chatImages.ts';
import { checkHarnessQuestions } from './smokeHarnessQuestions.mjs';
import { checkWorkspaceTools } from './smokeHarnessWorkspace.mjs';
import { checkWorkspaceCommands } from './smokeHarnessWorkspaceCommand.mjs';
import { checkWorkspaceWrites } from './smokeHarnessWorkspaceWrite.mjs';

const MOCK_KEY = 'dsh-code-loopback-fixture';
const MOCK_SAVED_KEY = `dsh-code-paste-fixture-${'78_ab-CD'.repeat(8)}-end`;
const MOCK_REPLACEMENT_KEY = `dsh-code-replacement-fixture-${'aB7_-42'.repeat(9)}-end`;
const MOCK_REPLY = 'DSH_CODE_SDK_SMOKE_OK';
const HARNESS_IDENTITY = 'You are an AI agent powered by DeepSeek Harness.';
const SDK_DEFAULT_PERSONA = 'You are a helpful software engineer assistant.';
const FLASH = 'deepseek-flash';
const PRO = 'deepseek-v4-pro';
const FIRST_PROMPT = '/help';
const NEXT_PROMPT = 'DSH Code SDK smoke follow-up';
const SWITCH_PROMPT = 'DSH Code SDK smoke model switch';
const AUTH_FAILURE_PROMPT = 'DSH Code SDK smoke authentication error';
const SAVED_KEY_PROMPT = 'DSH Code SDK smoke saved key';
const REPLACED_KEY_PROMPT = 'DSH Code SDK smoke replaced key';
const CANCEL_PROMPT = 'DSH Code SDK smoke cancel';
const RESUME_PROMPT = 'DSH Code SDK smoke after cancellation';
const RESTORED_PROMPT = 'DSH Code SDK smoke restored host';
const REBUILT_PROMPT = 'DSH Code SDK smoke missing session';
const PARTIAL_REPLY = 'partial-reply-to-omit';
const INPUT_TOKENS = 16;
const MODEL_USAGE = { inputTokens: 3, outputTokens: 6, cacheReadTokens: 11, cacheWriteTokens: 2 };
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4IcQFAAKKAOXfRqfmAAAAAElFTkSuQmCC';

/** 模拟 DeepSeek Messages 的文本与工具 SSE，保留缓存用量和停止测试。 */
function modelReply(model, { stalled = false, text = MOCK_REPLY, tools = [] } = {}) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'dsh-code-smoke-message',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        usage: { input_tokens: 3, cache_read_input_tokens: 11, cache_creation_input_tokens: 2, output_tokens: 0 },
      },
    },
  ];
  if (tools.length) {
    for (const [index, { id, name, args }] of tools.entries()) events.push(
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
      { type: 'content_block_stop', index },
    );
  } else {
    events.push(
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: stalled ? PARTIAL_REPLY : text } },
    );
    if (!stalled) events.push({ type: 'content_block_stop', index: 0 });
  }
  if (!stalled) events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: tools.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 6 },
    },
    { type: 'message_stop' },
  );
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function matchMessageText(body, role, matches) {
  return body.messages.some((message) => message.role === role
    && (typeof message.content === 'string' ? matches(message.content)
      : message.content.some((block) => block.type === 'text' && matches(block.text))));
}

const messageHasText = (body, role, text) => matchMessageText(body, role, (content) => content === text);

/** 固定使用回环地址和临时端口，记录模拟提供商实际收到的请求。 */
async function startModelFixture() {
  const requests = [];
  const stalled = Promise.withResolvers();
  const stalledClosed = Promise.withResolvers();
  let activeKey = MOCK_KEY;
  let respond;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      if (req.headers['x-api-key'] !== activeKey || messageHasText(body, 'user', AUTH_FAILURE_PROMPT)) {
        res.writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { type: 'authentication_error', message: 'Mock authentication failure' } }));
        return;
      }
      if (matchMessageText({ messages: body.messages.slice(-1) }, 'user', (content) => content === CANCEL_PROMPT)) {
        res.once('close', stalledClosed.resolve);
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write(modelReply(body.model, { stalled: true }));
        stalled.resolve();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(modelReply(body.model, respond?.(body)));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseURL: `http://127.0.0.1:${server.address().port}`,
    requests,
    stalled: stalled.promise,
    stalledClosed: stalledClosed.promise,
    rotateKey(key) { activeKey = key; },
    respondWith(responder) { respond = responder; },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** 记录真实的宿主状态广播，以区别入队回执和随后返回的回复。 */
async function submit(conversation, requestId, prompt, images) {
  const states = [];
  await conversation.submit(requestId, prompt, () => states.push(conversation.snapshot), undefined, images);
  return states;
}

function assertAcknowledged(states, requestId) {
  const acks = states.filter(({ status, submission }) => status === 'running'
    && submission?.id === requestId && submission.accepted);
  assert.equal(acks.length, 1, '运行中应先收到唯一的本轮入队回执。');
}

function checkReply(states, requestId, contextLimit = 1_048_576) {
  const result = states.at(-1);
  assert.equal(result.status, 'idle', result.error);
  assertAcknowledged(states, requestId);
  const message = result.messages.at(-1);
  assert.equal(message.role, 'assistant');
  assert.equal(message.content, MOCK_REPLY);
  assert.equal(message.demo, undefined);
  assert.equal(result.context.source, 'reported');
  assert.equal(result.context.usedTokens, INPUT_TOKENS);
  assert.equal(result.context.limitTokens, contextLimit);
  assert.deepEqual(result.context.turn, MODEL_USAGE);
  return result.context;
}

function usageForRequests(count) {
  return Object.fromEntries(Object.entries(MODEL_USAGE).map(([kind, tokens]) => [kind, tokens * count]));
}

/** 使用合成 PNG 文本块补齐容量，保留合法的图片结构和原有像素。 */
function pngAtSizeLimit() {
  const png = Buffer.from(PNG_BASE64, 'base64');
  const size = MAX_CHAT_IMAGE_BYTES - png.length - 12;
  const chunk = Buffer.alloc(size + 12, 0x78);
  chunk.writeUInt32BE(size);
  chunk.write('tEXt', 4);
  chunk.write('Comment\0', 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]).toString('base64');
}

/** 通过真实 SDK 验证图片可达模型，包含无文字和三个满容量附件的边界组合。 */
async function checkImagePrompts() {
  const imageRunner = createRunner();
  try {
    const chat = new ChatConversation(imageRunner.run, { runtime: 'harness' });
    const before = fixture.requests.length;
    const single = { type: 'image', id: 'image-1', name: '报错截图.png', mimeType: 'image/png', data: PNG_BASE64 };
    const large = { ...single, data: pngAtSizeLimit() };
    const group = [large, { ...large, id: 'image-2' }, { ...large, id: 'image-3' }];
    const caption = 'Explain the attached fixture.';
    for (const [index, { prompt, images }] of [
      { prompt: caption, images: [single] },
      { prompt: '', images: group },
    ].entries()) {
      const turnId = `image-turn-${index + 1}`;
      const states = await submit(chat, turnId, prompt, images);
      const context = checkReply(states, turnId);
      assert.deepEqual(context.session, usageForRequests(index + 1));
      const body = fixture.requests.at(-1);
      assert.equal(body.model, FLASH);
      const content = body.messages.at(-1).content;
      assert.ok(Array.isArray(content));
      assert.equal(content.some(({ type, text }) => type === 'text' && text === caption), Boolean(prompt));
      const blocks = content.filter(({ type }) => type === 'image');
      assert.equal(blocks.length, images.length);
      for (const { source } of blocks) {
        assert.equal(source.type, 'base64');
        assert.equal(source.media_type, 'image/png');
        const png = Buffer.from(source.data, 'base64');
        assert.equal(png.readUInt32BE(16), 1);
        assert.equal(png.readUInt32BE(20), 1);
      }
      const expectedLabels = images.map(({ id, name }) => ({ id, name }));
      assert.deepEqual(chat.toPersisted().messages.at(-2).images, expectedLabels);
    }
    chat.setModel(PRO);
    await submit(chat, 'unsupported-image', '', [single]);
    assert.deepEqual(chat.snapshot.submission, { id: 'unsupported-image', accepted: false });
    assert.match(chat.snapshot.error, /不支持图片/);
    assert.equal(fixture.requests.length, before + 2);
    console.log('图片回环验证通过，覆盖 Flash 图文、纯图片、三张 2 MiB 图片及 Pro 拒绝。');
  } finally {
    await imageRunner.dispose();
  }
}

function assertReasoning(body, effort) {
  assert.deepEqual(body.thinking, { type: effort === 'off' ? 'disabled' : 'enabled' });
  if (effort === 'off') assert.ok(!Object.hasOwn(body, 'output_config'));
  else assert.deepEqual(body.output_config, { effort });
}

/** 给模拟服务的连接事件加上限，失败时报告具体等候步骤。 */
function waitForFixture(result, timeoutMs, failure) {
  return Promise.race([
    result,
    setTimeout(timeoutMs, undefined, { ref: false }).then(() => assert.fail(failure)),
  ]);
}

async function checkCancellation(conversation, fixture) {
  const requestId = 'stop';
  const queued = Promise.withResolvers();
  const states = [];
  const publish = () => {
    const state = conversation.snapshot;
    states.push(state);
    if (state.submission?.id === requestId && state.submission.accepted) queued.resolve();
  };
  const pending = conversation.submit(requestId, CANCEL_PROMPT, publish);
  await waitForFixture(Promise.race([
    Promise.all([fixture.stalled, queued.promise]),
    pending.then(() => assert.fail('模拟的长轮次未进入生成阶段。')),
  ]), 50_000, '未收到长轮次的入队回执或模型请求。');

  conversation.cancel(requestId, publish);
  assert.equal(conversation.snapshot.stopping, true);
  await waitForFixture(pending, 20_500, '停止工作进程超时。');
  await waitForFixture(fixture.stalledClosed, 2_000, '模拟模型的响应连接未关闭。');
  assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
  assert.equal(conversation.snapshot.stopped, true);
  assert.equal(conversation.snapshot.error, undefined);
  assert.deepEqual(conversation.snapshot.submission, { id: requestId, accepted: true });
  assert.equal(conversation.snapshot.messages.at(-1).content, CANCEL_PROMPT);

  checkReply(await submit(conversation, 'resumed', RESUME_PROMPT), 'resumed');
  const resumed = fixture.requests.at(-1);
  assert.ok(messageHasText(resumed, 'user', REPLACED_KEY_PROMPT), '停止后应继续同一个 SDK 会话。');
  assert.ok(messageHasText(resumed, 'user', CANCEL_PROMPT), '已入队的消息应保留在 SDK 历史中。');
  assert.ok(messageHasText(resumed, 'user', RESUME_PROMPT));
}

/** 在新的宿主执行器内验证有效绑定续聊和确定缺失后的单次回退。 */
async function checkRestoredSession(binding, prompt, expectHistory) {
  const restoredRunner = createRunner();
  try {
    const restored = new ChatConversation(restoredRunner.run, { runtime: 'harness' });
    restored.setModel(PRO);
    restored.setReasoningEffort('low');
    assert.equal(await restoredRunner.adoptSession(binding), true);
    const before = fixture.requests.length;
    const states = await submit(restored, 'after-restore', prompt);
    // 恢复相同模型时 SDK 不重发窗口事件，Webview 使用模型目录补全显示。
    checkReply(states, 'after-restore', expectHistory ? null : 1_048_576);
    assert.equal(fixture.requests.length, before + 1);
    assert.equal(restoredRunner.resumableSession.sessionId === binding.sessionId, expectHistory);
    const body = fixture.requests.at(-1);
    assertReasoning(body, 'low');
    assert.ok(messageHasText(body, 'user', prompt));
    assert.equal(messageHasText(body, 'user', RESUME_PROMPT), expectHistory);
  } finally {
    await restoredRunner.dispose();
  }
}

const extensionPath = fileURLToPath(new URL('..', import.meta.url));
// 保留仅含测试数据的独立目录，避免 Windows 递归删除时误跟随运行时的目录联接。
const storagePath = await mkdtemp(join(extensionPath, 'dist', '_harness-smoke-'));
const launch = await readHarnessLaunch({
  extensionPath,
  storagePath,
  nodeExecutable: process.execPath,
  cliEntry: process.env.DSH_CODE_CLI_ENTRY,
  env: {},
});
const fixture = await startModelFixture();
const savedValues = new Map();
const secrets = {
  get: async (name) => savedValues.get(name),
  store: async (name, value) => { savedValues.set(name, value); },
};
function createRunner() {
  return new HarnessConversationRunner(async () => launch, async () => {
    const env = await readHarnessWorkerEnvironment(secrets);
    assert.equal(env.DEEPSEEK_BASE_URL, savedValues.size ? undefined : fixture.baseURL);
    // 已保存密钥在实际扩展中只走官方端点；回环测试才将其显式指向模拟服务。
    return { ...env, DEEPSEEK_BASE_URL: fixture.baseURL };
  });
}
const runner = createRunner();
const conversation = new ChatConversation(runner.run, {
  runtime: 'harness',
  resetRuntimeSession: () => runner.resetSession(),
});

// 只改变本测试进程的模型设置，确认整个宿主链路不冒用用户凭据。
const originalEnvironment = {
  DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
};
process.env.DEEPSEEK_BASE_URL = fixture.baseURL;
delete process.env.DEEPSEEK_API_KEY;
try {
  assert.equal(conversation.snapshot.modelId, FLASH);
  assert.equal(conversation.snapshot.reasoningEffort, 'high');
  await submit(conversation, 'missing-key', FIRST_PROMPT);
  const unauthenticated = conversation.snapshot;
  assert.deepEqual(unauthenticated.submission, { id: 'missing-key', accepted: false });
  assert.deepEqual(unauthenticated.messages, []);
  assert.match(unauthenticated.error, /DEEPSEEK_API_KEY/);
  assert.equal(fixture.requests.length, 0);

  process.env.DEEPSEEK_API_KEY = MOCK_KEY;
  const first = checkReply(await submit(conversation, 'first', FIRST_PROMPT), 'first');
  assert.deepEqual(first.session, MODEL_USAGE);
  assert.equal(fixture.requests.length, 1);
  assertReasoning(fixture.requests[0], 'high');
  assert.ok(messageHasText(fixture.requests[0], 'user', FIRST_PROMPT), '斜杠开头的输入仍应作为普通消息发送。');

  const reference = { path: 'example.txt', content: 'Synthetic "quoted" reference\nSecond line' };
  let fileReads = 0;
  conversation.addFiles([{
    id: 'smoke-file',
    name: reference.path,
    path: reference.path,
    read: async () => {
      fileReads += 1;
      return reference.content;
    },
  }]);
  conversation.setReasoningEffort('low');
  const pending = await submit(conversation, 'follow-up', NEXT_PROMPT);
  assert.equal(pending.at(-1).status, 'awaitingPermission');
  assert.equal(fileReads, 0);
  assert.equal(fixture.requests.length, 1);
  const authorized = [];
  await conversation.decidePermission(pending.at(-1).authorization.id, true,
    () => authorized.push(conversation.snapshot));
  assert.deepEqual(checkReply(authorized, 'follow-up'), { ...first, session: usageForRequests(2) });
  assert.equal(fileReads, 1);
  assert.equal(fixture.requests.length, 2);
  assertReasoning(fixture.requests[1], 'low');
  assert.ok(messageHasText(fixture.requests[1], 'user', FIRST_PROMPT));
  assert.ok(messageHasText(fixture.requests[1], 'assistant', MOCK_REPLY));
  assert.ok(matchMessageText(fixture.requests[1], 'user',
    (text) => text.startsWith(NEXT_PROMPT) && text.includes('请先使用已提供的引用内容')
      && text.endsWith(JSON.stringify([reference]))));

  conversation.removeFile('smoke-file');
  conversation.setModel(PRO);
  conversation.setReasoningEffort('off');
  assert.equal(conversation.snapshot.context.source, 'unavailable');
  assert.deepEqual(conversation.snapshot.context.session, usageForRequests(2));
  const switched = checkReply(await submit(conversation, 'switched', SWITCH_PROMPT), 'switched');
  assert.deepEqual(switched.session, usageForRequests(3));
  assert.equal(fixture.requests.length, 3);
  assertReasoning(fixture.requests[2], 'off');
  assert.ok(!messageHasText(fixture.requests[2], 'user', FIRST_PROMPT));
  assert.ok(messageHasText(fixture.requests[2], 'user', SWITCH_PROMPT));

  const failed = await submit(conversation, 'auth-error', AUTH_FAILURE_PROMPT);
  assertAcknowledged(failed, 'auth-error');
  assert.equal(conversation.snapshot.status, 'error');
  assert.match(conversation.snapshot.error, /认证失败/);
  const { turn: _withoutTurn, ...lastKnownContext } = switched;
  assert.deepEqual(conversation.snapshot.context, lastKnownContext, '没有上报时只保留已知的窗口和累计用量。');
  assert.equal(conversation.snapshot.messages.at(-1).content, AUTH_FAILURE_PROMPT);
  assert.equal(fixture.requests.length, 4);
  assert.ok(messageHasText(fixture.requests[3], 'user', SWITCH_PROMPT));

  assert.equal(await storeHarnessApiKey(secrets, ` \t${MOCK_SAVED_KEY}\r\n`), true);
  fixture.rotateKey(MOCK_SAVED_KEY);
  conversation.setReasoningEffort('max');
  checkReply(await submit(conversation, 'saved-key', SAVED_KEY_PROMPT), 'saved-key');
  assert.equal(fixture.requests.length, 5);
  assertReasoning(fixture.requests[4], 'max');
  assert.ok(messageHasText(fixture.requests[4], 'user', SAVED_KEY_PROMPT));
  assert.ok(!messageHasText(fixture.requests[4], 'user', SWITCH_PROMPT), '切换密钥后不应复用旧会话历史。');

  assert.equal(await storeHarnessApiKey(secrets, MOCK_REPLACEMENT_KEY), true);
  fixture.rotateKey(MOCK_REPLACEMENT_KEY);
  const replaced = await submit(conversation, 'replaced-key', REPLACED_KEY_PROMPT);
  assert.ok(replaced.some(({ status, context }) => status === 'running' && context.source === 'unavailable'),
    '更换凭据后应在收到新回复之前清除旧上下文用量。');
  checkReply(replaced, 'replaced-key');
  assert.equal(fixture.requests.length, 6);
  assert.ok(messageHasText(fixture.requests[5], 'user', REPLACED_KEY_PROMPT));
  assert.ok(!messageHasText(fixture.requests[5], 'user', SAVED_KEY_PROMPT), '替换后不应发送先前密钥下的会话历史。');
  assert.ok(conversation.snapshot.messages.some(({ content }) => content === SAVED_KEY_PROMPT), '侧栏仍应保留已显示的消息。');

  await checkCancellation(conversation, fixture);

  const binding = runner.resumableSession;
  assert.ok(binding);
  await checkRestoredSession(binding, RESTORED_PROMPT, true);
  await checkRestoredSession({ ...binding, sessionId: `session-${randomUUID().replaceAll('-', '')}` }, REBUILT_PROMPT, false);

  assert.deepEqual(fixture.requests.map(({ model }) => model), [FLASH, FLASH, PRO, PRO, PRO, PRO, PRO, PRO, PRO, PRO]);
  for (const [index, body] of fixture.requests.entries()) {
    const request = `第 ${index + 1} 次回环请求（${body.model}）`;
    assert.ok(typeof body.system === 'string' && body.system.startsWith(HARNESS_IDENTITY),
      `${request}的系统提示词应以 Harness 官方身份开头。`);
    assert.equal(body.system.lastIndexOf(HARNESS_IDENTITY), 0,
      `${request}的系统提示词应只包含一次 Harness 官方身份。`);
    assert.ok(body.system.startsWith(`\n\n${SDK_DEFAULT_PERSONA}`, HARNESS_IDENTITY.length),
      `${request}的系统提示词应在官方身份之后保留 SDK 默认角色。`);
    // Flash 的工具历史适配可发送空数组，但不得发送任何工具定义。
    if (Object.hasOwn(body, 'tools')) assert.deepEqual(body.tools, []);
    for (const key of ['dsh_session_log', 'dsh_plugin_packages']) {
      assert.ok(!Object.hasOwn(body, key), `只读会话不应将 ${key} 传给模型。`);
    }
  }
  console.log(
    `Harness SDK 回环测试通过：${fixture.requests.length} 次模拟模型请求，输入用量 ${first.usedTokens} token，`
      + `上下文上限 ${first.limitTokens}。已验证四档推理、停止、恢复会话及缺失回退。`,
  );
  await checkImagePrompts();
  await checkWorkspaceCommands({ extensionPath, storagePath, cliEntry: launch.cliEntry, fixture, key: MOCK_REPLACEMENT_KEY });
  await checkWorkspaceTools({ extensionPath, storagePath, cliEntry: launch.cliEntry, fixture, key: MOCK_REPLACEMENT_KEY });
  await checkWorkspaceWrites({ extensionPath, storagePath, cliEntry: launch.cliEntry, fixture, key: MOCK_REPLACEMENT_KEY });
  await checkHarnessQuestions({ extensionPath, storagePath, cliEntry: launch.cliEntry, fixture, key: MOCK_REPLACEMENT_KEY });
} finally {
  try {
    await Promise.all([runner.dispose(), fixture.close()]);
  } finally {
    for (const [name, oldValue] of Object.entries(originalEnvironment)) {
      if (oldValue === undefined) delete process.env[name];
      else process.env[name] = oldValue;
    }
  }
}
