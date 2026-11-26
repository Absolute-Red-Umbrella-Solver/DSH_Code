import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readChatRequest } from '../src/extension/webview/readChatRequest.ts';
import { MAX_CLIPBOARD_TEXT_LENGTH, MAX_PROMPT_LENGTH } from '../src/shared/protocol/chat.ts';

test('握手与文本请求仅保留协议允许的字段', () => {
  assert.deepEqual(readChatRequest({ type: 'ready', extra: true }), { type: 'ready' });
  assert.deepEqual(
    readChatRequest({ type: 'submit', requestId: 'request-1', prompt: '\n  请解释目录结构  \t', extra: true }),
    { type: 'submit', requestId: 'request-1', prompt: '请解释目录结构' },
  );
  assert.deepEqual(readChatRequest({ type: 'pickFiles', path: 'arbitrary-path' }), { type: 'pickFiles' });
});

test('密钥设置请求只打开宿主密码框，不接受 Webview 传来的密钥', () => {
  assert.deepEqual(
    readChatRequest({ type: 'configureApiKey', key: 'untrusted-fixture' }),
    { type: 'configureApiKey' },
  );
});

test('宿主拒收未知请求、非字符串输入和纯空白文本', () => {
  const rejectedValues = [
    null,
    'ready',
    {},
    { type: 'unknown' },
    { type: 'submit', prompt: '缺少请求标识' },
    { type: 'submit', requestId: 'request-1' },
    { type: 'submit', requestId: 'request-1', prompt: 42 },
    { type: 'submit', requestId: 'request-1', prompt: '' },
    { type: 'submit', requestId: 'request-1', prompt: ' \t\n\u3000' },
  ];

  for (const value of rejectedValues) {
    assert.equal(readChatRequest(value), undefined);
  }
});

test('宿主按原始文本的 UTF-16 码元数量校验边界', () => {
  // 补充平面的字符占两个码元。多一个空格也应在清理首尾空白之前被发现。
  const exactLimit = '\u{1F680}'.repeat(MAX_PROMPT_LENGTH / 2);
  const accepted = readChatRequest({ type: 'submit', requestId: 'request-1', prompt: exactLimit });
  assert.equal(accepted?.type, 'submit');
  assert.equal(accepted.prompt.length, MAX_PROMPT_LENGTH);
  assert.equal(readChatRequest({ type: 'submit', requestId: 'request-1', prompt: ` ${exactLimit}` }), undefined);
});

test('模型和权限只能使用允许的选项，授权决定必须是布尔值', () => {
  const model = { type: 'setModel', modelId: 'deepseek-pro' };
  const harnessModel = { type: 'setModel', modelId: 'deepseek-v4-pro' };
  const permission = { type: 'setPermission', mode: 'deny' };
  const decision = { type: 'decidePermission', authorizationId: 'authorization-1', allow: false };
  for (const request of [model, harnessModel, permission, decision]) {
    assert.deepEqual(readChatRequest(request), request);
  }

  assert.deepEqual(readChatRequest({ ...harnessModel, provider: 'untrusted-provider' }), harnessModel);
  assert.equal(readChatRequest({ ...model, modelId: 'unknown-provider' }), undefined);
  assert.equal(readChatRequest({ ...permission, mode: 'unknown-mode' }), undefined);
  assert.equal(readChatRequest({ ...decision, allow: 'false' }), undefined);
  assert.equal(readChatRequest({ ...decision, authorizationId: '../not-an-id' }), undefined);
  assert.equal(readChatRequest({ type: 'removeFile', fileId: 'a'.repeat(97) }), undefined);
});

test('停止请求必须携带有效的轮次标识', () => {
  assert.deepEqual(
    readChatRequest({ type: 'cancel', requestId: 'turn-1', prompt: 'ignored' }),
    { type: 'cancel', requestId: 'turn-1' },
  );
  assert.equal(readChatRequest({ type: 'cancel' }), undefined);
  assert.equal(readChatRequest({ type: 'cancel', requestId: '../old-turn' }), undefined);
});

test('回复中的外链和路径都必须经宿主校验', () => {
  assert.deepEqual(readChatRequest({ type: 'openExternal', url: 'https://EXAMPLE.com' }),
    { type: 'openExternal', url: 'https://example.com/' });
  assert.equal(readChatRequest({ type: 'openExternal', url: 'command:workbench.action.terminal.new' }), undefined);
  assert.equal(readChatRequest({ type: 'openExternal', url: 'https://name@example.com' }), undefined);
  assert.deepEqual(readChatRequest({ type: 'openFile', path: 'src/app.ts:12-30', url: 'ignored' }),
    { type: 'openFile', path: 'src/app.ts:12-30' });
  assert.equal(readChatRequest({ type: 'openFile', path: '../app.ts' }), undefined);
});

test('复制回退保持代码原样，只接受限长文本', () => {
  const text = '\tconst tag = "<code>";\r\n\r\n';
  assert.deepEqual(readChatRequest({ type: 'copyCode', text }), { type: 'copyCode', text });
  assert.equal(readChatRequest({ type: 'copyCode', text: [] }), undefined);
  assert.equal(readChatRequest({ type: 'copyCode', text: ' '.repeat(MAX_CLIPBOARD_TEXT_LENGTH + 1) }), undefined);
});

test('编辑器快捷操作只接受预定义行为，附件定位仅接受 ID', () => {
  assert.deepEqual(
    readChatRequest({ type: 'prepareEditorContext', action: 'reviewFile', uri: '/other' }),
    { type: 'prepareEditorContext', action: 'reviewFile' },
  );
  assert.equal(readChatRequest({ type: 'prepareEditorContext', action: 'runCommand' }), undefined);
  assert.deepEqual(
    readChatRequest({ type: 'openAttachment', fileId: 'file-id', path: '/other' }),
    { type: 'openAttachment', fileId: 'file-id' },
  );
  assert.equal(readChatRequest({ type: 'openAttachment', fileId: '../other.ts' }), undefined);
});

test('推理强度请求只接受 SDK 的四个档位', () => {
  for (const effort of ['off', 'low', 'high', 'max']) {
    const request = { type: 'setReasoningEffort', effort };
    assert.deepEqual(readChatRequest(request), request);
  }
  assert.equal(readChatRequest({ type: 'setReasoningEffort', effort: 'medium' }), undefined);
});
