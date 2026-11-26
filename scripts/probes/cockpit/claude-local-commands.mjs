/**
 * 真实 Claude 的本地命令（/context、/cost、/compact、/clear）在本机驾驶舱里的行为：隔离 HOME、localhost-only 假模型。
 * 核实它们不触发 UserPromptSubmit、relay 不因此停掉 CLI、命令卡片得到结论、之后的普通轮次快照不错位。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../../../dist/task-center/db.js';
import { TaskStore } from '../../../dist/task-center/store.js';
import { TaskScheduler } from '../../../dist/task-center/scheduler.js';
import { AgentRegistry } from '../../../dist/task-center/agents.js';
import { LocalStageExecutor } from '../../../dist/task-center/local-executor.js';
import { parseTaskCenterConfig } from '../../../dist/task-center/config.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-snapshot-boundary-')));
const source = join(root, 'source'); mkdirSync(source);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Snapshot probe');
writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
const home = join(root, 'home'); mkdirSync(home);
const stopMarker = join(root, 'stop.marker');
const stopScript = join(root, 'stop.cjs');
writeFileSync(stopScript, `require('fs').writeFileSync(${JSON.stringify(stopMarker)},'stop');setTimeout(()=>{},1500);`);
let local; let store; let stageId; let relayPid; let calls = 0; let worktree;
const model = createServer((request, response) => {
  let raw = ''; request.on('data', bytes => { raw += bytes; });
  request.on('end', () => {
    if (request.url.includes('count_tokens')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":1}'); return; }
    if (!request.url.startsWith('/v1/messages')) { response.writeHead(404); response.end(); return; }
    const body = JSON.parse(raw); calls++;
    const last = JSON.stringify(body.messages.at(-1));
    const marker = /SNAPSHOT_SECOND/.test(last) ? 'SECOND' : /SNAPSHOT_FIRST/.test(last) ? 'FIRST' : 'SUMMARY';
    worktree = local.session(store.getStageTask(stageId)).worktree;
    if (marker !== 'SUMMARY') writeFileSync(join(worktree, 'phase.txt'), marker);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: `snapshot-${calls}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `${marker}\n状态：完成` } });
    send('content_block_stop', { index: 0 }); send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }); send('message_stop', {}); response.end();
  });
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const port = model.address().port;
// 只发往本机假模型的假凭证，运行时拼出，不在文件里写字面量
const fakeKey = ['probe', 'fake', 'key'].join('-');
const fakeEnv = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: fakeKey, ANTHROPIC_AUTH_TOKEN: fakeKey,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}") (literal "/dev/null")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:${port}"))`;
const bin = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const command = ['/usr/bin/sandbox-exec', '-p', profile, bin, '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', JSON.stringify({ env: fakeEnv,
  hooks: { Stop: [{ hooks: [{ type: 'command', command: `${quote(process.execPath)} ${quote(stopScript)}` }] }] } })];
const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source }],
  agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-4-6', projects: ['p'] }] }, root);
const { db } = openDatabase(join(root, 'core.db')); store = new TaskStore(db);
local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command, env: fakeEnv });
const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'SNAPSHOT_FIRST', goal: 'SNAPSHOT_FIRST', requestedAgents: { develop: 'claude' } });
stageId = store.listStageTasks(item.id)[0].id;
const stage = () => store.getStageTask(stageId);
const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'boundary-probe', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 1 });
async function until(check, description) { const end = Date.now() + 60_000; while (!await check()) { if (Date.now() > end) throw new Error(`Timed out: ${description}; stage=${stage()?.status}; reason=${stage()?.attentionReason ?? stage()?.error ?? ''}`); await delay(30); } }
try {
  scheduler.start(); await until(() => existsSync(stopMarker), 'native Stop hook');
  const dir = join(config.dataDir, 'control', `${stageId}-a1`);
  const logPath = join(config.dataDir, 'logs', stageId, 'attempt-1.log');
  await until(() => local.session(stage()).canAccept, 'first round idle');
  const results = {};
  const run = async name => {
    const before = readFileSync(logPath, 'utf8').length;
    const { seq } = await local.runCommand(stage(), name, undefined, 'admin');
    await until(() => local.session(stage()).systemEvents?.find(event => event.seq === seq)?.status !== 'running', `/${name} settles`);
    await until(() => local.session(stage()).canAccept, `/${name} idle`);
    const window = readFileSync(logPath, 'utf8').slice(before).split('\n').filter(Boolean).map(line => { try { const e = JSON.parse(line); return [e.type, e.subtype ?? e.request?.subtype ?? (typeof e.message?.content === 'string' ? e.message.content.slice(0, 60) : ''), e.message?.model, e.local_command_source !== undefined ? 'local' : '', typeof e.result === 'string' ? JSON.stringify(e.result.slice(0, 30)) : ''].filter(Boolean).join(':'); } catch { return 'text'; } });
    const event = local.session(stage()).systemEvents.find(item => item.seq === seq);
    results[name] = { status: event.status, detail: event.detail?.slice(0, 80), hook: window.some(row => row.includes('hook_callback')), window };
    assert.equal(stage().status, 'claimed', `/${name} keeps the relay running: ${stage().attentionReason ?? ''}`);
  };
  for (const name of ['context', 'cost', 'compact']) await run(name);
  await local.sendInput(stage(), 'SNAPSHOT_SECOND', 'admin');
  await until(() => local.session(stage()).rounds.length === 2 && local.session(stage()).canAccept, 'second round after local commands');
  const ledger = JSON.parse(readFileSync(join(dir, 'round-snapshots.json'), 'utf8'));
  assert.deepEqual(ledger.rounds.map(round => round.key), ['claude:1', 'claude:2'], 'local commands add no snapshot rounds');
  const first = local.diff(stage(), 1).current; const second = local.diff(stage(), 2).current;
  assert.equal(git(worktree, 'show', `${first.tree}:phase.txt`), 'FIRST');
  assert.equal(git(worktree, 'show', `${second.tree}:phase.txt`), 'SECOND');
  await run('clear');
  for (const [name, result] of Object.entries(results)) {
    assert.equal(result.hook, false, `/${name} does not fire UserPromptSubmit`);
    assert.equal(result.status, 'ok', `/${name} settles as ok`);
  }
  assert.match(results.compact.detail ?? '', /Compacted/, '/compact shows its own output, not the replayed previous message');
  console.log(JSON.stringify({ passed: true, version: execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim(), fakeModelCalls: calls, results }, null, 1));
} catch (error) {
  // 失败时给出日志尾部，便于对照 CLI 实际输出
  const log = join(config.dataDir, 'logs', stageId, 'attempt-1.log');
  if (existsSync(log)) console.error(readFileSync(log, 'utf8').split('\n').slice(-8).map(line => { try { const e = JSON.parse(line); return JSON.stringify({ type: e.type, subtype: e.subtype, isReplay: e.isReplay, isSynthetic: e.isSynthetic, model: e.message?.model, content: JSON.stringify(e.message?.content ?? '').slice(0, 160), local: e.local_command_source?.slice(0, 40) }); } catch { return line.slice(0, 100); } }).join('\n'));
  throw error;
} finally {
  await scheduler.stop(); await local.ensureStopped(stage()).catch(() => {});
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
