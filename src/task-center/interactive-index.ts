/** 侧栏与历史派生数据共用一个低优先级只读线程。主线程仍是唯一的落盘写者。 */
import { lstatSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { collectAccountUsageSummaries, hasMemoryOnlyUsage, publishUsage, usagePublication, type CockpitAccountUsageSummary, type scanUsage, type UsageQuery } from './account-usage.js';
import type { ReplaySegments } from './session-segments.js';
import { stageLogPath } from './stage-logs.js';
import type { StageTask } from './store.js';

type Stage = Pick<StageTask, 'id' | 'attempts' | 'status'>;
type History = { type: 'replay'; stage: Stage; attempt: number; name: string; mtime: number };
type Usage = { type: 'usage'; query: UsageQuery; key: string; version: string };
export type IndexRequest = History | Usage;
export type IndexResult = { type: 'replay'; bytes?: Uint8Array } | { type: 'usage'; result: ReturnType<typeof scanUsage> } | undefined;

export class InteractiveIndex {
  private worker?: Worker;
  private active?: IndexRequest;
  private readonly history: History[] = [];
  private readonly skipped = new Map<string, number>();
  private pendingUsage?: Usage;
  private cache?: { key: string; version: string; at: number; value: Map<string, CockpitAccountUsageSummary> };
  private timer?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private stopped = false;
  private failed = false;

  constructor(private readonly dataDir: string, private readonly segments?: ReplaySegments) {}

  get available(): boolean { return !this.stopped && !this.failed; }

  /** 同一个 key 合并重复请求。无可信样本时省略可选字段，不用假零或其他账号填充。 */
  usage(key: string, params: UsageQuery): Map<string, CockpitAccountUsageSummary> | undefined {
    const version = usagePublication(this.dataDir);
    const cached = this.cache?.key === key && this.cache.version === version ? this.cache : undefined;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (age < 10_000) return cached?.value;
    if (hasMemoryOnlyUsage(this.dataDir)) {
      const value = collectAccountUsageSummaries(params);
      this.cache = { key, version: usagePublication(this.dataDir), at: Date.now(), value };
      return value;
    }
    if (this.available && !(this.active?.type === 'usage' && this.active.key === key) && this.pendingUsage?.key !== key) {
      const accounts = params.accounts.map(({ id, kind, engine, accountKey }) => ({ id, kind, engine, accountKey }));
      this.pendingUsage = { type: 'usage', key, query: { ...params, accounts }, version };
      this.schedule(100);
    }
    // 15 秒对账的客户端提前一个周期刷新，仍不使用超过原来 20 秒预算的数字。
    return age < 20_000 ? cached?.value : undefined;
  }

  /** 每轮仅预热最近的 32 个未索引文件；有前台命中或过期清理时自动放弃后台结果。 */
  consider(stage: Stage, attempt: number, mtime: number): void {
    if (!this.segments || !this.available || attempt > stage.attempts || attempt < 1
      || (attempt === stage.attempts && !['completed', 'failed', 'needs_attention'].includes(stage.status))) return;
    const name = stage.id + '-a' + attempt + '.replay.gz';
    if (this.skipped.get(name) === mtime || this.active?.type === 'replay' && this.active.name === name
      || !this.segments.missing(name) || this.history.some(h => h.name === name)) return;
    this.history.push({ type: 'replay', stage: { id: stage.id, attempts: stage.attempts, status: stage.status }, attempt, name, mtime });
    this.history.sort((a, b) => b.mtime - a.mtime);
    this.history.length = Math.min(32, this.history.length);
  }

  flush(): void { if (this.history.length) this.schedule(1000); }

  private schedule(after: number): void {
    if (!this.available || this.timer || this.active) return;
    clearTimeout(this.idle);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.next();
    }, after);
    this.timer.unref();
  }

  private next(): void {
    if (!this.available) return;
    let job: IndexRequest | undefined = this.pendingUsage;
    this.pendingUsage = undefined;
    while (!job && this.history.length) {
      const candidate = this.history.shift()!;
      if (this.eligible(candidate)) job = candidate;
    }
    if (!job) {
      this.idle = setTimeout(() => { void this.release(); }, 1500);
      this.idle.unref();
      return;
    }
    try {
      if (!this.worker) {
        const worker = this.worker = new Worker(new URL('./interactive-index-worker.js', import.meta.url), {
          workerData: this.dataDir, env: { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME },
          execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 320 },
        });
        worker.on('message', (value: IndexResult) => {
          if (worker === this.worker) this.complete(value);
        });
        worker.on('error', () => { if (worker === this.worker) this.disable(); });
        worker.on('exit', () => { if (worker === this.worker) this.disable(); });
        worker.unref();
      }
      this.active = job;
      this.worker.postMessage(job);
    } catch { this.disable(); }
  }

  private eligible(job: History): boolean {
    if (!this.segments?.missing(job.name)) return false;
    try {
      const stat = lstatSync(stageLogPath(this.dataDir, job.stage.id, job.attempt) + '.gz');
      return stat.isFile() && stat.mtimeMs === job.mtime && stat.size < 32 * 1024 * 1024;
    } catch { return false; }
  }

  private complete(value: IndexResult): void {
    const job = this.active;
    this.active = undefined;
    try {
      if (job?.type === 'usage' && value?.type === 'usage') {
        if (publishUsage(this.dataDir, job.version, value.result.next)) {
          this.cache = { key: job.key, version: usagePublication(this.dataDir), value: value.result.summaries, at: Date.now() };
        }
      } else if (job?.type === 'replay' && value?.type === 'replay' && this.eligible(job)) {
        if (value.bytes) this.segments!.install(job.name, value.bytes);
        else {
          // 不能封存的最近 32 段不可长期挤占后续批次；前台读取不查此表。
          this.skipped.set(job.name, job.mtime);
          if (this.skipped.size > 512) this.skipped.delete(this.skipped.keys().next().value!);
        }
      }
    } catch { /* 版本失效或缓存不可用，前台仍从原始源读取 */ }
    this.schedule(40);
  }

  private disable(): void {
    this.failed = true;
    console.warn('[performance] 后台索引不可用，回退到原始读取');
    void this.release();
  }

  private async release(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.idle);
    await this.release();
  }
}
