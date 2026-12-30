/** 已封存尝试的派生回放。只存解析结果；活动解析器、原始协议、凭据和执行授权均不落入这个缓存。 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzip, gzipSync, gunzipSync } from 'node:zlib';
import { estimateAttemptReplayCacheBytes } from './session-replay-cache.js';
import type { SessionContextUsage, SessionGoalState, SessionInput, SessionRound } from './session.js';
import type { InboxEntry } from './live-input.js';

const FORMAT = 2; // 引擎回放语义变化时递增；不涉及 SQLite 迁移
const MAX_ENTRY = 8 * 1024 * 1024;
const MAX_RAW = 32 * 1024 * 1024;
const MAX_COUNT = 512;
const compress = promisify(gzip);
const NAME = /^([a-zA-Z0-9_-]+)-a([1-9]\d*)\.replay\.gz$/;

export interface ReplaySegment {
  stableRounds: SessionRound[];
  tailRounds: SessionRound[];
  pendingInputs?: SessionInput[];
  snapshotKeys?: Array<string | undefined>;
  contextUsage?: SessionContextUsage;
  goal?: SessionGoalState;
  goalCleared?: boolean;
  hasOpenWakeup?: boolean;
  /** 本次尝试自己跑过的 Codex 轮次；补读外部轮次时据此去重，缺了会把自己的轮次再显示一遍 */
  codexTurnIds?: string[];
}

export interface SegmentSource {
  stageId: string;
  attempt: number;
  engine: string;
  protocol: string;
  dir: string;
  log: string;
  entries: InboxEntry[];
  acked: number;
  rollout?: string;
}

export interface SegmentKey {
  name: string;
  version: string;
}

function validInput(input: SessionInput): boolean {
  return typeof input.text === 'string' && Number.isInteger(input.seq);
}

function validRound(round: SessionRound): boolean {
  return Number.isInteger(round.number) && Array.isArray(round.inputs) && Array.isArray(round.steps)
    && round.inputs.every(validInput)
    && round.steps.every(step => typeof step.id === 'string' && typeof step.kind === 'string');
}

/** 文件与回执版本是失效条件，不把 inbox 协议行（可能有附件原文）写进键。 */
export function segmentKey(source: SegmentSource, version: (file: string) => string | undefined): SegmentKey | undefined {
  const { stageId, attempt, engine, protocol, dir, log, entries, acked, rollout } = source;
  const name = stageId + '-a' + attempt + '.replay.gz';
  if (!NAME.test(name) || (engine !== 'codex' && engine !== 'agy')) return;
  const archive = version(log + '.gz');
  if (!archive || version(log)) return;
  const inbox = entries.map(e => [e.seq, e.logOffset, version(join(dir, 'inbox', e.seq + '.json'))]);
  if (inbox.some(row => !row[2])) return;
  const stamp = [FORMAT, name, engine, protocol, archive, version(join(dir, 'local.json')),
    version(join(dir, 'inbox')), version(join(dir, 'receipts', 'ack.json')), acked, inbox,
    rollout ? version(rollout) : null];
  return { name, version: JSON.stringify(stamp) };
}

/** 后台线程专用。通过端口只交还压缩字节，不让 worker 写用户目录或复制大对象到主线程。 */
export function packSegment(key: SegmentKey, segment: ReplaySegment): Uint8Array | undefined {
  const json = JSON.stringify({ version: key.version, segment });
  if (Buffer.byteLength(json) > MAX_RAW) return;
  const data = gzipSync(json, { level: 1 });
  return data.length <= MAX_ENTRY ? data : undefined;
}

export class ReplaySegments {
  private index?: Map<string, number>;
  private size = 0;
  private queuedBytes = 0;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly opening = new Map<string, { readers: Set<() => boolean>; wait: Promise<boolean> }>();
  private tail = Promise.resolve();
  private serial = 0;

  constructor(private readonly root: string, private readonly budget = 128 * 1024 * 1024) {}

  /** 详情和流首帧共读同一条历史链。只预填回放缓存，真正出帧仍重新遍历当下的链和源文件。 */
  preload<T>(stageId: string, interested: () => boolean, attempts: T[],
    read: (item: T, live: () => boolean) => Promise<void>): Promise<boolean> | undefined {
    const prior = this.opening.get(stageId);
    if (prior) {
      prior.readers.add(interested);
      return prior.wait;
    }
    if (!attempts.length || this.opening.size >= 4) return;
    const readers = new Set([interested]);
    const live = () => this.opening.get(stageId)?.readers === readers && [...readers].some(reader => reader());
    const wait = (async () => {
      for (const item of attempts) {
        await nextTurn();
        if (!live()) return false;
        await read(item, live);
      }
      return live();
    })().catch(() => false).finally(() => {
      if (this.opening.get(stageId)?.readers === readers) this.opening.delete(stageId);
    });
    this.opening.set(stageId, { readers, wait });
    return wait;
  }

  cancelPreloads(): void { this.opening.clear(); }

