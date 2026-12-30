// PLAYWRIGHT_CORE=... node archive.mjs stock-core stock-ui candidate-core candidate-ui [--read-all [--scroll] [--show-gap] [--narrow]]
// Run from the worktree root. Only synthetic SQLite/session data and local browser contexts are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedHistory } from './history-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE);
const n = Number(process.env.ARMIL_PROBE_REPEATS || 1);
const readAll = process.argv.includes('--read-all');
const scroll = process.argv.includes('--scroll');
const showGap = process.argv.includes('--show-gap');
const narrow = process.argv.includes('--narrow');
assert.ok(Number.isInteger(n) && n > 0 && n <= 200);
const [base, before, candidate, after] = process.argv.slice(2, 6).map(p => realpathSync(p));
const bin = require.resolve('esbuild/bin/esbuild', { paths: [require.resolve('tsx')] });
const script = fileURLToPath(new URL('./archive-page.mjs', import.meta.url));
const browser = await chromium.launch({ headless: true });
const root = realpathSync(mkdtempSync(join(tmpdir(), 'armil-archive-')));
const cleanup = [];
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
process.env.HOME = root;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
async function setup(core, ui, version) {
  const load = name => import(pathToFileURL(join(core, 'dist/task-center', name + '.js')).href);
  const { openDatabase } = await load('db');
  const { TaskStore } = await load('store');
  const { AdminTokenStore } = await load('auth');
  const { createTaskCenterServer } = await load('http');
  const { LocalStageExecutor } = await load('local-executor');
  const { agyPromptLine } = await load('agy-live');
  const dataDir = join(root, version), worktreeDir = join(dataDir, 'wt');
  mkdirSync(dataDir);
  const { db } = openDatabase(join(dataDir, 'test.db'));
  cleanup.push(() => db.close());
  const store = new TaskStore(db), tokens = new AdminTokenStore(db), token = tokens.issue();
  const agent = { id: 'local-agy', engine: 'agy', model: 'default', role: 'Test', projects: ['p'], capabilities: ['develop'] };
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '复查 58 轮历史',
    goal: '验证完整记录', requestedAgents: { develop: agent.id } });
  const stageId = store.listStageTasks(item.id)[0].id;
  for (let attempt = 1; attempt <= 21; attempt++) {
    const stage = store.claimStage(stageId, 'probe', 60000, agent.id);
    assert.equal(stage.attempts, attempt);
    if (attempt === 21) assert.ok(store.completeStage(stage, 'probe', 'ok'));
    else {
      assert.ok(store.failStage(stage, 'probe', 'fixture'));
      store.controlWorkItem(item.id, 'resume', { stageId, attempt }, 'probe');
    }
  }
  const stage = store.getStageTask(stageId);
  const { bytes } = seedHistory(dataDir, worktreeDir, stage, agyPromptLine);
  assert.equal(bytes, 312755221);
  const make = replayCacheDir => new LocalStageExecutor({ dataDir, worktreeDir, replayCacheDir,
    env: { HOME: dataDir, CLAUDE_CONFIG_DIR: dataDir, CODEX_HOME: dataDir } });
  const indexed = join(dataDir, 'indexed');
  if (version === 'candidate') {
    const prep = make(indexed);
    try {
      assert.equal(prep.session(stage).rounds.length, 58);
      await prep.replaySegments.drain();
      assert.equal(readdirSync(indexed).length, 21);
    } finally { prep.dispose(); }
  }
  const scriptText = execFileSync(bin, [script, '--bundle', '--platform=browser', '--log-level=error'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NODE_PATH: [ui, resolve('desktop/node_modules')].join(':') },
  });
  const css = ['styles.css', 'cockpit.css'].map(f => readFileSync(join(ui, 'desktop/src', f), 'utf8')).join('\n');
  return async (mode, i) => {
    const cache = mode === 'indexed' ? indexed : mode === 'empty' ? join(dataDir, 'fresh-' + i) : undefined;
    const executor = make(cache);
    let hits = 0, openings = 0;
    if (executor.replaySegments) {
      const seg = executor.replaySegments;
      const read = seg.read.bind(seg);
      seg.read = key => { const r = read(key); if (r) hits++; return r; };
      const preload = executor.preloadSession.bind(executor);
      executor.preloadSession = (...args) => { openings++; return preload(...args); };
    }
    const server = createTaskCenterServer({ store, tokens, liveInput: executor,
      projects: [{ id: 'p', name: '示例', workspaceDir: worktreeDir, maxConcurrency: 1 }],
      cockpit: { executor, agents: [agent], projectId: 'p', projectIds: ['p'] } });
    let page;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const host = 'http://127.0.0.1:' + server.address().port;
      const snapshot = await (await fetch(host + '/api/v1/cockpit?history=summary&view=sidebar&limit=10', {
        headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000),
      })).json();
      assert.ok(snapshot.items.length === 1 && snapshot.items[0].session.summaryOnly);
      assert.equal(executor.getAttemptReplayCacheStats().entries, 0);
      page = await browser.newPage({ viewport: { width: narrow ? 600 : 1280, height: 800 }, colorScheme: narrow ? 'dark' : 'light' });
      await page.route(host + '/offline', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>' + css + '</style><body><div id="app"></div></body></html>' }));
      await page.route(host + '/fonts/**', route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1);
        if (!/^[\w.-]+\.woff2$/.test(name)) return route.abort();
        return route.fulfill({ path: join(ui, 'desktop/src/fonts', name), contentType: 'font/woff2' });
      });
      await page.goto(host + '/offline');
      await page.addScriptTag({ content: scriptText });
      const result = await page.evaluate(args => globalThis.archiveTrial(args), { snapshot, id: item.id, token, stageId, readAll, showGap, scroll, narrow });
      if (readAll && !i && process.env.ARMIL_SCREENSHOTS) {
        await page.screenshot({ path: join(process.env.ARMIL_SCREENSHOTS, mode + '.png') });
      }
      if (!result.retry) {
        assert.equal(hits, mode === 'indexed' ? 21 : 0);
        if (mode !== 'stock') assert.ok(openings >= 1);
        if (readAll && mode !== 'stock') {
          const h = result.history;
          assert.equal(h.seen, 58);
          assert.equal(h.firstAfterRefresh, 1);
          assert.ok(h.noEarlier && (showGap || h.closedGap));
        }
      }
      return { ...result, hits };
    } finally {
      await page?.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      executor.dispose();
      await executor.replaySegments?.drain();
      if (mode === 'empty') rmSync(cache, { recursive: true, force: true });
    }
  };
}

try {
  const original = await setup(base, before, 'stock'), updated = await setup(candidate, after, 'candidate');
  const modes = ['stock', 'empty', 'indexed'];
  for (let i = 0; i < n; i++) {
    const order = [...modes.slice(i % 3), ...modes.slice(0, i % 3)];
    for (const mode of i % 2 ? order.reverse() : order) {
      try {
        const result = await (mode === 'stock' ? original : updated)(mode, i);
        console.log(JSON.stringify({ i, mode, ...result }));
      } catch (error) {
        console.log(JSON.stringify({ i, mode, failure: true }));
        console.error(error);
        process.exitCode = 1;
      }
    }
  }
} finally {
  await browser.close();
  for (const close of cleanup) close();
  rmSync(root, { recursive: true, force: true });
}
