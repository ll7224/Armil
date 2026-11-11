// E6：Claude Code stream-json 控制协议的 interrupt：工具运行中中断当前一轮，进程不退出，再发一条消息继续同一会话。
const { spawn } = require('child_process');
const cli = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test',
  '--permission-mode', 'dontAsk', '--allowedTools', 'Bash'], { cwd: '/work/repo', stdio: ['pipe', 'pipe', 'pipe'] });
const send = o => cli.stdin.write(JSON.stringify(o) + '\n');
const user = t => send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: t }] }, parent_tool_use_id: null, session_id: '' });
const t0 = Date.now(); const at = () => ((Date.now() - t0) / 1000).toFixed(1) + 's'; let results = 0; let buf = '';
cli.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
  let e; try { e = JSON.parse(line); } catch { continue; }
  if (e.type === 'control_response') console.log(at(), 'control_response', JSON.stringify(e.response).slice(0, 120));
  else if (e.type === 'assistant') console.log(at(), 'assistant', JSON.stringify(e.message.content.map(c => c.type === 'text' ? c.text : c.type + ':' + (c.name || ''))));
  else if (e.type === 'user') console.log(at(), 'user', JSON.stringify(e.message.content).slice(0, 140));
  else if (e.type === 'result') { console.log(at(), 'result', e.subtype, JSON.stringify(e.result || '').slice(0, 80)); if (++results === 1) setTimeout(() => { console.log(at(), '>>> 同一进程再发一条'); user('after interrupt: still there?'); }, 500); else cli.stdin.end(); }
} });
cli.stderr.on('data', d => { if (!String(d).includes('unrecognized_model')) process.stderr.write(d); });
send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
user('RUN-TOOL: run the wait command');
setTimeout(() => { console.log(at(), '>>> interrupt'); send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } }); }, 2000);
setTimeout(() => { console.log('超时'); cli.kill(); }, 30000);
cli.on('exit', c => console.log(at(), 'exit', c));
