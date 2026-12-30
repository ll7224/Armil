// Optional instrumentation inside the disposable journey process. Never loaded by the app.
// One stage per lane, one submitted input per stage and batch; no protocol data leaves the fixture.
import assert from 'node:assert/strict';

const now = () => performance.timeOrigin + performance.now();
const ms = n => Math.round(n * 10) / 10;

export function traceInputs({ server, executor, store, fixtures, AttemptInbox }) {
  const byId = new Map(fixtures.map(f => [f.stage.id, f]));
  const byWork = new Map(fixtures.map(f => [f.item.id, f]));
  const byDir = new Map(fixtures.map(f => [f.dir, f]));
  server.on('request', (req, res) => {
    const id = /^\/api\/v1\/stages\/([^/]+)\/input$/.exec(req.url)?.[1];
    if (req.method !== 'POST' || !id) return;
    const f = byId.get(id);
    const time = f.time = { request: now() };
    f.sent = req.headers['x-idempotency-key'];
    res.once('finish', () => { time.finish = now(); });
  });
  const lookup = executor.lookupClientInput;
  executor.lookupClientInput = function (id, ...args) {
    const time = byId.get(id)?.time;
    if (time && time.locked === undefined) time.locked = now();
    return lookup.call(this, id, ...args);
  };
  const preview = executor.previewRoutingTree;
  if (preview) executor.previewRoutingTree = function (stage, ...args) {
    const time = byId.get(stage.id).time;
    time.preview = now();
    const pending = preview.call(this, stage, ...args);
    pending.then(() => { time.previewDone = now(); }, () => {});
    return pending;
  };
  // Each of these hooks is synchronous. Overlap with another lane's preview is a wait window, not pure Git CPU.
  for (const [service, name, find, label] of [
    [executor.delegationHooks, 'prepareTurnCollaborationDirective', id => byWork.get(id), 'route'],
    [executor.delegationHooks, 'onParentPromptQueued', id => byWork.get(id), 'chain'],
    [executor, 'recordClientInput', id => byId.get(id), 'index'],
    [store, 'recordStageInput', stage => byId.get(stage.id), 'event'],
    [AttemptInbox.prototype, 'send', function () { return byDir.get(this.dir); }, 'write'],
  ]) {
    const method = service[name];
    assert.equal(typeof method, 'function');
    service[name] = function (...args) {
      const time = find.call(this, args[0]).time;
      assert.equal(time[label], undefined, 'duplicate ' + label);
      time[label] = now();
      const result = method.apply(this, args);
      assert.ok(!result?.then);
      time[label + 'Done'] = now();
      return result;
    };
  }
  return function timeline(f, client, entry) {
    const time = f.time;
    assert.ok(f.sent && f.sent === entry.clientMessageId);
    const order = ['request', 'locked', ...(preview ? ['preview','previewDone'] : []),
      'route','routeDone','write','writeDone','chain','chainDone','index','indexDone','event','eventDone','finish'];
    for (const [i, k] of order.entries()) {
      assert.ok(Number.isFinite(time[k]) && (!i || time[k] >= time[order[i-1]]), 'missing or out of order: ' + k);
    }
    assert.ok(client.postStarted >= client.submittedAt && client.acceptedAt >= client.postStarted
      && client.frameAt >= client.submittedAt && client.visibleAt >= client.frameAt);
    assert.ok(f.timing.enqueued <= f.timing.acked && f.timing.acked <= f.timing.outputAt);
    const windows = fixtures.filter(x => x !== f && x.time).map(x => x.time);
    const overlap = preview ? windows.reduce((sum, x) => sum + Math.max(0,
      Math.min(x.chainDone, time.previewDone) - Math.max(x.chain, time.preview)), 0) : 0;
    const points = { postStarted: client.postStarted, ...time, accepted: client.acceptedAt,
      observed: f.timing.enqueued, acked: f.timing.acked, output: f.timing.outputAt,
      frame: client.frameAt, visible: client.visibleAt };
    return { ...Object.fromEntries(Object.entries(points).map(([k,v]) => [k,ms(v - client.submittedAt)])),
      otherChainOverlap: ms(overlap), source: client.frameSource };
  };
}
