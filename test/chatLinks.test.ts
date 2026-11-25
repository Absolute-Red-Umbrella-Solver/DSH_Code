import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readExternalChatUrl, readWorkspaceChatLink } from '../src/shared/protocol/chatLinks.ts';

test('仅接受有明确主机的 HTTP(S) 地址，并返回规范化地址', () => {
  assert.equal(readExternalChatUrl('HTTPS://EXAMPLE.COM:443/a?q=%E4%B8%AD#intro'), 'https://example.com/a?q=%E4%B8%AD#intro');
  assert.equal(readExternalChatUrl('http://localhost:8000'), 'http://localhost:8000/');
  for (const invalid of [
    undefined, 42, 'https://', 'https:///example.com', 'https:example.com', '//example.com',
    'http://?example.com', 'https://user:pass@example.com', 'https://@example.com',
    'https://example.com\\x', 'https://example.com/\nfoo', 'https://example.com/\u202efoo',
    ' https://example.com', 'https://example.com/a b', 'javascript:alert(1)', 'data:text/html,test',
    'file:///tmp/demo.md', 'command:workbench.action.openSettings', 'mailto:person@example.com',
    `https://example.com/${'a'.repeat(4_096)}`,
  ]) {
    assert.equal(readExternalChatUrl(invalid), undefined, String(invalid));
  }
});

test('文件路径识别支持工作区相对路径、跨平台分隔符和一基行号范围', () => {
  assert.deepEqual(readWorkspaceChatLink('README.md'), { relativePath: 'README.md' });
  assert.deepEqual(readWorkspaceChatLink('Dockerfile'), { relativePath: 'Dockerfile' });
  assert.deepEqual(readWorkspaceChatLink('.gitignore'), { relativePath: '.gitignore' });
  assert.deepEqual(readWorkspaceChatLink('./extensionless'), { relativePath: 'extensionless' });
  assert.deepEqual(readWorkspaceChatLink('src\\app.ts:12-30'), { relativePath: 'src/app.ts', line: 12, endLine: 30 });
  assert.deepEqual(readWorkspaceChatLink('docs/使用 说明.md:4'), { relativePath: 'docs/使用 说明.md', line: 4 });
  assert.deepEqual(readWorkspaceChatLink('app/[id]/page.tsx'), { relativePath: 'app/[id]/page.tsx' });
});

test('工作区文件链接拒绝路径穿越、绝对路径、Windows 别名和无效行号', () => {
  for (const invalid of [
    null, '', '../outside.md', 'src/../file.md', '..\\outside.md', 'src//file.md', 'src/./file.md',
    '/absolute.md', '\\\\server\\share\\absolute.md', 'C:\\file.md', 'C:file.md', 'C:3',
    'file:///tmp/file.md', 'src/%2e%2e/file.md', 'file.md:stream', 'NUL.md', 'src/COM\u00b9.txt', 'src/LPT2 .txt',
    'src/file.md.', 'src/file.md ', 'src/\u0000file.md', 'README.md:0', 'README.md:5-4',
    'README.md:9007199254740992', 'README.md:#line', 'foo()', 'console.log', 'value / 2',
  ]) {
    assert.equal(readWorkspaceChatLink(invalid), undefined, String(invalid));
  }
});
