// Compare public session projections, using only a private synthetic 21-attempt, 58-round chain.
// node history.mjs <stock core> <candidate core> [--first-save] [--preload]; both cores must have dist/task-center.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { seedHistory } from './history-fixture.mjs';

const bundles = process.argv.slice(2, 4).map(dir => realpathSync(dir));
const load = (i, name) => import(pathToFileURL(join(bundles[i], 'dist/task-center', name + '.js')).href);
const classes = await Promise.all([0, 1].map(async i => (await load(i, 'local-executor')).LocalStageExecutor));
const { InteractiveIndex } = await load(1, 'interactive-index');
const { ReplaySegments } = await load(1, 'session-segments');
const { agyPromptLine } = await load(0, 'agy-live');
const n = Number(process.env.ARMIL_PROBE_REPEATS || 2);
const measureFirstSave = process.argv.includes('--first-save');
const measurePreload = process.argv.includes('--preload');
assert.ok(Number.isInteger(n) && n > 0 && n <= 200);
const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'armil-history-')));
const replayCacheDir = join(dataDir, 'derived'), worktreeDir = join(dataDir, 'wt');
const index = new InteractiveIndex(dataDir, new ReplaySegments(replayCacheDir));
const at = '2026-12-12T12:00:00Z';
const stage = { id: 'history', agentId: 'local-agy', attempts: 21, stageKey: 'session', status: 'needs_attention',
  updatedAt: at, workItemId: 'w' };
const ms = x => Math.round(x * 10) / 10;
const now = () => performance.now();
const environment = { HOME: dataDir, CODEX_HOME: dataDir, CLAUDE_CONFIG_DIR: dataDir };
async function run(i, mode) {
  const fresh = mode === 'creating' || mode === 'preloading';
  const cache = mode === 'indexed' ? replayCacheDir : fresh ? join(dataDir, 'fresh') : undefined;
  if (fresh) assert.equal(existsSync(cache), false);
  const local = new classes[i]({ dataDir, worktreeDir, env: environment, ...(cache ? { replayCacheDir: cache } : {}) });
  let last, gap = 0;
  const beat = () => {
    const t = now();
    gap = Math.max(gap, t - last);
    last = t;
  };
  const tick = setInterval(beat, 8);
  const start = now();
  last = start;
  const cpu = process.cpuUsage();
  try {
    if (mode === 'preloading') {
      const opening = local.preloadSession(stage, () => true);
      assert.ok(opening);
      await opening;
      assert.equal(local.getAttemptReplayCacheStats().entries, stage.attempts);
    }
    const result = local.session(stage);
    const elapsed = ms(now() - start);
    const diff = process.cpuUsage(cpu);
    clearInterval(tick);
    beat();
    const hotAt = now();
    const second = local.session(stage);
    const hot = ms(now() - hotAt);
    assert.equal(result.rounds.length, 58);
    assert.equal(result.rounds.at(-1).inputs[0].attempt, 21);
    assert.equal(result.rounds[0].inputs[0].attempt, 1);
    assert.equal(result.rounds.at(-1).conclusion, '已完成 21-2');
    assert.deepEqual(result.rounds, second.rounds);
    const wire = JSON.stringify(result);
    await local.replaySegments?.drain();
    if (fresh) assert.equal(readdirSync(cache).length, 21);
    return { wire, timings: { elapsed, hot, gap: ms(gap), cpuMs: ms((diff.user + diff.system) / 1000) } };
  } finally {
    clearInterval(tick);
    local.dispose();
    if (fresh) rmSync(cache, { recursive: true, force: true });
  }
}
try {
  const { logs, bytes } = seedHistory(dataDir, worktreeDir, stage, agyPromptLine);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const start = now();
  for (const { attempt, mtime } of logs) index.consider(stage, attempt, mtime);
  index.flush();
  while ((!existsSync(replayCacheDir) || readdirSync(replayCacheDir).length < 21) && now() - start < 30000 && index.available) await delay(30);
  const prepareMs = ms(now() - start);
  loop.disable();
  assert.equal(readdirSync(replayCacheDir).length, 21, 'background did not complete');
  const disk = readdirSync(replayCacheDir).reduce((sum, f) => sum + statSync(join(replayCacheDir, f)).size, 0);
  assert.equal(statSync(replayCacheDir).mode & 0o777, 0o700);
  const usage = { dataDir, accounts: [{ id: 'fixture', kind: 'host_default', engine: 'agy' }] };
  assert.equal(index.usage('one', usage), undefined);
  const usageStart = now();
  while (!index.usage('one', usage) && now() - usageStart < 30000 && index.available) await delay(40);
  assert.ok(index.usage('one', usage)?.has('fixture'));
  assert.ok(existsSync(join(dataDir, 'account-usage-ledger.json')));
  const usageMs = ms(now() - usageStart);
  await index.stop();
  const trials = [];
  let outputBytes;
  for (let i = 0; i < n; i++) {
    const trial = {};
    let reference;
    const order = measureFirstSave ? ['stock', 'creating', 'raw', 'indexed'] : ['stock', 'raw', 'indexed'];
    if (measurePreload) order.splice(1, 0, 'preloading');
    for (const label of i % 2 ? order.reverse() : order) {
      const { wire, timings } = await run(label === 'stock' ? 0 : 1, label);
      reference ??= wire;
      outputBytes ??= Buffer.byteLength(wire);
      assert.ok(reference === wire, label + ': session projection drifted');
      trial[label] = timings;
    }
    trials.push(trial);
  }
  console.log(JSON.stringify({ n, bytes, disk, outputBytes, attempts: 21, rounds: 58, prepareMs,
    prepLoopMax: ms(loop.max / 1e6), usageMs, trials }));
} finally {
  await index.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
