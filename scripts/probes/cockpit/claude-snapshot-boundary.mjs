/** Native Claude UserPromptSubmit barrier, isolated HOME and localhost-only fake model. */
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
    const marker = JSON.stringify(body.messages).includes('SNAPSHOT_SECOND') ? 'SECOND' : 'FIRST';
    worktree = local.session(store.getStageTask(stageId)).worktree;
    writeFileSync(join(worktree, 'phase.txt'), marker);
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
const fakeEnv = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'local-probe-only', ANTHROPIC_AUTH_TOKEN: 'local-probe-only',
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
async function until(check, description) { const end = Date.now() + 30_000; while (!await check()) { if (Date.now() > end) throw new Error(`Timed out: ${description}; stage=${stage()?.status}; reason=${stage()?.attentionReason ?? stage()?.error ?? ''}`); await delay(30); } }
try {
  scheduler.start(); await until(() => existsSync(stopMarker), 'native Stop hook');
  const dir = join(config.dataDir, 'control', `${stageId}-a1`);
  await local.sendInput(stage(), 'SNAPSHOT_SECOND', 'admin');
  await until(() => JSON.parse(readFileSync(join(dir, 'receipts', 'ack.json'), 'utf8')).seq === 2, 'second input queued before first result');
  relayPid = JSON.parse(readFileSync(join(dir, 'local.json'), 'utf8')).relayPid;
  process.kill(relayPid, 'SIGSTOP'); await delay(2000);
  assert.equal(calls, 1, 'second model request is blocked while relay cannot snapshot the first result');
  process.kill(relayPid, 'SIGCONT'); relayPid = undefined;
  await until(() => local.session(stage()).rounds.length === 2 && local.session(stage()).canAccept, 'both native rounds');
  const first = local.diff(stage(), 1).current; const second = local.diff(stage(), 2).current;
  assert.equal(git(worktree, 'show', `${first.tree}:phase.txt`), 'FIRST');
  assert.equal(git(worktree, 'show', `${second.tree}:phase.txt`), 'SECOND');
  local.accept(stage()); await until(() => store.getWorkItem(item.id).status === 'completed', 'accepted');
  console.log(JSON.stringify({ passed: true, version: execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim(), fakeModelCalls: calls, rounds: 2, pausedRelayPreservedFirstTree: true }));
} finally {
  if (relayPid) { try { process.kill(relayPid, 'SIGCONT'); } catch {} }
  await scheduler.stop(); await local.ensureStopped(stage()).catch(() => {});
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
