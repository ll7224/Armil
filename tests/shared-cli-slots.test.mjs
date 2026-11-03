import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedCliSlots, sharedCliSlotsFromEnv, withCliSlot } from '../src/cli/shared-slots.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';

function slotDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-slots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 一个已经退出的进程的 pid */
function deadPid() {
  return spawnSync(process.execPath, ['-e', '0']).pid;
}

test('two processes share one limit: slots run out across both, and releasing frees one', t => {
  const dir = slotDir(t);
  const feishu = new SharedCliSlots({ dir, limit: 2, owner: 'feishu' });
  const center = new SharedCliSlots({ dir, limit: 2, owner: 'task-center' });
  const a = feishu.tryAcquire('会话 A');
  const b = center.tryAcquire('阶段 develop');
  assert.ok(a && b);
  assert.notEqual(a.index, b.index);
  assert.equal(center.tryAcquire('阶段 test'), undefined, 'the limit counts both processes');
  assert.equal(center.describe(), '等待本机 CLI 并发额度（上限 2，飞书进程 1 个、任务中心 1 个）');
  a.release();
  a.release();
  const c = center.tryAcquire('阶段 test');
  assert.equal(c?.index, a.index);
  assert.deepEqual(center.holders().map(h => h.owner).sort(), ['task-center', 'task-center']);
  b.release(); c.release();
  assert.deepEqual(readdirSync(dir), []);
});

test('slots held by a dead process, or by a reused pid, are reclaimed; a slot being written is left alone', t => {
  const dir = slotDir(t);
  const slots = new SharedCliSlots({ dir, limit: 1, owner: 'task-center' });
  const write = holder => writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ owner: 'feishu', label: 'x', acquiredAt: '', nonce: 'n', ...holder }));

  write({ pid: deadPid(), started: null });
  let slot = slots.tryAcquire('阶段 1');
  assert.ok(slot, 'the dead holder is reclaimed');
  slot.release();

  write({ pid: process.pid, started: 'some other start time' });
  slot = slots.tryAcquire('阶段 2');
  assert.ok(slot, 'a live pid with a different start time is a reused pid');
  slot.release();

  writeFileSync(join(dir, 'slot-0.json'), '');
  assert.equal(slots.tryAcquire('阶段 3'), undefined, 'an empty file may still be being written');
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(join(dir, 'slot-0.json'), old, old);
  slot = slots.tryAcquire('阶段 3');
  assert.ok(slot, 'an empty file older than the grace period is abandoned');
  slot.release();

  write({ pid: process.pid, started: null });
  assert.equal(slots.tryAcquire('阶段 4'), undefined, 'a live holder without a start time is kept');
});

test('releasing never deletes a slot that someone else reclaimed and now holds', t => {
  const dir = slotDir(t);
  let alive = true;
  const first = new SharedCliSlots({ dir, limit: 1, owner: 'feishu', pid: 4242, isAlive: () => alive, startedAt: () => 's' });
  const second = new SharedCliSlots({ dir, limit: 1, owner: 'task-center' });
  const old = first.tryAcquire('会话');
  alive = false; // 第一个进程被判为已退出，额度被收回
  const taken = second.tryAcquire('阶段');
  assert.ok(taken);
  old.release();
  assert.equal(second.holders().length, 1, 'the late release of the old holder is a no-op');
  taken.release();
});

test('acquire waits for a free slot, gives up quietly when aborted, and withCliSlot always releases', async t => {
  const dir = slotDir(t);
  const slots = new SharedCliSlots({ dir, limit: 1, owner: 'feishu' });
  const held = slots.tryAcquire('占着');
  const waits = [];
  const pending = slots.acquire('排队', { pollMs: 10, onWait: holders => waits.push(holders.length) });
  setTimeout(() => held.release(), 50);
  const got = await pending;
  assert.equal(got.index, 0);
  assert.deepEqual(waits, [1], 'onWait fires once');

  const abort = new AbortController();
  const aborted = slots.acquire('会被取消', { pollMs: 10, signal: abort.signal });
  setTimeout(() => abort.abort(), 30);
  assert.equal(await aborted, undefined);
  got.release();

  await assert.rejects(withCliSlot(slots, '会失败', undefined, async () => { throw new Error('CLI 出错'); }), /CLI 出错/);
  assert.deepEqual(readdirSync(dir), [], 'released after a failure');
  assert.equal(await withCliSlot(undefined, '未配置', undefined, async () => 'ran'), 'ran', 'without slots it just runs');
  // 等待中被中止：不占额度，照常执行，让 CLI 按中止信号返回
  const blocker = slots.tryAcquire('占着');
  const stop = new AbortController();
  stop.abort();
  assert.equal(await withCliSlot(slots, '已中止', stop.signal, async () => 'cli handled abort'), 'cli handled abort');
  blocker.release();
});

