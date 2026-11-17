// PC-07 原型：容器输入通道 + 会话保存的端到端验证（#148）。
// 用法：node scripts/probes/pc07/relay/proto.cjs <claude|codex|gemini> [镜像]
//
// 每个引擎走同一条路径，全部断网、用容器内的假模型：
// 1. 像核心一样 `docker run -d`（不带 -i）启动 Worker，入口是 agent-os-relay，挂控制目录与按工作项保存的会话目录；
// 2. 「核心 1」（独立进程）写第一条输入，看到 CLI 开始执行工具后直接退出（模拟核心崩溃，不关闭任何东西）；
// 3. 「核心 2」（新进程）只凭控制目录与 docker logs 恢复：读出原生会话标识，趁工具还在跑追加输入，等这一轮结束后正常关闭；
// 4. 新容器（新的控制目录、不同的工作目录）挂同一个会话目录，按记下的会话标识恢复，再问一轮。
// 最后以假模型收到的请求核对：追加输入只出现一次、恢复后带上一轮内容、送达序号连续。
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AttemptInbox } = require('./inbox.cjs');

const HERE = __dirname;
const PROBE = path.resolve(HERE, '..');
const SECCOMP = path.resolve(HERE, '../../../../docker/worker/seccomp-codex.json');
const SESSION_ID = '0d6c2a52-6f1e-4c3b-9d7a-5a2e8f0b7c11';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const sh = s => `'${String(s).replaceAll("'", "'\\''")}'`;
// 启用 AppArmor 的 Linux 上，Codex 容器还要换成专用规则 agent-os-codex（#170，安装见 docs/deployment.md）
const APPARMOR = docker('info', '--format', '{{json .SecurityOptions}}').includes('name=apparmor');
const CODEX_OPTS = ['--security-opt', `seccomp=${SECCOMP}`, ...(APPARMOR ? ['--security-opt', 'apparmor=agent-os-codex'] : [])];
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 容器 stdout 里的 JSON 行（CLI 的协议输出经 relay 透传到 docker logs） */
function events(container) {
  let out = '';
  try { out = execFileSync('docker', ['logs', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); } catch {}
  return out.split('\n').map(line => { try { return JSON.parse(line); } catch { return undefined; } }).filter(Boolean);
}
async function waitFor(container, test, what, timeoutMs = 40000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = events(container).find(test);
    if (found) return found;
    if (Date.now() > until) throw new Error(`等待超时：${what}`);
    await sleep(100);
  }
}

// —— 各引擎：启动命令、恢复命令、各阶段核心要做的事 ——
const provider = ['-c', 'model_provider="agent_os"', '-c', 'model_providers.agent_os.name="fake"', '-c', 'model_providers.agent_os.base_url="http://127.0.0.1:9001/v1"',
  '-c', 'model_providers.agent_os.env_key="OPENAI_API_KEY"', '-c', 'model_providers.agent_os.wire_api="responses"', '-c', 'otel.metrics_exporter="none"', '-c', 'model="gpt-test"'];
const claudeUser = text => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
/** JSON-RPC 请求：id 取输入序号，核心重启前后都不会重复 */
const rpc = (inbox, method, params) => { const seq = inbox.lastSeq() + 1; inbox.send(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params })); return seq; };
const rpcNotify = (inbox, method, params) => inbox.send(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));

