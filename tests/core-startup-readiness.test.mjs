import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { processStartedAt, processStartTimes } from '../src/task-center/process-identity.ts';

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await delay(25);
  }
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

/** 与 core_supervisor.rs 的 http_get_loopback_with_check 一致：Connection: close，读到对端关闭才算收完 */
async function hostGet(port, path, token) {
  const socket = connect(port, '127.0.0.1');
  let raw = '';
  socket.setEncoding('utf8').on('data', chunk => { raw += chunk; });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  await once(socket, 'end');
  return Number(raw.split(' ')[1]);
}

test('内置核心先交出就绪握手、答完身份核验，再清理旧会话进程', { skip: process.platform === 'win32' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-ready-')));
  const dataDir = join(root, 'data');
  const readyFile = join(root, 'ready.json');
  // 忽略 SIGTERM 的残留 relay：停掉它至少要 5 秒，清理若排在就绪之前，握手必然晚于它退出
  const relay = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => console.log('term')); console.log('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  let core;
  t.after(async () => {
    for (const child of [core, relay]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let relayOutput = '';
  relay.stdout.on('data', chunk => { relayOutput += chunk; });
  await until(() => relayOutput.includes('up'), 'relay 启动');

  const attempt = join(dataDir, 'control', '11111111-1111-4111-8111-111111111111-a1');
  mkdirSync(join(attempt, 'receipts'), { recursive: true, mode: 0o700 });
  writeFileSync(join(attempt, 'local.json'), JSON.stringify({
    engine: 'claude-code', worktree: root, controlDir: attempt, startedAt: new Date().toISOString(),
    relayPid: relay.pid, relayIdentity: processStartedAt(relay.pid),
  }));
  writeFileSync(join(attempt, 'receipts', 'state.json'), JSON.stringify({ neverSpawned: true, exitedAt: new Date().toISOString() }));

  const port = await freePort();
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ executor: 'local', dataDir, listen: { host: '127.0.0.1', port }, local: { worktreeDir: join(root, 'worktrees') }, projects: [], agents: [] }));
  let output = '';
  core = spawn(process.execPath, ['--import', 'tsx', resolve('src/task-center/main.ts')], {
    env: {
      PATH: process.env.PATH, HOME: root, TMPDIR: root, CODEX_HOME: join(root, 'codex'), CLAUDE_CONFIG_DIR: join(root, 'claude'),
      TASK_CENTER_CONFIG: configPath, ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: String(port),
      ARMIL_SIDECAR_READY_FILE: readyFile, ARMIL_SIDECAR_INSTANCE_NONCE: 'nonce-ready',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [core.stdout, core.stderr]) stream.on('data', chunk => { output += chunk; });

  await until(() => {
    if (core.exitCode !== null) throw new Error(`核心提前退出：${output}`);
    return existsSync(readyFile);
  }, '就绪握手');
  assert.ok(!relayOutput.includes('term'), '交出握手时还没开始清理旧进程');
  const { bootstrapToken } = JSON.parse(readFileSync(readyFile, 'utf8'));

  const base = `http://127.0.0.1:${port}/api/v1`;
  assert.equal((await fetch(`${base}/health`)).status, 200);
  // 钥匙串令牌失效时桌面端先收到 401，换令牌后再验一次，期间核心必须保持可响应
  assert.equal(await hostGet(port, '/api/v1/auth/whoami', 'aos_invalid'), 401);
  await delay(1_500);
  assert.ok(!relayOutput.includes('term'), '身份核验没通过前不开始清理');
  assert.equal(await hostGet(port, '/api/v1/auth/whoami', bootstrapToken), 200);
  assert.ok(!relayOutput.includes('term'), '桌面端收完响应前不开始清理');

  await until(() => relay.exitCode !== null || relay.signalCode !== null, '就绪后仍清理残留 relay');
  await until(() => output.includes('已清理 1 个本机驾驶舱孤儿会话'), '清理记录');

  core.kill('SIGTERM');
  const [code] = await once(core, 'exit');
  assert.equal(code, 0, `正常停机：${output}`);
});

test('批量读取的进程启动标识与逐个读取一致', { skip: !['darwin'].includes(process.platform) }, () => {
  const started = processStartTimes();
  assert.equal(started.get(process.pid), processStartedAt(process.pid));
  assert.equal(started.get(process.ppid), processStartedAt(process.ppid));
});
