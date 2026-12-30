// Usage: PLAYWRIGHT_CORE=... node journey.mjs <signed app's core> <matching source root> [--parallel] [--short] [--off] [--evict]
// The synthetic CLI writes to a private temp dir only. Uses the packaged HTTP implementation directly, not the user's live server.
// Optional separate soak: node --expose-gc journey.mjs ... --parallel --residency (never mix its samples with timing batches).
// Optional separate breakdown: node journey.mjs ... --parallel --timeline (not part of the throughput comparison).
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE);
const base = realpathSync(process.argv[2]), ui = realpathSync(process.argv[3]);
const n = Number(process.env.ARMIL_PROBE_REPEATS || 2);
const concurrency = process.argv.includes('--parallel') ? 4 : 1;
const long = !process.argv.includes('--short');
const enabled = !process.argv.includes('--off');
const evict = process.argv.includes('--evict');
const residency = process.argv.includes('--residency') ? [] : undefined;
const tracing = process.argv.includes('--timeline');
if (tracing) assert.ok(long && enabled && !evict && !residency);
if (residency) assert.equal(typeof globalThis.gc, 'function', 'run this probe separately with --expose-gc');
assert.ok(Number.isInteger(n) && n > 0 && n <= 200);
const load = name => import(pathToFileURL(join(base, 'dist/task-center', name + '.js')).href);
const { openDatabase } = await load('db');
const { TaskStore } = await load('store');
const { AdminTokenStore } = await load('auth');
const { LocalStageExecutor } = await load('local-executor');
const { createTaskCenterServer } = await load('http');
const { AttemptInbox } = await load('live-input');
const { agyPromptLine } = await load('agy-live');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'armil-journey-')));
const bin = require.resolve('esbuild/bin/esbuild', { paths: [require.resolve('tsx')] });
const script = fileURLToPath(new URL('./journey-page.mjs', import.meta.url));
const scriptText = execFileSync(bin, [script, '--bundle', '--platform=browser', '--log-level=error'], {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, NODE_PATH: [ui, resolve('desktop/node_modules')].join(':') },
});
const css = ['styles.css', 'cockpit.css'].map(f => readFileSync(join(ui, 'desktop/src', f), 'utf8')).join('\n');
const browser = await chromium.launch({ headless: true });
const relay = fork(new URL('./journey-relay.mjs', import.meta.url), [], { env: { HOME: root }, execArgv: [] });
await once(relay, 'message');
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.HOME = root;
const { db } = openDatabase(join(root, 'fixture.db'));
const store = new TaskStore(db);
const tokens = new AdminTokenStore(db), token = tokens.issue();
const executor = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt'), env: { HOME: root } });
const agent = { id: 'local-agy', engine: 'agy', model: 'default', role: 'Antigravity', projects: ['p'], capabilities: ['develop'] };
const worktree = join(root, 'repo');
const server = createTaskCenterServer({ store, tokens, liveInput: executor,
  projects: [{ id: 'p', name: '示例项目', workspaceDir: worktree, maxConcurrency: 4 }],
  cockpit: { executor, agents: [agent], projectId: 'p', projectIds: ['p'] } });
const row = obj => JSON.stringify(obj) + '\n';
const write = (path, value) => writeFileSync(path, row(value), { mode: 0o600 });
const chunk = (text, sessionUpdate = 'agent_message_chunk') => row({ jsonrpc: '2.0', method: 'session/update',
  params: { sessionId: 'fixture', update: { sessionUpdate, content: { type: 'text', text } } } });
