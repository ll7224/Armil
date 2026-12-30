// Isolated relay clock: observe durable test inbox and append synthetic output independently of the server event loop.
import { appendFileSync, existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

process.on('message', async ({ root, id, seq, offsets, update, tracing }) => {
  const dir = join(root, 'control', id + '-a1');
  const log = join(root, 'logs', id, 'attempt-1.log');
  const inbox = join(dir, 'inbox', seq + '.json');
  const deadline = Date.now() + 20000;
  while (!existsSync(inbox)) {
    if (Date.now() >= deadline) throw Error('no inbox write');
    await delay(4);
  }
  const enqueued = Date.now();
  const ack = join(dir, 'receipts', 'ack.json');
  offsets[seq] = statSync(log).size;
  writeFileSync(ack + '.tmp', JSON.stringify({ offsets, seq }), { mode: 0o600 });
  renameSync(ack + '.tmp', ack);
  const acked = tracing ? Date.now() : undefined;
  await delay(40);
  appendFileSync(log, update);
  process.send({ id, enqueued, acked, offsets, outputAt: Date.now() });
});
process.send('ready');
