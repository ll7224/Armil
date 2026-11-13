/**
 * 运行中输入（PC-07 / #148 第一片）：核心一侧的控制目录写入方，与容器内的 agent-os-relay 配对。
 *
 * 控制目录挂进容器的 /agent-os/control：
 * - 核心把每条输入写成 inbox/<序号>.json（先写临时文件再改名，原子出现），内容 {seq, line, at, actor?}；
 * - 转发进程按序号写进 CLI 的 stdin，写完把已送达的最大序号写进 ack.json；
 * - inbox/close 表示送完已有输入后关闭 stdin（CLI 正常结束）；state.json 记录 CLI 进程与退出码。
 * 状态全在文件里：核心重启后新建实例即可接着写，不重复、不丢。一个控制目录同时只有核心这一个写入方。
 * 原型与核实见 docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 容器内控制目录的挂载点 */
export const CONTROL_MOUNT = '/agent-os/control';

/** Claude Code stream-json 输入的一条用户消息 */
export function claudeUserLine(text: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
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
   * @returns 这条输入的序号
   */
  send(line: string, meta: { actor?: string; text?: string } = {}): number {
    if (this.closed()) throw new Error('这次执行已经结束输入，不能再补充');
    const seq = this.lastSeq() + 1;
    const file = join(this.inbox, `${seq}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ seq, line, at: new Date().toISOString(), ...meta }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return seq;
  }

  /** 人补充过的输入（第 1 条是任务本身的提示词，不算），带送达状态 */
  inputs(): Array<{ seq: number; text: string; at: string; actor?: string; delivered: boolean }> {
    const acked = this.acked();
    return readdirSync(this.inbox).flatMap(name => {
      const seq = Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0);
      if (seq < 2) return [];
      try {
        const entry = JSON.parse(readFileSync(join(this.inbox, name), 'utf8')) as { at: string; actor?: string; text?: string };
        return [{ seq, text: entry.text ?? '', at: entry.at, ...(entry.actor ? { actor: entry.actor } : {}), delivered: seq <= acked }];
      } catch { return []; }
    }).sort((a, b) => a.seq - b.seq);
  }

  /** 请求关闭 CLI 的 stdin：转发进程送完已有输入后才关闭；重复调用无副作用 */
  close(): void {
    if (!this.closed()) writeFileSync(join(this.inbox, 'close'), '');
  }
}
