import type { CoreClient } from './api.js';
import type { ComposerAttachment } from './attachments.js';
import type { CockpitItem, SessionAsOf, SessionAttachment, SessionInput } from './cockpit.js';
import { AuthError } from './sse.js';

export interface OptimisticInput {
  localId: string;
  seq?: number;
  minServerSeq: number;
  text: string;
  at: string;
  attachments?: SessionAttachment[];
  rawAttachments?: ComposerAttachment[];
  attempt: number;
  failedError?: string;
  unconfirmedTimeout?: boolean;
  resolving?: boolean;
  submittedAt?: number;
  checking?: boolean;
  checked?: boolean;
}

export type PendingBubble = SessionInput & {
  localId?: string;
  failedError?: string;
  deliveryLabel?: string;
  recheck?: boolean;
};

export function pendingLabel(input: OptimisticInput): string | undefined {
  if (input.resolving) return '正在解析技能';
  if (input.checking) return input.seq === undefined ? '正在确认是否送达' : '正在同步进度';
  if (input.seq !== undefined) return input.seq === 0 ? '正在唤醒会话' : '核心已受理，等待送达';
  if (input.checked) return '尚未确认送达';
  return undefined;
}

/** 仅已显示完整正文、处于待验收态的首条纯文本追问可以原位加气泡。 */
export function canAppendLocalEcho(item: CockpitItem, queue: readonly OptimisticInput[]): boolean {
  const { session } = item;
  return queue.length === 1 && !queue[0].resolving && !queue[0].attachments?.length
    && item.stage.status === 'claimed' && !item.workItem.archivedAt && session.state === 'review'
    && !session.summaryOnly && session.rounds.length > 0 && !session.pendingInputs.length && !session.queuedInputs?.length;
}

export class DetailTimeout extends Error {
  constructor() { super('对话加载较慢，请重试'); }
}

interface Flight {
  controller: AbortController;
  request: Promise<CockpitItem>;
  readers: number;
}

/** 仅合并同一核心、同一阶段与尝试的在途摘要正文。每个读者有自己的预算，最后的读者走了才取消底层读取。 */
export class SessionReads {
  private readonly flights = new Map<string, Flight>();
  constructor(private readonly load: (stageId: string, signal: AbortSignal) => Promise<CockpitItem>) {}

  async read(item: CockpitItem, signal: AbortSignal, budgetMs: number, options?: { fresh?: boolean }): Promise<CockpitItem> {
    if (signal.aborted) throw signal.reason;
    const key = JSON.stringify([item.workItem.id, item.stage.id, item.stage.attempts, item.asOf?.epoch]);
    // 手动重试可能与上一次 abort 的 finally 在同一个任务里，不能重新加入用户刚放弃的读取。
    let flight = options?.fresh ? undefined : this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, request: this.load(item.stage.id, controller.signal), readers: 0 };
      this.flights.set(key, flight);
    }
    flight.readers++;
    let abort!: () => void;
    let timer!: ReturnType<typeof setTimeout>;
    try {
      const timeout = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        timer = setTimeout(() => reject(new DetailTimeout()), budgetMs);
        signal.addEventListener('abort', abort, { once: true });
      });
      const detail = await Promise.race([flight.request, timeout]);
      if (detail.stage.id !== item.stage.id || detail.workItem.id !== item.workItem.id || detail.session.summaryOnly) {
        throw new Error('未获取到当前会话的完整记录');
      }
      return detail;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (--flight.readers === 0) {
        if (this.flights.get(key) === flight) this.flights.delete(key);
        flight.controller.abort();
      }
    }
  }
}

export interface WatchTarget {
  item: CockpitItem;
  inputs: OptimisticInput[];
  stream?: AbortSignal;
  supportsProgress: boolean;
  generation: number;
  epochGen: number;
}

interface WatchHost {
  current(): WatchTarget | undefined;
  render(): void;
  apply(target: WatchTarget, incoming: CockpitItem): void;
  auth(error: AuthError): void;
}

/** 只读核对：不持有任何发送/中断能力，也不将心跳或查询序号当作正文。 */
export class SessionProgressWatch {
  private timer?: ReturnType<typeof setTimeout>;
  private check?: AbortController;
  private lastFrameAt = 0;
  private lastChecked?: SessionAsOf;
  private lastRevision?: number;
  private noMarker = false;
  private backoff = 1;
  private readonly interval: number;

