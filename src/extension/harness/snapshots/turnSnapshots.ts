import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import { isTurnReviewId } from '../../../shared/protocol/turnChanges.ts';
import {
  isLocalWorkspacePath, MAX_WORKSPACE_FILE_BYTES, sameMutationTarget, WorkspaceFiles, WorkspaceToolError,
  workspaceRelativePath, type WorkspaceMutationTarget,
} from '../workspace/workspaceFiles.ts';
import { countChangedLines, type ChangedLines } from './changedLines.ts';
import {
  readSnapshotFile, removeSnapshotDirectory, sameFileIdentity, snapshotDirectory, writeSnapshotFile,
} from './snapshotFiles.ts';

const MANIFEST = 'manifest.json';
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_FILES_PER_TURN = 10;
const MAX_TURNS = 20;
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
const VERSION = 1;
const HASH = /^[a-f0-9]{64}$/u;
const DECIMAL = /^-?[0-9]{1,32}$/u;
type CheckedDirectory = NonNullable<Awaited<ReturnType<typeof snapshotDirectory>>>;

type Identity = { readonly dev: string; readonly ino: string };
type CapturedFile = { readonly hash: string; readonly bytes: number };
type PublishedFile = CapturedFile & ChangedLines & {
  readonly identity: Identity & { readonly mtime: string; readonly ctime: string };
  readonly parent: Identity;
};
type SnapshotFile = {
  readonly path: string;
  readonly before?: CapturedFile;
  readonly prepareHash?: string;
  readonly after?: PublishedFile;
};
type Manifest = {
  readonly version: typeof VERSION;
  readonly id: string;
  readonly root: string;
  readonly rootIdentity: Identity;
  readonly createdAt: number;
  readonly files: readonly SnapshotFile[];
  readonly revertedAt?: number;
};
type Loaded = { readonly directory: CheckedDirectory; readonly manifest: Manifest; readonly bytes: number };

export type TurnSnapshotChange = ChangedLines & {
  readonly path: string;
  readonly operation: 'create' | 'update';
  readonly beforeHash?: string;
  readonly afterHash: string;
};
export type TurnSnapshotSummary = {
  readonly id: string;
  readonly createdAt: number;
  readonly files: readonly TurnSnapshotChange[];
  readonly reverted: boolean;
};
export type TurnRevertResult = {
  readonly restored: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
};

/** 每轮独立写入。先保存原文及预计哈希，只有原生工具完成且校验后的落盘版本才能撤销。 */
export class TurnSnapshotJournal {
  private readonly snapshotRoot: string;
  private readonly workspace: WorkspaceFiles;
  private manifest: Manifest;
  private directory?: CheckedDirectory;
  private failed = false;

  private constructor(snapshotRoot: string, workspace: WorkspaceFiles, manifest: Manifest) {
    this.snapshotRoot = snapshotRoot;
    this.workspace = workspace;
    this.manifest = manifest;
  }

  static async open(snapshotRoot: string, reviewId: string, canonicalWorkspaceRoot: string): Promise<TurnSnapshotJournal> {
    if (!isTurnReviewId(reviewId) || !isSeparateStorage(snapshotRoot, canonicalWorkspaceRoot)) {
      throw new WorkspaceToolError('A private snapshot location outside the workspace is required.');
    }
    const workspace = await WorkspaceFiles.open(canonicalWorkspaceRoot);
    const rootStats = await lstat(canonicalWorkspaceRoot, { bigint: true });
    return new TurnSnapshotJournal(snapshotRoot, workspace, {
      version: VERSION,
      id: reviewId,
      root: canonicalWorkspaceRoot,
      rootIdentity: getIdentity(rootStats),
      createdAt: Date.now(),
      files: [],
    });
  }

