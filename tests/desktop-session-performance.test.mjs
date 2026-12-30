import test from 'node:test';
import assert from 'node:assert/strict';
import { SseParser } from '../desktop/src/sse.ts';
import { SlashController } from '../desktop/src/ui/slash-controller.ts';
import { canAppendLocalEcho, SessionProgressWatch, SessionReads, DetailTimeout, pendingLabel } from '../desktop/src/session-progress.ts';
import { SessionSyncTracker } from '../desktop/src/session-sync.ts';
import { SessionFrameIndex } from '../src/task-center/session-stream.ts';
import * as slash from '../desktop/src/slash.ts';

function running(seq = 1, text = '思考') {
  return {
    workItem: { id: 'w' }, stage: { id: 's', attempts: 1, status: 'claimed' },
    asOf: { epoch: 'core', seq },
    session: { state: 'running', approvals: [], pendingInputs: [],
      rounds: [{ number: 1, state: 'running', inputs: [], steps: [{ id: 'a', text, status: 'running' }] }] },
  };
}

test('仅已就绪的空闲会话可原位追加第一条纯文本气泡，摘要、队列、附件与技能走原渲染', () => {
  const item = running();
  const message = { text: '下一条追问', localId: 'test' };
  assert.equal(canAppendLocalEcho(item, [message]), false);
  item.session.state = 'review';
  assert.equal(canAppendLocalEcho(item, [message]), true);
  for (const patch of [{ summaryOnly: true }, { rounds: [] }, { pendingInputs: [message] }, { queuedInputs: [message] }]) {
    assert.equal(canAppendLocalEcho({ ...item, session: { ...item.session, ...patch } }, [message]), false);
  }
  for (const queue of [[], [message, message], [{ ...message, resolving: true }], [{ ...message, attachments: [{}] }]]) {
    assert.equal(canAppendLocalEcho(item, queue), false);
  }
  item.stage.status = 'needs_attention';
  assert.equal(canAppendLocalEcho(item, [message]), false);
});

test('详情读取共享在途请求，不共用超时、切换后的 epoch 或其他会话', async () => {
  const flights = [];
  const pool = new SessionReads((id, signal) => new Promise(resolve => flights.push({ id, signal, resolve })));
  const ctl = new AbortController();
  const item = running();
  const a = pool.read(item, ctl.signal, 10);
  const b = pool.read(item, ctl.signal, 1000);
  const other = pool.read({ ...item, asOf: { epoch: 'new', seq: 1 } }, ctl.signal, 1000);
  assert.equal(flights.length, 2);
  await assert.rejects(a, DetailTimeout);
  assert.equal(flights[0].signal.aborted, false);
  flights[0].resolve(item);
  assert.equal(await b, item);
  ctl.abort();
  await assert.rejects(other, { name: 'AbortError' });
  assert.equal(flights[1].signal.aborted, true);
  const bad = pool.read(item, new AbortController().signal, 1000);
  flights[2].resolve({ ...item, workItem: { id: 'another' } });
  await assert.rejects(bad, /当前会话/);
});

test('手动重试不复用已挂起的详情，旧读者退出不能清掉新请求', async () => {
  const requests = [];
  const pool = new SessionReads((id, signal) => new Promise(resolve => requests.push({ signal, resolve })));
  const item = running();
  const first = new AbortController(), second = new AbortController();
  const abandoned = pool.read(item, first.signal, 1000);
  const stopped = assert.rejects(abandoned, { name: 'AbortError' });
  first.abort();
  const retry = pool.read(item, second.signal, 1000, { fresh: true });
  await stopped;
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  const joined = pool.read(item, second.signal, 1000);
  assert.equal(requests.length, 2);
  requests[0].resolve(running(1, '旧正文'));
  requests[1].resolve(running(2, '新正文'));
  for (const result of await Promise.all([retry, joined])) assert.equal(result.session.rounds[0].steps[0].text, '新正文');
});

