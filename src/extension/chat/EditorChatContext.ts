import { createHash } from 'node:crypto';
import { env, Position, UIKind, Uri, window, workspace, type Range, type TextDocument } from 'vscode';
import {
  inspectWorkspaceChatFile,
  MAX_FILE_BYTES,
  readWorkspaceChatFile,
  validateWorkspaceChatText,
  WorkspaceChatFileError,
} from './readWorkspaceChatFile.ts';
import {
  describeWorkspaceChatFile,
  requireWorkspaceChatFileLocation,
  type ConversationFile,
  type WorkspaceChatFileLocation,
} from './WorkspaceChatFiles.ts';

type EditorContextSource = 'selection' | 'activeFile' | 'explorerFile';
type FileSnapshot = Awaited<ReturnType<typeof inspectWorkspaceChatFile>>;
type EditorSnapshot = {
  readonly document: TextDocument;
  readonly version: number;
  readonly encoding: string;
  readonly range?: Range;
  readonly unsaved?: true;
};

/**
 * 将当前文件或选区登记为文件引用。登记只捕获元数据，授权后才读取实际文本。
 * 未在编辑器中打开的资源管理器文件保留磁盘版本和延迟读取闭包。
 */
export async function createEditorChatFile(source: EditorContextSource, uri?: Uri): Promise<ConversationFile> {
  requireLocalEditorWorkspace();
  const editor = source === 'explorerFile' ? undefined : window.activeTextEditor;
  const resource = source === 'explorerFile' ? uri : editor?.document.uri;
  const location = resource && describeWorkspaceChatFile(resource);
  if (!location) throw new WorkspaceChatFileError('请选择当前工作区中的本地文件。');

  const document = editor?.document ?? workspace.textDocuments.find((candidate) =>
    candidate.uri.toString() === location.uri.toString());
  const range = source === 'selection' && editor ? editorSelection(editor.selections) : undefined;
  const snapshot = document && captureEditorSnapshot(document, range);
  const file = await inspectWorkspaceChatFile(location.root.fsPath, location.uri.fsPath);
  if (snapshot) requireCurrentEditor(snapshot);
  if (!snapshot && file.stats.size > BigInt(MAX_FILE_BYTES)) throw tooLarge();

  return {
    id: attachmentId(location.uri, range),
    name: location.name,
    path: location.path,
    kind: range ? 'selection' : 'file',
    detail: range ? selectionDetail(location.path, range) : location.path,
    unsaved: snapshot?.unsaved,
    read: () => readEditorContext(location, file, snapshot),
    open: () => openEditorContext(location, file, snapshot),
  };
}

function requireLocalEditorWorkspace(): void {
  if (!workspace.isTrusted || env.remoteName || env.uiKind !== UIKind.Desktop) {
    throw new WorkspaceChatFileError('请在受信任的本地桌面工作区中引用编辑器内容。');
  }
}

function editorSelection(selections: readonly Range[]): Range {
  if (selections.length !== 1) throw new WorkspaceChatFileError('请只保留一个选区后再引用。');
  const [range] = selections;
  if (range.isEmpty) throw new WorkspaceChatFileError('请先在编辑器中选择要引用的文本。');
  return range;
}

/** UTF-16 长度能提前排除明显超限的引用，精确的 UTF-8 大小在获准读取后再校验。 */
function captureEditorSnapshot(document: TextDocument, range?: Range): EditorSnapshot {
  if (document.encoding !== 'utf8' && document.encoding !== 'utf8bom') {
    throw new WorkspaceChatFileError('附件须为 UTF-8 文本。');
  }
  const end = range?.end ?? new Position(document.lineCount - 1, Number.MAX_SAFE_INTEGER);
  const start = range ? document.offsetAt(range.start) : 0;
  if (document.offsetAt(end) - start > MAX_FILE_BYTES) throw tooLarge();
  return { document, version: document.version, encoding: document.encoding, range, unsaved: document.isDirty || undefined };
}

function tooLarge(): WorkspaceChatFileError {
  return new WorkspaceChatFileError('单个附件不能超过 32 KiB。请选择较小的文件或选区。');
}

function requireCurrentEditor(snapshot: EditorSnapshot): void {
  const { document, version, encoding, unsaved } = snapshot;
  if (document.isClosed || document.version !== version || document.encoding !== encoding
    || document.isDirty !== Boolean(unsaved)) {
    throw new WorkspaceChatFileError('编辑器内容已变更或关闭，请重新引用。');
  }
}

/** 既校验真实路径，也校验文件身份和修改时间，避免引用在等待授权时悄悄变化。 */
async function requireSameFile(location: WorkspaceChatFileLocation, captured: FileSnapshot): Promise<void> {
  requireLocalEditorWorkspace();
  requireWorkspaceChatFileLocation(location);
  const latest = await inspectWorkspaceChatFile(location.root.fsPath, location.uri.fsPath);
  if (latest.root !== captured.root || latest.file !== captured.file
    || latest.stats.dev !== captured.stats.dev || latest.stats.ino !== captured.stats.ino
    || latest.stats.size !== captured.stats.size || latest.stats.mtimeNs !== captured.stats.mtimeNs
    || latest.stats.ctimeNs !== captured.stats.ctimeNs) {
    throw new WorkspaceChatFileError('引用的文件已发生变化，请重新引用。');
  }
}

async function readEditorContext(
  location: WorkspaceChatFileLocation,
  file: FileSnapshot,
  snapshot?: EditorSnapshot,
): Promise<string> {
  await requireSameFile(location, file);
  if (!snapshot) {
    const text = await readWorkspaceChatFile(location.root.fsPath, location.uri.fsPath);
    await requireSameFile(location, file);
    return text;
  }
  requireCurrentEditor(snapshot);
  const text = snapshot.document.getText(snapshot.range);
  validateWorkspaceChatText(text);
  return text;
}

async function openEditorContext(
  location: WorkspaceChatFileLocation,
  file: FileSnapshot,
  snapshot?: EditorSnapshot,
): Promise<void> {
  await requireSameFile(location, file);
  if (snapshot) {
    requireCurrentEditor(snapshot);
    await window.showTextDocument(snapshot.document, { selection: snapshot.range });
  } else {
    await window.showTextDocument(Uri.file(file.file));
  }
}

/** 末尾正好落在下一行起点时，下一行不计入显示范围。 */
function selectionDetail(path: string, range: Range): string {
  const startLine = range.start.line + 1;
  const endLine = range.end.line + (range.end.character === 0 ? 0 : 1);
  return startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
}

function attachmentId(uri: Uri, range?: Range): string {
  const hash = createHash('sha256').update(uri.toString());
  if (range) hash.update(`\n${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`);
  return hash.digest('hex');
}
