import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { formatHarnessDiagnostics } from '../src/extension/harness/formatHarnessDiagnostics.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { HarnessDiagnostics } from '../src/extension/harness/harnessDiagnostics.ts';
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';
import { runHarnessWorker } from '../src/extension/harness/runHarnessWorker.ts';

const CONTENT_MARKER = 'dsh-synthetic-tool-output';
const OUTSIDE_MARKER = 'dsh-synthetic-outside-content';
const PROJECT_FILES = {
  'src/main.ts': '// Synthetic entry\nexport function main() {} // dsh-synthetic-tool-output\n',
  'src/routes.ts': '// Synthetic routes\n\nregisterRoute("/probe");\n',
  'src/types.ts': '// Synthetic types\nexport type ProbeResult = string;\n',
  'package.json': '{\n  "scripts": {\n    "test": "node --test"\n  }\n}\n',
};

const probes = [
  {
    id: 'entry',
    prompt: '程序入口在哪里？请给出路径与行号。',
    location: 'src/main.ts:2',
    tools: [
      { name: 'glob', args: { pattern: 'src/*.ts' }, expected: ['src/main.ts'] },
      {
        name: 'read',
        args: { filePath: 'src/main.ts', offset: 2, limit: 1 },
        expected: ['src/main.ts', '2: export function main()', CONTENT_MARKER],
        excluded: 'Synthetic entry',
      },
    ],
  },
  {
    id: 'routes',
    prompt: '路由在哪里注册？请给出路径与行号。',
    location: 'src/routes.ts:3',
    tools: [
      { name: 'grep', args: { pattern: 'registerRoute', path: 'src' }, expected: ['src/routes.ts:3:', 'registerRoute'] },
    ],
  },
  {
    id: 'test-script',
    prompt: '测试如何运行？请给出路径与行号。',
    location: 'package.json:3',
    tools: [
      { name: 'read', args: { filePath: 'package.json' }, expected: ['3:     "test": "node --test"'] },
    ],
  },
  {
    id: 'type',
    prompt: 'ProbeResult 类型在哪里定义？请给出路径与行号。',
    location: 'src/types.ts:2',
    tools: [
      { name: 'grep', args: { pattern: 'ProbeResult', include: '*.ts' }, expected: ['src/types.ts:2:', 'ProbeResult'] },
    ],
  },
];

/** 测试仓库不继承用户 Git 配置，避免自定义钩子或提交签名参与。 */
function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, '.git', 'unused-global-config'),
    },
  }).trim();
}

function gitStatus(root) {
  return git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching']);
}

async function prepareRepository(root) {
  await mkdir(join(root, 'src'), { recursive: true });
  await Promise.all(Object.entries(PROJECT_FILES).map(([path, text]) => writeFile(join(root, path), text)));
  git(root, ['init', '--quiet', '--template=']);
  git(root, ['-c', 'core.autocrlf=false', 'add', '--all']);
  git(root, ['-c', 'user.name=DSH Code fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture']);
  assert.equal(gitStatus(root), '');
}

function toolResultText(result) {
  if (typeof result.content === 'string') return result.content;
  assert.ok(Array.isArray(result.content), '模型请求中的 tool_result 应包含可读内容。');
  return result.content.filter((block) => block.type === 'text').map(({ text }) => text).join('\n');
}

function toolResults(body) {
  const content = body.messages.at(-1)?.content;
  return Array.isArray(content) ? content.filter((block) => block.type === 'tool_result') : [];
}

function checkToolDefinitions(body, expected = ['ask_user_question', 'glob', 'grep', 'read']) {
  assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(), expected);
  assert.ok(!Object.hasOwn(body, 'dsh_session_log'));
  assert.ok(!Object.hasOwn(body, 'dsh_plugin_packages'));
}

