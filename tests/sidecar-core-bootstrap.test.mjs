/**
 * 内置 Sidecar Core（CR-05）全链路自动化测试与安全回归守卫（覆盖 P0-01/02、P1-01~09、P2-01）：
 * 1. Core 配置端口覆盖（ARMIL_LISTEN_PORT 仅限 sidecar + 回环）与 0600 原子写入；
 * 2. P1-08：`token-cli rotate --all --output-file <无效路径>` 必须在签发/吊销前失败回滚，绝不破坏原令牌与已配对设备；
 * 3. P0-02 + P1-09：独立 Core 子进程端到端冷启动：ARMIL_SIDECAR_READY_FILE + nonce 0600 握手、
 *    stdout/stderr 零明文令牌泄漏（含无引导文件重拉分支）、新增本机项目与静默令牌自愈；
 * 4. 若已构建 desktop/src-tauri/resources/core/，在无系统 Node 的极简 PATH 下实测自包含运行时冷启动与真实 node-pty spawn；
 * 5. P0-01 / P1-01 / P1-06：非活跃 managedSidecar 绝不发带 Bearer 的 HTTP 后台探测、共享钥匙串槽防误删、
 *    连接页重连保留 managedSidecar 标记、以及「使用/启用内置本机核心」DOM 入口。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { AdminTokenStore } from '../src/task-center/auth.ts';
import { applySidecarListenPortOverride, parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { validateTokenOutputPath, writeAllToFd, writeSecretFileAtomic, writeTokenFileAtomic } from '../src/task-center/token-cli.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { restartAndWaitForCore } from '../desktop/src/core-sync.ts';
import { displayHostLabel, HostRegistry, isLocalHostContext, shouldRevokeCredentialFor401 } from '../desktop/src/hosts.ts';
import { LiveBoard } from '../desktop/src/live-board.ts';
import { renderConnect } from '../desktop/src/ui/connect.ts';
import { HostSwitcherController, openAddRemoteHostDialog } from '../desktop/src/ui/host-switcher.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return readFileSync(filePath, 'utf8');
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`等待文件 ${filePath} 超时`);
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeDirWithRetry(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

test('CR-05: applySidecarListenPortOverride 仅在 sidecar + 回环地址生效并严格校验端口', () => {
  const base = parseTaskCenterConfig({
    executor: 'local',
    dataDir: 'data/test',
    listen: { host: '127.0.0.1', port: 7420 },
    projects: [],
    agents: [],
  }, repoRoot);

  assert.equal(
    applySidecarListenPortOverride(base, { ARMIL_MANAGED_BY: 'manual', ARMIL_LISTEN_PORT: '18420' }).listen.port,
    7420,
  );
  assert.equal(
    applySidecarListenPortOverride(base, { ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: '18420' }).listen.port,
    18420,
  );
  assert.throws(
    () => applySidecarListenPortOverride(base, { ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: '70000' }),
    /ARMIL_LISTEN_PORT/,
  );

  const nonLoopback = { ...base, listen: { ...base.listen, host: '0.0.0.0' } };
  assert.equal(
    applySidecarListenPortOverride(nonLoopback, { ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: '18420' }).listen.port,
    7420,
  );
  // P0-02：sidecar 模式下 localhost / ::1 必须强制归一至 IPv4 127.0.0.1，与 Rust 监听归属核验一致
  for (const rawHost of ['localhost', '::1']) {
    const normalized = applySidecarListenPortOverride(
      { ...base, listen: { host: rawHost, port: 7420 } },
      { ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: '17420' },
    );
    assert.equal(normalized.listen.host, '127.0.0.1');
    assert.equal(normalized.listen.port, 17420);
    const normalizedNoPort = applySidecarListenPortOverride(
      { ...base, listen: { host: rawHost, port: 7420 } },
      { ARMIL_MANAGED_BY: 'sidecar' },
    );
    assert.equal(normalizedNoPort.listen.host, '127.0.0.1');
  }
});

test('CR-05: writeTokenFileAtomic 强制绝对路径、拒绝目录并原子写入 0600 权限', () => {
  const dir = makeTempDir('armil-token-atomic-');
  try {
    assert.throws(() => writeTokenFileAtomic('relative.tmp', 'aos_abc'), /绝对路径/);
    assert.throws(() => writeTokenFileAtomic(dir, 'aos_abc'), /目录/);
    const target = join(dir, 'nested', 'bootstrap.tok');
    writeTokenFileAtomic(target, 'aos_test_secret_123');
    assert.equal(readFileSync(target, 'utf8').trim(), 'aos_test_secret_123');
    assert.equal(statSync(target).mode & 0o777, 0o600);
  } finally {
    removeDirWithRetry(dir);
  }
});

async function runSidecarEndToEnd({ nodeBin, mainJs, tokenCliJs, envPath }) {
  const root = realpathSync(makeTempDir('armil-sidecar-e2e-'));
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const sampleProjectDir = join(root, 'my-new-project');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(sampleProjectDir, { recursive: true });
  writeFileSync(join(sampleProjectDir, 'README.md'), '# hello\n');

  const port = await getFreePort();
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    executor: 'local',
    dataDir,
    listen: { host: '127.0.0.1', port: 7420 },
    local: { worktreeDir },
    concurrency: { global: 4 },
    projects: [],
    agents: [],
  }, null, 2));

  const readyFile = join(root, '.sidecar-ready.tmp');
  const legacyBootstrapFile = join(root, '.legacy-bootstrap-should-not-exist.tmp');
  const instanceNonce = randomBytes(16).toString('hex');
  let stdout = '';
  let stderr = '';
  const child = spawn(nodeBin, [mainJs], {
    cwd: root,
    env: {
      HOME: process.env.HOME ?? root,
      PATH: envPath,
      TASK_CENTER_CONFIG: configPath,
      ARMIL_MANAGED_BY: 'sidecar',
      ARMIL_LISTEN_PORT: String(port),
      ARMIL_SIDECAR_READY_FILE: readyFile,
      ARMIL_SIDECAR_INSTANCE_NONCE: instanceNonce,
      // P1-09 回归：即使宿主环境遗留旧引导路径，新握手协议启用时也必须互斥，绝不双写明文文件
      ARMIL_BOOTSTRAP_TOKEN_FILE: legacyBootstrapFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  try {
    // 1. P0-02 + P1-09：校验不可伪造 0600 握手文件（nonce / pid / port / dataDir / bootstrapToken）且日志零明文泄漏
    const rawHandshake = await waitForFile(readyFile).catch(err => {
      throw new Error(`${err.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    });
    assert.equal(existsSync(legacyBootstrapFile), false, 'P1-09: ready-file handshake must not dual-write legacy bootstrap file');
    assert.equal(statSync(readyFile).mode & 0o777, 0o600);
    const handshake = JSON.parse(rawHandshake);
    assert.equal(handshake.nonce, instanceNonce);
    assert.equal(handshake.pid, child.pid);
    assert.equal(handshake.port, port);
    assert.equal(realpathSync(handshake.dataDir), dataDir);
    assert.equal(handshake.coreVersion, '1.0.0');
    assert.ok(typeof handshake.hostId === 'string' && handshake.hostId.startsWith('host_'));

    const token = handshake.bootstrapToken;
    assert.ok(typeof token === 'string' && token.startsWith('aos_'));
    assert.equal(stdout.includes(token), false, 'bootstrap token must never appear in stdout');
    assert.equal(stderr.includes(token), false, 'bootstrap token must never appear in stderr');
    assert.equal(stdout.includes(instanceNonce), false, 'instance nonce must never appear in stdout');

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.runtime?.managedBy, 'sidecar');
    assert.equal(health.runtime?.canSelfRestart, true);
    assert.equal(health.runtime?.pid, child.pid);

    // 2. 使用引导令牌调用 /whoami 验证管理员身份
    const whoRes = await fetch(`http://127.0.0.1:${port}/api/v1/auth/whoami`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(whoRes.status, 200);
    const who = await whoRes.json();
    assert.equal(who.kind, 'admin');

    // 3. 即开即用随时接入新项目
    const addRes = await fetch(`http://127.0.0.1:${port}/api/v1/cockpit/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ paths: [sampleProjectDir] }),
    });
    const addBody = await addRes.json();
    assert.ok(addRes.status === 200 || addRes.status === 201, JSON.stringify(addBody));
    assert.equal(addBody.results?.[0]?.status, 'added');
    assert.ok(addBody.results?.[0]?.project?.id);

    const cockpitRes = await fetch(`http://127.0.0.1:${port}/api/v1/cockpit`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cockpitRes.status, 200);
    const cockpitSnap = await cockpitRes.json();
    assert.ok(cockpitSnap.projects.some(p => p.id === addBody.results[0].project.id));

    // 4. P1-08 回归：给 rotate --all --output-file 传无效相对路径或已存在目录时，必须失败回滚且原管理员令牌依然有效！
    for (const badOut of ['relative-bad.tmp', root]) {
      const badRot = spawnSync(nodeBin, [tokenCliJs, 'rotate', '--all', '--output-file', badOut], {
        cwd: root,
        env: {
          HOME: process.env.HOME ?? root,
          PATH: envPath,
          TASK_CENTER_CONFIG: configPath,
          ARMIL_MANAGED_BY: 'sidecar',
        },
        encoding: 'utf8',
      });
      assert.notEqual(badRot.status, 0, `bad output path ${badOut} must fail`);
      const stillValid = await fetch(`http://127.0.0.1:${port}/api/v1/auth/whoami`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(stillValid.status, 200, 'failed rotate --output-file must not revoke existing token');
      assert.equal(
        readdirSync(root).some(f => f.startsWith('.armil-secret-')),
        false,
        'failed rotate must not leave plaintext temp files',
      );
    }

    // 5. 合法路径执行 token-cli rotate --output-file 自愈（不回显明文、旧令牌失效、新令牌生效）
    const rotatedFile = join(root, '.rotated-token.tmp');
    const rot = spawnSync(nodeBin, [tokenCliJs, 'rotate', '--output-file', rotatedFile], {
      cwd: root,
      env: {
        HOME: process.env.HOME ?? root,
        PATH: envPath,
        TASK_CENTER_CONFIG: configPath,
        ARMIL_MANAGED_BY: 'sidecar',
      },
      encoding: 'utf8',
    });
    assert.equal(rot.status, 0, rot.stderr);
    assert.equal(statSync(rotatedFile).mode & 0o777, 0o600);
    const rotatedToken = readFileSync(rotatedFile, 'utf8').trim();
    assert.ok(rotatedToken.startsWith('aos_') && rotatedToken !== token);
    assert.equal(rot.stdout.includes(rotatedToken), false, 'rotated token must never appear in stdout');

    const who2 = await fetch(`http://127.0.0.1:${port}/api/v1/auth/whoami`, {
      headers: { Authorization: `Bearer ${rotatedToken}` },
    });
    assert.equal(who2.status, 200);
    const oldCheck = await fetch(`http://127.0.0.1:${port}/api/v1/auth/whoami`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(oldCheck.status, 401);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolveExit => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolveExit();
        }, 4_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    removeDirWithRetry(root);
  }
}

test('CR-05: 预编译 dist Core 端到端 Sidecar 握手冷启动、接入新项目、P1-08 原子回滚与自愈', async t => {
  const mainJs = join(repoRoot, 'dist', 'task-center', 'main.js');
  const tokenCliJs = join(repoRoot, 'dist', 'task-center', 'token-cli.js');
  if (!existsSync(mainJs)) {
    t.skip('dist/task-center/main.js 尚未编译，请先执行 pnpm build');
    return;
  }
  await runSidecarEndToEnd({
    nodeBin: process.execPath,
    mainJs,
    tokenCliJs,
    envPath: `/usr/bin:/bin:${dirname(process.execPath)}`,
  });
});

test('CR-05 (P1-09): Sidecar 模式在无握手文件时绝不回退到 stdout 打印明文令牌', async t => {
  const mainJs = join(repoRoot, 'dist', 'task-center', 'main.js');
  if (!existsSync(mainJs)) {
    t.skip('dist/task-center/main.js 尚未编译');
    return;
  }
  const root = realpathSync(makeTempDir('armil-sidecar-noleak-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const port = await getFreePort();
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    executor: 'local',
    dataDir,
    listen: { host: '127.0.0.1', port: 7420 },
    projects: [],
    agents: [],
  }));

  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [mainJs], {
    cwd: root,
    env: {
      HOME: process.env.HOME ?? root,
      PATH: `/usr/bin:/bin:${dirname(process.execPath)}`,
      TASK_CENTER_CONFIG: configPath,
      ARMIL_MANAGED_BY: 'sidecar',
      ARMIL_LISTEN_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', c => { stdout += c.toString('utf8'); });
  child.stderr.on('data', c => { stderr += c.toString('utf8'); });

  try {
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
        if (r.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ready, true, `core failed to start: ${stderr}`);
    assert.equal(/aos_[A-Za-z0-9_-]{16,}/.test(stdout + stderr), false, 'sidecar mode must never print plaintext token');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolveExit => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolveExit(); }, 4_000);
        child.once('exit', () => { clearTimeout(timer); resolveExit(); });
      });
    }
    removeDirWithRetry(root);
  }
});

test('CR-05: 自包含内嵌资源 desktop/src-tauri/resources/core 在无系统 Node 环境下冷启动并真实 spawn node-pty', async t => {
  const coreRoot = join(repoRoot, 'desktop', 'src-tauri', 'resources', 'core');
  const nodeBin = join(coreRoot, 'bin', 'node');
  const mainJs = join(coreRoot, 'dist', 'task-center', 'main.js');
  const tokenCliJs = join(coreRoot, 'dist', 'task-center', 'token-cli.js');
  if (!existsSync(nodeBin) || !existsSync(mainJs)) {
    t.skip('resources/core 尚未打包，请先执行 pnpm desktop:bundle-core');
    return;
  }
  const ptyProbe = spawnSync(
    nodeBin,
    ['-e', `
      const pty = require("node-pty");
      const term = pty.spawn("/bin/echo", ["sidecar-pty-ok"], { cols: 80, rows: 24, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } });
      let out = "";
      term.onData(d => { out += d; });
      term.onExit(() => { process.exit(out.includes("sidecar-pty-ok") ? 0 : 2); });
      setTimeout(() => process.exit(3), 5000);
    `],
    { cwd: coreRoot, env: { PATH: `/usr/bin:/bin:${dirname(nodeBin)}` }, encoding: 'utf8' },
  );
  assert.equal(ptyProbe.status, 0, `内嵌 node-pty 真实 spawn 失败：${ptyProbe.stderr}`);

  await runSidecarEndToEnd({
    nodeBin,
    mainJs,
    tokenCliJs,
    envPath: `/usr/bin:/bin:${dirname(nodeBin)}`,
  });
});

test('CR-05 (P0-01 / P1-01 / P1-06): 非活跃 Sidecar 绝不发 Bearer 探测、钥匙串防误删与重连保留内置身份', async () => {
  const sidecarProfile = {
    id: 'builtin-sidecar',
    baseUrl: 'http://127.0.0.1:17420',
    authKind: 'admin',
    managedSidecar: true,
    keychainAccount: 'sidecar:default',
    credentialRevision: 1,
    createdAt: '2026-12-18T00:00:00.000Z',
  };
  assert.equal(isLocalHostContext(sidecarProfile, { kind: 'admin' }), true);
  assert.equal(isLocalHostContext({ ...sidecarProfile, forceRemote: true }, { kind: 'admin' }), false);
  assert.equal(displayHostLabel(sidecarProfile), '本机 Mac');

  // P0-01 回归：非活跃 managedSidecar（即使 capabilities.multiHost=true）展开主机切换器探测时绝不读钥匙串或发 HTTP 请求！
  const mem = new Map();
  const storage = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, v); },
    removeItem: k => { mem.delete(k); },
  };
  const tokens = new Map([
    ['sidecar:default', 'aos_sidecar_secret'],
    ['admin:http://127.0.0.1:7420', 'aos_external_secret'],
  ]);
  let loadTokenCalledForSidecar = false;
  let sidecarAuthSent = false;
  let fetchCalledForSidecarPort = false;
  let genericDeleteCalledForSidecar = false;
  let clearSidecarCalled = 0;
  const registry = new HostRegistry({
    storage,
    loadToken: async account => {
      if (account === 'sidecar:default') loadTokenCalledForSidecar = true;
      return tokens.get(account);
    },
    saveToken: async (account, tok) => { tokens.set(account, tok); },
    deleteToken: async account => {
      if (account === 'sidecar:default') genericDeleteCalledForSidecar = true;
      tokens.delete(account);
    },
    clearSidecarCredential: async () => {
      clearSidecarCalled += 1;
      tokens.delete('sidecar:default');
    },
    fetchImpl: async (url, init) => {
      const authHeader = String(init?.headers?.authorization ?? init?.headers?.Authorization ?? '');
      if (authHeader.includes('aos_sidecar_secret')) sidecarAuthSent = true;
      if (String(url).includes('127.0.0.1:17420')) fetchCalledForSidecarPort = true;
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const sc = registry.upsertProfile({
    id: 'builtin-sidecar',
    baseUrl: 'http://127.0.0.1:17420',
    hostId: 'host_sc',
    hostName: '本机 Mac',
    authKind: 'admin',
    managedSidecar: true,
    localHostConfirmed: true,
    capabilities: { multiHost: true },
    keychainAccount: 'sidecar:default',
  });
  const ext = registry.upsertProfile({
    id: 'hp-ext',
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_ext',
    hostName: '外部核心',
    authKind: 'admin',
    localHostConfirmed: true,
    keychainAccount: 'admin:http://127.0.0.1:7420',
  });
  const remote = registry.upsertProfile({
    id: 'hp-remote',
    baseUrl: 'https://company-mac.ts.net',
    hostName: '公司 Mac',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_1',
    keychainAccount: 'device:https://company-mac.ts.net:dev_1',
  });

  const probed = await registry.probeOtherHosts(remote.id, {
    getSidecarStatus: async () => ({ running: false }),
  });
  assert.equal(probed.get(sc.id)?.status, 'offline');
  assert.equal(loadTokenCalledForSidecar, false, 'P0-01: must never load keychain for inactive sidecar probe');
  assert.equal(sidecarAuthSent, false, 'P0-01: must never send sidecar Bearer token in background probe');
  assert.equal(fetchCalledForSidecarPort, false, 'P0-01: must never send HTTP to inactive sidecar port');

  // P1-01/P1-07 回归：移除内置核心走专用 clearSidecarCredential（绝不走通用 deleteToken），且绝不影响同地址外部核心
  await registry.deleteKeychainAccount('sidecar:default');
  assert.equal(genericDeleteCalledForSidecar, false, 'generic deleteKeychainAccount must never delete sidecar:*');
  assert.equal(tokens.has('sidecar:default'), true);
  await registry.removeProfile(sc.id, { tryRemoteUnpair: false });
  assert.equal(genericDeleteCalledForSidecar, false);
  assert.equal(clearSidecarCalled, 1);
  assert.equal(tokens.has('sidecar:default'), false);
  assert.equal(tokens.get(ext.keychainAccount), 'aos_external_secret');

  // DOM 行为检查
  const dom = new JSDOM('<!doctype html><html><body><div id="c"></div><div id="s"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLInputElement = globalThis.HTMLInputElement;
  const prevHTMLFormElement = globalThis.HTMLFormElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLFormElement = dom.window.HTMLFormElement;

  try {
    let sidecarClicked = 0;
    const connectEl = dom.window.document.getElementById('c');
    renderConnect(connectEl, () => {}, undefined, {
      sidecarAvailable: true,
      onUseSidecar: () => { sidecarClicked++; },
    });
    const useBtn = connectEl.querySelector('[data-connect-use-sidecar]');
    assert.ok(useBtn, '连接页应渲染「使用内置本机核心」按钮');
    useBtn.click();
    assert.equal(sidecarClicked, 1);

    let switcherSidecarClicks = 0;
    const switcherEl = dom.window.document.getElementById('s');
    const ctrl = new HostSwitcherController({
      container: switcherEl,
      registry,
      activeProfileId: remote.id,
      sidecarAvailable: true,
      onSelectHost: () => {},
      onOpenAddRemote: () => {},
      onUseSidecar: () => { switcherSidecarClicks++; },
    });
    const enableBtn = switcherEl.querySelector('[data-open-use-sidecar]');
    assert.ok(enableBtn, '未启用内置核心时应显示「启用内置本机核心」');
    enableBtn.click();
    assert.equal(switcherSidecarClicks, 1);

    registry.upsertProfile({
      id: 'builtin-sidecar',
      baseUrl: 'http://127.0.0.1:7420',
      hostName: '本机 Mac',
      authKind: 'admin',
      managedSidecar: true,
      localHostConfirmed: true,
      keychainAccount: 'sidecar:default',
    });
    ctrl.setActiveProfileId('builtin-sidecar');
    assert.equal(switcherEl.querySelector('[data-open-use-sidecar]'), null);
    assert.ok(switcherEl.textContent.includes('内置'));
    ctrl.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLInputElement = prevHTMLInputElement;
    globalThis.HTMLFormElement = prevHTMLFormElement;
    dom.window.close();
  }
});
test('CR-05 (P1-08): writeAllToFd 完整处理短写；事务内短写失败完整回滚并保护原管理员与已配对设备', () => {
  const dir = makeTempDir('armil-p108-');
  const { db } = openDatabase(':memory:');
  try {
    // 1. 短写（每次只写 3 字节）必须循环写完全部字节
    const chunks = [];
    const payload = Buffer.from('aos_short_write_complete_payload\n', 'utf8');
    writeAllToFd(99, payload, (_fd, buf, offset, length) => {
      const n = Math.min(3, length);
      chunks.push(buf.subarray(offset, offset + n));
      return n;
    });
    assert.equal(Buffer.concat(chunks).toString('utf8'), payload.toString('utf8'));

    // 2. 写入中途返回 0 字节（短写停滞）必须抛错，并在 AdminTokenStore.issue({ revokeDevices: true }) 中触发 SQLite ROLLBACK
    const auth = new AdminTokenStore(db);
    const originalAdmin = auth.issue();
    const challenge = auth.createPairingChallenge({ scope: 'remote_desktop' });
    const paired = auth.redeemPairingChallenge({
      code: challenge.code,
      deviceName: 'MacBook Pro',
      platform: 'macos',
      scope: 'remote_desktop',
    });
    assert.equal(auth.authenticate(originalAdmin).ok, true);
    assert.equal(auth.authenticate(originalAdmin).identity?.kind, 'admin');
    assert.equal(auth.authenticate(paired.token).ok, true);
    assert.equal(auth.authenticate(paired.token).identity?.kind, 'device');

    let writeAttempts = 0;
    assert.throws(
      () => auth.issue({
        revokeDevices: true,
        onBeforeCommit: newToken => {
          writeAllToFd(99, Buffer.from(`${newToken}\n`, 'utf8'), () => {
            writeAttempts += 1;
            return writeAttempts === 1 ? 3 : 0; // 先写 3 字节再 0 字节停滞
          });
        },
      }),
      /未完整落盘/,
    );
    // 事务必须回滚：原管理员令牌与已配对设备均保持有效！
    assert.equal(auth.authenticate(originalAdmin).identity?.kind, 'admin', 'original admin token must remain valid after short-write rollback');
    assert.equal(auth.authenticate(paired.token).identity?.kind, 'device', 'paired device token must remain valid after short-write rollback');

    // 3. validateTokenOutputPath 拒绝覆盖既有普通文件（防误毁 config.json / task-center.db）与符号链接
    const existingRegular = join(dir, 'config.json');
    writeFileSync(existingRegular, '{"keep":true}');
    const symPath = join(dir, 'sym.tok');
    symlinkSync(existingRegular, symPath);
    assert.throws(() => validateTokenOutputPath(existingRegular), /已存在/);
    assert.throws(() => validateTokenOutputPath(symPath), /符号链接|已存在/);

    // 4. P1-08 TOCTOU 回归：预检与发布之间若并发出现目标文件，排他硬链接发布必须原子报 EEXIST、保留原文件并回滚数据库事务！
    const raceTarget = join(dir, 'race-target.tok');
    assert.throws(
      () => auth.issue({
        revokeDevices: true,
        onBeforeCommit: newToken => {
          writeSecretFileAtomic(raceTarget, `${newToken}\n`, {
            onAfterFsync: () => {
              writeFileSync(raceTarget, 'PRE_EXISTING_SENSITIVE_DATA');
            },
          });
        },
      }),
      /并发冲突|已存在/,
    );
    assert.equal(readFileSync(raceTarget, 'utf8'), 'PRE_EXISTING_SENSITIVE_DATA', 'racing target file must not be overwritten');
    assert.equal(readdirSync(dir).some(f => f.startsWith('.armil-secret-')), false, 'temp file must be unlinked on publish failure');
    assert.equal(auth.authenticate(originalAdmin).identity?.kind, 'admin', 'admin token must survive TOCTOU publish rollback');
    assert.equal(auth.authenticate(paired.token).identity?.kind, 'device', 'paired device must survive TOCTOU publish rollback');
  } finally {
    db.close();
    removeDirWithRetry(dir);
  }
});

test('CR-05 (P0-01 Path B / P1-01): 手动连接与同地址外部主机绝不读取或覆盖 builtin-sidecar / sidecar:default', async () => {
  const mem = new Map();
  const storage = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, v); },
    removeItem: k => { mem.delete(k); },
  };
  const tokens = new Map([
    ['sidecar:default', 'aos_sidecar_secret'],
    ['admin:http://127.0.0.1:7420', 'aos_external_secret'],
  ]);
  const events = [];
  const registry = new HostRegistry({
    storage,
    loadToken: async account => {
      events.push(`load:${account}`);
      return tokens.get(account);
    },
    saveToken: async (account, tok) => {
      events.push(`save:${account}`);
      tokens.set(account, tok);
    },
    deleteToken: async account => {
      events.push(`delete:${account}`);
      tokens.delete(account);
    },
    fetchImpl: async (url, init) => {
      const auth = String(init?.headers?.authorization ?? init?.headers?.Authorization ?? '');
      events.push(`fetch:${url}:${auth ? 'auth' : 'noauth'}`);
      if (String(url).endsWith('/api/v1/health')) {
        // 模拟同端口被内置 Sidecar 占用（外部主机探测绝不能向其发外部 Bearer！）
        return Response.json({
          ok: true,
          hostId: 'host_sc',
          capabilities: { multiHost: true },
          runtime: { managedBy: 'sidecar', pid: 4242, coreVersion: '1.0.0', schemaVersion: 72 },
        });
      }
      throw new Error(`Unexpected authenticated fetch: ${url}`);
    },
  });

  // 同地址 127.0.0.1:7420 并存 builtin-sidecar 与外部主机
  registry.ensureInitializedEmpty();
  const sc = registry.upsertProfile({
    id: 'builtin-sidecar',
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_sc',
    hostName: '本机 Mac',
    authKind: 'admin',
    managedSidecar: true,
    localHostConfirmed: true,
    keychainAccount: 'sidecar:default',
  });
  const ext = registry.upsertProfile({
    id: 'hp-ext-same-port',
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_ext',
    hostName: '外部 Core',
    authKind: 'admin',
    localHostConfirmed: true,
    capabilities: { multiHost: true },
    keychainAccount: 'admin:http://127.0.0.1:7420',
  });

  // P1-01：保留命名空间拦截外部写入与直接读取
  assert.throws(
    () => registry.upsertProfile({
      id: 'builtin-sidecar',
      baseUrl: 'http://127.0.0.1:7420',
      authKind: 'admin',
      keychainAccount: 'admin:http://127.0.0.1:7420',
    }),
    /RESERVED_SIDECAR_NAMESPACE/,
  );
  await assert.rejects(
    () => registry.saveProfileCredential(sc.id, 'aos_forged'),
    /RESERVED_KEYCHAIN_NAMESPACE/,
  );
  assert.equal(await registry.loadProfileCredential(sc.id), undefined);
  assert.equal(events.includes('load:sidecar:default'), false);
  assert.equal(registry.findExternalByBaseUrl('http://127.0.0.1:7420', 'admin')?.id, ext.id);

  // P1-01：只有 builtin-sidecar 时，detectConflict 必须返回 none，确保外部核心独立建档不覆盖 builtin-sidecar
  await registry.removeProfile(ext.id, { tryRemoteUnpair: false });
  assert.equal(
    registry.detectConflict({ baseUrl: 'http://127.0.0.1:7420', hostId: 'host_new_ext', authKind: 'admin' }).kind,
    'none',
  );
  assert.equal(
    registry.detectConflict({ baseUrl: 'http://127.0.0.1:7420', authKind: 'admin' }).kind,
    'none',
  );

  // P0-01 Path C：同端口外部主机（即使缓存 multiHost=true）展开切换器探测，发现 7420 当前由 sidecar 运行时绝不发外部 Bearer
  const ext2 = registry.upsertProfile({
    id: 'hp-ext-2',
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_ext_2',
    authKind: 'admin',
    capabilities: { multiHost: true },
    keychainAccount: 'admin:http://127.0.0.1:7420',
  });
  await registry.saveProfileCredential(ext2.id, 'aos_external_secret_2');
  events.length = 0;
  const probes = await registry.probeOtherHosts('other-active', {
    getSidecarStatus: async () => ({ running: true, baseUrl: 'http://127.0.0.1:7420' }),
  });
  assert.equal(probes.get(ext2.id)?.status, 'offline');
  assert.equal(events.some(e => e.includes('load:admin:http://127.0.0.1:7420')), false);
  assert.equal(events.some(e => e.endsWith(':auth')), false);

  // P0-01 Path B：手动连接弹层在目标 /health 缺少 hostId 时，留空令牌重连必须中止，绝不发带 Bearer 的 /whoami
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLInputElement = globalThis.HTMLInputElement;
  const prevHTMLFormElement = globalThis.HTMLFormElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLFormElement = dom.window.HTMLFormElement;
  try {
    let sentWhoamiAuth = false;
    const dlg = openAddRemoteHostDialog({
      registry,
      initialMode: 'token',
      initialEndpoint: 'http://127.0.0.1:7420',
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true }); // 无 hostId！
        }
        if (init?.headers?.authorization || init?.headers?.Authorization) sentWhoamiAuth = true;
        return Response.json({ kind: 'admin' });
      },
      onConnected: () => { throw new Error('must not connect when health omits hostId'); },
    });
    const form = dlg.dialog.querySelector('form');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sentWhoamiAuth, false, 'P0-01 Path B: blank-token reconnect must not send Bearer when /health lacks hostId');
    assert.match(dlg.dialog.textContent ?? '', /未返回主机身份|hostId 缺失/);
    dlg.close();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLInputElement = prevHTMLInputElement;
    globalThis.HTMLFormElement = prevHTMLFormElement;
    dom.window.close();
  }
});
test('CR-05 (P0-01 Path C): LiveBoard 断线重连守卫与 restartAndWaitForCore Supervisor 归属核验', async () => {
  // 1. LiveBoard 首次连接成功后断线，若 verifyBeforeConnect 返回 false 则绝不发送第二次带 Bearer 的 /events
  const prevFetch = globalThis.fetch;
  let eventsFetchCount = 0;
  let verifyCalls = 0;
  let disconnectedCount = 0;
  let allowConnect = true;
  globalThis.fetch = async url => {
    if (String(url).includes('/api/v1/events')) {
      eventsFetchCount += 1;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: sync\ndata: {"seq":1}\n\n'));
          controller.close(); // 立刻断开模拟 Sidecar 崩溃退出
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const client = new CoreClient('http://127.0.0.1:17420', 'aos_sidecar_live');
    const live = new LiveBoard(client, {
      bootstrapMode: 'cockpit',
      initialSeq: 1,
      minRetryMs: 15,
      maxRetryMs: 30,
      verifyBeforeConnect: async isReconnect => {
        verifyCalls += 1;
        if (isReconnect) return allowConnect;
        return true;
      },
      onDisconnected: () => {
        disconnectedCount += 1;
        allowConnect = false;
      },
      onBoard: () => {},
      onState: () => {},
    });
    const running = live.start();
    await new Promise(r => setTimeout(r, 90));
    live.stop();
    await running;
    assert.equal(eventsFetchCount, 1, 'P0-01 Path C: must not send second authenticated /events while Sidecar ownership is unverified');
    assert.ok(disconnectedCount >= 1);
    assert.ok(verifyCalls >= 2);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 2. restartAndWaitForCore 在 Sidecar 模式下必须等 Supervisor 报告新 PID，若端口变更返回 rebound
  let pollStep = 0;
  const reboundOutcome = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:7420',
      restartCore: async () => ({ ok: true, restarting: true, managedBy: 'sidecar', previousPid: 1001 }),
      healthInfo: async () => { throw new Error('must not trust raw /health before supervisor confirms same baseUrl'); },
    },
    previousHealth: { ok: true, runtime: { pid: 1001, coreVersion: '1.0.0', schemaVersion: 72, managedBy: 'sidecar', startedAt: '2026-12-18T00:00:00Z' } },
    pollIntervalMs: 5,
    timeoutMs: 1000,
    verifySidecarOwner: async () => {
      pollStep += 1;
      if (pollStep === 1) return { running: false };
      return { running: true, pid: 1002, baseUrl: 'http://127.0.0.1:17420' };
    },
  });
  assert.deepEqual(reboundOutcome, { outcome: 'rebound', baseUrl: 'http://127.0.0.1:17420' });
});

test('CR-05 (P0-03 / P0-01 Path A / P1-02 / P1-06 / P1-07): 真实 main.ts boot() 覆盖空白冷启动、钥匙串拒绝、深链竞态、重叠启动与保存失败提示', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLFormElement: globalThis.HTMLFormElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    __ARMIL_DISABLE_AUTO_BOOT__: globalThis.__ARMIL_DISABLE_AUTO_BOOT__,
  };
  globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = true;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLFormElement = dom.window.HTMLFormElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.localStorage = dom.window.localStorage;

  try {
    const { createDesktopRuntime } = await import('../desktop/src/main.ts');
    const makeMemoryStorage = () => {
      const m = new Map();
      return {
        map: m,
        storage: {
          getItem: k => m.get(k) ?? null,
          setItem: (k, v) => { m.set(k, v); },
          removeItem: k => { m.delete(k); },
        },
      };
    };

    // 场景 1（P0-03 + P1-07）：全新空白 Mac（空存储 + 空钥匙串 + 内嵌核心可用）必须一次调用 ensureSidecarCore 并挂载驾驶舱，同时消费 keychainSaved=false
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMemoryStorage();
      const callLog = [];
      let mountedHostContext = null;
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async a => { callLog.push(`reg.load:${a}`); return undefined; },
        saveToken: async a => { callLog.push(`reg.save:${a}`); },
        deleteToken: async a => { callLog.push(`reg.delete:${a}`); },
      });
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_fresh_sc', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 5001, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          return Response.json({ kind: 'admin', actor: 'owner', hostId: 'host_fresh_sc', hostName: '本机 Mac', protocolVersion: 2 });
        }
        if (String(url).includes('/api/v1/cockpit')) {
          return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
        }
        throw new Error(`unexpected fetch ${url}`);
      };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => mem.map.has('agent-os.savedHosts.v1'),
        hasPersistedCoreUrl: () => mem.map.has('agent-os.coreUrl'),
        loadLegacyToken: async a => { callLog.push(`legacy.load:${a}`); return undefined; },
        getSidecarCoreStatus: async () => { callLog.push('sidecar_status'); return { available: true, running: false }; },
        ensureSidecarCore: async () => {
          callLog.push('ensure_sidecar_core');
          return {
            baseUrl: 'http://127.0.0.1:7420',
            token: 'aos_fresh_token',
            keychainAccount: 'sidecar:default',
            hostId: 'host_fresh_sc',
            hostName: '本机 Mac',
            port: 7420,
            pid: 5001,
            coreVersion: '1.0.0',
            dataDir: '/tmp/armil-fresh',
            recoveredToken: true,
            keychainSaved: false,
          };
        },
        stopSidecarCore: async () => { callLog.push('stop_sidecar_core'); },
        retrySaveSidecarToken: async () => { callLog.push('retry_save_sidecar_token'); },
        listenTaskLinkTargets: async () => {},
        createCockpitApp: (_c, _m, _s, _f, _d, _n, hostContext) => {
          mountedHostContext = hostContext;
          return { start: async () => {}, stop: () => {}, focusTask: () => {}, showHostNotice: () => {} };
        },
      });
      await runtime.boot();
      assert.equal(callLog.filter(c => c === 'ensure_sidecar_core').length, 1, `P0-03: fresh boot must invoke ensure_sidecar_core once, got ${callLog}`);
      assert.equal(callLog.includes('stop_sidecar_core'), false, 'P0-03: fresh boot must not stop sidecar');
      assert.equal(registry.listExisting().some(p => p.id === 'legacy-primary'), false, 'P0-03: fresh boot must not leave legacy-primary');
      assert.equal(registry.listExisting().length, 1);
      assert.equal(registry.listExisting()[0].id, 'builtin-sidecar');
      assert.ok(mountedHostContext, 'P0-03: fresh boot must mount Cockpit');
      assert.equal(mountedHostContext.sidecarKeychainUnsaved, true, 'P1-07: keychainSaved=false must propagate to Cockpit UI');
      await mountedHostContext.onRetrySaveSidecarToken();
      assert.ok(callLog.includes('retry_save_sidecar_token'));
      runtime.stop();
    }

    // 场景 2（P1-02）：旧用户升级时钥匙串拒绝授权，必须保留旧配置且绝不 deleteToken / ensureSidecarCore
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMemoryStorage();
      mem.map.set('agent-os.coreUrl', 'https://old-remote.ts.net');
      const callLog = [];
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async a => { callLog.push(`reg.load:${a}`); throw new Error('User canceled keychain prompt'); },
        saveToken: async a => { callLog.push(`reg.save:${a}`); },
        deleteToken: async a => { callLog.push(`reg.delete:${a}`); },
      });
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => false,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => { throw new Error('should not probe default localhost when legacy url exists'); },
        getSidecarCoreStatus: async () => ({ available: true, running: false }),
        ensureSidecarCore: async () => { callLog.push('ensure_sidecar_core'); throw new Error('must not auto-start sidecar'); },
        stopSidecarCore: async () => { callLog.push('stop_sidecar_core'); },
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
      });
      await runtime.boot();
      assert.equal(callLog.includes('ensure_sidecar_core'), false);
      assert.equal(callLog.some(c => c.startsWith('reg.delete:')), false);
      assert.equal(registry.listExisting()[0]?.baseUrl, 'https://old-remote.ts.net');
      assert.ok(root.querySelector('[data-host-recovery="missing_token"]'));
      runtime.stop();
    }

    // 场景 3（P0-01 Path A）：sidecarAvailable=false 时绝不读钥匙串或发 HTTP；冷启动深链绝不抢跑在 sidecar_core_status 之前发令
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMemoryStorage();
      const callLog = [];
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async a => { callLog.push(`reg.load:${a}`); return 'aos_leak'; },
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      registry.upsertProfile({
        id: 'builtin-sidecar',
        baseUrl: 'http://127.0.0.1:7420',
        hostId: 'host_sc_dl',
        authKind: 'admin',
        managedSidecar: true,
        keychainAccount: 'sidecar:default',
      });
      globalThis.fetch = async url => { callLog.push(`fetch:${url}`); throw new Error(`must not fetch ${url}`); };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => { callLog.push('sidecar_status'); return { available: false, running: false }; },
        ensureSidecarCore: async () => { callLog.push('ensure_sidecar_core'); throw new Error('unavailable'); },
        stopSidecarCore: async () => {},
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async onTarget => {
          onTarget({ kind: 'session', workItemId: 'wi-1', hostId: 'host_sc_dl' });
        },
      });
      await runtime.boot();
      assert.equal(callLog.some(c => c.startsWith('reg.load:')), false, 'P0-01 Path A: must never load sidecar keychain when unavailable');
      assert.equal(callLog.some(c => c.startsWith('fetch:')), false, 'P0-01 Path A: must never send HTTP when sidecar unavailable');
      assert.ok(root.querySelector('[data-host-recovery="offline"]'));
      runtime.stop();
    }

    // 场景 4（P1-06）：两个重叠的 openSidecarCore() 调用，先返回但已过期的旧请求绝不能调用 stopSidecarCore() 误杀新实例
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMemoryStorage();
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async () => undefined,
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      registry.ensureInitializedEmpty();
      const resolvers = [];
      let stopCalls = 0;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_ov', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 6001, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          return Response.json({ kind: 'admin', actor: 'owner', hostId: 'host_ov', hostName: '本机 Mac', protocolVersion: 2 });
        }
        return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
      };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => false,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: true, running: true, baseUrl: 'http://127.0.0.1:7420', pid: 6001 }),
        ensureSidecarCore: () => new Promise(resolve => { resolvers.push(resolve); }),
        stopSidecarCore: async () => { stopCalls += 1; },
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
        createCockpitApp: () => ({ start: async () => {}, stop: () => {}, focusTask: () => {}, showHostNotice: () => {} }),
      });
      const p1 = runtime.openSidecarCore();
      const p2 = runtime.openSidecarCore();
      const readyPayload = {
        baseUrl: 'http://127.0.0.1:7420',
        token: 'aos_ov_tok',
        keychainAccount: 'sidecar:default',
        hostId: 'host_ov',
        hostName: '本机 Mac',
        port: 7420,
        pid: 6001,
        coreVersion: '1.0.0',
        dataDir: '/tmp/ov',
        recoveredToken: false,
        keychainSaved: true,
      };
      resolvers[0](readyPayload);
      await p1;
      assert.equal(stopCalls, 0, 'P1-06: superseded openSidecarCore must NOT stop sidecar when newer openSidecarCore still wants sidecar');
      resolvers[1](readyPayload);
      await p2;
      assert.equal(stopCalls, 0);
      runtime.stop();
    }
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.HTMLInputElement = prevGlobals.HTMLInputElement;
    globalThis.HTMLFormElement = prevGlobals.HTMLFormElement;
    globalThis.HTMLButtonElement = prevGlobals.HTMLButtonElement;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.fetch = prevGlobals.fetch;
    globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = prevGlobals.__ARMIL_DISABLE_AUTO_BOOT__;
    dom.window.close();
  }
});
test('CR-05 (复检 #2 回归全覆盖): 4个直接 fetch 守卫、子委派 SSE、工厂重启、Sidecar 404 禁 launchd、四态门控、Path B 无 hostId 拦截、P1-06/07 与 P2 无 hostId 深链', async () => {
  // 1. 新增 P1：Sidecar 重启收到 404 绝不误触发外部 launchd 重启
  let launchdCalls = 0;
  const restart404 = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:7420',
      restartCore: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
      healthInfo: async () => null,
    },
    isTauri: () => true,
    isLocalCore: () => true,
    invokeLaunchdFallback: async () => { launchdCalls += 1; return 'restarted'; },
    verifySidecarOwner: async () => ({ running: true, baseUrl: 'http://127.0.0.1:7420', pid: 1001 }),
  });
  assert.equal(restart404.outcome, 'error');
  assert.equal(launchdCalls, 0, 'managed Sidecar 404 must NEVER invoke external launchd kickstart');

  // 2. P1-07：managedSidecar / admin 绝不因 DEVICE_TOKEN_REVOKED 被吊销
  assert.equal(
    shouldRevokeCredentialFor401('DEVICE_TOKEN_REVOKED', { multiHost: true }, { authKind: 'admin', managedSidecar: true }, false),
    false,
  );
  assert.equal(
    shouldRevokeCredentialFor401('DEVICE_TOKEN_REVOKED', { multiHost: true }, { authKind: 'device' }, false),
    true,
  );

  // 3. P0-01 Path B：无 hostId 回环 profile + multiHost=true 后台探测绝不读钥匙串或发 /host/summary
  {
    const mem = new Map();
    const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); }, removeItem: k => { mem.delete(k); } };
    let loaded = false;
    let authedFetch = false;
    const reg = new HostRegistry({
      storage,
      loadToken: async () => { loaded = true; return 'aos_unbound_secret'; },
      saveToken: async () => {},
      deleteToken: async () => {},
      fetchImpl: async (url, init) => {
        if (init?.headers?.authorization || init?.headers?.Authorization) authedFetch = true;
        if (String(url).endsWith('/api/v1/health')) return Response.json({ ok: true });
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    reg.ensureInitializedEmpty();
    const extUnbound = reg.upsertProfile({
      id: 'hp-unbound',
      baseUrl: 'http://127.0.0.1:7420',
      authKind: 'admin',
      capabilities: { multiHost: true },
      keychainAccount: 'admin:http://127.0.0.1:7420',
    });
    const res = await reg.probeOtherHosts('other-host');
    assert.equal(res.get(extUnbound.id)?.status, 'offline');
    assert.equal(loaded, false, 'Path B: unbound loopback profile must not load keychain in probeOtherHosts');
    assert.equal(authedFetch, false, 'Path B: unbound loopback profile must not send Bearer in probeOtherHosts');
  }

  // 4. DOM + createDesktopRuntime 综合回归：Path C-1 / C-2 / C-3 / C-4 / Path B / P1-06 / P1-07 / P2
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLFormElement: globalThis.HTMLFormElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    FormData: globalThis.FormData,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    __ARMIL_DISABLE_AUTO_BOOT__: globalThis.__ARMIL_DISABLE_AUTO_BOOT__,
  };
  globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = true;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLFormElement = dom.window.HTMLFormElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.FormData = dom.window.FormData;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.AbortSignal = dom.window.AbortSignal;
  globalThis.localStorage = dom.window.localStorage;

  try {
    const { createDesktopRuntime } = await import('../desktop/src/main.ts');
    const makeMem = () => {
      const m = new Map();
      return { map: m, storage: { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: k => { m.delete(k); } } };
    };

    // 4a. Path C-1 + C-4 + P1-06 + P2：四个直接 fetch 方法受守卫、重启期间旧 PID 不解锁、返回连接页失效旧客户端并停机、无 hostId 冷启动深链聚焦
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async () => undefined,
        saveToken: async () => {},
        deleteToken: async () => {},
        clearSidecarCredential: async () => {},
      });
      registry.ensureInitializedEmpty();
      registry.upsertProfile({
        id: 'builtin-sidecar',
        baseUrl: 'http://127.0.0.1:7420',
        hostId: 'host_c4',
        authKind: 'admin',
        managedSidecar: true,
        keychainAccount: 'sidecar:default',
      });

      let currentSidecarPid = 7001;
      let stopCalls = 0;
      let capturedClient = null;
      let capturedHostCtx = null;
      const focusedTasks = [];
      let authedDuringRestart = 0;
      let inRestartBlock = false;
      globalThis.fetch = async (url, init) => {
        const auth = init?.headers?.authorization ?? init?.headers?.Authorization;
        if (inRestartBlock && auth) authedDuringRestart += 1;
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_c4', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: currentSidecarPid, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          return Response.json({ kind: 'admin', actor: 'owner', hostId: 'host_c4', hostName: '本机 Mac', protocolVersion: 2 });
        }
        return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
      };

      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: true, running: true, baseUrl: 'http://127.0.0.1:7420', pid: currentSidecarPid }),
        ensureSidecarCore: async () => ({
          baseUrl: 'http://127.0.0.1:7420',
          token: 'aos_c4_tok',
          keychainAccount: 'sidecar:default',
          hostId: 'host_c4',
          hostName: '本机 Mac',
          port: 7420,
          pid: currentSidecarPid,
          coreVersion: '1.0.0',
          dataDir: '/tmp/c4',
          recoveredToken: false,
          keychainSaved: true,
        }),
        stopSidecarCore: async () => { stopCalls += 1; },
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async onTarget => {
          // P2：无 hostId 的冷启动深链
          onTarget({ kind: 'session', workItemId: 'wi-nohost-42' });
        },
        createCockpitApp: (client, _m, _s, _f, _d, _n, hostContext) => {
          capturedClient = client;
          capturedHostCtx = hostContext;
          return {
            start: async () => {},
            stop: () => {},
            focusTask: id => { focusedTasks.push(id); },
            showHostNotice: () => {},
          };
        },
      });
      await runtime.boot();
      assert.deepEqual(focusedTasks, ['wi-nohost-42'], 'P2: cold-start deep link without hostId must focus target');

      // 进入重启保护：即使 Supervisor 仍报旧 PID 7001，verifySidecarBeforeConnect(true) 必须返回 false，且全部 5 个鉴权方法均被阻断！
      inRestartBlock = true;
      capturedHostCtx.onSidecarRestarting(7001);
      assert.equal(await capturedHostCtx.verifySidecarBeforeConnect(true), false, 'Path C-4: old PID must NOT unlock restarting gate');
      await assert.rejects(() => capturedClient.whoami(), /暂停发送凭据/);
      await assert.rejects(() => capturedClient.writeSessionFile('st1', 1, { path: 'a.txt', content: 'x', expectedEtag: 'e' }), /暂停发送凭据/);
      await assert.rejects(() => capturedClient.sessionFileBlob('st1', 1, 'a.png'), /暂停发送凭据/);
      await assert.rejects(() => capturedClient.attachmentBlob('att1'), /暂停发送凭据/);
      await assert.rejects(() => capturedClient.applySessionWorktree('wi1'), /暂停发送凭据/);
      assert.equal(authedDuringRestart, 0, 'Path C-1: none of the 4 direct-fetch methods may leak Bearer while restarting');

      // Supervisor 报告新 PID 7002 后解锁
      currentSidecarPid = 7002;
      inRestartBlock = false;
      assert.equal(await capturedHostCtx.verifySidecarBeforeConnect(true), true, 'Path C-4: new PID must unlock restarting gate');

      // 返回连接页：必须停机一次（P1-06），并立即失效旧客户端（Path C-4）
      runtime.showConnectScreen();
      assert.equal(stopCalls, 1, 'P1-06: returning to connect screen from active Sidecar must stop Sidecar');
      await assert.rejects(() => capturedClient.whoami(), /连接已失效/);
      runtime.stop();
    }

    // 4b. P1-06 + P1-07：ensure_sidecar_core 成功后 /whoami 返回 503 必须停机；返回 401 DEVICE_TOKEN_REVOKED 绝不删除 sidecar 凭据或标 revoked
    {
      for (const mode of ['503', 'device_revoked']) {
        const root = dom.window.document.createElement('div');
        const mem = makeMem();
        let clearSidecarCalls = 0;
        let genericDeleteCalls = 0;
        let stopCalls = 0;
        const registry = new HostRegistry({
          storage: mem.storage,
          loadToken: async () => undefined,
          saveToken: async () => {},
          deleteToken: async () => { genericDeleteCalls += 1; },
          clearSidecarCredential: async () => { clearSidecarCalls += 1; },
        });
        registry.ensureInitializedEmpty();
        globalThis.fetch = async url => {
          if (String(url).endsWith('/api/v1/health')) {
            return Response.json({ ok: true, hostId: 'host_err', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 8001, coreVersion: '1.0.0', schemaVersion: 72 } });
          }
          if (String(url).endsWith('/api/v1/auth/whoami')) {
            if (mode === '503') return new Response('{"error":"busy"}', { status: 503, headers: { 'content-type': 'application/json' } });
            return Response.json({ error: 'revoked', code: 'DEVICE_TOKEN_REVOKED' }, { status: 401 });
          }
          throw new Error(`unexpected ${url}`);
        };
        const runtime = createDesktopRuntime(root, {
          registry,
          hasPersistedSavedHosts: () => false,
          hasPersistedCoreUrl: () => false,
          loadLegacyToken: async () => undefined,
          getSidecarCoreStatus: async () => ({ available: true, running: false }),
          ensureSidecarCore: async () => ({
            baseUrl: 'http://127.0.0.1:7420',
            token: 'aos_err_tok',
            keychainAccount: 'sidecar:default',
            hostId: 'host_err',
            hostName: '本机 Mac',
            port: 7420,
            pid: 8001,
            coreVersion: '1.0.0',
            dataDir: '/tmp/err',
            recoveredToken: false,
            keychainSaved: true,
          }),
          stopSidecarCore: async () => { stopCalls += 1; },
          retrySaveSidecarToken: async () => {},
          listenTaskLinkTargets: async () => {},
        });
        await runtime.boot();
        assert.equal(stopCalls, 1, `P1-06 (${mode}): failed post-ensure HTTP must stop Sidecar`);
        assert.equal(clearSidecarCalls, 0, `P1-07 (${mode}): must not clear sidecar keychain on ${mode}`);
        assert.equal(genericDeleteCalls, 0, `P1-07 (${mode}): must not call generic deleteToken`);
        assert.equal(registry.get('builtin-sidecar')?.revoked, false, `P1-07 (${mode}): must not mark sidecar revoked`);
        runtime.stop();
      }
    }

    // 4c. Path B：回环外部主机 /health 返回 503 时 switchHost 绝不继续发带 Bearer 的 /whoami；无 hostId 回环留空重连在 connect.ts 亦被拦截
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async () => 'aos_ext_secret',
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      registry.ensureInitializedEmpty();
      const ext = registry.upsertProfile({
        id: 'hp-ext-503',
        baseUrl: 'http://127.0.0.1:7420',
        hostId: 'host_ext_503',
        authKind: 'admin',
        keychainAccount: 'admin:http://127.0.0.1:7420',
      });
      let whoamiSent = false;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) return new Response('down', { status: 503 });
        if (String(url).endsWith('/api/v1/auth/whoami')) { whoamiSent = true; return Response.json({ kind: 'admin' }); }
        throw new Error(`unexpected ${url}`);
      };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: false, running: false }),
        ensureSidecarCore: async () => { throw new Error('unused'); },
        stopSidecarCore: async () => {},
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
      });
      await runtime.switchHost(ext);
      assert.equal(whoamiSent, false, 'Path B: switchHost must not send Bearer /whoami when loopback /health fails (503)');
      assert.ok(root.querySelector('[data-host-recovery="offline"]'));
      runtime.stop();

      // 无 hostId 回环 profile + /health 无 hostId + 留空令牌提交 → 被拦截且零 /whoami 请求
      const connectRoot = dom.window.document.createElement('div');
      const regUnbound = new HostRegistry({
        storage: makeMem().storage,
        loadToken: async () => 'aos_legacy_unbound',
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      regUnbound.ensureInitializedEmpty();
      regUnbound.upsertProfile({
        id: 'hp-unbound-loop',
        baseUrl: 'http://127.0.0.1:7420',
        authKind: 'admin',
        keychainAccount: 'admin:http://127.0.0.1:7420',
      });
      let sentUnboundWhoami = false;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) return Response.json({ ok: true });
        if (String(url).endsWith('/api/v1/auth/whoami')) { sentUnboundWhoami = true; return Response.json({ kind: 'admin' }); }
        throw new Error(`unexpected ${url}`);
      };
      renderConnect(connectRoot, () => { throw new Error('must not connect unbound loopback with blank token'); }, undefined, {
        registry: regUnbound,
        onProfileConnected: () => { throw new Error('must not connect'); },
      });
      connectRoot.querySelector('input[name="url"]').value = 'http://127.0.0.1:7420';
      connectRoot.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      assert.equal(sentUnboundWhoami, false, 'Path B: blank-token submit on unbound loopback must not send /whoami');
      assert.match(connectRoot.querySelector('.plate-error')?.textContent ?? '', /尚未绑定主机身份/);
    }

    // 4d. Path C-2 + C-3：子委派 SSE 走归属守卫（拒绝时零重连）+ 工厂大厅重启走 Supervisor 核验与端口迁移 rebound
    {
      const { App: FactoryApp } = await import('../desktop/src/ui/app.ts');
      const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');

      // Path C-3：FactoryApp.restartCoreFromSettings 在 Sidecar 模式下必须走 verifySidecarOwner，绝不信任公开 /health 提前放行
      const factoryRoot = dom.window.document.createElement('div');
      let factorySupChecks = 0;
      let factoryRestartingCalls = 0;
      let factoryReboundUrl = '';
      let factorySetupFetched = false;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, runtime: { pid: 9001, coreVersion: '1.0.0', schemaVersion: 72, managedBy: 'sidecar', startedAt: '2026-12-18T00:00:00Z' } });
        }
        if (String(url).endsWith('/api/v1/core/restart')) {
          return Response.json({ ok: true, restarting: true, managedBy: 'sidecar', previousPid: 9001 });
        }
        if (String(url).endsWith('/api/v1/setup')) {
          factorySetupFetched = true;
          return Response.json({});
        }
        return Response.json({});
      };
      const factoryApp = new FactoryApp(
        new CoreClient('http://127.0.0.1:7420', 'aos_factory_sc'),
        factoryRoot,
        () => {},
        undefined,
        {
          isLocalCore: () => true,
          verifySidecarBeforeConnect: async () => false,
          onSidecarRestarting: () => { factoryRestartingCalls += 1; },
          verifySidecarOwner: async () => {
            factorySupChecks += 1;
            return { running: true, pid: 9002, baseUrl: 'http://127.0.0.1:17420' };
          },
          onSidecarRebound: url => { factoryReboundUrl = url; },
        },
      );
      await factoryApp.restartCoreFromSettings(true);
      assert.ok(factorySupChecks >= 1, 'Path C-3: FactoryApp restart must verify via Rust Supervisor');
      assert.equal(factoryRestartingCalls, 1, 'Path C-3: FactoryApp restart must trigger onSidecarRestarting');
      assert.equal(factoryReboundUrl, 'http://127.0.0.1:17420', 'Path C-3: FactoryApp restart must propagate port rebound');
      assert.equal(factorySetupFetched, false, 'Path C-3: FactoryApp must not fetch authenticated /setup on rebound');
      factoryApp.stop();

      // Path C-2：CockpitApp.syncChildDelegationStream 在归属守卫拒绝时不发出带 Bearer 的子委派流请求
      const cockpitRoot = dom.window.document.createElement('div');
      let childStreamFetches = 0;
      let childVerifyCalls = 0;
      globalThis.fetch = async url => {
        if (String(url).includes('/cockpit/sessions/child-stage-1/stream')) {
          childStreamFetches += 1;
        }
        throw new Error(`unexpected ${url}`);
      };
      const fakeCockpit = new CockpitApp(
        new CoreClient('http://127.0.0.1:7420', 'aos_child_sc'),
        cockpitRoot,
        () => {},
        () => {},
        { projects: [], items: [], agents: [], sessionStream: true, latestEventSeq: 0 },
        undefined,
        undefined,
        { minRetryMs: 20, maxRetryMs: 40 },
        undefined,
        undefined,
        {
          verifySidecarBeforeConnect: async () => { childVerifyCalls += 1; return false; },
          onSidecarDisconnected: () => {},
        },
      );
      fakeCockpit.workbench = {
        open: true,
        activeTabId: 'delegation:del_1',
        tabs: [{ id: 'delegation:del_1', kind: 'delegation', delegationId: 'del_1', childStageId: 'child-stage-1', title: '子任务' }],
      };
      fakeCockpit.syncChildDelegationStream();
      await new Promise(r => setTimeout(r, 70));
      fakeCockpit.stop();
      assert.ok(childVerifyCalls >= 1, 'Path C-2: child delegation SSE must invoke verifySidecarBeforeConnect');
      assert.equal(childStreamFetches, 0, 'Path C-2: child delegation SSE must send ZERO Bearer requests when blocked');
    }
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.HTMLInputElement = prevGlobals.HTMLInputElement;
    globalThis.HTMLFormElement = prevGlobals.HTMLFormElement;
    globalThis.HTMLButtonElement = prevGlobals.HTMLButtonElement;
    globalThis.FormData = prevGlobals.FormData;
    globalThis.AbortController = prevGlobals.AbortController;
    globalThis.AbortSignal = prevGlobals.AbortSignal;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.fetch = prevGlobals.fetch;
    globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = prevGlobals.__ARMIL_DISABLE_AUTO_BOOT__;
    dom.window.close();
  }
});

test('CR-05 (终检 B 反例全覆盖): 无绑定快捷重连、手填令牌冲突、缓存 PID 偏差、同 tick 失效、托管设备态、在途取消单停机、500/mismatch、真实横幅连续失败与延迟深链', async () => {
  // 1. P1-01 / P1-07：异常的 managedSidecar + authKind=device 绝不被 DEVICE_TOKEN_REVOKED 误吊销，removeProfile 也绝不走通用 loadToken
  assert.equal(
    shouldRevokeCredentialFor401('DEVICE_TOKEN_REVOKED', { multiHost: true }, { authKind: 'device', managedSidecar: true }, false),
    false,
    'managedSidecar + device must NEVER be revoked by DEVICE_TOKEN_REVOKED',
  );
  {
    const mem = new Map();
    const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); }, removeItem: k => { mem.delete(k); } };
    const loadedAccounts = [];
    let clearSidecarCalls = 0;
    const reg = new HostRegistry({
      storage,
      loadToken: async a => { loadedAccounts.push(a); return 'aos_should_never_read'; },
      saveToken: async () => {},
      deleteToken: async () => {},
      clearSidecarCredential: async () => { clearSidecarCalls += 1; },
    });
    reg.ensureInitializedEmpty();
    reg.upsertProfile({
      id: 'builtin-sidecar',
      baseUrl: 'http://127.0.0.1:7420',
      authKind: 'device',
      managedSidecar: true,
      keychainAccount: 'sidecar:default',
    });
    await reg.removeProfile('builtin-sidecar');
    assert.deepEqual(loadedAccounts, [], 'removeProfile on managedSidecar+device must NEVER call generic loadToken');
    assert.equal(clearSidecarCalls, 1, 'removeProfile on managedSidecar+device must use clearSidecarCredential');
  }

  // 2. DOM + createDesktopRuntime 综合反例覆盖
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLFormElement: globalThis.HTMLFormElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    FormData: globalThis.FormData,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    __ARMIL_DISABLE_AUTO_BOOT__: globalThis.__ARMIL_DISABLE_AUTO_BOOT__,
  };
  globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = true;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLFormElement = dom.window.HTMLFormElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.FormData = dom.window.FormData;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.AbortSignal = dom.window.AbortSignal;
  globalThis.localStorage = dom.window.localStorage;

  try {
    const { createDesktopRuntime } = await import('../desktop/src/main.ts');
    const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
    const makeMem = () => {
      const m = new Map();
      return { map: m, storage: { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: k => { m.delete(k); } } };
    };

    // 2a. Path B：已保存无 hostId 回环非 legacy 主机快捷切换必须被拦在 /whoami 之前
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async () => 'aos_unbound_saved',
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      registry.ensureInitializedEmpty();
      const unbound = registry.upsertProfile({
        id: 'hp-unbound-quick',
        baseUrl: 'http://127.0.0.1:7420',
        authKind: 'admin',
        keychainAccount: 'admin:http://127.0.0.1:7420',
      });
      let authedWhoami = 0;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) return Response.json({ ok: true });
        if (String(url).endsWith('/api/v1/auth/whoami')) { authedWhoami += 1; return Response.json({ kind: 'admin' }); }
        throw new Error(`unexpected ${url}`);
      };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: false, running: false }),
        ensureSidecarCore: async () => { throw new Error('unused'); },
        stopSidecarCore: async () => {},
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
      });
      await runtime.switchHost(unbound);
      assert.equal(authedWhoami, 0, 'Path B: unbound non-legacy saved loopback profile must NOT send Bearer /whoami');
      assert.ok(root.querySelector('[data-host-recovery="host_mismatch"]'));
      runtime.stop();
    }

    // 2b. Path B：手填外部令牌指向正运行 Sidecar 的回环端口 → connect.ts 与 host-switcher.ts 均在 /whoami 前拦截
    {
      let whoamiSent = 0;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_sc', runtime: { managedBy: 'sidecar', pid: 5555 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          whoamiSent += 1;
          return Response.json({ kind: 'admin', hostId: 'host_sc' });
        }
        throw new Error(`unexpected ${url}`);
      };
      const reg = new HostRegistry({
        storage: makeMem().storage,
        loadToken: async () => undefined,
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      reg.ensureInitializedEmpty();

      // connect.ts 手填令牌
      const cRoot = dom.window.document.createElement('div');
      renderConnect(cRoot, () => { throw new Error('must not connect'); }, undefined, {
        registry: reg,
        onProfileConnected: () => { throw new Error('must not connect'); },
      });
      cRoot.querySelector('input[name="url"]').value = 'http://127.0.0.1:7420';
      cRoot.querySelector('input[name="token"]').value = 'aos_manual_external_token';
      cRoot.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      assert.equal(whoamiSent, 0, 'connect.ts manual token submit must NOT send Bearer to Sidecar port');
      assert.match(cRoot.querySelector('.plate-error')?.textContent ?? '', /内置核心运行/);

      // host-switcher.ts 手填令牌
      const dlg = openAddRemoteHostDialog({
        registry: reg,
        initialMode: 'token',
        initialEndpoint: 'http://127.0.0.1:7420',
        fetchImpl: globalThis.fetch,
        onConnected: () => { throw new Error('must not connect'); },
      });
      const tokInput = dom.window.document.querySelector('input[name="token"]');
      tokInput.value = 'aos_manual_external_token';
      tokInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      dom.window.document.querySelector('[data-hs-add-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      assert.equal(whoamiSent, 0, 'host-switcher.ts manual token submit must NOT send Bearer to Sidecar port');
      assert.match(dom.window.document.querySelector('.hs-error')?.textContent ?? '', /内置核心运行/);
      dlg.close();
    }

    // 2c. Path C-4：缓存 PID 偏差（缓存 7001、重启实际 previousPid=7002）+ 同 tick 调用 whoami 后立即 showConnectScreen 零发包
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({
        storage: mem.storage,
        loadToken: async () => undefined,
        saveToken: async () => {},
        deleteToken: async () => {},
      });
      registry.ensureInitializedEmpty();
      registry.upsertProfile({
        id: 'builtin-sidecar',
        baseUrl: 'http://127.0.0.1:7420',
        hostId: 'host_drift',
        authKind: 'admin',
        managedSidecar: true,
        keychainAccount: 'sidecar:default',
      });

      let supervisorRunning = true;
      let supervisorPid = 7002;
      let capturedClient = null;
      let capturedHostCtx = null;
      let authedFetchCount = 0;
      let trackAuthed = false;
      globalThis.fetch = async (url, init) => {
        const auth = init?.headers?.authorization ?? init?.headers?.Authorization;
        if (trackAuthed && auth) authedFetchCount += 1;
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_drift', capabilities: { multiHost: true, coreRestart: true }, runtime: { managedBy: 'sidecar', pid: supervisorPid, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          return Response.json({ kind: 'admin', actor: 'owner', hostId: 'host_drift', hostName: '本机 Mac', protocolVersion: 2 });
        }
        if (String(url).endsWith('/api/v1/core/restart')) {
          return Response.json({ ok: true, restarting: true, managedBy: 'sidecar', previousPid: 7002 });
        }
        return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
      };

      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => true,
        hasPersistedCoreUrl: () => true,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: true, running: supervisorRunning, baseUrl: supervisorRunning ? 'http://127.0.0.1:7420' : undefined, pid: supervisorRunning ? supervisorPid : undefined }),
        ensureSidecarCore: async () => ({
          baseUrl: 'http://127.0.0.1:7420',
          token: 'aos_drift_tok',
          keychainAccount: 'sidecar:default',
          hostId: 'host_drift',
          hostName: '本机 Mac',
          port: 7420,
          pid: 7001, // 模拟缓存 PID 停留在 7001，但实际运行已为 7002
          coreVersion: '1.0.0',
          dataDir: '/tmp/drift',
          recoveredToken: false,
          keychainSaved: true,
        }),
        stopSidecarCore: async () => {},
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
        createCockpitApp: (client, _m, _s, _f, _d, _n, hostContext) => {
          capturedClient = client;
          capturedHostCtx = hostContext;
          return { start: async () => {}, stop: () => {}, focusTask: () => {}, showHostNotice: () => {} };
        },
      });
      await runtime.boot();

      // 触发 restartAndWaitForCore：previousHealth 缓存 7001，但 restartCore 响应权威 previousPid=7002
      // 注意：将断言记录到外层变量并在 restartAndWaitForCore 外断言，防止被 verifySidecarOwner().catch(() => null) 吞掉！
      let phaseReportedPid;
      let firstPollUnlocked;
      let pollCount = 0;
      const restartOutcome = await restartAndWaitForCore({
        client: capturedClient,
        force: true,
        previousHealth: { ok: true, runtime: { pid: 7001 } },
        pollIntervalMs: 10,
        timeoutMs: 500,
        verifySidecarOwner: async () => {
          pollCount += 1;
          if (pollCount === 1) {
            firstPollUnlocked = await capturedHostCtx.verifySidecarBeforeConnect(true);
            return { running: true, baseUrl: 'http://127.0.0.1:7420', pid: 7002 };
          }
          supervisorPid = 7003;
          return { running: true, baseUrl: 'http://127.0.0.1:7420', pid: 7003 };
        },
        onPhase: (phase, meta) => {
          if (phase === 'polling') {
            phaseReportedPid = meta?.previousPid;
            capturedHostCtx.onSidecarRestarting(meta?.previousPid ?? 7001);
          }
        },
      });
      assert.equal(phaseReportedPid, 7002, 'onPhase(polling) must forward authoritative res.previousPid=7002');
      assert.equal(firstPollUnlocked, false, 'stale cached 7001 must NOT allow actual old PID 7002 to unlock');
      assert.equal(restartOutcome.outcome, 'restarted');
      assert.equal(await capturedHostCtx.verifySidecarBeforeConnect(true), true, 'new PID 7003 must unlock restarting gate');

      // 重启超时后调用 onSidecarRestartEnded 回落为 needs_verify：Supervisor 报告离线时仍拒发凭据，确认存活后恢复不死锁
      capturedHostCtx.onSidecarRestarting(7003);
      assert.equal(await capturedHostCtx.verifySidecarBeforeConnect(true), false, 'restarting must block same PID 7003');
      capturedHostCtx.onSidecarRestartEnded();
      supervisorRunning = false;
      trackAuthed = true;
      authedFetchCount = 0;
      await assert.rejects(() => capturedClient.whoami(), /暂停发送凭据/);
      assert.equal(authedFetchCount, 0, 'needs_verify after restart timeout must still block Bearer while Supervisor reports offline');
      supervisorRunning = true;
      const recoveredWho = await capturedClient.whoami();
      assert.equal(recoveredWho.kind, 'admin', 'after restart timeout, verified live Supervisor must allow retry without deadlock');

      // 同 tick 发起 whoami() 后立刻进入重启态 → 必须在 await 守卫恢复后复核 ready 态并零发包
      authedFetchCount = 0;
      const inflightRestart = capturedClient.whoami();
      capturedHostCtx.onSidecarRestarting(7003);
      await assert.rejects(() => inflightRestart, /暂停发送凭据/);
      assert.equal(authedFetchCount, 0, 'Path C-4: same-tick onSidecarRestarting must prevent in-flight whoami from calling fetch');

      // 恢复到新 PID 7004 后再测同 tick 发起 whoami() + 立刻 showConnectScreen() → 零发包
      supervisorPid = 7004;
      assert.equal(await capturedHostCtx.verifySidecarBeforeConnect(true), true);
      authedFetchCount = 0;
      const inflight = capturedClient.whoami();
      runtime.showConnectScreen();
      await assert.rejects(() => inflight, /连接已失效/);
      assert.equal(authedFetchCount, 0, 'Path C-4: same-tick showConnectScreen must prevent in-flight whoami from calling fetch');
      runtime.stop();
    }

    // 2d. P1-06：启动未完成时 showConnectScreen 仅停机一次 + /cockpit 500 与 host_mismatch 均停机一次
    {
      // 在途 openSidecarCore 被 showConnectScreen 取消 → stopSidecarCore 精确调用 1 次（绝不重复两次）
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({ storage: mem.storage, loadToken: async () => undefined, saveToken: async () => {}, deleteToken: async () => {} });
      registry.ensureInitializedEmpty();
      let resolveEnsure;
      let stopCalls = 0;
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => false,
        hasPersistedCoreUrl: () => false,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: true, running: false }),
        ensureSidecarCore: () => new Promise(r => { resolveEnsure = r; }),
        stopSidecarCore: async () => { stopCalls += 1; },
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: async () => {},
      });
      const bootPromise = runtime.boot();
      await new Promise(r => setTimeout(r, 20));
      runtime.showConnectScreen();
      assert.equal(stopCalls, 1, 'showConnectScreen during in-flight ensure must stop once');
      resolveEnsure({
        baseUrl: 'http://127.0.0.1:7420',
        token: 'aos_cancelled_tok',
        keychainAccount: 'sidecar:default',
        hostId: 'host_cancel',
        hostName: '本机 Mac',
        port: 7420,
        pid: 8801,
        coreVersion: '1.0.0',
        dataDir: '/tmp/cancel',
        recoveredToken: false,
        keychainSaved: true,
      });
      await bootPromise;
      assert.equal(stopCalls, 1, 'P1-06: cancelled openSidecarCore must NOT invoke stopSidecarCore a second time');
      runtime.stop();

      // /cockpit 500 与 host_mismatch 各停机一次
      for (const failMode of ['cockpit_500', 'host_mismatch']) {
        const root2 = dom.window.document.createElement('div');
        const mem2 = makeMem();
        const reg2 = new HostRegistry({ storage: mem2.storage, loadToken: async () => undefined, saveToken: async () => {}, deleteToken: async () => {} });
        reg2.ensureInitializedEmpty();
        let stops = 0;
        globalThis.fetch = async url => {
          if (String(url).endsWith('/api/v1/health')) {
            return Response.json({ ok: true, hostId: failMode === 'host_mismatch' ? 'host_wrong' : 'host_ok', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 8901 } });
          }
          if (String(url).endsWith('/api/v1/auth/whoami')) {
            return Response.json({ kind: 'admin', actor: 'owner', hostId: failMode === 'host_mismatch' ? 'host_wrong' : 'host_ok', hostName: '本机 Mac', protocolVersion: 2 });
          }
          if (String(url).includes('/api/v1/cockpit')) {
            return new Response('{"error":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } });
          }
          return Response.json({});
        };
        const rt2 = createDesktopRuntime(root2, {
          registry: reg2,
          hasPersistedSavedHosts: () => false,
          hasPersistedCoreUrl: () => false,
          loadLegacyToken: async () => undefined,
          getSidecarCoreStatus: async () => ({ available: true, running: false }),
          ensureSidecarCore: async () => ({
            baseUrl: 'http://127.0.0.1:7420',
            token: 'aos_fail_tok',
            keychainAccount: 'sidecar:default',
            hostId: 'host_ok',
            hostName: '本机 Mac',
            port: 7420,
            pid: 8901,
            coreVersion: '1.0.0',
            dataDir: '/tmp/fail',
            recoveredToken: false,
            keychainSaved: true,
          }),
          stopSidecarCore: async () => { stops += 1; },
          retrySaveSidecarToken: async () => {},
          listenTaskLinkTargets: async () => {},
        });
        await rt2.boot();
        assert.equal(stops, 1, `P1-06 (${failMode}): Sidecar must stop exactly once`);
        rt2.stop();
      }
    }

    // 2e. P1-07：真实 CockpitApp 钥匙串保存失败横幅连续两次相同失败，按钮绝不卡在「保存中…」
    {
      const cRoot = dom.window.document.createElement('div');
      let retryAttempts = 0;
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_kc', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 9101, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
      };
      const cockpit = new CockpitApp(
        new CoreClient('http://127.0.0.1:7420', 'aos_kc_tok'),
        cRoot,
        () => {},
        () => {},
        { projects: [], items: [], agents: [], latestEventSeq: 0 },
        undefined,
        undefined,
        { pollIntervalMs: 60_000, reconcileIntervalMs: 60_000 },
        undefined,
        undefined,
        {
          sidecarKeychainUnsaved: true,
          onRetrySaveSidecarToken: async () => {
            retryAttempts += 1;
            throw new Error('User canceled keychain access');
          },
        },
      );
      await cockpit.start();
      const btn1 = cRoot.querySelector('[data-retry-sidecar-keychain]');
      assert.ok(btn1, 'keychain unsaved banner retry button must render');
      btn1.click();
      await new Promise(r => setTimeout(r, 30));
      const btn2 = cRoot.querySelector('[data-retry-sidecar-keychain]');
      assert.ok(btn2);
      assert.equal(btn2.disabled, false, 'after 1st failure retry button must be re-enabled');
      assert.equal(btn2.textContent, '重试保存至钥匙串');

      // 连续第二次触发完全相同的错误
      btn2.click();
      await new Promise(r => setTimeout(r, 30));
      const btn3 = cRoot.querySelector('[data-retry-sidecar-keychain]');
      assert.ok(btn3);
      assert.equal(retryAttempts, 2, '2nd consecutive identical failure must invoke retry callback');
      assert.equal(btn3.disabled, false, 'after 2nd identical failure retry button must NOT be stuck disabled');
      assert.equal(btn3.textContent, '重试保存至钥匙串', 'after 2nd identical failure button label must NOT be stuck on 保存中…');
      cockpit.stop();
    }

    // 2f. P2：延迟无 hostId 深链竞态（监听回调在 350ms 到达、ensureSidecarCore 在 410ms 完成）→ 焦点目标仍必须被正确消费
    {
      const root = dom.window.document.createElement('div');
      const mem = makeMem();
      const registry = new HostRegistry({ storage: mem.storage, loadToken: async () => undefined, saveToken: async () => {}, deleteToken: async () => {} });
      const focused = [];
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_dl_late', capabilities: { multiHost: true }, runtime: { managedBy: 'sidecar', pid: 9201, coreVersion: '1.0.0', schemaVersion: 72 } });
        }
        if (String(url).endsWith('/api/v1/auth/whoami')) {
          return Response.json({ kind: 'admin', actor: 'owner', hostId: 'host_dl_late', hostName: '本机 Mac', protocolVersion: 2 });
        }
        return Response.json({ projects: [], items: [], agents: [], latestEventSeq: 0 });
      };
      const runtime = createDesktopRuntime(root, {
        registry,
        hasPersistedSavedHosts: () => false,
        hasPersistedCoreUrl: () => false,
        loadLegacyToken: async () => undefined,
        getSidecarCoreStatus: async () => ({ available: true, running: false }),
        ensureSidecarCore: () => new Promise(resolve => {
          setTimeout(() => resolve({
            baseUrl: 'http://127.0.0.1:7420',
            token: 'aos_late_dl_tok',
            keychainAccount: 'sidecar:default',
            hostId: 'host_dl_late',
            hostName: '本机 Mac',
            port: 7420,
            pid: 9201,
            coreVersion: '1.0.0',
            dataDir: '/tmp/late-dl',
            recoveredToken: false,
            keychainSaved: true,
          }), 110);
        }),
        stopSidecarCore: async () => {},
        retrySaveSidecarToken: async () => {},
        listenTaskLinkTargets: onTarget => new Promise(resolve => {
          setTimeout(() => {
            onTarget({ kind: 'session', workItemId: 'wi-delayed-350' });
            resolve();
          }, 350);
        }),
        createCockpitApp: () => ({
          start: async () => {},
          stop: () => {},
          focusTask: id => { focused.push(id); },
          showHostNotice: () => {},
        }),
      });
      await runtime.boot();
      assert.deepEqual(focused, ['wi-delayed-350'], 'P2: delayed un-scoped deep link arriving during ensureSidecarCore must still focus target');
      runtime.stop();
    }
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.HTMLInputElement = prevGlobals.HTMLInputElement;
    globalThis.HTMLFormElement = prevGlobals.HTMLFormElement;
    globalThis.HTMLButtonElement = prevGlobals.HTMLButtonElement;
    globalThis.FormData = prevGlobals.FormData;
    globalThis.AbortController = prevGlobals.AbortController;
    globalThis.AbortSignal = prevGlobals.AbortSignal;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.fetch = prevGlobals.fetch;
    globalThis.__ARMIL_DISABLE_AUTO_BOOT__ = prevGlobals.__ARMIL_DISABLE_AUTO_BOOT__;
    dom.window.close();
  }
});
