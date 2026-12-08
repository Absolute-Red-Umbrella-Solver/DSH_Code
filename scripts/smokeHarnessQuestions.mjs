import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatConversation } from '../src/extension/chat/ChatConversation.ts';
import { HarnessConversationRunner } from '../src/extension/harness/HarnessConversationRunner.ts';
import { readHarnessLaunch } from '../src/extension/harness/readHarnessLaunch.ts';

const TARGET = 'fixture.txt';
const BASELINE = 'Unchanged fixture.\n';
const REPLY = 'Synthetic clarification complete.';
const ANSWERS = [
  { id: 'mode', selected: ['Beta'] },
  { id: 'attributes', selected: ['Text', 'Order'] },
  { id: 'note', selected: [], custom: 'Synthetic free-text answer' },
];
const QUESTIONS = [
  {
    id: 'mode',
    header: 'Format',
    question: 'Which format should be used?',
    options: [{ label: 'Alpha', description: 'Format A' }, { label: 'Beta', description: 'Format B' }],
  },
  {
    id: 'attributes',
    question: 'Which attributes should be kept?',
    options: [{ label: 'Text' }, { label: 'Order' }, { label: 'History' }],
    multi_select: true,
  },
  { id: 'note', question: 'What specific note should be included?' },
];

function ask(id) {
  return { id, name: 'ask_user_question', args: { questions: QUESTIONS } };
}

function assertResult(body, id, expectedError = false) {
  const result = body.messages.at(-1)?.content?.find?.(
    ({ type, tool_use_id }) => type === 'tool_result' && tool_use_id === id,
  );
  assert.ok(result, `模型未收到 ${id} 的工具结果。`);
  assert.equal(Boolean(result.is_error), expectedError, JSON.stringify(result));
  return typeof result.content === 'string' ? result.content
    : result.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
}

/** 由宿主状态驱动合成用户的操作，确保失败时及时退出等待。 */
async function runTurn(conversation, requestId, { onQuestion, onApproval } = {}) {
  const seen = { question: new Set(), approval: new Set() };
  const checks = [];
  const publish = () => {
    const { toolQuestion, toolApproval } = conversation.snapshot;
    if (toolQuestion && toolApproval) checks.push(Promise.resolve(new Error('审批与澄清同时可见。')));
    for (const [kind, pending, handle] of [
      ['question', toolQuestion, onQuestion], ['approval', toolApproval, onApproval],
    ]) {
      if (!pending || seen[kind].has(pending.id)) continue;
      seen[kind].add(pending.id);
      checks.push(Promise.resolve().then(() => {
        assert.ok(handle, `意外显示 ${kind} 卡片。`);
        assert.equal(pending.requestId, requestId);
        return handle(pending, publish);
      }).then(() => undefined, (error) => {
        conversation.cancel(requestId, publish);
        return error;
      }));
    }
  };
  await conversation.submit(requestId, 'Run the synthetic clarification fixture.', publish);
  for (const failure of await Promise.all(checks)) {
    if (failure) throw failure;
  }
  assert.equal(conversation.snapshot.toolQuestion, undefined);
  assert.equal(conversation.snapshot.toolApproval, undefined);
  assert.equal(seen.question.size, Number(Boolean(onQuestion)), conversation.snapshot.error);
  assert.equal(seen.approval.size, Number(Boolean(onApproval)), conversation.snapshot.error);
}