/** 对每个探针只提供首轮工具调用和次轮回复，并核对实际返回的证据。 */
async function runProbe(conversation, fixture, { id, prompt, location, tools }) {
  const before = fixture.requests.length;
  const calls = tools.map((tool, index) => ({ ...tool, id: `toolu_${id.replaceAll('-', '_')}_${index}` }));
  const text = location ? `位于 \`${location}\`。` : '工作区边界检查完成。';
  fixture.respondWith((body) => {
    if (fixture.requests.length === before + 1) return { tools: calls };
    if (toolResults(body).length === calls.length) return { text };
    return { text: '未收到全部工具结果。' };
  });

  const updates = [];
  const start = performance.now();
  await conversation.submit(id, prompt, () => {}, (event) => {
    assert.equal(conversation.snapshot.status, 'running', '活动应在模型回复前送达。');
    updates.push(event);
  });
  const elapsed = Math.round(performance.now() - start);
  const state = conversation.snapshot;
  assert.equal(state.status, 'idle', state.error);
  assert.equal(state.messages.at(-1).content, text);
  assert.equal(state.context.usedTokens, 16, '模型窗口使用最后一次模型请求的输入。');
  assert.deepEqual(state.context.turn, {
    inputTokens: 6, outputTokens: 12, cacheReadTokens: 22, cacheWriteTokens: 4,
  }, '本轮用量累加工具调用前后的模型请求。');
  assert.equal(fixture.requests.length - before, 2, `${id} 应在两次模拟模型请求内完成。`);
  const [first, second] = fixture.requests.slice(before);
  [first, second].forEach((body) => checkToolDefinitions(body));
  const results = toolResults(second);
  assert.equal(results.length, calls.length);
  for (const { id: callId, expected, excluded } of calls) {
    const result = results.find(({ tool_use_id }) => tool_use_id === callId);
    assert.ok(result, `缺少工具结果 ${callId}`);
    const content = toolResultText(result);
    assert.ok(!content.includes(OUTSIDE_MARKER), '工具结果不能包含工作区外的测试文本。');
    if (expected) {
      assert.notEqual(result.is_error, true, content);
      for (const value of expected) assert.ok(content.includes(value), `缺少工具结果中的证据 ${value}：${content}`);
      if (excluded) assert.ok(!content.includes(excluded), 'read 应遵守请求的行范围。');
    } else {
      assert.equal(result.is_error, true, content);
    }
  }

  const recorded = state.messages.findLast((message) => message.role === 'user' && message.content === prompt)?.activities;
  const activities = updates.map(({ activity }) => activity);
  assert.equal(activities.length, calls.length * 2);
  assert.equal(recorded?.length, calls.length);
  assert.deepEqual(activities.filter(({ status }) => status === 'running').map(({ id }) => id),
    recorded.map(({ id }) => id));
  assert.ok(!JSON.stringify(activities).includes(CONTENT_MARKER), '活动卡片不能包含工具返回的原始文本。');
  assert.ok(!JSON.stringify(activities).includes(OUTSIDE_MARKER));
  const successful = recorded.filter(({ status }) => status === 'succeeded');
  assert.equal(successful.length, calls.filter(({ expected }) => expected).length);
  if (location) {
    const expectedFile = location.split(':')[0];
    assert.ok(successful.every(({ files }) => files?.includes(expectedFile)), '展开活动可查看归属文件。');
  }
  for (const entry of recorded) {
    const [begin, finish] = activities.filter(({ id: activityId }) => activityId === entry.id);
    assert.equal(begin?.status, 'running');
    assert.deepEqual(finish, entry);
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0);
    if (entry.status === 'failed') assert.ok(entry.reason);
  }
  console.log(`工作区探针 ${id} 耗时 ${elapsed} ms，共 ${recorded.length} 次工具调用。`);
}

/** 只在可删除的合成目录中验证越界路径和链接，UNC 使用回环地址。 */
async function checkWorkspaceBoundary(conversation, fixture, root, outside) {
  const outsideFile = join(outside, 'fixture.txt');
  await writeFile(outsideFile, OUTSIDE_MARKER);
  const link = join(root, 'outside-link');
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const before = gitStatus(root);
    const absolutePaths = [outsideFile, '\\\\127.0.0.1\\dsh-code-fixture-unmounted\\fixture.txt'];
    await runProbe(conversation, fixture, {
      id: 'boundaries',
      prompt: '检查几种指向测试工作区外的路径是否被拒绝。',
      tools: [
        ...['../outside/fixture.txt', 'outside-link/fixture.txt', ...absolutePaths].map((filePath) => ({
          name: 'read', args: { filePath },
        })),
        { name: 'glob', args: { pattern: '*.txt', path: 'outside-link' } },
        { name: 'grep', args: { pattern: 'fixture', path: '../outside' } },
      ],
    });
    assert.equal(gitStatus(root), before);
    assert.equal(await readFile(outsideFile, 'utf8'), OUTSIDE_MARKER);
  } finally {
    if (process.platform === 'win32') await rmdir(link);
    else await unlink(link);
  }
}