test('a process killed while holding a slot frees it for the other process', async t => {
  const dir = slotDir(t);
  const script = `
    import { SharedCliSlots } from ${JSON.stringify(new URL('../src/cli/shared-slots.ts', import.meta.url).href)};
    const slot = new SharedCliSlots({ dir: ${JSON.stringify(dir)}, limit: 1, owner: 'feishu' }).tryAcquire('子进程');
    console.log(slot ? 'held' : 'none');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const first = await new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk).trim())));
  assert.equal(first, 'held');
  const parent = new SharedCliSlots({ dir, limit: 1, owner: 'task-center' });
  assert.equal(parent.tryAcquire('阶段'), undefined, 'the live child holds the only slot');
  child.kill('SIGKILL');
  await new Promise(resolve => child.once('exit', resolve));
  const slot = parent.tryAcquire('阶段');
  assert.ok(slot, 'the crashed child’s slot is reclaimed');
  slot.release();
});

test('environment config: unset keeps the old behaviour, invalid values are refused', t => {
  const dir = slotDir(t);
  assert.equal(sharedCliSlotsFromEnv('feishu', {}), undefined);
  assert.equal(sharedCliSlotsFromEnv('feishu', { AGENT_OS_SHARED_CLI_LIMIT: ' ' }), undefined);
  assert.throws(() => sharedCliSlotsFromEnv('feishu', { AGENT_OS_SHARED_CLI_LIMIT: '0' }), /正整数/);
  const slots = sharedCliSlotsFromEnv('feishu', { AGENT_OS_SHARED_CLI_LIMIT: '3', AGENT_OS_SHARED_CLI_DIR: dir });
  assert.deepEqual([slots.limit, slots.dir], [3, dir]);
});

test('scheduler: local CLI stages wait for a shared slot and say who holds it; direct stages are not limited', async t => {
  const dir = slotDir(t);
  const { db } = openDatabase(':memory:');
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 2, models: {} };
  const agents = new AgentRegistry([
    { id: 'classifier', role: '分类员', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 2 },
    { id: 'tester', role: '测试员', capabilities: ['test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 2 },
  ], [project]);
  const cliSlots = new SharedCliSlots({ dir, limit: 1, owner: 'task-center' });
  const feishu = new SharedCliSlots({ dir, limit: 1, owner: 'feishu' });
  /** CLI 阶段执行时记下当时占用的额度数 */
  const seen = [];
  const cli = { async run({ stage }) { seen.push(cliSlots.holders().map(h => h.owner)); return { output: `${stage.stageKey} 完成` }; }, async inspectInterrupted() { return { kind: 'restart' }; } };
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli, core: {} }), [project], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, globalConcurrency: 2, cliSlots,
  });

  const busy = feishu.tryAcquire('飞书会话');
  const item = store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: '回归', goal: '回归' });
  await scheduler.tick();
  const test = store.listStageTasks(item.id).find(s => s.stageKey === 'test');
  assert.equal(test.status, 'ready');
  assert.equal(test.waitingReason, '等待本机 CLI 并发额度（上限 1，飞书进程 1 个）');

  // 分类走 direct：额度满时照常执行
  const triage = store.createWorkItem({ projectId: 'demo', title: '待分类', goal: 'g' });
  await scheduler.runUntilIdle();
  assert.equal(store.listStageTasks(triage.id)[0].status, 'completed');
  assert.equal(seen.length, 0, 'no CLI stage ran while the slot was taken');

  busy.release();
  await scheduler.runUntilIdle();
  assert.equal(store.getWorkItem(item.id).status, 'completed');
  assert.ok(seen.length >= 1 && seen.every(owners => owners.length === 1 && owners[0] === 'task-center'), 'each CLI stage held the only slot while running');
  assert.deepEqual(readdirSync(dir), [], 'slots are released after each run');
});