test('核对只接纳同会话、同尝试、同 epoch、有实际进展的完整快照，不让长文本或审批回退', () => {
  const sync = new SessionSyncTracker();
  const item = running(7);
  sync.observeSnapshotBootstrap({ asOf: item.asOf, items: [item] });
  const gen = sync.generationOf('w'), epoch = sync.captureEpochGen();
  const take = (value, ids = []) => sync.canAdoptProgress(item, value, gen, epoch, ids);
  assert.equal(take(running(8)), false);
  const more = running(8, '思考中');
  assert.equal(take(more), true);
  for (const change of [
    { session: { ...more.session, summaryOnly: true } }, { workItem: { id: 'x' } },
    { asOf: { epoch: 'old', seq: 9 } }, { asOf: item.asOf }, { asOf: undefined },
    { stage: { ...item.stage, attempts: 2 } }, { stage: { ...item.stage, id: 'x' } },
  ]) assert.equal(take({ ...more, ...change }), false);
  const ack = running(10);
  ack.session.pendingInputs.push({ clientMessageId: 'msg', seq: 2 });
  assert.equal(take(ack, ['other']), false);
  assert.equal(take(ack, ['msg']), true);
  const approval = running(11);
  approval.session.approvals.push({ id: 'r', status: 'pending' });
  assert.equal(take(approval), true);
  approval.session.rounds[0].steps[0].text = '';
  assert.equal(take(approval), false);
  sync.noteLocalMutation('w', 1);
  assert.equal(take(more), false);
});

test('没有新帧但底层回执变更时，轻量水位仅触发一次正文请求，切换流后拒绝迟到结果', async t => {
  const item = running();
  let source = 'old';
  const index = new SessionFrameIndex(() => source);
  index.record('s', 1, item.asOf, source);
  const target = { item, inputs: [], generation: 1, epochGen: 1, stream: new AbortController().signal, supportsProgress: true };
  const accepted = [];
  let details = 0, late;
  const watch = new SessionProgressWatch({
    cockpitSessionProgress: async () => index.progress('s', 1, 'claimed'),
  }, new SessionReads(async () => {
    if (++details === 2) return new Promise(resolve => { late = resolve; });
    return running(2);
  }), { current: () => ({ ...target }), render() {}, apply: (_, v) => accepted.push(v), auth: assert.fail });
  t.after(() => watch.stop());
  await watch.run();
  assert.equal(details, 0);
  source = 'ack';
  await watch.run();
  await watch.run();
  assert.equal(details, 1);
  assert.equal(accepted.length, 1);
  source = 'another';
  const done = watch.run();
  await new Promise(resolve => setImmediate(resolve));
  target.stream = new AbortController().signal;
  late(running(3));
  await done;
  assert.equal(accepted.length, 1);
  assert.equal(index.progress('s', 2, 'claimed').frameAsOf, undefined);
});

test('202 在途时仅查询；有新发送时旧查询取消，seq=0 唤醒、解析技能不触发该看门狗', async t => {
  const item = running();
  item.session.state = 'review';
  const entry = { localId: 'm', submittedAt: Date.now() - 3000 };
  const target = { item, inputs: [entry], generation: 1, epochGen: 1, supportsProgress: false };
  const calls = [];
  const watch = new SessionProgressWatch({}, new SessionReads((_, signal) => {
    calls.push(signal);
    return new Promise(() => {});
  }), { current: () => target, render() {}, apply: assert.fail, auth: assert.fail });
  t.after(() => watch.stop());
  entry.seq = 0;
  await watch.run();
  delete entry.seq;
  entry.resolving = true;
  await watch.run();
  assert.equal(calls.length, 0);
  entry.resolving = false;
  const a = watch.run();
  await watch.run();
  assert.equal(calls.length, 1);
  assert.ok(entry.checking);
  watch.arm(true);
  await a;
  assert.equal(calls[0].aborted, true);
  assert.equal(entry.checking, false);
});

test('核对无回执不能滞留正在核对状态，不变的轻量水位不反复重绘或读取全文', async t => {
  const item = running();
  const entry = { localId: 'old', submittedAt: Date.now() - 5000 };
  const target = { item, inputs: [entry], generation: 1, epochGen: 1, stream: new AbortController().signal, supportsProgress: true };
  let details = 0;
  const states = [];
  const watch = new SessionProgressWatch({
    cockpitSessionProgress: async () => ({ stageId: 's', attempt: 1, status: 'claimed', frameAsOf: item.asOf }),
  }, new SessionReads(async () => { details++; return running(2); }), {
    current: () => target, render: () => states.push(pendingLabel(entry)), apply() {}, auth: assert.fail,
  });
  t.after(() => watch.stop());
  await watch.run();
  await watch.run();
  assert.deepEqual(states, ['正在确认是否送达', '尚未确认送达']);
  assert.equal(details, 1);
  entry.seq = 2;
  await watch.run(true);
  assert.equal(states.at(-1), '核心已受理，等待送达');
});

