import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { processStartedAt } from '../src/task-center/process-identity.ts';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

test('legacy Docker config never opens the database or starts a local executor', t => {
  const directory = mkdtempSync(join(tmpdir(), 'cockpit-refuse-docker-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const dataDir = join(directory, 'data');
  writeFileSync(configPath, JSON.stringify({ executor: 'docker', dataDir, projects: [], agents: [] }));
  const core = spawnSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('src/task-center/main.ts')], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: directory, TASK_CENTER_CONFIG: configPath },
    timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
  });
  assert.equal(core.status, 1);
  assert.match(core.stderr, /Docker 执行器已移除.*executor: local/);
  assert.equal(existsSync(join(dataDir, 'task-center.db')), false);
});

test('actual local core starts without Docker, GitHub App or model keys, and never opens either proxy port', { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cockpit-startup-'));
  const occupiedModel = createServer(); const occupiedEgress = createServer(); const reserved = createServer();
  const modelPort = await listen(occupiedModel); const egressPort = await listen(occupiedEgress); const port = await listen(reserved);
  await close(reserved);
  const configPath = join(directory, 'config.json');
  const dataDir = join(directory, 'data');
  const controlDir = join(dataDir, 'control', 'orphan-' + 'stage-a1');
  mkdirSync(controlDir, { recursive: true });
  mkdirSync(join(controlDir, 'receipts'), { recursive: true });
  const relayPath = join(directory, 'relay.cjs');
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), relayPath);
  const orphan = spawn(process.execPath, [relayPath, controlDir, '--local', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    cwd: directory, env: { ...process.env, AGENT_OS_RELAY_POLL_MS: '10' }, detached: true, stdio: 'ignore',
  });
  const orphanExited = new Promise(resolve => orphan.once('exit', resolve));
  const receiptPath = join(controlDir, 'receipts', 'state.json');
  const orphanDeadline = Date.now() + 5000;
  while (!existsSync(receiptPath)) {
    if (orphan.exitCode !== null || Date.now() > orphanDeadline) throw new Error('Test orphan relay did not start');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const relayIdentity = processStartedAt(orphan.pid);
  assert.ok(relayIdentity, 'the test relay start identity is readable');
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({ sessionId: 'orphan-session', worktree: directory, branch: 'orphan', base: 'base',
    startedAt: new Date().toISOString(), controlDir, relayPid: orphan.pid, relayIdentity }));
  writeFileSync(configPath, JSON.stringify({ executor: 'local', dataDir: join(directory, 'data'), listen: { host: '127.0.0.1', port },
    modelProxy: { port: modelPort }, egressProxy: { port: egressPort },
    projects: [{ id: 'p', name: 'P', workspaceDir: directory }],
    agents: [
      { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] },
      { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] },
    ],
  }));
  // cwd 没有 .env；没有通过 shell 加载用户的凭据。Docker 地址故意不可连接。
  const core = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('src/task-center/main.ts')], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: process.env.HOME, TASK_CENTER_CONFIG: configPath, DOCKER_HOST: 'unix:///nonexistent/cockpit-docker.sock' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; let errors = '';
  core.stdout.on('data', bytes => { output += bytes; }); core.stderr.on('data', bytes => { errors += bytes; });
  const exited = new Promise(resolve => core.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    core.kill('SIGTERM'); await exited;
    if (orphan.exitCode === null) orphan.kill('SIGTERM');
    await orphanExited;
    await Promise.all([close(occupiedModel), close(occupiedEgress)]);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const deadline = Date.now() + 12000;
  while (!output.includes('执行器 local')) {
    if (core.exitCode !== null || Date.now() > deadline) throw new Error(`Local core failed to start: ${errors}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
  assert.equal(response.status, 200);
  const token = output.match(/\baos_[A-Za-z0-9_-]+\b/)?.[0];
  assert.ok(token, 'the isolated core emitted its initial test administrator token');
  const cockpit = await fetch(`http://127.0.0.1:${port}/api/v1/cockpit`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(cockpit.status, 200);
  const codex = (await cockpit.json()).agents.find(agent => agent.id === 'codex');
  assert.deepEqual([codex?.engine, codex?.permissionMode], ['codex', 'auto']);
  assert.match(output, /已清理 1 个本机驾驶舱孤儿会话/);
  const orphanLog = JSON.parse(readFileSync(join(directory, 'data', 'local-orphans.jsonl'), 'utf8').trim());
  assert.equal(orphanLog.outcome, 'stopped');
  assert.notEqual(receipt.pid, orphan.pid, 'relay and CLI are separate processes');
  assert.doesNotMatch(output, /模型代理已启动|依赖代理已启动/);
  assert.doesNotMatch(errors, /Docker Worker|EADDRINUSE/);
});
