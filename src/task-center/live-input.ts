/**
 * 运行中输入（PC-07 / #148 第一片）：核心一侧的控制目录写入方，与容器内的 agent-os-relay 配对。
 *
 * 控制目录挂进容器的 /agent-os/control：
 * - 核心把每条输入写成 inbox/<序号>.json（先写临时文件再改名，原子出现），内容 {seq, line, at, actor?}；
 * - 转发进程按序号写进 CLI 的 stdin，写完把已送达的最大序号写进 ack.json；
 * - inbox/close 表示送完已有输入后关闭 stdin（CLI 正常结束）；state.json 记录 CLI 进程与退出码。
 * - takeover.json（PC-07 第二片）表示有人直接接管：每一轮结束时不关闭输入，等人说话，交还时删掉并关闭输入。
 * 状态全在文件里：核心重启后新建实例即可接着写，不重复、不丢。一个控制目录同时只有核心这一个写入方。
 * 原型与核实见 docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 容器内控制目录的挂载点 */
export const CONTROL_MOUNT = '/agent-os/control';

/** Claude Code stream-json 输入的一条用户消息 */
export function claudeUserLine(text: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
}

/** 打断控制请求的 request_id 前缀：CLI 的回应带着它出现在日志里，据此认出被打断的那一轮 */
const INTERRUPT_ID = 'interrupt-';

/**
 * Claude Code 控制协议的「打断当前一轮」：正在跑的工具被拒绝，这一轮以 error_during_execution 结束，进程不退出。
 * 不需要先发 initialize（2026-11-14 在 Worker 镜像里用假模型核实，Claude Code 2.1.314）。
 * @param seq 这条输入的序号，作为 request_id，重启前后不撞号
 */
export function claudeInterruptLine(seq: number): string {
  return JSON.stringify({ type: 'control_request', request_id: `${INTERRUPT_ID}${seq}`, request: { subtype: 'interrupt' } });
}

/** 一行 Claude Code 输出对「轮」的意义：打断请求得到回应、这一轮成功结束、这一轮以错误结束 */
export type TurnSignal = 'interrupt-ack' | 'turn-ok' | 'turn-error';

export function claudeTurnSignal(line: string): TurnSignal | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; is_error?: unknown; response?: { request_id?: unknown } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type === 'control_response' && String(event.response?.request_id ?? '').startsWith(INTERRUPT_ID)) return 'interrupt-ack';
  if (event.type === 'result') return event.is_error ? 'turn-error' : 'turn-ok';
  return undefined;
}

/**
 * 按日志顺序跟踪多轮会话（运行中输入的 Claude Code）：打断请求得到回应后，紧接着以错误结束的那一轮是被人打断的，
 * 不算执行失败；之后成功的一轮清掉之前的错误。只靠日志就能得出，核心重启后重读日志结论相同。
 */
export class TurnTracker {
  private pendingInterrupt = false;
  private lastInterrupted = false;

  /**
   * @returns 这一行结束了一轮时，给出这一轮是否成功、是否被打断；否则 undefined
   */
  line(text: string): { ok: boolean; interrupted: boolean } | undefined {
    const signal = claudeTurnSignal(text);
    if (signal === 'interrupt-ack') { this.pendingInterrupt = true; return undefined; }
    if (!signal) return undefined;
    const interrupted = signal === 'turn-error' && this.pendingInterrupt;
    this.pendingInterrupt = false;
    this.lastInterrupted = interrupted;
    return { ok: signal === 'turn-ok', interrupted };
  }

  /** 最后一轮是否被打断（之后没有再完成一轮） */
  interrupted(): boolean {
    return this.lastInterrupted;
  }
}

export class AttemptInbox {
  private readonly inbox: string;
  /** @param dir 这次尝试的控制目录 */
  constructor(private readonly dir: string) {
    this.inbox = join(dir, 'inbox');
    mkdirSync(this.inbox, { recursive: true, mode: 0o700 });
  }

