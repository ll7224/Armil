// Child of core.mjs --overlap. No network access outside the synthetic listener.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { url, headers, detail } = JSON.parse(input);
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/);
assert.match(detail, /^\/cockpit\/sessions\/[a-f0-9-]+\?history=summary&limit=10$/);
const elapsed = start => Math.round((performance.now() - start) * 10) / 10;
async function read(path) {
  const t = performance.now();
  const response = await fetch(url + path, {
    headers: path === detail ? headers : {}, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const value = await response.json();
  assert.equal(response.status, 200);
  assert.ok(path === detail ? value.session.rounds.length === 7 : value.ok);
  return elapsed(t);
}
// Warm two connections; neither request should wait for a single HTTP connection slot.
await Promise.all([read('/health'), read('/health')]);
const start = performance.now();
const session = read(detail);
await delay(25);
const offsetMs = elapsed(start);
const [healthMs, detailMs] = await Promise.all([read('/health'), session]);
console.log(JSON.stringify({ offsetMs, detailMs, healthMs }));