  async prepare(path: string, original: string | undefined, expectedAfter: string): Promise<void> {
    if (this.failed) throw new WorkspaceToolError('Workspace snapshot storage is unavailable.');
    if (workspaceRelativePath(path) !== path) throw new WorkspaceToolError('Invalid workspace snapshot path.');
    const prepareHash = describeText(expectedAfter).hash;
    const originalInfo = original === undefined ? undefined : describeText(original);
    const index = this.manifest.files.findIndex((file) => file.path === path);
    const current = index < 0 ? undefined : this.manifest.files[index];
    if (current && (current.after ?? current.before)?.hash !== originalInfo?.hash) {
      throw new WorkspaceToolError('The workspace file changed after its previous write in this turn.');
    }
    if (!current && this.manifest.files.length >= MAX_FILES_PER_TURN) {
      throw new WorkspaceToolError('The turn snapshot file limit was reached.');
    }
    try {
      const directory = await this.ensureDirectory();
      const entryIndex = index < 0 ? this.manifest.files.length : index;
      if (!current && original !== undefined) {
        await writeSnapshotFile(directory, beforeName(entryIndex), original);
      }
      const entry: SnapshotFile = current ? { ...current, prepareHash } : { path, before: originalInfo, prepareHash };
      this.manifest = replaceFile(this.manifest, entryIndex, entry);
      await writeManifest(directory, this.manifest);
    } catch {
      this.failed = true;
      throw new WorkspaceToolError('Cannot save the workspace snapshot. The requested write was not performed.');
    }
  }

  async record(path: string, after: string, target: WorkspaceMutationTarget): Promise<void> {
    const index = this.manifest.files.findIndex((file) => file.path === path);
    const entry = this.manifest.files[index];
    const directory = this.directory;
    const recorded = describeText(after);
    if (!entry?.prepareHash || !directory || recorded.hash !== entry.prepareHash) {
      throw new WorkspaceToolError('The workspace write could not be verified for change review.');
    }
    const original = await readBeforeFile(directory, entry, index);
    const checked = await this.workspace.inspectMutation(path);
    if (!checked.stats || !sameMutationTarget(target, checked) || BigInt(recorded.bytes) !== checked.stats.size) {
      throw new WorkspaceToolError('The workspace file changed before its write could be recorded.');
    }
    const published = {
      ...recorded,
      ...countChangedLines(original, after),
      identity: getRevision(checked.stats),
      parent: getIdentity(checked.parent.stats),
    };
    const { prepareHash: _prepared, ...confirmed } = entry;
    this.manifest = replaceFile(this.manifest, index, { ...confirmed, after: published });
    try {
      await writeManifest(directory, this.manifest);
    } catch {
      this.failed = true;
      throw new WorkspaceToolError('The file changed, but its snapshot could not be finalized.');
    }
  }

  private async ensureDirectory(): Promise<CheckedDirectory> {
    if (this.directory) return this.directory;
    const root = await snapshotDirectory(this.snapshotRoot, true);
    if (!root) throw new WorkspaceToolError('The private workspace snapshot directory is unavailable.');
    const directory = await snapshotDirectory(join(root.path, this.manifest.id), true);
    if (!directory) throw new WorkspaceToolError('The private turn snapshot directory is unavailable.');
    if (await readSnapshotFile(directory, MANIFEST, MAX_MANIFEST_BYTES)) {
      throw new WorkspaceToolError('The workspace snapshot ID has already been used.');
    }
    this.directory = directory;
    return directory;
  }
}

/** 宿主按当前首根检索快照、验证对比目标并恢复未被用户改动的文件。 */
export class TurnSnapshotStore {
  private readonly snapshotRoot: string;
  private readonly workspaceRoot: string;

  constructor(snapshotRoot: string, canonicalWorkspaceRoot: string) {
    this.snapshotRoot = snapshotRoot;
    this.workspaceRoot = canonicalWorkspaceRoot;
  }

  async read(reviewId: string): Promise<TurnSnapshotSummary | undefined> {
    const loaded = await this.load(reviewId);
    if (loaded) return summarize(loaded.manifest);
  }

  async latest(): Promise<TurnSnapshotSummary | undefined> {
    for (const entry of await this.entries()) {
      if (!await this.matchesWorkspace(entry.manifest)) continue;
      const summary = summarize(entry.manifest);
      if (summary) return summary;
    }
  }

  async complete(reviewId: string): Promise<TurnSnapshotSummary | undefined> {
    const entries = await this.entries();
    const current = entries.find(({ manifest }) => manifest.id === reviewId);
    if (!current) await this.discardIncomplete(reviewId).catch(() => undefined);
    const others = entries.filter(({ manifest }) => manifest.id !== reviewId);
    let kept = current ? 1 : 0;
    let bytes = current?.bytes ?? 0;
    let cutoff = false;
    for (const entry of others) {
      if (!cutoff && kept < MAX_TURNS && bytes + entry.bytes <= MAX_SNAPSHOT_BYTES) {
        kept++;
        bytes += entry.bytes;
      } else {
        cutoff = true;
        await removeSnapshotDirectory(entry.directory).catch(() => undefined);
      }
    }
    if (current && await this.matchesWorkspace(current.manifest)) return summarize(current.manifest);
  }

