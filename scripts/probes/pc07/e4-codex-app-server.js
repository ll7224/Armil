// E4：Codex app-server（JSON-RPC over stdio）。
// MODE=steer：approvalPolicy never，模型执行 sleep 时用 turn/steer 追加输入，看是否并入同一轮。
// MODE=approve：approvalPolicy untrusted，命令审批以服务端请求发给客户端，按 DECISION 回答。
// MODE=resume：在新进程里 thread/resume 上一个线程（THREAD），再开一轮，看请求里是否带上一轮内容。
const { spawn } = require('child_process'); const fs = require('fs');
const MODE = process.env.MODE || 'steer';
const provider = ['-c', 'model_provider="agent_os"', '-c', 'model_providers.agent_os.name="fake"', '-c', 'model_providers.agent_os.base_url="http://127.0.0.1:9001/v1"',
  '-c', 'model_providers.agent_os.env_key="OPENAI_API_KEY"', '-c', 'model_providers.agent_os.wire_api="responses"', '-c', 'otel.metrics_exporter="none"', '-c', 'model="gpt-test"'];
const cli = spawn('codex', ['app-server', '--disable', 'plugins', ...provider], { cwd: '/work/repo', stdio: ['pipe', 'pipe', 'pipe'] });
const t0 = Date.now(); const at = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
let next = 10; const pending = new Map();
const call = (method, params) => new Promise((resolve, reject) => { const id = next++; pending.set(id, { resolve, reject, method }); cli.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
const notify = (method, params) => cli.stdin.write(JSON.stringify({ method, ...(params ? { params } : {}) }) + '\n');
let turnDone; const turnCompleted = new Promise(r => { turnDone = r; });
let buf = '';
cli.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
  let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id !== undefined && pending.has(m.id) && !m.method) { const p = pending.get(m.id); pending.delete(m.id);
    if (m.error) { console.log(at(), `← ${p.method} 错误`, JSON.stringify(m.error).slice(0, 300)); p.reject(m.error); } else p.resolve(m.result); continue; }
  if (m.id !== undefined && m.method) { // 服务端请求：审批
    console.log(at(), '服务端请求', m.method, JSON.stringify({ command: m.params.command, reason: m.params.reason }).slice(0, 200));
    const decision = process.env.DECISION || 'decline';
    setTimeout(() => { console.log(at(), '→ 回答', decision); cli.stdin.write(JSON.stringify({ id: m.id, result: { decision } }) + '\n'); }, 1500);
    continue; }
  const quiet = ['item/agentMessage/delta', 'thread/tokenUsage/updated', 'account/rateLimits/updated', 'item/reasoning/summaryTextDelta', 'item/commandExecution/outputDelta', 'configWarning', 'remoteControl/status/changed', 'thread/status/changed', 'mcpServer/startupStatus/updated'];
  if (m.method === 'item/completed' || m.method === 'item/started') { const it = m.params.item; console.log(at(), m.method, it.type, (it.text || it.command || (it.content ? JSON.stringify(it.content) : '')).toString().slice(0, 120), it.status || ''); }
  else if (m.method === 'turn/completed') { console.log(at(), 'turn/completed', m.params.turn.status, m.params.turn.id); turnDone(m.params.turn); }
  else if (m.method && !quiet.includes(m.method)) console.log(at(), m.method);
} });
cli.stderr.on('data', d => { const s = String(d); if (/ERROR|error:/.test(s) && !s.includes('bubblewrap')) process.stderr.write(s.slice(0, 300)); });
(async () => {
  await call('initialize', { clientInfo: { name: 'pc07-probe', title: 'probe', version: '0' } }); notify('initialized');
  let threadId;
  if (MODE === 'resume') {
    const r = await call('thread/resume', { threadId: process.env.THREAD, cwd: '/work/repo', approvalPolicy: 'never', sandbox: 'workspace-write' });
    threadId = r.thread.id; console.log(at(), 'resumed', threadId, '历史轮数', r.thread.turns?.length);
  } else {
    const r = await call('thread/start', { cwd: '/work/repo', approvalPolicy: MODE === 'approve' ? 'untrusted' : 'never', sandbox: 'workspace-write' });
    threadId = r.thread.id; console.log(at(), 'thread', threadId); fs.writeFileSync(`/work/thread-${MODE}`, threadId);
  }
  const first = MODE === 'resume' ? 'what was the codeword?' : MODE === 'approve' ? 'RUN-TOOL: write the file' : 'CODEWORD-ALPHA. RUN-TOOL: run the wait command';
  const turn = await call('turn/start', { threadId, input: [{ type: 'text', text: first }] });
  const turnId = turn.turn.id; console.log(at(), 'turn', turnId);
  if (MODE === 'steer') setTimeout(async () => {
    console.log(at(), '>>> turn/steer');
    try { const r = await call('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'STEER-2: also say banana' }] }); console.log(at(), '← turn/steer', JSON.stringify(r).slice(0, 200)); } catch {}
  }, 2500);
  const done = await Promise.race([turnCompleted, new Promise(r => setTimeout(() => r('超时'), 40000))]);
  if (done === '超时') console.log('超时');
  cli.kill();
})().catch(e => { console.log('失败', JSON.stringify(e).slice(0, 300)); cli.kill(); });