const ENGINES = {
  claude: {
    home: '.claude',
    command: resume => ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test',
      '--permission-mode', 'dontAsk', '--allowedTools', 'Bash', ...(resume ? ['--resume', resume] : ['--session-id', SESSION_ID])],
    async core1(inbox) { inbox.send(claudeUser('CODEWORD-ALPHA. RUN-TOOL: run the wait command')); },
    started: e => e.type === 'assistant' && e.message.content.some(c => c.type === 'tool_use'),
    // Claude Code 的会话 ID 由核心预先指定，也能从 init 事件读出
    async core2(inbox, c) {
      const init = await waitFor(c, e => e.type === 'system' && e.subtype === 'init', 'init');
      inbox.send(claudeUser('STEER-2: also say banana'));
      await waitFor(c, e => e.type === 'result', '这一轮结束');
      return init.session_id;
    },
    async core3(inbox, c) { inbox.send(claudeUser('what was the codeword?')); await waitFor(c, e => e.type === 'result', '恢复后的回复'); },
  },
  codex: {
    home: '.codex',
    seccomp: true,
    command: () => ['codex', 'app-server', '--disable', 'plugins', ...provider],
    async core1(inbox, c) {
      rpc(inbox, 'initialize', { clientInfo: { name: 'agent-os-core', title: 'Agent OS', version: '0' } });
      rpcNotify(inbox, 'initialized');
      const start = rpc(inbox, 'thread/start', { cwd: '/work/repo', approvalPolicy: 'never', sandbox: 'workspace-write' });
      const thread = await waitFor(c, e => e.id === start && e.result, 'thread/start 的回复');
      rpc(inbox, 'turn/start', { threadId: thread.result.thread.id, input: [{ type: 'text', text: 'CODEWORD-ALPHA. RUN-TOOL: run the wait command' }] });
    },
    started: e => e.method === 'item/started' && e.params.item.type === 'commandExecution',
    // 线程 id 与正在进行的这一轮 id 都从日志恢复
    async core2(inbox, c) {
      const turn = await waitFor(c, e => e.method === 'turn/started', 'turn/started');
      const threadId = turn.params.threadId;
      rpc(inbox, 'turn/steer', { threadId, expectedTurnId: turn.params.turn.id, input: [{ type: 'text', text: 'STEER-2: also say banana' }] });
      await waitFor(c, e => e.method === 'turn/completed', '这一轮结束');
      return threadId;
    },
    async core3(inbox, c, threadId) {
      rpc(inbox, 'initialize', { clientInfo: { name: 'agent-os-core', title: 'Agent OS', version: '0' } });
      rpcNotify(inbox, 'initialized');
      const resume = rpc(inbox, 'thread/resume', { threadId, cwd: '/work/attempt-2', approvalPolicy: 'never', sandbox: 'workspace-write' });
      await waitFor(c, e => e.id === resume && (e.result || e.error), 'thread/resume 的回复');
      rpc(inbox, 'turn/start', { threadId, input: [{ type: 'text', text: 'what was the codeword?' }] });
      await waitFor(c, e => e.method === 'turn/completed', '恢复后的回复');
    },
  },
  gemini: {
    home: '.gemini',
    command: () => ['gemini', '--acp', '--model', 'gemini-test'],
    async core1(inbox, c) {
      rpc(inbox, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      rpc(inbox, 'authenticate', { methodId: 'gemini-api-key' });
      const created = rpc(inbox, 'session/new', { cwd: '/work/repo', mcpServers: [] });
      const session = await waitFor(c, e => e.id === created && e.result, 'session/new 的回复');
      rpc(inbox, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'CODEWORD-ALPHA. RUN-TOOL: do it' }] });
    },
    started: e => e.method === 'session/update' && e.params.update.sessionUpdate === 'tool_call',
    // ACP 不能并入当前一轮：再发一次 prompt = 打断后重开
    async core2(inbox, c) {
      const update = await waitFor(c, e => e.method === 'session/update', 'session/update');
      const sessionId = update.params.sessionId;
      const prompt = rpc(inbox, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'STEER-2: also say banana' }] });
      await waitFor(c, e => e.id === prompt && e.result, '新一轮结束');
      return sessionId;
    },
    async core3(inbox, c, sessionId) {
      rpc(inbox, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      rpc(inbox, 'authenticate', { methodId: 'gemini-api-key' });
      const load = rpc(inbox, 'session/load', { sessionId, cwd: '/work/attempt-2', mcpServers: [] });
      const loaded = await waitFor(c, e => e.id === load && (e.result || e.error), 'session/load 的回复');
      if (loaded.error) throw new Error(`session/load 失败：${JSON.stringify(loaded.error).slice(0, 300)}`);
      const prompt = rpc(inbox, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'what was the codeword?' }] });
      await waitFor(c, e => e.id === prompt && e.result, '恢复后的回复');
    },
    /**
     * Gemini CLI 按工作目录找会话：~/.gemini/projects.json 把目录映射到 tmp/<名字>，tmp/<名字>/.project_root 记着原目录，
     * 对不上就另建项目，所以只改映射没用。新尝试的 worktree 路径不同：启动前按它的结构给新目录建好项目，把这个会话的记录复制过去。
     */
    beforeResume(sessions, sessionId) {
      const file = path.join(sessions, 'projects.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const from = data.projects['/work/repo'];
      data.projects['/work/attempt-2'] = 'attempt-2';
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      const target = path.join(sessions, 'tmp', 'attempt-2');
      fs.mkdirSync(path.join(target, 'chats'), { recursive: true });
      fs.writeFileSync(path.join(target, '.project_root'), '/work/attempt-2');
      const chats = path.join(sessions, 'tmp', from, 'chats');
      for (const name of fs.readdirSync(chats).filter(n => n.includes(sessionId.slice(0, 8)))) fs.copyFileSync(path.join(chats, name), path.join(target, 'chats', name));
    },
  },
};