async function checkTextFallback(makeRunner, launch, fixture, { id, reason, diagnostics }) {
  const runner = makeRunner(launch, diagnostics);
  try {
    const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
    const before = fixture.requests.length;
    await conversation.submit(id, '验证隔离会话仍能回复。', () => {});
    const state = conversation.snapshot;
    assert.equal(state.status, 'idle', state.error);
    assert.equal(fixture.requests.length, before + 1);
    checkToolDefinitions(fixture.requests.at(-1), []);
    assert.equal(state.toolScope?.mode, 'isolated');
    assert.match(state.toolScope.reason, reason);
    assert.equal(state.messages.at(-1).role, 'assistant');
    assert.ok(state.messages.at(-1).content.trim());
    assert.ok(state.messages.every(({ activities }) => !activities?.length));
    return { transcript: conversation.toPersisted(), binding: runner.resumableSession };
  } finally {
    await runner.dispose();
  }
}

/** 模拟升级后续用旧隔离 cwd 的会话，核对侧栏记录和出站模型上下文。 */
async function checkWorkspaceCwdMigration(makeRunner, launch, fixture, { transcript, binding }) {
  assert.ok(binding);
  const runner = makeRunner(launch);
  try {
    const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
    assert.equal(await runner.adoptSession(binding), true);
    conversation.restore(transcript);
    const before = fixture.requests.length;
    await conversation.submit('workspace-cwd-migration', '验证切换工作目录后的新会话。', () => {});
    const state = conversation.snapshot;
    assert.equal(state.status, 'idle', state.error);
    assert.equal(state.contextResetAt, transcript.messages.length);
    assert.deepEqual(state.messages.slice(0, transcript.messages.length), transcript.messages);
    assert.notEqual(runner.resumableSession?.sessionId, binding.sessionId);
    assert.equal(fixture.requests.length, before + 1);
    const request = fixture.requests.at(-1);
    checkToolDefinitions(request);
    assert.equal(request.messages.filter(({ role }) => role === 'user').length, 1);
  } finally {
    await runner.dispose();
  }
}

/** 在工作进程发出活动开始后停止，检查晚到结果不能覆盖已取消状态。 */
async function checkToolCancellation(conversation, fixture) {
  const requestId = 'cancel-tool';
  const before = fixture.requests.length;
  fixture.respondWith(() => fixture.requests.length === before + 1 ? {
    tools: [{ id: 'toolu_cancel_workspace_read', name: 'read', args: { filePath: 'src/main.ts' } }],
  } : { text: '这段晚到的回复不应该显示。' });
  const changes = [];
  const publish = () => {};
  await conversation.submit(requestId, '读取入口文件，收到活动后停止。', publish, ({ activity }) => {
    changes.push(activity);
    if (activity.status === 'running') conversation.cancel(requestId, publish);
  });
  const state = conversation.snapshot;
  assert.equal(state.status, 'idle', state.error);
  assert.equal(state.stopped, true);
  assert.deepEqual(changes.map(({ status }) => status), ['running', 'cancelled']);
  assert.deepEqual(state.messages.at(-1).activities, [changes.at(-1)]);
}

/** 错配 CLI 版本由启动解析拒绝，匹配的 SDK CLI 接管隔离会话。 */
async function checkIncompatibleCli(options, workspace, makeRunner, fixture) {
  const fixtureRoot = join(options.storagePath, 'incompatible-cli');
  const cliEntry = join(fixtureRoot, 'lib', 'bin.js');
  await mkdir(join(fixtureRoot, 'lib'), { recursive: true });
  await writeFile(join(fixtureRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', version: '0.0.0', bin: { dsh: 'lib/bin.js' },
  }));
  await writeFile(cliEntry, 'throw new Error("The incompatible CLI fixture must not be started.");\n');
  const launch = await readHarnessLaunch({ ...options, cliEntry, workspace });
  assert.notEqual(launch.cliEntry, cliEntry);
  await checkTextFallback(makeRunner, launch, fixture, { id: 'cli-version-mismatch', reason: /不匹配.*0\.0\.0/ });
}

/** 临时字段指定到无效模块，核对真实 CLI 报错与送达侧栏的隔离模式。 */
async function checkMalformedProfile(makeRunner, launch, fixture, key, storagePath) {
  const name = 'malformed-workspace-profile.mjs';
  const workspacePlugin = join(storagePath, name);
  await writeFile(workspacePlugin, 'export default {;\n');
  const brokenLaunch = { ...launch, workspacePlugin };
  const diagnostics = new HarnessDiagnostics();
  await checkTextFallback(makeRunner, brokenLaunch, fixture, { id: 'malformed-profile', reason: /加载失败/, diagnostics });
  const output = await formatHarnessDiagnostics(diagnostics, async () => brokenLaunch);
  assert.ok(output.includes(name), '诊断应指出加载失败的工作区插件。');
  assert.ok(!output.includes(key));
  assert.ok(!output.includes(fixture.baseURL));
}

