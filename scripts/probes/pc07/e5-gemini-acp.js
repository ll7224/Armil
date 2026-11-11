// E5：Gemini CLI 的 ACP（JSON-RPC over stdio）。
// MODE=steer：模型执行 sleep 时再发一次 session/prompt，看是并入、排队还是报错；之后试 session/cancel。
// MODE=permission：模型调用策略没有放行的工具，看是否以 session/request_permission 问客户端，按 DECISION 回答。
// MODE=load：新进程 session/load 上一个会话（SESSION），再问一轮，看请求里是否带上一轮内容。
const { spawn } = require('child_process'); const fs = require('fs');
const MODE = process.env.MODE || 'steer';
const cli = spawn('gemini', ['--acp', '--model', 'gemini-test'], { cwd: '/work/repo', stdio: ['pipe', 'pipe', 'pipe'] });
const t0 = Date.now(); const at = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
let next = 1; const pending = new Map();
const call = (method, params) => new Promise((resolve, reject) => { const id = next++; pending.set(id, { resolve, reject, method }); cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
let buf = '';
cli.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
  let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id !== undefined && !m.method && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id);
    if (m.error) { console.log(at(), `← ${p.method} 错误`, JSON.stringify(m.error).slice(0, 300)); p.reject(m.error); } else { console.log(at(), `← ${p.method}`, JSON.stringify(m.result).slice(0, 160)); p.resolve(m.result); } continue; }
  if (m.id !== undefined && m.method) {
    console.log(at(), '客户端被请求', m.method, JSON.stringify(m.params.toolCall || m.params).slice(0, 220));
    if (m.method === 'session/request_permission') {
      const want = process.env.DECISION === 'allow' ? 'allow_once' : 'reject_once';
      const option = m.params.options.find(o => o.kind === want) || m.params.options[0];
      console.log(at(), '可选', JSON.stringify(m.params.options.map(o => o.kind)));
      setTimeout(() => { console.log(at(), '→ 回答', option.kind); cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: option.optionId } } }) + '\n'); }, 1500);
    } else cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported' } }) + '\n');
    continue; }
  if (m.method === 'session/update') { const u = m.params.update; const k = u.sessionUpdate;
    if (k === 'agent_message_chunk' || k === 'user_message_chunk') console.log(at(), k, JSON.stringify(u.content?.text ?? u.content).slice(0, 100));
    else if (k === 'tool_call' || k === 'tool_call_update') console.log(at(), k, u.title || '', u.status || '');
    else console.log(at(), k); }
} });
cli.stderr.on('data', d => { const s = String(d); if (/rror/.test(s) && !/untrusted|Ripgrep|hooks disabled/.test(s)) process.stderr.write(s.slice(0, 300)); });
(async () => {
  await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  await call('authenticate', { methodId: 'gemini-api-key' }).catch(() => {});
  let sessionId;
  if (MODE === 'load') { await call('session/load', { sessionId: process.env.SESSION, cwd: '/work/repo', mcpServers: [] }); sessionId = process.env.SESSION; }
  else { sessionId = (await call('session/new', { cwd: '/work/repo', mcpServers: [] })).sessionId; fs.writeFileSync(`/work/session-${MODE}`, sessionId); }
  const text = MODE === 'load' ? 'what was the codeword?' : 'CODEWORD-ALPHA. RUN-TOOL: do it';
  const first = call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }).catch(() => {});
  if (MODE === 'steer') {
    setTimeout(() => { console.log(at(), '>>> 运行中再发 session/prompt'); call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'STEER-2: also say banana' }] }).catch(() => {}); }, 2500);
  }
  await Promise.race([first, new Promise(r => setTimeout(r, 40000))]);
  await new Promise(r => setTimeout(r, 3000));
  cli.kill();
})().catch(e => { console.log('失败', JSON.stringify(e).slice(0, 300)); cli.kill(); });