  async readBefore(reviewId: string, path: string): Promise<string | undefined> {
    const loaded = await this.load(reviewId);
    if (!loaded) return;
    const index = loaded.manifest.files.findIndex((entry) => entry.path === path && didChange(entry));
    if (index === -1) return;
    return (await readBeforeFile(loaded.directory, loaded.manifest.files[index], index)) ?? '';
  }

  async diffTarget(reviewId: string, path: string): Promise<{
    readonly absolutePath: string;
    readonly changedSinceWrite: boolean;
  } | undefined> {
    const loaded = await this.load(reviewId);
    const entry = loaded?.manifest.files.find((file) => file.path === path && didChange(file));
    if (!entry?.after) return;
    const workspace = await WorkspaceFiles.open(this.workspaceRoot);
    const current = await readCurrent(workspace, entry.path);
    return current && {
      absolutePath: current.target.absolute,
      changedSinceWrite: !matchesPublication(entry.after, current),
    };
  }

  async revert(reviewId: string, isDirty: (absolutePath: string) => boolean = () => false): Promise<TurnRevertResult> {
    const loaded = await this.load(reviewId);
    if (!loaded || loaded.manifest.revertedAt !== undefined) return { restored: [], skipped: [] };
    const workspace = await WorkspaceFiles.open(this.workspaceRoot);
    const restored: string[] = [];
    const skipped: { path: string; reason: string }[] = [];
    for (const [index, entry] of loaded.manifest.files.entries()) {
      if (!didChange(entry) || !entry.after) continue;
      const path = entry.path;
      try {
        const current = await readCurrent(workspace, path);
        if (!current || !matchesPublication(entry.after, current)) {
          skipped.push({ path, reason: '文件在模型写入后已发生变化。' });
          continue;
        }
        if (isDirty(current.target.absolute)) {
          skipped.push({ path, reason: '文件包含未保存的修改。' });
          continue;
        }
        const text = await readBeforeFile(loaded.directory, entry, index);
        await restoreFile(workspace, path, current.target, text, isDirty);
        restored.push(path);
      } catch (error) {
        skipped.push({ path, reason: error instanceof WorkspaceToolError
          ? error.message : '文件或快照不可写入，无法恢复。' });
      }
    }
    await writeManifest(loaded.directory, { ...loaded.manifest, revertedAt: Date.now() });
    return { restored, skipped };
  }

  private async load(reviewId: string): Promise<Loaded | undefined> {
    if (!isTurnReviewId(reviewId)) return;
    const root = await this.rootDirectory();
    if (!root) return;
    const loaded = await loadTurn(root, reviewId);
    if (loaded && await this.matchesWorkspace(loaded.manifest)) return loaded;
  }

  private async entries(): Promise<Loaded[]> {
    const root = await this.rootDirectory();
    if (!root) return [];
    const entries: Loaded[] = [];
    for (const entry of await readdir(root.path, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isTurnReviewId(entry.name)) continue;
      const loaded = await loadTurn(root, entry.name).catch(() => undefined);
      if (loaded) entries.push(loaded);
    }
    return entries.sort((left, right) => right.manifest.createdAt - left.manifest.createdAt
      || right.manifest.id.localeCompare(left.manifest.id));
  }

  /** 只清理刚结束的轮次，未发布清单的其他目录仍可能由 worker 使用。 */
  private async discardIncomplete(reviewId: string): Promise<void> {
    if (!isTurnReviewId(reviewId)) return;
    const root = await this.rootDirectory();
    if (!root) return;
    const directory = await snapshotDirectory(join(root.path, reviewId));
    if (directory) await removeSnapshotDirectory(directory, 'incomplete');
  }

  private rootDirectory(): Promise<CheckedDirectory | undefined> {
    if (!isSeparateStorage(this.snapshotRoot, this.workspaceRoot)) return Promise.resolve(undefined);
    return snapshotDirectory(this.snapshotRoot);
  }

