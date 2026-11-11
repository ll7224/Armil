// E3：Claude Code 把工具权限交给宿主（--permission-prompts host），看是否在 stdout 发 control_request 并等待回答。
// 第一次请求按 DECISION（deny / allow）回答，记录之后的事件。
const { spawn } = require('child_process');
const cli = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test',
  '--permission-mode', 'default', ...(process.env.PROMPT_ARGS || '--permission-prompts host').split(' ')], { cwd: '/work/repo', stdio: ['pipe', 'pipe', 'pipe'] });
const send = o => cli.stdin.write(JSON.stringify(o) + '\n');
const t0 = Date.now(); const at = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
let buf = '';
cli.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
  let e; try { e = JSON.parse(line); } catch { continue; }
  if (e.type === 'control_request') {
    console.log(at(), 'control_request', JSON.stringify(e.request).slice(0, 300));
    const allow = process.env.DECISION === 'allow';
    setTimeout(() => send({ type: 'control_response', response: { subtype: 'success', request_id: e.request_id,
      response: allow ? { behavior: 'allow', updatedInput: e.request.input } : { behavior: 'deny', message: '人工拒绝：先别跑这个命令' } } }), 1500);
    continue;
  }
  if (e.type === 'user') console.log(at(), 'user', JSON.stringify(e.message.content).slice(0, Number(process.env.WIDTH || 200)));
  else if (e.type === 'control_response') console.log(at(), 'control_response', JSON.stringify(e.response).slice(0, 200));
  else if (e.type === 'assistant') console.log(at(), 'assistant', JSON.stringify(e.message.content.map(c => c.type === 'text' ? c.text : c.type + ':' + (c.name || ''))));
  else if (e.type === 'result') { console.log(at(), 'result', JSON.stringify(e.result)); cli.stdin.end(); }
} });
cli.stderr.on('data', d => { if (!String(d).includes('unrecognized_model')) process.stderr.write(d); });
if (process.env.INIT) send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'RUN-TOOL: run the wait command' }] }, parent_tool_use_id: null, session_id: '' });
setTimeout(() => { console.log('超时'); cli.kill(); }, 40000);
cli.on('exit', c => console.log('exit', c));
