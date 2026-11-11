#!/usr/bin/env node
// PC-07 原型：Worker 容器内的输入转发进程（agent-os-relay）。
// 用法：agent-os-relay <控制目录> -- <CLI 命令与参数…>
//
// 由它启动 CLI，CLI 的 stdout / stderr 原样透传（docker logs 与现有解析器不变），stdin 由它写：
// - 核心把每条输入写成 <控制目录>/inbox/<序号>.json（先写临时文件再改名，原子出现），内容 {"seq":n,"line":"…"}；
// - 按序号逐条把 line + 换行写进 CLI 的 stdin，写入完成后把已送达的最大序号写进 <控制目录>/ack.json（同样原子改名）；
// - 出现 <控制目录>/inbox/close 时关闭 CLI 的 stdin（正常结束）；
// - <控制目录>/state.json 记录 CLI 进程、开始时间与退出码。
// 核心不持有任何管道：核心重启后读 ack.json 就知道哪些已送达，从下一个序号继续写，不重复、不丢。
// 只用轮询（不用 fs.watch）：Docker Desktop 的挂载目录上文件事件不可靠，远端机器也一样。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const sep = process.argv.indexOf('--');
const dir = process.argv[2];
const command = process.argv.slice(sep + 1);
if (!dir || sep < 0 || command.length === 0) { console.error('用法：agent-os-relay <控制目录> -- <命令…>'); process.exit(64); }
const inbox = path.join(dir, 'inbox');
fs.mkdirSync(inbox, { recursive: true });

/** 原子写：同目录临时文件 + 改名，读的一方永远看不到半个文件 */
const writeAtomic = (file, data) => { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };

// 容器重启（同一控制目录）时从上次送达处继续，不把已送达的再写一遍
let acked = readJson(path.join(dir, 'ack.json'))?.seq ?? 0;
const cli = spawn(command[0], command.slice(1), { stdio: ['pipe', 'inherit', 'inherit'] });
const state = { pid: cli.pid, command: command[0], startedAt: new Date().toISOString(), acked };
writeAtomic(path.join(dir, 'state.json'), JSON.stringify(state));

let writing = false; let closed = false;
cli.stdin.on('error', () => { closed = true; }); // CLI 已退出时写入失败，不让转发进程崩掉

function pump() {
  if (writing || closed) return;
  const next = path.join(inbox, `${acked + 1}.json`);
  const message = fs.existsSync(next) ? readJson(next) : undefined;
  if (message && message.seq === acked + 1 && typeof message.line === 'string') {
    writing = true;
    // 写入回调表示数据已交给 CLI 的 stdin 管道，这时才记回执
    cli.stdin.write(message.line.endsWith('\n') ? message.line : `${message.line}\n`, error => {
      writing = false;
      if (error) { closed = true; return; }
      acked = message.seq;
      writeAtomic(path.join(dir, 'ack.json'), JSON.stringify({ seq: acked, at: new Date().toISOString() }));
      setImmediate(pump);
    });
    return;
  }
  // 所有已有输入都送达之后才处理关闭请求，保证关闭前的输入不被丢弃
  if (fs.existsSync(path.join(inbox, 'close'))) { closed = true; cli.stdin.end(); }
}
const timer = setInterval(pump, Number(process.env.AGENT_OS_RELAY_POLL_MS || 100));
pump();

// 停止容器时把信号转给 CLI，让它按自己的方式收尾
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => cli.kill(signal));
cli.on('exit', (code, signal) => {
  clearInterval(timer);
  writeAtomic(path.join(dir, 'state.json'), JSON.stringify({ ...state, acked, exitedAt: new Date().toISOString(), exitCode: code, signal }));
  process.exit(code ?? 1);
});
