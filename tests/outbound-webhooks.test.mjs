import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/task-center/db.ts';
import { OutboundWebhookService } from '../src/task-center/outbound-webhooks.ts';

test('受限投递在领键前与重试前核对地址；改址后旧请求不改投，普通事件仍可送达', async t => {
  const { db } = openDatabase(':memory:');
  t.after(() => db.close());
  const sent = [];
  const replacement = 'https://new.example/hook';
  const hooks = new OutboundWebhookService({
    db, retryDelaysMs: [0, 0, 0],
    fetchImpl: async url => {
      sent.push(url);
      if (sent.length === 1) {
        hooks.update(target.id, { url: replacement });
        return new Response('', { status: 503 });
      }
      return new Response('', { status: 200 });
    },
  });
  const target = hooks.create({ label: 'fixture', url: 'https://original.example/hook' });
  const event = { eventType: 'queue.dispatched', eventKey: 'queue:private', data: {} };
  const claimed = () => db.prepare('SELECT count(*) n FROM outbound_webhook_dedup').get().n;
  assert.deepEqual(await hooks.dispatch(event, () => false), []);
  assert.equal(claimed(), 0);
  assert.deepEqual(sent, []);

  const [delivery] = await hooks.dispatch(event, row => row.id === target.id && row.url === target.url);
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.attempts, 1);
  assert.equal(claimed(), 0);
  assert.deepEqual(sent, [target.url]);

  const [ordinary] = await hooks.dispatch({ ...event, eventKey: 'queue:ordinary' });
  assert.equal(ordinary.status, 'delivered');
  assert.deepEqual(sent, [target.url, replacement]);
});
