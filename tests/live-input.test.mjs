import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, claudeUserLine, CONTROL_MOUNT } from '../src/task-center/live-input.ts';
import { workerCommand } from '../src/task-center/worker-command.ts';
import { DockerStageExecutor } from '../src/task-center/docker-executor.ts';

const worker = { claudeAllowedTools: ['Read', 'Bash'], codexSandbox: 'workspace-write', image: 'agent-os-worker:latest', internalNetwork: 'net', gatewayName: 'gw', liveInput: true };
const agent = { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-x', skills: [], maxConcurrency: 1 };

test('the inbox numbers inputs, reports what the relay acknowledged, and refuses after it is closed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  assert.equal(inbox.send(claudeUserLine('任务'), { actor: 'core', text: '（任务提示词）' }), 1);
  assert.equal(inbox.send(claudeUserLine('顺便补个测试'), { actor: 'admin', text: '顺便补个测试' }), 2);
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(join(dir, 'inbox', '2.json'), 'utf8')).line).message.content[0], { type: 'text', text: '顺便补个测试' });
  assert.deepEqual(inbox.inputs().map(i => [i.seq, i.text, i.delivered]), [[2, '顺便补个测试', false]], 'the task prompt itself is not listed');
  // 转发进程写回执
  writeAck(dir, 2);
  assert.equal(inbox.inputs()[0].delivered, true);
  // 核心重启后新建实例，从文件接着编号
  assert.equal(new AttemptInbox(dir).send(claudeUserLine('再一条')), 3);
  inbox.close();
  assert.throws(() => inbox.send(claudeUserLine('太晚了')), /结束输入/);
});

function writeAck(dir, seq) {
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
}

test('a live Claude Code worker starts through the relay with stream-json input; Gemini CLI and the default keep their commands', () => {
  const live = workerCommand(agent, '提示词', worker, 'http://x', true);
  assert.deepEqual(live.slice(0, 7), ['agent-os-relay', CONTROL_MOUNT, '--', 'claude', '-p', '--input-format', 'stream-json']);
  assert.ok(!live.includes('提示词'), 'the prompt goes through the inbox, not the command line');
  assert.deepEqual(live.slice(live.indexOf('--permission-mode'), live.indexOf('--permission-mode') + 2), ['--permission-mode', 'dontAsk']);
  assert.ok(!live.some(arg => /dangerously|yolo|bypass/.test(arg)));
  assert.deepEqual(workerCommand(agent, '提示词', worker, 'http://x').slice(0, 3), ['claude', '-p', '提示词']);
  assert.equal(workerCommand({ ...agent, engine: 'gemini-cli' }, '提示词', worker, 'http://x', true)[0], 'gemini', 'Gemini CLI ignores live input');
});