  private async matchesWorkspace(manifest: Manifest): Promise<boolean> {
    if (manifest.root !== this.workspaceRoot) return false;
    const scope = await snapshotDirectory(this.workspaceRoot);
    return scope !== undefined && sameIdentity(manifest.rootIdentity, getIdentity(scope.stats));
  }
}

function summarize(manifest: Manifest): TurnSnapshotSummary | undefined {
  const files: TurnSnapshotChange[] = [];
  for (const entry of manifest.files) {
    if (!didChange(entry) || !entry.after) continue;
    const { hash, added, removed, approximate } = entry.after;
    files.push({
      path: entry.path,
      operation: entry.before ? 'update' : 'create',
      ...(entry.before && { beforeHash: entry.before.hash }),
      afterHash: hash,
      added,
      removed,
      ...(approximate && { approximate }),
    });
  }
  if (files.length) return { id: manifest.id, createdAt: manifest.createdAt, files, reverted: manifest.revertedAt !== undefined };
}

function didChange(entry: SnapshotFile): boolean {
  return entry.after !== undefined && entry.after.hash !== entry.before?.hash;
}

function replaceFile(manifest: Manifest, index: number, entry: SnapshotFile): Manifest {
  const files = [...manifest.files];
  files[index] = entry;
  return { ...manifest, files };
}

function beforeName(index: number): string {
  return `before-${index}.utf8`;
}

async function writeManifest(directory: CheckedDirectory, value: Manifest): Promise<void> {
  await writeSnapshotFile(directory, MANIFEST, JSON.stringify(value));
}

async function loadTurn(root: CheckedDirectory, reviewId: string): Promise<Loaded | undefined> {
  const directory = await snapshotDirectory(join(root.path, reviewId));
  if (!directory) return;
  const contents = await readSnapshotFile(directory, MANIFEST, MAX_MANIFEST_BYTES);
  if (!contents) return;
  const manifest = parseManifest(contents, reviewId);
  return { directory, manifest, bytes: contents.length + manifest.files.reduce((sum, entry) => sum + (entry.before?.bytes ?? 0), 0) };
}

