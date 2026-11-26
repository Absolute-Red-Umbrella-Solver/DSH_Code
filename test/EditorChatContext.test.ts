import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const stub = `data:text/javascript,${encodeURIComponent(`
  export const Uri = {
    file: (fsPath) => ({ scheme: 'file', authority: '', fsPath, toString: () => fsPath }),
  };
  export class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  }
  export class RelativePattern {}
  export const UIKind = { Desktop: 1 };
  export const env = { uiKind: 1, remoteName: undefined };
  export const window = { showTextDocument(...args) { window.opened = args; } };
  export const workspace = {
    isTrusted: true,
    workspaceFolders: [],
    textDocuments: [],
    getWorkspaceFolder() { return workspace.workspaceFolders[0]; },
  };
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { createEditorChatFile } = await import('../src/extension/chat/EditorChatContext.ts')
  .finally(() => hooks.deregister());
const { Uri, env, window, workspace } = await import(stub);

type Point = { line: number; character: number };
const range = (start: Point, end: Point) => ({
  start,
  end,
  isEmpty: start.line === end.line && start.character === end.character,
});
type Span = ReturnType<typeof range>;

function editorDocument(filePath: string, text: string) {
  const lines = text.split('\n');
  let reads = 0;
  const offsetAt = ({ line, character }: Point) =>
    lines.slice(0, line).reduce((offset, text) => offset + text.length + 1, 0)
    + Math.min(character, lines[line].length);
  return {
    uri: Uri.file(filePath),
    version: 1,
    isClosed: false,
    isDirty: false,
    encoding: 'utf8',
    lineCount: lines.length,
    offsetAt,
    get reads() { return reads; },
    getText(selection?: Span) {
      reads += 1;
      return selection ? text.slice(offsetAt(selection.start), offsetAt(selection.end)) : text;
    },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-editor-context-'));
  const source = join(root, 'src', 'example.ts');
  await mkdir(dirname(source));
  await writeFile(source, 'disk content');
  t.after(async () => {
    await unlink(source);
    await rmdir(dirname(source));
    await rmdir(root);
  });
  workspace.isTrusted = true;
  workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'fixture' }];
  workspace.textDocuments = [];
  env.remoteName = undefined;
  window.activeTextEditor = undefined;
  return source;
}

test('选区引用只记录元数据，读取缓冲区与定位使用原来的范围', async (t) => {
  const source = await fixture(t);
  const document = editorDocument(source, 'header\nlet count = 1;\ncount++;\nfooter');
  document.isDirty = true;
  const selected = range({ line: 1, character: 0 }, { line: 3, character: 0 });
  window.activeTextEditor = { document, selections: [selected] };

  const attachment = await createEditorChatFile('selection');
  assert.equal(attachment.kind, 'selection');
  assert.equal(attachment.detail, 'src/example.ts:2-3');
  assert.equal(attachment.unsaved, true);
  assert.equal(document.reads, 0);
  window.activeTextEditor.selections = [];
  assert.equal(await attachment.read(), 'let count = 1;\ncount++;\n');
  assert.equal(document.reads, 1);
  await attachment.open?.();
  assert.deepEqual(window.opened, [document, { selection: selected }]);
  assert.equal(document.reads, 1);
});

test('空选区、多光标、虚拟文件、非可信或远程工作区无法添加引用', async (t) => {
  const source = await fixture(t);
  const document = editorDocument(source, 'editor');
  const start = { line: 0, character: 0 };
  const empty = range(start, start);
  const selected = range(start, { line: 0, character: 6 });
  window.activeTextEditor = { document, selections: [empty] };
  await assert.rejects(createEditorChatFile('selection'), /先在编辑器中选择/);
  window.activeTextEditor.selections = [selected, empty];
  await assert.rejects(createEditorChatFile('selection'), /只保留一个选区/);
  window.activeTextEditor.document = { ...document, uri: { ...document.uri, scheme: 'git' } };
  await assert.rejects(createEditorChatFile('activeFile'), /工作区中的本地文件/);
  window.activeTextEditor.document = document;
  workspace.isTrusted = false;
  await assert.rejects(createEditorChatFile('activeFile'), /受信任的本地桌面工作区/);
  workspace.isTrusted = true;
  env.remoteName = 'ssh-remote';
  await assert.rejects(createEditorChatFile('activeFile'), /受信任的本地桌面工作区/);
  assert.equal(document.reads, 0);
});

test('超大选区和缓冲区按 UTF-8 字节限制，二进制文本与不匹配的编码被拒绝', async (t) => {
  const source = await fixture(t);
  const large = editorDocument(source, 'a'.repeat(32 * 1024 + 1));
  window.activeTextEditor = {
    document: large,
    selections: [range({ line: 0, character: 0 }, { line: 0, character: 32 * 1024 + 1 })],
  };
  await assert.rejects(createEditorChatFile('selection'), /32 KiB/);
  await assert.rejects(createEditorChatFile('activeFile'), /32 KiB/);
  assert.equal(large.reads, 0);

  const unicode = editorDocument(source, '中'.repeat(10_923));
  window.activeTextEditor.document = unicode;
  const oversized = await createEditorChatFile('activeFile');
  assert.equal(unicode.reads, 0);
  await assert.rejects(oversized.read(), /32 KiB/);

  window.activeTextEditor.document = editorDocument(source, 'text\u0000binary');
  await assert.rejects((await createEditorChatFile('activeFile')).read(), /UTF-8 文本/);
  window.activeTextEditor.document.encoding = 'gbk';
  await assert.rejects(createEditorChatFile('activeFile'), /UTF-8 文本/);
});

test('编辑、保存或关闭缓冲区后拒绝读取旧引用', async (t) => {
  const source = await fixture(t);
  const document = editorDocument(source, 'editor');
  document.isDirty = true;
  window.activeTextEditor = { document, selections: [] };
  const attachment = await createEditorChatFile('activeFile');
  document.version += 1;
  await assert.rejects(attachment.read(), /请重新引用/);
  const edited = await createEditorChatFile('activeFile');
  document.isDirty = false;
  await assert.rejects(edited.read(), /请重新引用/);
  const saved = await createEditorChatFile('activeFile');
  document.isClosed = true;
  await assert.rejects(saved.read(), /请重新引用/);
  assert.equal(document.reads, 0);
});

test('资源管理器附件延迟读取磁盘文件，拒绝已经变更的文件和目录', async (t) => {
  const source = await fixture(t);
  const uri = Uri.file(source);
  const attachment = await createEditorChatFile('explorerFile', uri);
  assert.equal(attachment.kind, 'file');
  assert.equal(attachment.unsaved, undefined);
  assert.equal(await attachment.read(), 'disk content');
  await attachment.open?.();
  assert.equal(window.opened[0].fsPath, source);
  await writeFile(source, 'changed disk content');
  await assert.rejects(attachment.read(), /文件已发生变化/);
  await assert.rejects(createEditorChatFile('explorerFile', Uri.file(dirname(source))), /普通文件/);
});