test('核心显式关闭核对时，送达未知的气泡不能显示无效按钮；旧核心仍能手动读详情', async () => {
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const item = running();
  const optimisticInputs = new Map([['w', [{ localId: 'a', submittedAt: 1, failedError: '网络异常' }]]]);
  const bubbles = sessionProgress => CockpitApp.prototype.mergedPendingInputs.call({
    data: { sessionProgress }, optimisticInputs, pruneOptimisticInputs() {},
  }, item);
  assert.equal(bubbles(false)[0].recheck, false);
  assert.equal(bubbles(undefined)[0].recheck, true);
  assert.equal(bubbles(true)[0].recheck, true);
});

test('SSE: comments, empty data, CRLF/CR/LF, joined values and split UTF-8 survive every byte boundary', () => {
  const bytes = new TextEncoder().encode(': ping\r\n\r\nid: 7\r\nevent: snapshot\r\ndata: 正文📚\r\ndata:   a\r\n\r\nretry: 2\ndata:\n\n: bye\r\rdata: three\r\rdata: later');
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const frames = [bytes.slice(0, split), bytes.slice(split)].flatMap(chunk => parser.push(decoder.decode(chunk, { stream: true })));
    assert.deepEqual(frames, [{ id: '7', event: 'snapshot', data: '正文📚\n  a' }, { data: '' }, { data: 'three' }]);
    assert.deepEqual(parser.push('\n\n'), [{ data: 'later' }]);
  }
  const parser = new SseParser();
  const full = 'data: ' + '图'.repeat(128 * 1024) + '\r\n\r\n';
  const frames = [];
  for (let i = 0; i < full.length; i += 17) frames.push(...parser.push(full.slice(i, i + 17)));
  assert.equal(frames[0].data.length, 128 * 1024);
});

test('a plain path or URL should not be a catalog dependency; skill tokens keep the original boundaries', () => {
  for (const value of ['看 src/task-center/http.ts', '/Users/test/file', 'https://example.invalid/', '/api/v1/cockpit', ' /goal 处理 /test', 'x/y', ' / ']) {
    assert.equal(slash.hasSkillCandidate(value), false, value);
  }
  for (const value of ['/skill', '请用 /test，查看', 'see\n/a-b:3.', ' /review main', '/a/b /skill']) {
    assert.equal(slash.hasSkillCandidate(value), true, value);
    assert.equal(slash.hasSkillCandidate(value), true, 'must not depend on a global regexp cursor');
  }
});

test('slash prefetch and submit share a request only within the same stage, attempt and catalog generation', async () => {
  const pending = [];
  const caps = { agentId: 'test', stageId: 's', projectId: 'p', attempt: 1 };
  const ctrl = new SlashController({
    isOnline: () => true, capabilities: () => caps, signal: new AbortController().signal,
    root: { querySelector: () => null },
    client: { cockpitSlashCatalog: () => new Promise(resolve => pending.push(resolve)) },
  });
  const get = () => ctrl.resolveCatalog('session', 'test', 'p', 's', caps.attempt);
  ctrl.prefetch('session');
  const first = get();
  assert.equal(pending.length, 1);
  ctrl.markStale();
  const second = get();
  pending[0]({ skills: [], version: 1 });
  await first;
  const duplicate = get();
  assert.equal(pending.length, 2);
  pending[1]({ skills: [], version: 2 });
  assert.equal((await second).version, 2);
  assert.equal((await duplicate).version, 2);
  assert.equal((await get()).version, 2);
  caps.attempt++;
  const third = get();
  assert.equal(pending.length, 3);
  pending[2]({ skills: [], version: 3 });
  assert.equal((await third).version, 3);
});