function startContainer(engine, name, root, control, cwd, command, log) {
  const e = ENGINES[engine];
  const script = `LOG=/work/${log} node /probe/fake-model.js & sleep 1; mkdir -p ${cwd} && cd ${cwd} && (git init -q . 2>/dev/null; true); `
    + `exec node /probe/relay/agent-os-relay.cjs /agent-os/control -- ${command.map(sh).join(' ')}`;
  docker('run', '-d', '--name', name, '--network', 'none', ...(e.seccomp ? CODEX_OPTS : []),
    '-v', `${PROBE}:/probe:ro`, '-v', `${root}/work:/work`, '-v', `${control}:/agent-os/control`, '-v', `${root}/sessions:/home/node/${e.home}`,
    '-e', 'ANTHROPIC_BASE_URL=http://127.0.0.1:9001', '-e', 'ANTHROPIC_API_KEY=x', '-e', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', '-e', 'DISABLE_AUTOUPDATER=1',
    '-e', 'OPENAI_API_KEY=x', '-e', 'GEMINI_API_KEY=x', '-e', 'GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:9001', '-e', 'AGENT_OS_GEMINI_MODEL=gemini-test', '-e', 'AGENT_OS_GEMINI_SMALL_MODEL=gemini-test',
    '--entrypoint', 'sh', process.env.IMAGE || 'agent-os-worker:latest', '-c', script);
}

/** 核心的一个阶段在独立进程里跑：进程之间只共享控制目录与 docker logs，和核心重启后一样 */
function runPhase(engine, phase, control, container, arg) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--phase', engine, phase, control, container, arg ?? ''], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; child.stdout.on('data', d => { out += d; });
    child.on('exit', code => code === 0 ? resolve(out.trim()) : reject(new Error(`${phase} 退出码 ${code}`)));
  });
}

async function phaseMain([engine, phase, control, container, arg]) {
  const e = ENGINES[engine]; const inbox = new AttemptInbox(control);
  if (phase === 'core1') {
    await e.core1(inbox, container);
    await waitFor(container, e.started, 'CLI 开始执行工具');
    process.exit(0); // 模拟核心崩溃：不关闭输入、不等结果
  }
  if (phase === 'core2') {
    const t0 = Date.now(); const before = inbox.acked();
    const nativeId = await e.core2(inbox, container);
    inbox.close();
    process.stdout.write(JSON.stringify({ nativeId, ackedBefore: before, ms: Date.now() - t0 }));
    return;
  }
  if (phase === 'core3') { await e.core3(inbox, container, arg); inbox.close(); }
}

