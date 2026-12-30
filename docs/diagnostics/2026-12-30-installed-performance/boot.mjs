// Launch only a disposable copy of the installed *runtime*, never the user's service.
// Usage: node boot.mjs "$HOME/Applications/Armil.app/Contents/Resources/core"
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const base = realpathSync(process.argv[2]);
const bundled = name => pathToFileURL(join(base, 'dist/task-center', name + '.js')).href;
const { openDatabase } = await import(bundled('db'));
const { TaskStore } = await import(bundled('store'));
const elapsed = t => Math.round((performance.now() - t) * 10) / 10;
const sidebar = 'cockpit?history=summary&limit=10&view=sidebar&archivedLimit=20';
const poll = process.argv.includes('--poll');
const tracing = poll || process.argv.includes('--trace-git');
const profile = process.argv.includes('--phases');
const study = process.argv.includes('--startup');
const pair = process.argv.indexOf('--pair');
if (pair >= 0) assert.ok(!profile && !tracing && !study);
assert.ok([profile, tracing, study].filter(Boolean).length <= 1, 'Run --phases, --startup and Git tracing separately.');
const startup = study ? await (await import('./startup.mjs')).startupStudy(base, bundled) : null;

// Only for a trusted 1.3.4 bundle. Insert clocks in a temporary entry file;
// keep the installed imports, execution order, callbacks and checks intact.
function timedEntry(root, original) {
  const marks = [
    ['config', 'const sidecarManaged ='],
    ['database', 'const { db, backupPath } ='],
    ['lockTokenPrune', 'const owner ='],
    ['projects', 'const projectRegistry ='],
    ['accounts', 'const engineAccounts ='],
    ['catalogs', 'const cliScanner ='],
    ['executor', 'const executor ='],
    ['orphans', 'const cleaned = await executor.reconcileOrphans'],
    ['services', 'const scheduler ='],
    ['http', 'const server = createTaskCenterServer'],
    ['listen', 'server.listen(config.listen.port'],
    ['scheduler', 'scheduler.start();'],
    ['engineStart', 'if (modelCatalog || skillCatalog)'],
    ['untilCallback', 'retention.start();'],
    ['inCallback', 'const scheme = config.listen.tls'],
    ['end', 'writeSecretFileAtomic(sidecarReadyFile'],
  ];
  let source = readFileSync(original, 'utf8')
    .replace("import 'dotenv/config'", () => 'import ' + JSON.stringify(pathToFileURL(join(base, 'node_modules/dotenv/config.js')).href))
    .replace(/from '\.\/([\w-]+)\.js'/g, (_, name) => 'from ' + JSON.stringify(bundled(name)));
  const prelude = `import { writeFileSync as saveTimes } from 'node:fs';
const times = {};
let last = 0, section = 'beforeMain';
function measure(name) {
  const now = performance.now();
  times[section] = Math.round((now - last) * 10) / 10;
  section = name;
  last = now;
  if (name === 'end') saveTimes('durations.json', JSON.stringify(times));
}
`;
  for (const [key, needle] of marks) {
    assert.equal(source.split(needle).length, 2, 'Incompatible bundle at ' + key);
    source = source.replace(needle, () => 'measure("' + key + '");\n' + needle);
  }
  const entry = join(root, 'timed.mjs');
  writeFileSync(entry, prelude + source);
  return entry;
}

