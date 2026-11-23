import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readChatRequest } from '../src/extension/webview/readChatRequest.ts';
import { MAX_PROMPT_LENGTH } from '../src/shared/protocol/chat.ts';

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