  /** 已写入的最大序号（含尚未送达的） */
  lastSeq(): number {
    return readdirSync(this.inbox).map(name => /^(\d+)\.json$/.exec(name)?.[1]).filter((n): n is string => Boolean(n)).map(Number).reduce((a, b) => Math.max(a, b), 0);
  }

  /** 转发进程已写进 CLI stdin 的最大序号 */
  acked(): number {
    try { return (JSON.parse(readFileSync(join(this.dir, 'ack.json'), 'utf8')) as { seq: number }).seq; } catch { return 0; }
  }

  /** 是否已请求关闭 stdin（之后的输入 CLI 不会再看到） */
  closed(): boolean {
    return existsSync(join(this.inbox, 'close'));
  }

  /** 转发进程记下的 CLI 是否已退出 */
  exited(): boolean {
    try { return Boolean((JSON.parse(readFileSync(join(this.dir, 'state.json'), 'utf8')) as { exitedAt?: string }).exitedAt); } catch { return false; }
  }

  /**
   * 追加一条输入（一行协议消息）；已关闭时拒绝。
   * @param line 协议消息，或按序号生成协议消息（打断请求要用序号作 request_id）
   * @param meta.kind 控制请求（打断）不算人补充的消息，不出现在 inputs() 里
   * @returns 这条输入的序号
   */
  send(line: string | ((seq: number) => string), meta: { actor?: string; text?: string; kind?: 'interrupt' } = {}): number {
    if (this.closed()) throw new Error('这次执行已经结束输入，不能再补充');
    const seq = this.lastSeq() + 1;
    const file = join(this.inbox, `${seq}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ seq, line: typeof line === 'string' ? line : line(seq), at: new Date().toISOString(), ...meta }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return seq;
  }

  /** 人补充过的消息（第 1 条是任务本身的提示词，打断等控制请求也不算），带送达状态 */
  inputs(): Array<{ seq: number; text: string; at: string; actor?: string; delivered: boolean }> {
    const acked = this.acked();
    return readdirSync(this.inbox).flatMap(name => {
      const seq = Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0);
      if (seq < 2) return [];
      try {
        const entry = JSON.parse(readFileSync(join(this.inbox, name), 'utf8')) as { at: string; actor?: string; text?: string; kind?: string };
        if (entry.kind) return [];
        return [{ seq, text: entry.text ?? '', at: entry.at, ...(entry.actor ? { actor: entry.actor } : {}), delivered: seq <= acked }];
      } catch { return []; }
    }).sort((a, b) => a.seq - b.seq);
  }

  /** 请求关闭 CLI 的 stdin：转发进程送完已有输入后才关闭；重复调用无副作用 */
  close(): void {
    if (!this.closed()) writeFileSync(join(this.inbox, 'close'), '');
  }

  /** 是否有人直接接管（PC-07）：接管期间每一轮结束都不关闭输入 */
  takenOver(): boolean {
    return existsSync(join(this.dir, 'takeover.json'));
  }

  /**
   * 标记有人接管。输入已经关闭（这次执行刚好给出结论）时撤回标记并拒绝：CLI 已在退出，接管没有意义。
   * 先写标记再查是否关闭：与「每一轮结束时没有标记才关闭」配合，两者谁先谁后都不会漏掉。
   */
  markTakenOver(actor: string): void {
    writeFileSync(join(this.dir, 'takeover.json'), JSON.stringify({ actor, at: new Date().toISOString() }), { mode: 0o600 });
    if (this.closed() || this.exited()) {
      this.releaseTakeover();
      throw new Error('这次执行刚好给出结论、已经结束输入，接管没有生效');
    }
  }

  /** 撤掉接管标记；之后由调用方决定是否关闭输入 */
  releaseTakeover(): void {
    rmSync(join(this.dir, 'takeover.json'), { force: true });
  }
}