async function main(engine) {
  const e = ENGINES[engine];
  if (!e) throw new Error('引擎：claude | codex | gemini');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pc07-proto-${engine}-`));
  // 与正式实现一致：控制目录与会话目录只给运行核心的用户（0700）；Linux 上容器用户须与它同 uid（Worker 镜像按执行者构建）
  for (const d of ['work', 'sessions', 'control-a1', 'control-a2']) { fs.mkdirSync(path.join(root, d), { recursive: true }); fs.chmodSync(path.join(root, d), 0o700); }
  const names = [`pc07-${engine}-a1-${process.pid}`, `pc07-${engine}-a2-${process.pid}`];
  const cleanup = () => { for (const n of names) { try { execFileSync('docker', ['rm', '-f', n], { stdio: 'ignore' }); } catch {} } };
  const report = [];
  const check = (name, ok, detail = '') => { report.push(ok); console.log(`${ok ? '✅' : '❌'} ${name}${detail ? `：${detail}` : ''}`); };
  try {
    console.log(`== ${engine}（中间文件在 ${root}）`);
    // 第 1 次尝试：核心 1 发出输入后崩溃，核心 2 接手
    startContainer(engine, names[0], root, path.join(root, 'control-a1'), '/work/repo', e.command(), 'requests-a1.jsonl');
    await runPhase(engine, 'core1', path.join(root, 'control-a1'), names[0]);
    const running = docker('inspect', names[0], '--format', '{{.State.Running}}').trim() === 'true';
    check('核心 1 退出后 CLI 仍在运行', running);
    const core2 = JSON.parse(await runPhase(engine, 'core2', path.join(root, 'control-a1'), names[0]));
    const exit = docker('wait', names[0]).trim();
    const inbox = new AttemptInbox(path.join(root, 'control-a1'));
    check('核心 2 从文件接着发：送达序号连续、没有重复', inbox.acked() === inbox.lastSeq() && core2.ackedBefore < inbox.acked(),
      `核心 1 已送达 ${core2.ackedBefore} 条，最终写入 ${inbox.lastSeq()} 条、送达 ${inbox.acked()} 条`);
    check('关闭输入后 CLI 正常退出', exit === '0' && inbox.state()?.exitCode === 0, `容器退出码 ${exit}`);
    check('核心 2 从日志读出原生会话标识', Boolean(core2.nativeId), core2.nativeId);
    const a1 = fs.readFileSync(path.join(root, 'work', 'requests-a1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const steered = a1.filter(r => JSON.stringify(r.body).includes('STEER-2'));
    const last = JSON.stringify(steered.at(-1)?.body ?? {});
    const steerCount = last.split('STEER-2').length - 1;
    check(engine === 'gemini' ? '追加输入：打断当前一轮后按新消息重开' : '追加输入并入当前一轮（在工具结果之后）',
      engine === 'gemini' ? last.includes('interrupted before it completed') : /tool_result|function_call_output/.test(last),
      `含追加输入的请求 ${steered.length} 个，最后一个里出现 ${steerCount} 次`);
    // 第 2 次尝试：新容器、新控制目录、不同工作目录，同一个会话目录
    e.beforeResume?.(path.join(root, 'sessions'), core2.nativeId);
    startContainer(engine, names[1], root, path.join(root, 'control-a2'), '/work/attempt-2', e.command(engine === 'claude' ? core2.nativeId : undefined), 'requests-a2.jsonl');
    await runPhase(engine, 'core3', path.join(root, 'control-a2'), names[1], core2.nativeId);
    const exit2 = docker('wait', names[1]).trim();
    const a2 = fs.readFileSync(path.join(root, 'work', 'requests-a2.jsonl'), 'utf8');
    check('新容器、不同工作目录恢复会话，请求带上一轮内容', a2.includes('CODEWORD-ALPHA') && a2.includes('what was the codeword'), `容器退出码 ${exit2}`);
    const mode = (fs.statSync(path.join(root, 'sessions')).mode & 0o777).toString(8);
    console.log(`会话目录内容：${fs.readdirSync(path.join(root, 'sessions')).join(', ')}（权限 ${mode}）`);
  } finally { cleanup(); }
  return report.every(Boolean);
}

if (process.argv[2] === '--phase') phaseMain(process.argv.slice(3)).catch(err => { console.error(err.message); process.exit(1); });
else { if (process.argv[3]) process.env.IMAGE = process.argv[3]; main(process.argv[2]).then(ok => process.exit(ok ? 0 : 1), err => { console.error('失败：', err.message); process.exit(1); }); }
