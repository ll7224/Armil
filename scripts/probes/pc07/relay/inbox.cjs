// PC-07 原型：核心一侧的输入发送端，与容器内的 agent-os-relay 配对。
// 状态全部在控制目录的文件里，不在内存里：核心重启后新建一个实例，从文件恢复序号与送达情况。
const fs = require('fs');
const path = require('path');

class AttemptInbox {
  /** @param {string} dir 这次尝试的控制目录（挂进容器的 /agent-os/control） */
  constructor(dir) {
    this.dir = dir;
    this.inbox = path.join(dir, 'inbox');
    fs.mkdirSync(this.inbox, { recursive: true, mode: 0o700 });
  }
  /** 已写入的最大序号（含尚未送达的） */
  lastSeq() {
    return fs.readdirSync(this.inbox).map(name => /^(\d+)\.json$/.exec(name)?.[1]).filter(Boolean).map(Number).reduce((a, b) => Math.max(a, b), 0);
  }
  /** 转发进程已写进 CLI stdin 的最大序号 */
  acked() {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'ack.json'), 'utf8')).seq; } catch { return 0; }
  }
  /** 转发进程记下的 CLI 状态（是否已退出、退出码） */
  state() {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'state.json'), 'utf8')); } catch { return undefined; }
  }
  /**
   * 追加一条输入（一行协议消息）。序号取文件里的最大值 + 1，原子改名出现；
   * 同一序号已存在时改名会覆盖，所以一个控制目录同时只能有一个写入方（PC-07 的「唯一控制权」由核心保证）。
   * @returns 这条输入的序号
   */
  send(line) {
    const seq = this.lastSeq() + 1;
    const file = path.join(this.inbox, `${seq}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ seq, line, at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return seq;
  }
  /** 请求关闭 CLI 的 stdin：转发进程送完已有输入后才关闭 */
  close() { fs.writeFileSync(path.join(this.inbox, 'close'), ''); }
  /** 等到某个序号送达；超时抛错 */
  async waitAcked(seq, timeoutMs = 10000) {
    const until = Date.now() + timeoutMs;
    while (this.acked() < seq) {
      if (Date.now() > until) throw new Error(`输入 ${seq} 在 ${timeoutMs}ms 内没有送达（已送达 ${this.acked()}）`);
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

module.exports = { AttemptInbox };
