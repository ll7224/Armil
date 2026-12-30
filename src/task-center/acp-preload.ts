/** 大日志的首次交互读取。只在同一事件循环保留一次性结果，不跨请求保存原始日志。 */
import { createReadStream, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { createGunzip } from 'node:zlib';
import { preloadAcpBytes, type replayAcpBytes } from './agy-live.js';
import { AttemptInbox, type InboxEntry } from './live-input.js';

export function replayInputs(dir: string) {
  const inbox = new AttemptInbox(dir, { readOnly: true });
  const { seq, offsets } = inbox.ackInfo();
  const entries = inbox.entries().map(entry => ({
    ...entry, delivered: entry.seq <= seq,
    ...(offsets[entry.seq] === undefined ? {} : { logOffset: offsets[entry.seq] }),
  }));
  return { entries, acked: seq };
}

interface Pending {
  engine: string;
  version: string;
  size: number;
  inputs: ReturnType<typeof replayInputs>;
  readers: Set<() => boolean>;
  wait?: Promise<void>;
  decoded?: ReturnType<typeof replayAcpBytes>;
}

const MiB = 1024 * 1024;

export class AcpPreloads {
  private readonly jobs = new Map<string, Pending>();
  private bytes = 0;

  constructor(private readonly versionOf: (path: string) => string | undefined) {}

  prepare(file: string, engine: string, dir: string, interested: () => boolean): Promise<void> | undefined {
    const pending = this.jobs.get(file);
    if (pending) {
      pending.readers.add(interested);
      return pending.wait;
    }
    if (this.jobs.size >= 4) return;
    try {
      const info = lstatSync(file, { throwIfNoEntry: false });
      const archive = file.endsWith('.gz');
      if (!info?.isFile() || info.size < (archive ? 16 * 1024 : 8 * MiB)
        || info.size > (archive ? 32 : 96) * MiB || this.bytes + info.size > 256 * MiB) return;
      const version = this.versionOf(file);
      if (!version) return;
      const job: Pending = { engine, version, size: info.size, inputs: replayInputs(dir), readers: new Set([interested]) };
      this.jobs.set(file, job);
      this.bytes += info.size;
      job.wait = this.decode(file, job).catch(() => { /* 改写、轮转、读取失败：交回原有同步读取 */ }).finally(() => {
        // 等待者在本轮微任务内取走结果；已离开的会话不会使解析器常驻。
        setImmediate(() => this.release(file, job));
      });
      return job.wait;
    } catch { return; }
  }

  private async decode(file: string, job: Pending): Promise<void> {
    const live = () => this.jobs.get(file) === job && [...job.readers].some(interested => interested());
    if (file.endsWith('.gz')) {
      const input = createReadStream(file, { highWaterMark: 256 * 1024, end: job.size - 1 });
      // 只用实际解压流量做上限；gzip 末尾的长度不能代表全部成员。
      async function* bounded(source: AsyncIterable<Buffer>) {
        let size = 0;
        for await (const chunk of source) {
          size += chunk.length;
          if (size > 96 * MiB || !live()) throw new Error('停止预读封存日志');
          yield chunk;
        }
      }
      const parsed = await pipeline(input, createGunzip({ chunkSize: MiB }), (source: AsyncIterable<Buffer>) =>
        preloadAcpBytes(job.engine, bounded(source), job.inputs.entries, job.inputs.acked, true));
      if (live() && input.bytesRead === job.size) job.decoded = parsed;
      return;
    }
    const handle = await open(file, 'r');
    let offset = 0;
    async function* chunks() {
      const buffer = Buffer.allocUnsafe(2 * MiB);
      while (offset < job.size && live()) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, job.size - offset), offset);
        if (!bytesRead) return;
        offset += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    }
    try {
      if (!live() || this.versionOf(file) !== job.version) return;
      const parsed = await preloadAcpBytes(job.engine, chunks(), job.inputs.entries, job.inputs.acked);
      if (offset === job.size && live()) job.decoded = parsed;
    } finally { await handle.close(); }
  }

  /** 只消费这次读取的完全相同输入。包括回执补写、附件和行偏移在内，任何变化都用原始实现重算。 */
  take(file: string, engine: string, entries: InboxEntry[], acked: number) {
    const job = this.jobs.get(file);
    if (!job?.decoded) return;
    this.release(file, job);
    if (engine !== job.engine || job.inputs.acked !== acked || this.versionOf(file) !== job.version
      || !isDeepStrictEqual(entries, job.inputs.entries)) return;
    return job.decoded;
  }

  private release(file: string, job: Pending): void {
    if (this.jobs.get(file) !== job) return;
    this.jobs.delete(file);
    this.bytes -= job.size;
  }

  clear(): void {
    this.jobs.clear();
    this.bytes = 0;
  }
}