async function sample(mode, variant, runtime = base) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'armil-boot-')));
  const dataDir = join(root, 'data'), worktreeDir = join(root, 'wt');
  const readyFile = join(root, 'ready.json'), config = join(root, 'config.json');
  const env = { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  const trace = join(root, 'git.trace'), phases = {};
  let seen = 0;
  function mark(phase) {
    if (!tracing) return;
    const lines = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(x => x.includes('built-in: git ')) : [];
    const counts = {};
    for (const line of lines.slice(seen)) {
      const key = line.match(/built-in: git (rev-parse|branch|for-each-ref|remote|worktree|status)\b/)?.[1] ?? 'other';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    phases[phase] = counts;
    seen = lines.length;
  }
  let child, stopped;
  try {
    mkdirSync(dataDir);
    mkdirSync(worktreeDir);
    const projects = mode === 'empty' ? [] : ['a', 'b', 'c', 'd'].map(id => {
      const workspaceDir = join(root, id);
      mkdirSync(workspaceDir);
      if (mode === 'git') execFileSync('git', ['init', '--quiet', workspaceDir], { env, cwd: root });
      return { id, name: id, workspaceDir, maxConcurrency: 4 };
    });
    if (projects.length) {
      const { db } = openDatabase(join(dataDir, 'task-center.db'));
      try {
        const store = new TaskStore(db);
        for (let i = 0; i < 121; i++) {
          const item = store.createWorkItem({ projectId: projects[i % 4].id, template: 'session', title: 'test-' + i, goal: 'offline' });
          const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 600000, 'local-agy');
          assert.ok(store.completeStage(stage, 'probe', 'ok'));
          if (i >= 104) store.archiveSessionWorkItem(item.id, true, 'probe');
        }
        startup?.prepare({ root, dataDir, worktreeDir, store, projects });
      } finally { db.close(); }
    }
    const port = await new Promise((resolve, reject) => {
      const socket = createServer();
      socket.once('error', reject).listen(0, '127.0.0.1', () => {
        const p = socket.address().port;
        socket.close(() => resolve(p));
      });
    });
    writeFileSync(config, JSON.stringify({ executor: 'local', dataDir, listen: { host: '127.0.0.1', port },
      local: { worktreeDir }, concurrency: { global: 4 }, projects, agents: [] }));
    const original = join(runtime, 'dist/task-center/main.js');
    const entry = startup ? startup.entry(root, variant) : profile ? timedEntry(root, original) : original;
    const nonce = randomBytes(16).toString('hex');
    const start = performance.now();
    child = spawn(join(runtime, 'bin/node'), [entry], { cwd: root, stdio: 'ignore',
      env: { ...env, ...(tracing ? { GIT_TRACE: trace } : {}),
        TASK_CENTER_CONFIG: config, ARMIL_MANAGED_BY: 'sidecar', ARMIL_LISTEN_PORT: String(port),
        ARMIL_SIDECAR_READY_FILE: readyFile, ARMIL_SIDECAR_INSTANCE_NONCE: nonce } });
    stopped = new Promise(resolve => child.once('close', resolve));
    while (!existsSync(readyFile) && child.exitCode === null && elapsed(start) < 10000) await delay(10);
    assert.ok(existsSync(readyFile), 'sidecar failed to report ready');
    const ready = elapsed(start);
    mark('ready');
    assert.equal(statSync(readyFile).mode & 0o777, 0o600);
    const h = JSON.parse(readFileSync(readyFile, 'utf8'));
    assert.ok(h.pid === child.pid && h.nonce === nonce && h.port === port && h.dataDir === dataDir && h.bootstrapToken);
    const get = async (path, auth = true) => {
      const t = performance.now();
      const res = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        ...(auth ? { headers: { authorization: 'Bearer ' + h.bootstrapToken } } : {}),
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      return { data, ms: elapsed(t) };
    };
    const health = await get('health', false);
    assert.ok(health.data.runtime.pid === child.pid && h.hostId && health.data.hostId === h.hostId);
    const who = await get('auth/whoami');
    assert.equal(who.data.kind, 'admin');
    mark('handshake');
    const list = await get(sidebar);
    const total = elapsed(start);
    mark('sidebar');
    assert.equal(list.data.items.length, projects.length ? 121 : 0);
    assert.equal(list.data.projects.filter(p => p.isGitRepo).length, mode === 'git' ? 4 : 0);
    if (startup) {
      const checks = await startup.check(root, variant, port, list.data, get, start);
      return { variant, ready, health: health.ms, who: who.ms, sidebar: list.ms, total, ...checks };
    }
    const hit = await get(sidebar);
    assert.equal(hit.data.items.length, list.data.items.length);
    if (pair >= 0) {
      const t = performance.now();
      const check = await get('health', false);
      assert.ok(check.data.runtime.pid === child.pid && check.data.hostId === h.hostId);
      assert.equal((await get('auth/whoami')).data.kind, 'admin');
      const again = await get(sidebar);
      const reconnect = elapsed(t);
      assert.equal(again.data.items.length, 121);
      assert.equal(again.data.projects.filter(p => p.isGitRepo).length, 4);
      return { ready, health: health.ms, who: who.ms, sidebar: list.ms, total, repeat: hit.ms, reconnect };
    }
    mark('repeat');
    if (poll) {
      // Use real elapsed time, not a mocked clock or a manually invalidated cache.
      const samples = [{ afterMs: 0, ms: list.ms, immediateRepeatMs: hit.ms }];
      for (let i = 1; i <= 3; i++) {
        await delay(15100);
        mark('between' + i);
        const afterMs = Math.round((elapsed(start) - total) * 10) / 10;
        const next = await get(sidebar);
        mark('poll' + i);
        const again = await get(sidebar);
        mark('repeat' + i);
        assert.equal(next.data.items.length, 121);
        assert.equal(again.data.items.length, 121);
        samples.push({ afterMs, ms: next.ms, immediateRepeatMs: again.ms });
      }
      return { mode, samples, phases };
    }
    if (tracing) return { mode, phases };
    if (profile) return { mode, ready, durations: JSON.parse(readFileSync(join(root, 'durations.json'), 'utf8')) };
    return { mode, ready, health: health.ms, who: who.ms, sidebar: list.ms, total, repeat: hit.ms };
  } finally {
    if (child?.exitCode === null) child.kill('SIGTERM');
    await stopped;
    rmSync(root, { recursive: true, force: true });
  }
}

if (pair >= 0) {
  const roots = { stock: base, candidate: realpathSync(process.argv[pair + 1]) };
  const n = Number(process.env.ARMIL_PROBE_REPEATS ?? '100');
  assert.ok(Number.isSafeInteger(n) && n > 0);
  for (let i = 0; i < n; i++) {
    const record = { i };
    const order = Object.keys(roots);
    for (const key of i % 2 ? order.reverse() : order) {
      try { record[key] = await sample('git', undefined, roots[key]); }
      catch (err) { record[key] = { error: err.name, code: err.code }; process.exitCode = 1; }
    }
    console.log(JSON.stringify(record));
  }
} else {
  const results = [];
  for (let i = 0; i < (tracing ? 1 : 6); i++) {
    if (startup) {
      const variants = ['baseline', 'prebuilt', 'display', 'defer'];
      for (const key of i % 2 ? variants.reverse() : variants) results.push(await sample('git', key));
      continue;
    }
    const order = poll ? ['git'] : ['empty', 'directory', 'git'];
    for (const mode of i % 2 ? order.reverse() : order) results.push(await sample(mode));
  }
  console.log(JSON.stringify(results));
}