  missing(name: string): boolean {
    if (!NAME.test(name) || this.pending.has(name)) return false;
    try {
      if (!this.safeRoot(false)) return false;
      lstatSync(join(this.root, name));
      return false;
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }

  private safeRoot(create: boolean): boolean {
    if (create) mkdirSync(this.root, { mode: 0o700, recursive: true });
    const info = lstatSync(this.root);
    return info.isDirectory() && !(info.mode & 0o077) && (!process.getuid || info.uid === process.getuid());
  }

  read(key: SegmentKey): ReplaySegment | undefined {
    try {
      if (!NAME.test(key.name) || !this.safeRoot(false)) return;
      const path = join(this.root, key.name);
      const info = lstatSync(path);
      if (!info.isFile() || info.size > MAX_ENTRY || info.mode & 0o077 || info.nlink !== 1
        || (process.getuid && info.uid !== process.getuid())) return;
      const raw = gunzipSync(readFileSync(path), { maxOutputLength: MAX_RAW });
      const { version, segment } = JSON.parse(raw.toString('utf8')) as { version: string; segment: ReplaySegment };
      if (version !== key.version || !Array.isArray(segment?.stableRounds) || !Array.isArray(segment?.tailRounds)
        || !segment.stableRounds.every(validRound) || !segment.tailRounds.every(validRound)
        || (segment.pendingInputs !== undefined && (!Array.isArray(segment.pendingInputs) || !segment.pendingInputs.every(validInput)))
        || (segment.snapshotKeys !== undefined && (!Array.isArray(segment.snapshotKeys)
          || !segment.snapshotKeys.every(k => k == null || typeof k === 'string')))
        || (segment.codexTurnIds !== undefined && (!Array.isArray(segment.codexTurnIds)
          || !segment.codexTurnIds.every(id => typeof id === 'string')))) return;
      if (segment.snapshotKeys) segment.snapshotKeys = segment.snapshotKeys.map(k => k ?? undefined);
      return segment;
    } catch { return; } // 缺件、截断、版本不符和不可读一律走原始日志
  }

  private prepareIndex(): Map<string, number> {
    if (this.index) return this.index;
    const available: Array<{ name: string; size: number; at: number }> = [];
    for (const name of readdirSync(this.root)) {
      if (!NAME.test(name)) continue;
      const info = lstatSync(join(this.root, name));
      if (info.isFile()) available.push({ name, size: info.size, at: info.mtimeMs });
    }
    available.sort((a, b) => a.at - b.at);
    this.size = available.reduce((sum, entry) => sum + entry.size, 0);
    return this.index = new Map(available.map(entry => [entry.name, entry.size]));
  }

  private unlink(name: string): void {
    rmSync(join(this.root, name), { force: true });
    this.size -= this.index?.get(name) ?? 0;
    this.index?.delete(name);
  }

  remove(stageId: string, attempt?: number): void {
    this.opening.delete(stageId);
    const match = (name: string) => {
      const parts = NAME.exec(name);
      return parts?.[1] === stageId && (attempt === undefined || Number(parts[2]) === attempt);
    };
    for (const name of this.pending.keys()) if (match(name)) this.pending.delete(name);
    try {
      if (!this.safeRoot(false)) return;
      for (const name of this.prepareIndex().keys()) if (match(name)) this.unlink(name);
    } catch { /* 缓存异常不阻断用户删除 */ }
  }

  install(name: string, data: Uint8Array): void {
    const tmp = join(this.root, name + '.' + process.pid + '.' + (++this.serial) + '.tmp');
    let created = false;
    try {
      if (!NAME.test(name) || data.length > Math.min(MAX_ENTRY, this.budget) || !this.safeRoot(true)) return;
      const index = this.prepareIndex();
      while (index.size && (this.size - (index.get(name) ?? 0) + data.length > this.budget
        || (!index.has(name) && index.size >= MAX_COUNT))) {
        this.unlink(index.keys().next().value!);
      }
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      created = true;
      renameSync(tmp, join(this.root, name));
      created = false;
      this.size += data.length - (index.get(name) ?? 0);
      index.delete(name);
      index.set(name, data.length);
    } catch { /* 只读盘或磁盘满不影响主路径 */ }
    finally { if (created) try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
  }

  save(key: SegmentKey, segment: ReplaySegment): void {
    const { name, version } = key;
    if (!NAME.test(name) || this.pending.has(name) || this.pending.size >= MAX_COUNT) return;
    // 在返回前固定这一代的值。不能把会被调用方继续使用的轮次引用直接交给延迟写入。
    const bytes = estimateAttemptReplayCacheBytes(segment);
    if (this.queuedBytes + bytes > MAX_RAW) return;
    let snapshot: ReplaySegment;
    try { snapshot = structuredClone(segment); } catch { return; }
    this.queuedBytes += bytes;
    // 序列化和压缩一次只做一段，每段之间让出事件循环，避免一次长会话把后续请求堵在写缓存上。
    const job: Promise<void> = this.tail.then(async () => {
      if (this.pending.get(name) !== job) return;
      await nextTurn();
      if (this.pending.get(name) !== job) return;
      const json = JSON.stringify({ version, segment: snapshot });
      if (Buffer.byteLength(json) > MAX_RAW) return;
      const data = await compress(json, { level: 1 });
      if (this.pending.get(name) === job) this.install(name, data);
    }).catch(() => { /* 派生段失败时仍从原文读取 */ }).finally(() => {
      this.queuedBytes -= bytes;
      if (this.pending.get(name) === job) this.pending.delete(name);
    });
    this.pending.set(name, job);
    this.tail = job;
  }

  async drain(): Promise<void> { await this.tail; }
}