  constructor(
    private readonly client: Pick<CoreClient, 'cockpitSessionProgress'>,
    private readonly reads: SessionReads,
    private readonly host: WatchHost,
    intervalMs = 1000,
  ) {
    this.interval = intervalMs;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.check?.abort();
    this.check = undefined;
    this.lastChecked = undefined;
    this.lastRevision = undefined;
    this.noMarker = false;
    this.backoff = 1;
    this.lastFrameAt = 0;
  }

  frame(): void {
    this.lastFrameAt = Date.now();
    this.lastRevision = undefined;
    this.backoff = 1;
    this.arm();
  }

  quiet(): boolean {
    return Date.now() - this.lastFrameAt >= this.interval;
  }

  arm(urgent = false): void {
    if (urgent) {
      this.check?.abort();
      this.check = undefined;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.backoff = 1;
    }
    if (this.timer !== undefined || this.check) return;
    const target = this.host.current();
    if (!target || !this.needsCheck(target)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.interval * this.backoff);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private needsCheck({ item, inputs, stream }: WatchTarget): boolean {
    return inputs.some(entry => entry.submittedAt !== undefined && !entry.resolving && entry.seq !== 0 && !entry.failedError)
      || Boolean(stream && (item.session.state === 'running' || item.session.pendingInputs.length || item.session.queuedInputs?.length));
  }

  async run(manual = false): Promise<void> {
    const target = this.host.current();
    if (!target || this.check || (!manual && !this.needsCheck(target))) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const { item, inputs, stream } = target;
    const late = inputs.filter(entry => !entry.resolving && entry.seq !== 0 && (!entry.failedError || manual) && entry.submittedAt !== undefined
      && (manual || Date.now() - entry.submittedAt >= this.interval));
    if (!manual && !late.length && !this.quiet()) { this.arm(); return; }
    const first = late.some(entry => !entry.checked);
    const controller = new AbortController();
    this.check = controller;
    const timer = setTimeout(() => controller.abort(new DetailTimeout()), 1800);
    let revision: number | undefined;
    try {
      if (!manual && !first && stream && target.supportsProgress && item.asOf && !this.noMarker) {
        const marker = await Promise.race([
          this.client.cockpitSessionProgress(item.stage.id, controller.signal),
          new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
        ]);
        if (controller.signal.aborted || marker.stageId !== item.stage.id) return;
        revision = marker.unseenRevision;
        const checked = this.lastChecked?.epoch === item.asOf.epoch ? this.lastChecked.seq : 0;
        if (marker.attempt === item.stage.attempts && marker.status === item.stage.status
          && (revision === undefined || revision === this.lastRevision)
          && marker.frameAsOf?.epoch === item.asOf.epoch && marker.frameAsOf.seq <= Math.max(checked, item.asOf.seq)) {
          this.backoff = 1;
          return;
        }
      }
      if (late.length) {
        for (const entry of late) entry.checking = true;
        this.host.render();
      }
      const incoming = await this.reads.read(item, controller.signal, 1500);
      if (controller.signal.aborted) return;
      const current = this.host.current();
      if (!current || current.stream !== stream || current.item.workItem.id !== item.workItem.id
        || current.item.stage.id !== item.stage.id || current.item.stage.attempts !== item.stage.attempts
        || current.generation !== target.generation || current.epochGen !== target.epochGen) return;
      this.lastChecked = incoming.asOf;
      this.lastRevision = revision;
      for (const entry of late) entry.checked = true;
      this.backoff = target.supportsProgress && stream && !this.noMarker ? 1 : Math.min(8, this.backoff * 2);
      this.host.apply(target, incoming);
    } catch (error) {
      if (controller !== this.check) return;
      for (const entry of late) entry.checked = true;
      if (error instanceof AuthError) this.host.auth(error);
      if ([404, 405, 501].includes((error as { status?: number })?.status ?? 0)) this.noMarker = true;
      this.backoff = Math.min(8, this.backoff * 2);
    } finally {
      clearTimeout(timer);
      const checking = late.some(entry => entry.checking);
      for (const entry of late) entry.checking = false;
      if (controller === this.check) {
        if (checking && this.host.current()?.item.workItem.id === item.workItem.id) this.host.render();
        this.check = undefined;
        this.arm();
      }
    }
  }
}