const end = seq => chunk('\n已核对第' + seq + '轮\n状态：完成') + row({ jsonrpc: '2.0', id: seq, result: { stopReason: 'end_turn' } });
const ms = x => Math.round(x * 10) / 10;
const history = [];
const loop = monitorEventLoopDelay({ resolution: 10 });
try {
  mkdirSync(worktree);
  const git = (...args) => execFileSync('git', args, { cwd: worktree, stdio: 'ignore' });
  git('init', '--quiet');
  const files = long ? 705 : 2;
  for (let i = 0; i < files; i++) writeFileSync(join(worktree, i + '.txt'), ('test-' + i + '\n').repeat(512));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const fixtures = [];
  const message = chunk('旧片段');
  const filler = chunk('x'.repeat(16200), 'session_info_update').repeat(64);
  for (let i = 0; i < concurrency; i++) {
    const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '演示流程 ' + (i+1), goal: 'offline',
      collaboration: { enabled, version: 3, processEnabled: enabled, strategy: 'auto' }, requestedAgents: { develop: agent.id } });
    const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 3600000, agent.id);
    const dir = join(root, 'control', stage.id + '-a1');
    const inbox = new AttemptInbox(dir);
    const log = join(root, 'logs', stage.id, 'attempt-1.log');
    mkdirSync(join(root, 'logs', stage.id), { recursive: true });
    write(join(dir, 'local.json'), { engine: 'agy', isGitRepo: true, worktree, controlDir: dir, agentId: agent.id,
      collaborationEnabled: enabled, collabHintInjected: enabled, sessionId: 'fixture',
      startedAt: new Date().toISOString(), permissionMode: 'default' });
    write(join(dir, 'agy.json'), { ready: true, sessionId: 'fixture' });
    inbox.send(id => agyPromptLine(id, 'fixture', '准备'), { text: '准备', kind: 'prompt', method: 'session/prompt' });
    writeFileSync(log, long ? message : '');
    if (long) for (let k = 0; k < 64; k++) appendFileSync(log, filler);
    const offsets = { 1: statSync(log).size };
    write(join(dir, 'receipts', 'ack.json'), { seq: 1, offsets });
    appendFileSync(log, end(1));
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.route(url + '/offline', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>' + css + '</style><body><div id="app"></div></body></html>' }));
    await page.route(url + '/fonts/**', route => {
      const name = new URL(route.request().url()).pathname.split('/').at(-1);
      if (!/^[\w.-]+\.woff2$/.test(name)) return route.abort();
      return route.fulfill({ path: join(ui, 'desktop/src/fonts', name), contentType: 'font/woff2' });
    });
    await page.goto(url + '/offline');
    await page.addScriptTag({ content: scriptText });
    fixtures.push({ item, stage, inbox, dir, log, offsets, page });
  }
  const timeline = tracing ? (await import('./journey-timeline.mjs')).traceInputs({ server, executor, store, fixtures, AttemptInbox }) : undefined;
  relay.on('message', event => {
    const f = fixtures.find(x => x.stage.id === event.id);
    f.offsets = event.offsets;
    f.timing = event;
    executor.notifySessionChange(event.id, { immediate: true });
  });
  let firstBytes, duration = 0, cpuMs = 0, maxClockSkew = 0;
  for (let i = 0; i < n; i++) {
    const seq = i + 2;
    const snap = await (await fetch(url + '/api/v1/cockpit?history=summary&view=sidebar&limit=10', {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000),
    })).json();
    assert.ok(snap.items.length === concurrency && snap.items.every(x => x.session.summaryOnly));
    await Promise.all(fixtures.map(async f => {
      await f.page.evaluate(args => globalThis.prepare(args), { snapshot: snap, token, id: f.item.id, seq, tracing });
      appendFileSync(f.log, chunk('tick', 'session_info_update'));
      firstBytes ??= statSync(f.log).size;
      f.timing = undefined;
      relay.send({ root, id: f.stage.id, seq, offsets: f.offsets, update: chunk('本轮进度' + seq + '已可见'), tracing });
    }));
    if (evict) {
      // Deliberately drop only synthetic in-memory replay entries, not OS filesystem caches.
      for (const f of fixtures) {
        executor.sessionCache.delete(f.stage.id);
        executor.evictAttemptReplayCacheForStage(f.stage.id);
        assert.equal(executor.attemptReplayCache.has(f.dir), false, 'pinned replay was not evicted');
      }
    }
    const cpu = process.cpuUsage();
    loop.enable();
    const times = await Promise.all(fixtures.map(f => f.page.evaluate(() => globalThis.flow())));
    loop.disable();
    const delta = process.cpuUsage(cpu);
    cpuMs += (delta.user + delta.system) / 1000;
    const elapsed = Math.max(...times.map(t => Math.max(t.acceptedAt, t.visibleAt))) - Math.min(...times.map(t => t.start));
    duration += elapsed;
    for (let j = 0; j < concurrency; j++) {
      const f = fixtures[j], t = times[j];
      assert.ok(f.timing);
      maxClockSkew = Math.max(maxClockSkew, Math.abs(t.visibleWall - t.visibleAt));
      assert.ok(t.visibleWall >= f.timing.outputAt, 'host time discontinuity');
      assert.equal(f.inbox.entries().length, seq);
      const entry = f.inbox.entries().at(-1);
      assert.ok(entry.clientMessageId && executor.lookupClientInput(f.stage.id, entry.clientMessageId, f.stage)?.seq === seq);
      assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='stage_task.input' AND json_extract(payload,'$.stageId')=? AND json_extract(payload,'$.inputSeq')=?").get(f.stage.id, seq).n, 1);
      history.push({ i, lane: j, open: ms(t.openedAt - t.start), bubble: ms(t.bubbleAt - t.submittedAt), post: ms(t.acceptedAt - t.submittedAt),
        relay: f.timing.outputAt - f.timing.enqueued, progress: t.visibleWall - f.timing.outputAt,
        flow: ms(Math.max(t.visibleAt, t.acceptedAt) - t.start), batch: ms(elapsed), timeline: timeline?.(f, t, entry) });
      appendFileSync(f.log, end(seq));
      executor.notifySessionChange(f.stage.id, { immediate: true });
    }
    const tasks = await Promise.all(fixtures.map(f => f.page.evaluate(() => globalThis.finish())));
    for (let lane = 0; lane < concurrency; lane++) {
      if (tasks[lane]) history[history.length - concurrency + lane].longTasks = tasks[lane];
    }
    if (residency && ((i + 1) % 10 === 0 || i + 1 === n)) {
      // stop() cancels the stream client-side. Wait for the server to see the disconnect, outside the measured flow.
      const until = performance.now() + 2000;
      while (executor.sessionListeners.size && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
      const subscriptions = executor.sessionListeners.size;
      assert.equal(subscriptions, 0, 'session listeners retained after closing all pages');
      const replay = executor.getAttemptReplayCacheStats();
      assert.ok(replay.entries <= concurrency);
      globalThis.gc();
      const { rss, heapUsed, arrayBuffers, external } = process.memoryUsage();
      residency.push({ step: i + 1, subscriptions, replay, rss, heapUsed, arrayBuffers, external });
    }
  }
  console.log(JSON.stringify({ n, concurrency, long, enabled, evict, firstBytes, files, chromium: browser.version(), duration: ms(duration),
    perMinute: ms(60000 * n * concurrency / duration), cpuMs: ms(cpuMs), peakKiB: process.resourceUsage().maxRSS,
    loopMax: ms(loop.max / 1e6), loopP95: ms(loop.percentile(95) / 1e6), maxClockSkew: ms(maxClockSkew), residency, history }));
} finally {
  relay.disconnect();
  await browser.close();
  executor.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(root, { recursive: true, force: true });
}