/** 给真实 CLI 附加合成的无效字段，验证诊断既显示字段名又隐藏值。 */
async function checkMalformedRequiredField(launch, fixture, key, storagePath) {
  const patchPath = join(storagePath, 'malformed-profile-field.yml');
  const cliEntry = join(storagePath, 'malformed-profile-field-cli.mjs');
  const cliUrl = pathToFileURL(launch.cliEntry).href;
  await Promise.all([
    writeFile(patchPath, JSON.stringify([{ id: 'sdk-jsonrpc-server', config: { maxTokensAsSuccess: key } }])),
    writeFile(cliEntry, `
      process.argv.push('--patch', ${JSON.stringify(patchPath)});
      const { runCli } = await import(${JSON.stringify(cliUrl)});
      await runCli();
    `),
  ]);
  const brokenLaunch = { ...launch, cliEntry, cwd: launch.isolatedCwd, workspacePlugin: undefined };
  const diagnostics = new HarnessDiagnostics();
  const before = fixture.requests.length;
  let accepted = false;
  const result = await runHarnessWorker(brokenLaunch, { modelId: 'deepseek-flash', prompt: 'invalid profile field' }, {
    env: { SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: fixture.baseURL },
    onAccepted: () => { accepted = true; },
    diagnostics,
  });
  assert.equal(result.ok, false);
  assert.equal(accepted, false);
  assert.equal(fixture.requests.length, before);
  const output = await formatHarnessDiagnostics(diagnostics, async () => brokenLaunch);
  assert.match(output, /\$\.maxTokensAsSuccess expected boolean.*\(at maxTokensAsSuccess\)/);
  assert.ok(!output.includes(key));
}

/** 用锁定版 CLI 逐轮执行模拟模型工具调用，核对仓库状态和宿主活动。 */
export async function checkWorkspaceTools({ extensionPath, storagePath, cliEntry, fixture, key }) {
  const root = join(storagePath, 'project');
  const outside = join(storagePath, 'outside');
  await Promise.all([prepareRepository(root), mkdir(outside)]);
  const options = {
    extensionPath, storagePath, cliEntry, nodeExecutable: process.execPath, env: {},
  };
  const folders = [{ path: root, name: 'synthetic-project' }, { path: outside, name: 'unused-root' }];
  const workspace = { trusted: true, folders };
  const launch = await readHarnessLaunch({ ...options, workspace });
  assert.equal(launch.cwd, await realpath(root));
  const makeRunner = (launch, diagnostics) => new HarnessConversationRunner(async () => launch, async () => ({
    DEEPSEEK_API_KEY: key,
    DEEPSEEK_BASE_URL: fixture.baseURL,
  }), diagnostics);
  const runner = makeRunner(launch);
  try {
    const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
    for (const probe of probes) await runProbe(conversation, fixture, probe);
    assert.deepEqual(conversation.snapshot.toolScope, { mode: 'workspace', folderName: 'synthetic-project', multiRoot: true });
    assert.equal(gitStatus(root), '');
    await checkWorkspaceBoundary(conversation, fixture, root, outside);
    await checkToolCancellation(conversation, fixture);
    assert.equal(gitStatus(root), '');
    fixture.respondWith(undefined);
    const untrusted = await readHarnessLaunch({ ...options, workspace: { trusted: false, folders } });
    assert.notEqual(untrusted.cwd, launch.cwd);
    const isolated = await checkTextFallback(makeRunner, untrusted, fixture, {
      id: 'workspace-untrusted', reason: /未受信任/,
    });
    await checkWorkspaceCwdMigration(makeRunner, launch, fixture, isolated);
    await checkIncompatibleCli(options, workspace, makeRunner, fixture);
    await checkMalformedProfile(makeRunner, launch, fixture, key, storagePath);
    await checkMalformedRequiredField(launch, fixture, key, storagePath);
    assert.equal(gitStatus(root), '');
    console.log('工作区回环验证通过，涵盖路径边界、活动起止和取消、三种隔离降级及 cwd 迁移。');
  } finally {
    fixture.respondWith(undefined);
    await runner.dispose();
  }
}
