// E1：Claude Code 的 stream-json 输入在运行中追加消息。
// 第 1 条消息让模型执行 `sleep 6`；2.5 秒后（工具还在跑）追加第 2 条；看第 2 条在哪个请求里出现、出现几次 result。
const { spawn } = require('child_process'); const fs = require('fs');
const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test',
  '--permission-mode', 'dontAsk', '--allowedTools', 'Bash', ...(process.env.EXTRA ? process.env.EXTRA.split(' ') : [])];
const cli = spawn('claude', args, { cwd: '/work/repo', stdio: ['pipe', 'pipe', 'pipe'] });
const user = t => cli.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: t }] }, parent_tool_use_id: null, session_id: '' }) + '\n');
const out = fs.createWriteStream('/work/out.jsonl'); let results = 0; const t0 = Date.now();
let buf = '';
cli.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
  out.write(line + '\n'); try { const e = JSON.parse(line);
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${e.type}${e.subtype ? '/' + e.subtype : ''}${e.type === 'assistant' ? ' ' + JSON.stringify(e.message.content.map(c => c.type === 'text' ? c.text : c.type + ':' + (c.name || ''))) : ''}${e.type === 'result' ? ' ' + JSON.stringify(e.result) + ' session=' + e.session_id : ''}${e.type === 'system' && e.subtype === 'init' ? ' session=' + e.session_id : ''}`);
    if (e.type === 'result' && ++results >= Number(process.env.RESULTS || 2)) cli.stdin.end();
  } catch {} } });
cli.stderr.on('data', d => process.stderr.write(d));
user(process.env.FIRST || 'RUN-TOOL: run the wait command');
if (process.env.SECOND !== '') setTimeout(() => { console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s >>> 追加第 2 条`); user(process.env.SECOND || 'STEER-2: also say banana'); }, Number(process.env.SECOND_AT || 2500));
setTimeout(() => { console.log('超时，关闭输入'); cli.stdin.end(); }, 45000);
cli.on('exit', code => { console.log(`exit=${code} results=${results}`); });
