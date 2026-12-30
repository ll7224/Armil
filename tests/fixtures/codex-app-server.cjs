// Isolated Codex app-server fixture. It never starts a model or a real command.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.CODEX_HOME;
if (!home) throw new Error('The fixture requires an isolated CODEX_HOME');
if (process.env.CODEX_FIXTURE_CODE_MODE_PID_FILE) {
  const host = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  host.unref();
  fs.writeFileSync(process.env.CODEX_FIXTURE_CODE_MODE_PID_FILE, String(host.pid));
}
let threadId = 'codex-fixture-thread';
let active;
let pendingApproval;
let lock;
let rollout;
let number = 0;
let policy = 'on-request';
let sandboxMode = 'workspace-write';
let sandboxPolicy;
let model = 'gpt-fixture-default';
const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => write({ method, params: { threadId, ...params } });
const record = (type, payload) => fs.appendFileSync(rollout, `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);
const itemEvent = (method, turnId, item) => notify(method, { turnId, item });
const rpcError = (id, message) => write({ id, error: { code: -32600, message } });
function release() {
  if (active?.timer) clearTimeout(active.timer);
  if (lock && fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock);
}
function open(id, params, resume) {
  threadId = resume
    ? params.threadId
    : process.env.CODEX_FIXTURE_UNIQUE_THREAD === '1'
      ? `codex-fixture-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      : threadId;
  fs.mkdirSync(path.join(home, 'thread-writer-locks'), { recursive: true });
  lock = path.join(home, 'thread-writer-locks', `${threadId}.lock`);
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return rpcError(id, `thread ${threadId} already has an active writer`); }
      catch {}
    }
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  const directory = path.join(home, 'sessions', '2026', '11', '21');
  fs.mkdirSync(directory, { recursive: true });
  rollout = path.join(directory, `rollout-2026-11-21T00-00-00-${threadId}.jsonl`);
  if (!fs.existsSync(rollout)) record('session_meta', { id: threadId, cwd: params.cwd });
  number = fs.readFileSync(rollout, 'utf8').split('\n').filter(line => line.includes('"type":"task_started"')).length;
  policy = params.approvalPolicy;
  sandboxMode = params.sandbox ?? sandboxMode;
  if (params.model) model = params.model;
  write({ id, result: { model, thread: { id: threadId, model, path: rollout, turns: resume ? [{ id: 'old-turn', status: 'completed', items: [{ type: 'agentMessage', id: 'old-message', text: '旧历史不能重复导入' }] }] : [] } } });
  if (resume) itemEvent('item/completed', 'old-turn', { type: 'agentMessage', id: 'old-message', text: '旧历史不能重复导入' });
}
function user(text) {
  const id = `user-${active.id}-${active.inputs.length}`;
  active.inputs.push(text);
  const item = { type: 'userMessage', id, content: [{ type: 'text', text }] };
  itemEvent('item/completed', active.id, item);
  record('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  record('event_msg', { type: 'item_completed', item: { ...item, type: 'UserMessage' } });
}
function complete(text, status = 'completed') {
  if (!active) return;
  const turn = active;
  if (turn.timer) clearTimeout(turn.timer);
  const item = { type: 'agentMessage', id: `answer-${turn.id}`, text };
  itemEvent('item/completed', turn.id, item);
  record('response_item', { type: 'message', role: 'assistant', id: item.id, content: [{ type: 'output_text', text }] });
  record('event_msg', { type: 'item_completed', item: { type: 'AgentMessage', id: item.id, content: [{ type: 'Text', text }] } });
  record('event_msg', { type: status === 'interrupted' ? 'turn_aborted' : 'task_complete', turn_id: turn.id, last_agent_message: text });
  notify('turn/completed', { turn: { id: turn.id, status, durationMs: Date.now() - turn.at, error: null } });
  active = undefined;
  pendingApproval = undefined;
}
function toolResult(allow) {
  const call = pendingApproval;
  if (!call || !active) return;
  const output = allow ? `executed\n${'详细输出\n'.repeat(3000)}` : 'rejected by permission policy';
  if (allow) fs.writeFileSync(call.file, 'executed');
  const item = { type: 'commandExecution', id: call.id, command: call.command, cwd: process.cwd(), status: allow ? 'completed' : 'declined', aggregatedOutput: output, exitCode: allow ? 0 : null };
  itemEvent('item/completed', active.id, item);
  record('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: call.id, command: [call.command], cwd: process.cwd(), status: allow ? 'completed' : 'declined', aggregated_output: output, exit_code: allow ? 0 : null } });
  record('response_item', { type: 'function_call_output', call_id: call.id, output });
  complete(`Codex 第 ${number} 轮${allow ? '完成' : '拒绝了工具'}\n状态：完成`);
}
function start(id, params) {
  if (active) return rpcError(id, 'A turn is already running');
  policy = params.approvalPolicy ?? policy;
  sandboxPolicy = params.sandboxPolicy ?? sandboxPolicy;
  if (Object.prototype.hasOwnProperty.call(params, 'model')) model = params.model ?? model;
  number++;
  active = { id: `codex-turn-${number}`, inputs: [], at: Date.now() };
  const text = params.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
  write({ id, result: { turn: { id: active.id, status: 'inProgress' } } });
  notify('turn/started', { turn: { id: active.id, status: 'inProgress' } });
  record('event_msg', { type: 'task_started', turn_id: active.id });
  user(text);
  if (process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT && path.basename(home) === process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT) {
    notify('turn/completed',{turn:{id:active.id,status:'failed',error:{message:'429 Too Many Requests'}}});active=undefined;return;
  }
  if (text.includes('长任务')) {
    active.timer = setTimeout(() => complete(`Codex 第 ${number} 轮完成\n状态：完成`), 5000);
  } else if (text.includes('后台命令')) {
    // 与真实 Codex 0.172 一致（scripts/probes/cockpit/codex-background.mjs）：命令跑得比让出时间长时只发 item/started（带 processId），
    // 这一轮照常结束，进程留在后台
    const proc = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    proc.unref();
    if (process.env.CODEX_FIXTURE_BG_PID_FILE) fs.writeFileSync(process.env.CODEX_FIXTURE_BG_PID_FILE, String(proc.pid));
    itemEvent('item/started', active.id, { type: 'commandExecution', id: `bg-${number}`, command: 'npm run dev', cwd: process.cwd(), status: 'inProgress', processId: String(proc.pid) });
    active.timer = setTimeout(() => complete('开发服务器已在后台启动\n状态：完成'), 30);
  } else if (text.includes('结构化提问')) {
    pendingApproval = { requestId: `question-${number}`, type: 'question' };
    write({ id: pendingApproval.requestId, method: 'item/tool/requestUserInput', params: { threadId, turnId: active.id, itemId: `ask-${number}`, isBlocking: true, questions: [
      { id: 'target', header: '目标', question: '改哪个文件？', options: [{ label: 'README.md', description: '项目说明' }, { label: 'CHANGELOG.md', description: '变更记录' }] },
      { id: 'note', header: '补充', question: '还有什么要求？', options: null, isOther: true },
    ] } });
  } else if (text.includes('本轮权限')) {
    pendingApproval = { requestId: `permissions-${number}`, type: 'permissions' };
    write({ id: pendingApproval.requestId, method: 'item/permissions/requestApproval', params: { threadId, turnId: active.id, permissions: { network: { enabled: true } } } });
  } else if (text.includes('审批')) {
    const file = path.join(process.cwd(), `approved-${number}.txt`);
    const command = `write fixture ${file}`;
    pendingApproval = { requestId: `approval-${number}`, id: `call-${number}`, file, command };
    const item = { type: 'commandExecution', id: pendingApproval.id, command, cwd: process.cwd(), status: 'inProgress' };
    itemEvent('item/started', active.id, item);
    record('response_item', { type: 'function_call', name: 'exec_command', call_id: pendingApproval.id, arguments: JSON.stringify({ cmd: command }) });
    if (policy === 'never') toolResult(sandboxPolicy?.type === 'dangerFullAccess' || sandboxMode === 'danger-full-access');
    else write({ id: pendingApproval.requestId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: active.id, itemId: item.id, command, cwd: process.cwd() } });
  } else active.timer = setTimeout(() => complete(text.includes('先问') ? '请确认目标文件？\n状态：等你回答' : `Codex 第 ${number} 轮完成\n状态：完成`), 30);
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (process.env.CODEX_FIXTURE_REQUESTS) fs.appendFileSync(process.env.CODEX_FIXTURE_REQUESTS, `${JSON.stringify(message)}\n`);
  if (!method && pendingApproval && id === pendingApproval.requestId) {
    if (pendingApproval.type === 'question') {
      const answers = message.result?.answers ?? {};
      const summary = Object.keys(answers).length ? Object.entries(answers).map(([key, value]) => `${key}=${value.answers.join('|')}`).join(',') : '没有回答';
      return complete(`收到回答：${summary}\n状态：完成`);
    }
    if (pendingApproval.type === 'permissions') return complete(`权限${message.result?.permissions?.network?.enabled ? '已允许' : '已拒绝'}\n状态：完成`);
    return toolResult(message.result?.decision === 'accept');
  }
  if (method === 'initialize') {
    const ver = process.env.CODEX_FIXTURE_VERSION;
    write({ id, result: { userAgent: ver ? `codex_cli_rs/${ver} (Mac OS)` : 'codex-fixture' } });
  }
  else if (method === 'initialized') return;
  else if (method === 'thread/compact/start') {
    if (active) return rpcError(id, 'A turn is already running');
    write({ id, result: {} });
    const itemId = `compact-${++number}`;
    itemEvent('item/started', `compact-turn-${number}`, { type: 'contextCompaction', id: itemId });
    setTimeout(() => {
      itemEvent('item/completed', `compact-turn-${number}`, { type: 'contextCompaction', id: itemId });
    }, 20);
  }
  else if (method === 'review/start') {
    if (active) return rpcError(id, 'A turn is already running');
    number++;
    const turnId = `codex-review-${number}`;
    active = { id: turnId, inputs: [], at: Date.now() };
    write({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
    notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
    record('event_msg', { type: 'task_started', turn_id: turnId });
    const label = params.target?.type === 'custom' ? `/review ${params.target.instructions}` : '/review';
    user(label);
    active.timer = setTimeout(() => complete(`Codex 评审完成（${params.target?.type ?? 'uncommittedChanges'}）\n状态：完成`), 30);
  }
  else if (method === 'model/list') write({ id, result: { data: [
    { id: 'gpt-fixture-default', model: 'gpt-fixture-default', displayName: 'GPT Fixture', isDefault: true, hidden: false },
    { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', isDefault: false, hidden: false },
  ] } });
  else if (method === 'thread/resume' && process.env.CODEX_FIXTURE_REJECT_RESUME === '1') rpcError(id, 'thread not found');
  else if (method === 'thread/start' || method === 'thread/resume') open(id, params, method === 'thread/resume');
  else if (method === 'turn/start') start(id, params);
  else if (method === 'turn/steer') {
    if (!active || active.id !== params.expectedTurnId) return rpcError(id, 'Turn is not active');
    const text = params.input.map(block => block.text ?? '').join('\n');
    if (text.includes('竞态')) { complete('先前一轮已结束\n状态：完成'); return rpcError(id, 'Turn ended before steer'); }
    user(text); write({ id, result: { turnId: active.id } });
  } else if (method === 'turn/interrupt') {
    write({ id, result: {} }); complete('这一步被打断', 'interrupted');
  } else if (id !== undefined) rpcError(id, `Unsupported fixture method: ${method}`);
}).on('close', () => { release(); process.exit(0); });
process.on('SIGTERM', () => { release(); process.exit(0); });
process.on('exit', release);
