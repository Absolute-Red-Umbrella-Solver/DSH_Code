import { createHash } from 'node:crypto';
import { WorkspaceToolError, type WorkspaceText } from './workspaceFiles.ts';

const MAX_OBSERVED_FILES = 1024;
export const MAX_WORKSPACE_VERSION_BYTES = 160 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
type VersionEntry = readonly [pathKey: string, fingerprint: string];
export type WorkspaceVersionEntries = readonly VersionEntry[];
export type WorkspaceVersionCache = {
  readonly workspaceKey: string;
  readonly entries: WorkspaceVersionEntries;
};
type Observation = { readonly kind: 'read' | 'write'; readonly fingerprint: string };
type VersionOptions = {
  readonly previous?: WorkspaceVersionEntries;
  readonly persist?: (entries: WorkspaceVersionEntries) => Promise<void>;
  readonly resumed?: boolean;
};

/** 本轮写入版本不能被重读覆盖，旧轮版本允许通过重新读取刷新。 */
export class WorkspaceReadVersions {
  private readonly previous: Map<string, string>;
  private readonly current = new Map<string, Observation>();
  private readonly persist?: (entries: WorkspaceVersionEntries) => Promise<void>;
  private readonly resumed: boolean;
  private pending = Promise.resolve();
  private dirty = false;
  private unavailable = false;

  constructor({ previous, persist, resumed = false }: VersionOptions = {}) {
    this.previous = new Map(previous);
    this.persist = persist;
    this.resumed = resumed;
  }

  remember(path: string, file: WorkspaceText): void {
    this.rememberAll(new Map([[path, file]]));
  }

  /** 只有整批结果可返回时才更新基线；超限的搜索不能留下部分观察。 */
  rememberAll(files: ReadonlyMap<string, WorkspaceText>): void {
    if (this.unavailable) throw versionUnavailable();
    const observations = new Map<string, string>();
    let size = this.current.size;
    for (const [path, file] of files) {
      const key = workspaceVersionKey(path);
      if (this.current.get(key)?.kind === 'write') continue;
      if (!this.current.has(key) && ++size > MAX_OBSERVED_FILES) throw observationLimit();
      observations.set(key, fingerprint(file));
    }
    for (const [key, value] of observations) this.store(key, value, 'read');
  }

  recordWrite(path: string, file: WorkspaceText): void {
    const key = workspaceVersionKey(path);
    this.requireCapacity(key);
    this.store(key, fingerprint(file), 'write');
  }

  assertFresh(path: string, current: WorkspaceText | undefined): void {
    if (this.unavailable) throw versionUnavailable();
    const key = workspaceVersionKey(path);
    this.requireCapacity(key);
    const observed = this.current.get(key);
    const previous = observed?.fingerprint ?? this.previous.get(key);
    if (this.resumed && current && !previous) {
      throw new WorkspaceToolError('Read the existing workspace file before editing it in this resumed session.');
    }
    if (previous && (!current || previous !== fingerprint(current))) {
      throw new WorkspaceToolError(observed?.kind === 'write'
        ? 'The workspace file changed after the model wrote it in this turn. Start another turn to edit this file.'
        : 'The workspace file changed since the model last read it. Read it again before editing.');
    }
  }

  /** 串行发布整个有界摘要，避免并发工具把较新的观察结果覆盖。 */
  flush(): Promise<void> {
    if (this.unavailable) return Promise.reject(versionUnavailable());
    if (!this.persist || !this.dirty) return this.pending;
    const persist = this.persist;
    this.pending = this.pending.then(async () => {
      if (!this.dirty) return;
      const versions = new Map(this.previous);
      for (const [key, { fingerprint }] of this.current) {
        versions.delete(key);
        versions.set(key, fingerprint);
      }
      this.dirty = false;
      try {
        await persist([...versions].slice(-MAX_OBSERVED_FILES));
      } catch {
        this.unavailable = true;
        throw versionUnavailable();
      }
    });
    return this.pending;
  }

  private store(key: string, fingerprint: string, kind: Observation['kind']): void {
    this.current.delete(key);
    this.current.set(key, { kind, fingerprint });
    this.dirty = true;
  }

  private requireCapacity(key: string): void {
    if (this.current.size >= MAX_OBSERVED_FILES && !this.current.has(key)) throw observationLimit();
  }
}

/** 私有会话和进程只交换固定长度的路径摘要和版本摘要。 */
export function readWorkspaceVersionEntries(value: unknown): WorkspaceVersionEntries | undefined {
  if (!Array.isArray(value) || value.length > MAX_OBSERVED_FILES) return;
  const entries: VersionEntry[] = [];
  const keys = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2
      || !isDigest(entry[0]) || !isDigest(entry[1]) || keys.has(entry[0])) return;
    keys.add(entry[0]);
    entries.push([entry[0], entry[1]]);
  }
  return entries;
}

export function readWorkspaceVersionCache(value: unknown): WorkspaceVersionCache | undefined {
  if (!value || typeof value !== 'object' || !('workspaceKey' in value) || !isDigest(value.workspaceKey)
    || !('entries' in value)) return;
  const entries = readWorkspaceVersionEntries(value.entries);
  if (entries?.length) return { workspaceKey: value.workspaceKey, entries };
}

export function workspaceVersionKey(path: string): string {
  return createHash('sha256').update(path, 'utf8').digest('hex');
}

function fingerprint({ text, stats }: WorkspaceText): string {
  const version = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
  return createHash('sha256').update(version).update('\0').update(text, 'utf8').digest('hex');
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function versionUnavailable(): WorkspaceToolError {
  return new WorkspaceToolError('Cannot record the workspace file version. Start another turn before editing.');
}

function observationLimit(): WorkspaceToolError {
  return new WorkspaceToolError('This turn reached its file observation limit. Start another turn.');
}