async function readBeforeFile(directory: CheckedDirectory, entry: SnapshotFile, index: number): Promise<string | undefined> {
  if (!entry.before) return;
  const data = await readSnapshotFile(directory, beforeName(index), MAX_WORKSPACE_FILE_BYTES);
  if (!data || data.length !== entry.before.bytes || digest(data) !== entry.before.hash) {
    throw new WorkspaceToolError('快照原文缺失或已发生变化。');
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}

function describeText(value: string): CapturedFile {
  const bytes = Buffer.byteLength(value);
  if (bytes > MAX_WORKSPACE_FILE_BYTES) throw new WorkspaceToolError('The workspace snapshot exceeds 1 MiB.');
  return { hash: digest(value), bytes };
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function getIdentity(stats: BigIntStats): Identity {
  return { dev: stats.dev.toString(), ino: stats.ino.toString() };
}

function getRevision(stats: BigIntStats): PublishedFile['identity'] {
  return { ...getIdentity(stats), mtime: stats.mtimeNs.toString(), ctime: stats.ctimeNs.toString() };
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

type CurrentFile = { readonly target: WorkspaceMutationTarget; readonly hash: string; readonly file: BigIntStats };

async function readCurrent(workspace: WorkspaceFiles, path: string): Promise<CurrentFile | undefined> {
  const before = await workspace.inspectMutation(path);
  if (!before.stats) return;
  const content = await workspace.readForMutation(path, AbortSignal.timeout(8_000));
  const after = await workspace.inspectMutation(path);
  if (!after.stats || !sameMutationTarget(before, after)) {
    throw new WorkspaceToolError('检查期间文件发生变化，请重试。');
  }
  return { target: after, hash: digest(content), file: after.stats };
}

function matchesPublication(published: PublishedFile, current: CurrentFile): boolean {
  const revision = getRevision(current.file);
  return current.hash === published.hash && sameIdentity(revision, published.identity)
    && revision.mtime === published.identity.mtime && revision.ctime === published.identity.ctime
    && sameIdentity(getIdentity(current.target.parent.stats), published.parent);
}

async function restoreFile(
  workspace: WorkspaceFiles, path: string, expected: WorkspaceMutationTarget,
  before: string | undefined, isDirty: (absolutePath: string) => boolean,
): Promise<void> {
  const verifyTarget = async () => {
    if (!sameMutationTarget(expected, await workspace.inspectMutation(path))) {
      throw new WorkspaceToolError('文件在撤销确认后发生变化。');
    }
    if (isDirty(expected.absolute)) throw new WorkspaceToolError('文件包含未保存的修改。');
  };
  if (before === undefined) {
    await verifyTarget();
    await unlink(expected.absolute);
    return;
  }
  const staging = join(expected.parent.absolute, `.dsh-restore-${randomUUID()}.tmp`);
  await verifyTarget();
  const mode = Number(expected.stats!.mode & 0o777n);
  const handle = await open(staging, 'wx', mode);
  let stagingIdentity: BigIntStats | undefined;
  try {
    try {
      stagingIdentity = await handle.stat({ bigint: true });
      await handle.writeFile(before);
      if (process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const staged = await lstat(staging, { bigint: true });
    if (!staged.isFile() || staged.nlink !== 1n || !sameFileIdentity(staged, stagingIdentity)) {
      throw new WorkspaceToolError('撤销临时文件发生变化。');
    }
    await verifyTarget();
    await rename(staging, expected.absolute);
  } finally {
    // 父目录仍是原目录才清理本次创建的临时文件。
    const directory = await snapshotDirectory(expected.parent.absolute).catch(() => undefined);
    if (stagingIdentity && directory && sameFileIdentity(directory.stats, expected.parent.stats)) {
      const staged = await lstat(staging, { bigint: true }).catch(() => undefined);
      if (staged && sameFileIdentity(staged, stagingIdentity)) await unlink(staging).catch(() => undefined);
    }
  }
}

function isSeparateStorage(storage: string, root: string): boolean {
  if (!isLocalWorkspacePath(storage) || !isLocalWorkspacePath(root)) return false;
  const child = relative(root, storage);
  return child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child);
}

function parseManifest(raw: Buffer, reviewId: string): Manifest {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown;
  if (!isRecord(value) || value.version !== VERSION || value.id !== reviewId
    || typeof value.root !== 'string' || !isLocalWorkspacePath(value.root)
    || !isIdentity(value.rootIdentity) || !isCount(value.createdAt, Number.MAX_SAFE_INTEGER)
    || (value.revertedAt !== undefined && !isCount(value.revertedAt, Number.MAX_SAFE_INTEGER))
    || !Array.isArray(value.files) || value.files.length > MAX_FILES_PER_TURN || !value.files.every(isSnapshotFile)
    || new Set(value.files.map(({ path }) => path)).size !== value.files.length) {
    throw new WorkspaceToolError('Invalid workspace snapshot manifest.');
  }
  return {
    version: VERSION, id: reviewId, root: value.root, rootIdentity: value.rootIdentity,
    createdAt: value.createdAt, files: value.files, revertedAt: value.revertedAt,
  };
}

function isSnapshotFile(value: unknown): value is SnapshotFile {
  if (!isRecord(value) || typeof value.path !== 'string' || workspaceRelativePath(value.path) !== value.path
    || (value.before !== undefined && !isCaptured(value.before))
    || (value.prepareHash !== undefined && !isHash(value.prepareHash))) return false;
  if (value.after === undefined) return true;
  if (!isRecord(value.after)) return false;
  const { parent, identity, added, removed, approximate } = value.after;
  return isCaptured(value.after) && isIdentity(parent) && isRecord(identity)
    && isDecimal(identity.mtime) && isDecimal(identity.ctime) && isIdentity(identity)
    && isCount(added, MAX_WORKSPACE_FILE_BYTES) && isCount(removed, MAX_WORKSPACE_FILE_BYTES)
    && (approximate === undefined || approximate === true);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentity(value: unknown): value is Identity {
  return isRecord(value) && isDecimal(value.dev) && isDecimal(value.ino);
}

function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH.test(value);
}

function isCaptured(value: unknown): value is CapturedFile {
  return isRecord(value) && isHash(value.hash) && isCount(value.bytes, MAX_WORKSPACE_FILE_BYTES);
}

function isCount(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}
