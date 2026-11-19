import test from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../src/app/scheduler.ts';
import { ScheduleStore } from '../src/core/schedule-store.ts';
import { ScheduleRunStore } from '../src/core/schedule-run-store.ts';

test('a 30-day Feishu schedule waits through the first timer segment and persists the failure sent to the team chat', async t => {
  const start = Date.parse('2026-11-19T01:00:00Z');
  const due = start + 30 * 86_400_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const scheduleStore = new ScheduleStore(), runStore = new ScheduleRunStore();
  const cards = [];
  const scheduler = new Scheduler({ scheduleStore, runStore, defaultProductDeliveryMode: 'local', runtime: {
    teamRegistry: { leaderBotId: 'leader', get: () => undefined },
    botRuntimes: new Map([['leader', { bot: { sendCard: async (chat, card) => { cards.push({ chat, card }); } } }]]),
  } });
  t.after(() => scheduler.stop());
  await scheduler.start();
  const task = scheduler.create({ creatorOpenId: 'fixture', chatId: 'fixture-chat', targetBotId: 'disabled', prompt: '巡检', rule: { kind: 'once', runAt: new Date(due).toISOString() } });
  t.mock.timers.tick(2_147_483_647);
  assert.deepEqual(runStore.list(task.id), []);
  assert.equal(scheduleStore.get(task.id).status, 'active');
  t.mock.timers.tick(due - Date.now());
  for (let i = 0; i < 6; i++) await Promise.resolve();
  const [run] = runStore.list(task.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.scheduledFor, new Date(due).toISOString());
  assert.equal(scheduleStore.get(task.id).status, 'completed');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].chat, task.chatId);
  assert.ok(JSON.stringify(cards[0].card).includes(run.error));
});