/** 使用锁定版 SDK、CLI 和本地假模型验证原生澄清契约与取消边界。 */
export async function checkHarnessQuestions({ extensionPath, storagePath, cliEntry, fixture, key }) {
  const root = join(storagePath, 'question-project');
  const target = join(root, TARGET);
  await mkdir(root);
  await writeFile(target, BASELINE);
  const runner = new HarnessConversationRunner(
    () => readHarnessLaunch({
      extensionPath, storagePath, cliEntry, nodeExecutable: process.execPath, env: {},
      workspace: { trusted: true, folders: [{ path: root, name: 'synthetic-question-root' }], writeEnabled: true },
    }),
    async () => ({ DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: fixture.baseURL }),
  );
  const conversation = new ChatConversation(runner.run, { runtime: 'harness' });
  try {
    const beforeAnswers = fixture.requests.length;
    const afterAnswer = 'after-answer.txt';
    const answerSteps = [
      { tools: [ask('toolu_question_answer')] },
      { tools: [{ id: 'toolu_write_after_answer', name: 'write', args: {
        file_path: afterAnswer, content: 'A separately approved write.', sandbox_permissions: 'workspace-write',
        justification: 'Synthetic write after clarification.',
      } }] },
    ];
    fixture.respondWith(() => answerSteps[fixture.requests.length - beforeAnswers - 1] ?? { text: REPLY });
    await runTurn(conversation, 'question-answer', { onQuestion: (question, publish) => {
      assert.equal(question.questions[0].options[1].description, 'Format B');
      assert.equal(question.questions[1].multiSelect, true);
      assert.ok(question.expiresAt > Date.now());
      assert.equal(Object.hasOwn(conversation.toPersisted(), 'toolQuestion'), false);
      conversation.respondToQuestion('stale-question-id', { cancelled: true }, publish);
      conversation.respondToQuestion(question.id, { answers: [ANSWERS[0]] }, publish);
      assert.equal(conversation.snapshot.toolQuestion?.id, question.id);
      conversation.respondToQuestion(question.id, { answers: [...ANSWERS].reverse() }, publish);
    }, onApproval: (approval, publish) => {
      assert.deepEqual(approval.paths, [afterAnswer]);
      conversation.decideToolApproval(approval.id, 'deny', publish);
    } });
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(conversation.snapshot.messages.at(-1)?.content, REPLY);
    assert.equal(fixture.requests.length, beforeAnswers + 3);
    assert.ok(fixture.requests[beforeAnswers].tools.some(({ name }) => name === 'ask_user_question'));
    assert.deepEqual(JSON.parse(assertResult(fixture.requests[beforeAnswers + 1], 'toolu_question_answer')),
      { answers: ANSWERS });
    assertResult(fixture.requests[beforeAnswers + 2], 'toolu_write_after_answer', true);
    await assert.rejects(readFile(join(root, afterAnswer)), { code: 'ENOENT' });
    const persisted = JSON.stringify(conversation.toPersisted());
    assert.ok(!persisted.includes(QUESTIONS[0].question));
    assert.ok(!persisted.includes(ANSWERS[2].custom));

    const beforeCancellation = fixture.requests.length;
    fixture.respondWith(() => fixture.requests.length === beforeCancellation + 1
      ? { tools: [ask('toolu_question_cancel'), {
        id: 'toolu_write_after_question', name: 'write', args: {
          file_path: TARGET, content: 'A write after cancellation.', sandbox_permissions: 'workspace-write',
          justification: 'Synthetic follow-up to the clarification.',
        },
      }] } : { text: REPLY });
    await runTurn(conversation, 'question-cancel', { onQuestion: (question, publish) => {
      conversation.respondToQuestion(question.id, { cancelled: true }, publish);
    } });
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(conversation.snapshot.stopped, true);
    assert.equal(fixture.requests.length, beforeCancellation + 1);
    assert.equal(await readFile(target, 'utf8'), BASELINE);

    const beforeLateQuestion = fixture.requests.length;
    const created = 'created.txt';
    const approvedContent = 'Approved synthetic write.\n';
    const steps = [
      { tools: [{ id: 'toolu_write_before_question', name: 'write', args: {
        file_path: created, content: approvedContent, sandbox_permissions: 'workspace-write',
        justification: 'Create the isolated fixture.',
      } }] },
      { tools: [ask('toolu_question_after_write')] },
    ];
    fixture.respondWith(() => steps[fixture.requests.length - beforeLateQuestion - 1] ?? { text: REPLY });
    await runTurn(conversation, 'question-after-write', { onApproval: (approval, publish) => {
      assert.deepEqual(approval.paths, [created]);
      conversation.decideToolApproval(approval.id, 'allow', publish);
    } });
    assert.equal(conversation.snapshot.status, 'idle', conversation.snapshot.error);
    assert.equal(fixture.requests.length, beforeLateQuestion + 3);
    assertResult(fixture.requests[beforeLateQuestion + 1], 'toolu_write_before_question');
    assert.match(assertResult(fixture.requests[beforeLateQuestion + 2], 'toolu_question_after_write', true),
      /before starting any workspace write/u);
    assert.equal(await readFile(join(root, created), 'utf8'), approvedContent);
    console.log('提问回环验证通过，涵盖原生答案、迟到回复、取消后停止写入及写入后拒绝提问。');
  } finally {
    fixture.respondWith(undefined);
    await runner.dispose();
  }
}