/** 等条件成立：执行器启动容器前要准备 worktree、落盘记录，完整测试并发时固定等待不够（最多 5 秒） */
async function until(fn, what = '条件') {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** 假的 Docker：记下 docker run 的参数，日志由测试逐行推送 */
function fakeDocker() {
  const runs = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  return {
    runs, proc,
    remove: async () => {}, kill: async () => {},
    runDetached: async spec => { runs.push(spec); return 'container'; },
    followLogs() { this.followed = true; return proc; },
    wait: async () => 0,
    finish() { proc.stdout.end(); proc.stderr.end(); setImmediate(() => proc.emit('close')); },
  };
}

test('Docker executor: the prompt is input #1, a person can add messages while it runs, and the result closes input', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'live-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspaces = {
    prepareWorker: async () => ({ worktree: join(dataDir, 'wt'), mirror: join(dataDir, 'mirror'), branch: 'agent-os/w1', baseCommit: 'abc' }),
    inspectWorker: async () => ({ commits: [], dirty: false, modified: [], containsBase: true }),
  };
  const executor = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  const stage = { id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder' };
  const execution = { workItem: { id: 'w1', projectId: 'p', template: 'development', title: '加 HEAD', goal: '给 /echo 加 HEAD' }, stage, agent,
    project: { id: 'p', workspaceDir: dataDir }, signal: new AbortController().signal,
    modelAccess: { token: ['attempt', 'token', 'st1'].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' } };
  const running = executor.run(execution);
  // 等执行器启动容器并开始跟随日志：之后推送的日志行才会被处理
  await until(() => docker.followed, '启动容器并跟随日志');
  const [spec] = docker.runs;
  assert.equal(spec.command[0], 'agent-os-relay');
  assert.equal(spec.privateRelay, true, 'live attempts start through the isolated relay');
  const control = spec.mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`);
  assert.ok(control, 'the control directory is mounted');
  // 控制目录只挂 inbox（只读）与 receipts：接管标记 takeover.json 与审批记录 approvals/ 由核心独占，容器看不到也改不了
  const controlDir = control.host.replace(/\/inbox$/, '');
  const controlMounts = spec.mounts.filter(m => m.host.startsWith(controlDir) || m.container.startsWith(CONTROL_MOUNT));
  assert.deepEqual(controlMounts.map(m => [m.host.slice(controlDir.length), m.container, Boolean(m.readOnly)]),
    [['/inbox', `${CONTROL_MOUNT}/inbox`, true], ['/receipts', `${CONTROL_MOUNT}/receipts`, false]]);
  assert.ok(!spec.mounts.some(m => /takeover\.json|approvals/.test(`${m.host} ${m.container}`)), 'takeover.json and approvals/ are never mounted');
  assert.deepEqual(spec.mounts.find(m => m.container === '/usr/local/lib/agent-os/relay.cjs')?.readOnly, true, 'the relay script is mounted read-only');
  assert.deepEqual(spec.mounts.filter(m => !m.readOnly).map(m => m.container).sort(),
    [`${CONTROL_MOUNT}/receipts`, '/home/node/.claude', join(dataDir, 'wt')].sort(), 'only the worktree, receipts and session directory are writable');
  const first = JSON.parse(readFileSync(join(control.host, '1.json'), 'utf8'));
  assert.match(JSON.parse(first.line).message.content[0].text, /给 \/echo 加 HEAD/);
  assert.equal((await executor.liveState(stage)).available, true);
  assert.equal(await executor.sendInput(stage, '顺便补一条 HEAD 的测试', 'admin'), 2);
  assert.deepEqual((await executor.liveState(stage)).inputs.map(i => [i.seq, i.text, i.actor]), [[2, '顺便补一条 HEAD 的测试', 'admin']]);
  // CLI 给出结论：核心关闭输入，之后补充的不再送达
  docker.proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: '加好了', session_id: 's' })}\n`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(existsSync(join(control.host, 'close')));
  const after = await executor.liveState(stage);
  assert.equal(after.available, false);
  assert.match(after.reason, /已经给出结论/);
  await assert.rejects(executor.sendInput(stage, '太晚了', 'admin'), /已经给出结论/);
  docker.finish();
  const result = await running;
  assert.match(result.output, /加好了/);
});

test('docker run for the private relay: root relay with all capabilities dropped but the four it needs, a tmpfs control dir and node as entrypoint', async () => {
  const { DockerCli } = await import('../src/task-center/docker.ts');
  /** 只记下 docker 参数、不真的执行 */
  class RecordingDocker extends DockerCli {
    calls = [];
    async exec(args) { this.calls.push(args); return { code: 0, stdout: 'cid\n', stderr: '' }; }
  }
  const docker = new RecordingDocker();
  const spec = {
    privateRelay: true, name: 'aos-st1-a1', image: 'agent-os-worker:latest', labels: { 'agent-os.attempt': 'st1-a1' }, workdir: '/wt', env: {},
    mounts: [{ host: '/data/control/st1-a1/inbox', container: `${CONTROL_MOUNT}/inbox`, readOnly: true }, { host: '/data/control/st1-a1/receipts', container: `${CONTROL_MOUNT}/receipts` }],
    command: workerCommand(agent, '提示词', worker, 'http://x', true),
  };
  assert.equal(await docker.runDetached(spec), 'cid');
  const args = docker.calls[0];
  const image = args.indexOf('agent-os-worker:latest');
  const options = args.slice(0, image);
  for (const flag of ['--cap-drop=ALL', '--cap-add=SETUID', '--cap-add=SETGID', '--cap-add=DAC_OVERRIDE', '--cap-add=KILL', '--security-opt=no-new-privileges']) {
    assert.ok(options.includes(flag), `${flag} is set`);
  }
  assert.deepEqual(options.filter(a => a.startsWith('--cap-add')).sort(), ['--cap-add=DAC_OVERRIDE', '--cap-add=KILL', '--cap-add=SETGID', '--cap-add=SETUID']);
  assert.deepEqual(options.slice(options.indexOf('--user'), options.indexOf('--user') + 2), ['--user', '0:0']);
  assert.deepEqual(options.slice(options.indexOf('--tmpfs'), options.indexOf('--tmpfs') + 2), ['--tmpfs', `${CONTROL_MOUNT}:mode=0700,uid=0,gid=0`]);
  assert.deepEqual(options.slice(options.indexOf('--entrypoint'), options.indexOf('--entrypoint') + 2), ['--entrypoint', '/usr/local/bin/node']);
  assert.deepEqual(options.filter((a, i) => options[i - 1] === '--volume'),
    [`/data/control/st1-a1/inbox:${CONTROL_MOUNT}/inbox:ro`, `/data/control/st1-a1/receipts:${CONTROL_MOUNT}/receipts`]);
  // 镜像之后是转发器脚本与它的参数，CLI 命令原样跟在 -- 之后
  assert.deepEqual(args.slice(image + 1, image + 5), ['/usr/local/lib/agent-os/relay.cjs', CONTROL_MOUNT, '--', 'claude']);
  // 不是隔离转发器的命令不能以 privateRelay 启动
  await assert.rejects(docker.runDetached({ ...spec, command: ['claude', '-p', 'x'] }), /隔离输入转发器/);
  assert.equal(docker.calls.length, 1, 'refused before calling docker');
});

test('without liveInput the executor starts Claude Code as before and says why input is unavailable', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'live-off-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const executor = new DockerStageExecutor({ dataDir, worker: { ...worker, liveInput: false }, docker: fakeDocker(), workspaces: {} });
  const state = await executor.liveState({ id: 'none', attempts: 1, status: 'claimed' });
  assert.deepEqual([state.available, state.reason], [false, '核心没有打开运行中输入（worker.liveInput）']);
});

test('POST /stages/:id/input sends through the executor, records the event, and refuses with the reason when it cannot', async t => {
  const { openDatabase } = await import('../src/task-center/db.ts');
  const { TaskStore } = await import('../src/task-center/store.ts');
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const { UsageLedger } = await import('../src/task-center/usage-ledger.ts');
  const { createTaskCenterServer } = await import('../src/task-center/http.ts');
  const { StageActivitySchema } = await import('../src/task-center/api-contract.ts');
  const dir = mkdtempSync(join(tmpdir(), 'live-http-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: '加 HEAD', goal: 'g' });
  const develop = store.listStageTasks(item.id)[0];
  store.claimStage(develop.id, 'core', 60_000, 'coder');
  const sent = [];
  let open = true;
  const liveInput = {
    liveState: async () => (open ? { available: true, inputs: sent } : { available: false, reason: '这次执行已经给出结论或已结束，补充的消息不会再送达', inputs: sent }),
    sendInput: async (stage, text, actor) => {
      if (!open) throw new Error('这次执行已经给出结论或已结束，补充的消息不会再送达');
      sent.push({ seq: sent.length + 2, text, actor, at: new Date().toISOString(), delivered: false });
      return sent.length + 1;
    },
  };
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [{ id: 'p', name: 'P', workspaceDir: dir, maxConcurrency: 1, models: {} }], ledger: new UsageLedger(db),
    readLog: async () => ({ attempt: 1, text: '' }), liveInput });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/stages/${develop.id}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = async body => { const res = await fetch(`${base}/input`, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };

  assert.deepEqual(await post({ body: '顺便补一条 HEAD 的测试' }), { status: 202, body: { seq: 2 } });
  const events = store.listEventsAfter(0).filter(e => e.type === 'stage_task.input');
  assert.deepEqual(events.map(e => [e.payload.inputSeq, e.payload.body, e.payload.actor]), [[2, '顺便补一条 HEAD 的测试', 'admin']]);
  const activity = await (await fetch(`${base}/activity`, { headers })).json();
  assert.doesNotThrow(() => StageActivitySchema.parse(activity));
  assert.deepEqual([activity.input.available, activity.input.sent.map(i => i.text)], [true, ['顺便补一条 HEAD 的测试']]);

  assert.equal((await post({ body: '' })).status, 400);
  open = false;
  const refused = await post({ body: '太晚了' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /已经给出结论/);
  assert.equal(store.listEventsAfter(0).filter(e => e.type === 'stage_task.input').length, 1, 'a refused input is not recorded');
  assert.match((await (await fetch(`${base}/activity`, { headers })).json()).input.reason, /已经给出结论/);
});
