import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { JSDOM } from 'jsdom';

async function fixture(t, count = 10) {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://replay.invalid', pretendToBeVisual: true });
  const { window } = dom;
  const root = window.document.querySelector('#app');
  const jobs = new Map();
  let seq = 0;
  const frame = () => {
    const batch = [...jobs.values()];
    jobs.clear();
    batch.forEach(run => run(performance.now()));
    return batch.length;
  };
  let hidden = false;
  const visibility = value => {
    hidden = value;
    document.dispatchEvent(new window.Event('visibilitychange'));
  };
  Object.defineProperty(window.document, 'hidden', { get: () => hidden });
  const globals = { window, document: window.document, localStorage: window.localStorage, AbortController: window.AbortController,
    FormData: window.FormData, requestAnimationFrame: cb => { jobs.set(++seq, cb); return seq; }, cancelAnimationFrame: id => jobs.delete(id), fetch: undefined };
  const before = Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.assign(globalThis, globals);
  let app;
  t.after(() => {
    app?.stop(); window.close();
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const { mountReplay, replayData, offlineFetch } = await import('./helpers/quiet-session.mjs');
  const data = replayData(count);
  globalThis.fetch = offlineFetch(data.snapshot);
  const counters = { reads: 0, oldKeys: 0, replaces: 0 };
  for (const item of [data.main, data.child]) {
    for (const round of item.session.rounds.slice(0, -1)) {
      const steps = round.steps;
      Object.defineProperty(round, 'steps', { get() {
        counters.reads++;
        if (new Error().stack.includes('at roundRenderKey ')) counters.oldKeys++;
        return steps;
      } });
    }
  }
  const inner = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
  Object.defineProperty(window.Element.prototype, 'innerHTML', { ...inner, set(html) {
    if (this.hasAttribute('data-wb-dlg-scroll')) counters.replaces++;
    inner.set.call(this, html);
  } });
  const mounted = await mountReplay(root, data, { isDocumentHidden: () => hidden });
  app = mounted.app;
  frame();
  return { ...mounted, ...data, root, frame, visibility, counters, jobs };
}

// V8 directly counts the production functions. No application-side counters or source rewriting.
async function profile(t) {
  const session = new Session();
  session.connect();
  t.after(() => session.disconnect());
  await session.post('Profiler.enable');
  await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  return async () => {
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const funcs = result.filter(script => script.url.includes('/desktop/src/')).flatMap(script => script.functions);
    const calls = name => funcs.filter(fn => fn.functionName === name).reduce((n, fn) => n + fn.ranges[0].count, 0);
    return { keys: calls('roundRenderKey'), html: calls('roundArticleHtml'), parses: calls('parseUnifiedPatch') };
  };
}

const sequence = 'abcdefghijklmnopqrst';
for (const scene of ['B1', 'B2', 'B3', 'B4']) {
  test('quiet replay ' + scene, async t => {
    const sample = await profile(t);
    const { app, root, frame, counters, showDiff, showChild, feed } = await fixture(t);
    const child = scene === 'B4';
    const log = () => root.querySelector(child ? '[data-wb-dlg-scroll]' : '[data-session-log]');
    const article = n => log().querySelector('article[data-round="' + n + '"]');
    if (scene === 'B3') showDiff();
    if (child) {
      showChild();
      // Positive control for the DOM setter, outside the measured run.
      const probe = log().cloneNode(false);
      probe.innerHTML = '<article></article>';
    }
    frame();
    const write = value => feed(value, child ? 'child' : 'main');
    write('预'); frame();
    const initial = await sample();
    assert.ok(initial.keys && initial.html && counters.oldKeys && counters.reads, JSON.stringify({ initial, counters }));
    if (scene === 'B3') assert.ok(initial.parses);
    if (child) assert.ok(counters.replaces);
    const history = article(1), tail = article(10);
    assert.ok(history && tail?.textContent.includes('预'));
    counters.replaces = counters.reads = counters.oldKeys = 0;
    const width = scene === 'B2' ? 4 : 1;
    let batches = 0;
    for (let i = 0; i < sequence.length; i += width) {
      for (const letter of sequence.slice(i, i + width)) write(letter);
      assert.ok(!article(10).textContent.includes('预' + sequence.slice(0, i + 1)), 'must exercise a deferred frame');
      if (!child) assert.ok(app.current.session.rounds.at(-1).steps.at(-1).text.endsWith(sequence.slice(0, i + width)));
      assert.ok(frame() > 0);
      batches++;
      assert.ok(article(10).textContent.includes('预' + sequence.slice(0, i + width)));
    }
    const metrics = { batches, ...await sample(), ...counters, history: history === article(1), active: tail === article(10) };
    t.diagnostic(JSON.stringify(metrics));
    assert.equal(batches, scene === 'B2' ? 5 : 20);
    assert.ok(article(10).textContent.includes('预' + sequence));
    assert.ok(!article(10).textContent.includes('预' + sequence.slice(1)));
    if (scene === 'B3') assert.equal(metrics.parses, 0);
    if (child) {
      assert.equal(metrics.html, 0);
      assert.equal(metrics.replaces, 0);
      assert.ok(metrics.history && metrics.active);
    }
    if (!child) {
      assert.ok(metrics.history && metrics.active);
      assert.equal(metrics.oldKeys, 0);
      assert.equal(metrics.reads, 0);
    }
  });
}

test('main / child share a frame without dropping pending output, including hidden updates', async t => {
  const { root, feed, app, showChild, visibility, frame, jobs, delegation } = await fixture(t);
  showChild(); frame();
  const main = () => root.querySelector('[data-session-log]').textContent;
  const child = () => root.querySelector('[data-wb-dlg-scroll]').textContent;
  feed('父尾段'); feed('子尾段', 'child');
  assert.equal(jobs.size, 1);
  app.updateDelegationTab(delegation.id, tab => ({ ...tab, title: '即时更新' }));
  frame();
  assert.ok(main().includes('父尾段') && child().includes('子尾段'));
  visibility(true);
  feed('甲'); feed('乙'); feed('丙', 'child');
  assert.equal(jobs.size, 0);
  assert.ok(!main().includes('甲乙'));
  visibility(false);
  assert.equal(jobs.size, 1);
  frame();
  assert.ok(main().includes('甲乙') && child().includes('丙'));
});

test('simultaneous zero IDs keep three separate drafts and stale buttons cannot target a fresh attempt', async t => {
  const { root, app, feed, frame } = await fixture(t);
  const approval = { id: '0', tool: 'Bash', detail: 'test', status: 'pending', at: new Date().toISOString() };
  const collaboration = { ...app.current.session.collaboration, pendingApprovals: [1, 2].map(n => ({
    delegationId: 'd' + n, childStageId: 'sub' + n, childAttempt: 1, targetAgentId: 'codex',
    targetEngine: 'codex', approvalId: '0', tool: 'Bash', detail: 'task' + n, createdAt: approval.at,
  })) };
  feed('A', 'main', { approvals: [approval], collaboration });
  feed('B'); frame();
  const drafts = () => [...root.querySelectorAll('[data-session-approvals] [data-approval-message]')];
  assert.equal(drafts().length, 3);
  drafts().forEach((node, n) => { node.value = 'draft' + n; });
  feed('C', 'main', { collaboration: { ...collaboration, pendingApprovals: [...collaboration.pendingApprovals].reverse() } });
  frame();
  assert.deepEqual(drafts().map(node => node.value), ['draft0', 'draft2', 'draft1']);
  const button = root.querySelector('[data-approval="0"][data-decision="allow"]');
  const current = app.current;
  const sent = [];
  app.client.decideStageApproval = async (...args) => { sent.push(args); };
  app.replaceSessionItem({ ...current, stage: { ...current.stage, attempts: 2 } }, { deferRender: true });
  button.click();
  assert.equal(sent.length, 0);
  frame();
  assert.equal(drafts()[0].value, '');
});

test('late child detail cannot undo SSE appends; a burst of mismatched patches synchronizes only once', async t => {
  const { app, client, delegation, child, frame } = await fixture(t);
  const { tailPatch } = await import('./helpers/quiet-session.mjs');
  const { applySessionStreamPatch } = await import('../desktop/src/cockpit.ts');
  const streams = [];
  const other = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (!String(url).includes('/s-child/stream')) return other(url, options);
    return new Response(new ReadableStream({ start(controller) {
      streams.push(controller);
      options.signal.addEventListener('abort', () => controller.close(), { once: true });
    } }));
  };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const event = (kind, data) => 'event: session.' + kind + '\ndata: ' + JSON.stringify(data) + '\n\n';
  const emit = async payload => { streams.at(-1).enqueue(new TextEncoder().encode(payload)); await tick(); frame(); };
  app.data.sessionStream = true;
  const detail = Promise.withResolvers();
  client.delegationDetail = () => detail.promise;
  child.session.rounds.at(-1).steps.at(-1).text = 'a'.repeat(100);
  const opening = app.openDelegationTab(delegation.id);
  await tick();
  const p1 = tailPatch(child, 'b'.repeat(25), 1);
  const p2 = tailPatch(applySessionStreamPatch(child, p1), 'c'.repeat(25), 2);
  await emit(event('snapshot', { item: child }) + event('patch', p1) + event('patch', p2));
  detail.resolve({ ...child, delegation });
  await opening;
  const body = () => app.workbench.tabs.find(tab => tab.kind === 'delegation').item.session.rounds.at(-1).steps.at(-1).text;
  assert.equal(body().length, 150);
  const bad = { ...p2, attempt: 3 };
  await emit(event('patch', bad).repeat(3));
  assert.equal(streams.length, 2);
  await emit(event('snapshot', { item: applySessionStreamPatch(applySessionStreamPatch(child, p1), p2) }));
  assert.equal(body().length, 150);
});

test('tail update discovers a new port, rewrites rescan correctly and the complete path agrees', async t => {
  const { app, root, feed, frame } = await fixture(t);
  const log = () => root.querySelector('[data-session-log]');
  const text = () => log().querySelector('[data-round="10"]').textContent;
  const old = log().querySelector('[data-round="3"]');
  const base = app.current.session.rounds.at(-1).steps.at(-1).text;
  feed(' http://localhost:4187/');
  frame();
  assert.ok(app.sessionOpen.ports.some(port => port.port === 4187));
  const rendered = text();
  app.renderSession(app.current);
  assert.equal(text(), rendered);
  const { tailPatch } = await import('./helpers/quiet-session.mjs');
  const patch = tailPatch(app.current, '已修正', 2);
  patch.round.steps.at(-1).textAppend.at = base.length;
  feed('', 'main', patch); frame();
  assert.ok(!text().includes('4187') && text().includes('已修正'));
  assert.ok(!app.sessionOpen.ports.some(port => port.port === 4187));
  assert.equal(log().querySelector('[data-round="3"]'), old);
});

test('stable Diff survives approval busy/online transitions, invalidates on equal length edits', async t => {
  const { app, showDiff, root } = await fixture(t);
  const sample = await profile(t);
  showDiff('2');
  const patch = () => root.querySelector('.session-diff-patch');
  const node = patch();
  node.scrollTop = 93;
  assert.ok((await sample()).parses > 0);
  for (const [busy, online] of [[true, true], [false, false], [false, true]]) {
    app.busy = busy;
    app.state = { kind: online ? 'live' : 'connecting' };
    app.renderWorkbench();
    assert.equal(patch(), node);
    assert.equal(patch().scrollTop, 93);
    assert.equal(root.querySelector('[data-session-diff-file]').disabled, busy || !online);
  }
  assert.equal((await sample()).parses, 0);
  showDiff('3');
  assert.ok(patch().textContent.includes('let a = 3'));
  assert.equal((await sample()).parses, 1);
  app.resetWorkbench();
  assert.equal(app.diffCache, undefined);
});

test('child history is lazy and returns to the latest conversation; tool state is attempt-local', async t => {
  const { app, root, frame, showChild, feed, delegation } = await fixture(t);
  showChild(); frame();
  const panel = () => root.querySelector('[data-wb-dlg-scroll]');
  const update = fn => app.updateDelegationTab(delegation.id, fn);
  app.childView.state.steps.add('acp-thought-1-0');
  update(tab => ({ ...tab, page: 'history' }));
  const sample = await profile(t);
  feed('隐藏期间的追加', 'child'); frame();
  assert.equal((await sample()).html, 0);
  assert.equal(panel().querySelector('article[data-round]'), null);
  update(tab => ({ ...tab, page: 'conversation' }));
  assert.ok(panel().textContent.includes('隐藏期间的追加'));
  assert.ok(app.childView.state.steps.has('acp-thought-1-0'));
  update(tab => ({ ...tab, item: { ...tab.item, stage: { ...tab.item.stage, attempts: 2 } } }));
  assert.equal(app.childView.state.steps.size, 0);
  const latest = panel().querySelector('[data-round="10"]');
  update(tab => {
    const rounds = tab.item.session.rounds.slice();
    rounds[9] = { ...rounds[9], diff: { files: 1, additions: 1, deletions: 0, attempt: 2, index: 1 } };
    return { ...tab, item: { ...tab.item, session: { ...tab.item.session, rounds } } };
  });
  feed('只读', 'child'); frame();
  assert.equal(panel().querySelector('[data-round="10"]'), latest);
  assert.equal(panel().querySelector('.session-diff-card'), null);
});

test('approval handoff requires a matching usable child; rejection drafts, scope and redlines follow the card', async t => {
  const { app, root, feed, frame, showChild, delegation } = await fixture(t);
  const at = new Date().toISOString();
  const safetyHits = [{ code: 'write_delegation', label: '工作区', reason: '需要写入测试文件' }];
  const request = { id: '0', status: 'pending', tool: '额外权限', detail: '写入…', scope: 'turn', at, safetyHits };
  const bubble = { delegationId: delegation.id, childStageId: 's-child', childAttempt: 1, targetAgentId: 'codex',
    targetEngine: 'codex', tool: request.tool, approvalId: request.id, detail: request.detail, safetyHits, createdAt: at };
  const main = () => root.querySelector('[data-dlg-bubble-approval="0"]');
  const child = () => root.querySelector('[data-wb-dlg-approvals-slot] [data-request-key]');
  showChild();
  feed('审批', 'main', { collaboration: { ...app.current.session.collaboration, pendingApprovals: [bubble] } });
  frame();
  assert.ok(main());
  assert.match(main().textContent, /允许本轮权限/);
  assert.match(main().textContent, /需要写入测试文件/);
  const message = main().querySelector('textarea');
  assert.ok(message.hidden);
  main().querySelector('[data-dlg-approve="deny"]').click();
  assert.equal(message.hidden, false);
  message.value = '仅允许读';
  main().querySelector('[data-cancel-rejection]').click();
  assert.ok(message.hidden && !app.busy);
  main().querySelector('[data-dlg-approve="deny"]').click();
  assert.ok(!app.busy && !message.hidden && message.value === '仅允许读');
  message.dispatchEvent(new window.Event('input', { bubbles: true }));
  message.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
  feed('新请求', 'main', { approvals: [{ ...request, id: '1' }] });
  frame();
  assert.equal(main().querySelector('textarea'), message);
  message.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }));
  feed('到达', 'child', { approvals: [request] });
  frame();
  assert.equal(main(), null);
  assert.match(child().textContent, /允许本轮权限/);
  assert.match(child().textContent, /需要写入测试文件/);
  assert.equal(child().querySelector('textarea').value, '仅允许读');
  app.data.sessionStream = true;
  app.childStreamReady = false;
  app.renderSessionApprovals();
  assert.equal(child().querySelector('button[data-dlg-approve]').disabled, true);
  assert.equal(main().querySelector('button[data-dlg-approve]').disabled, false);
  app.data.sessionStream = false;
  app.updateDelegationTab(delegation.id, tab => ({ ...tab, error: '连接失败' }));
  assert.equal(main().querySelector('textarea').value, '仅允许读');
});

test('a child request can precede its parent projection: closing the inspector preserves the draft and the sent decision', async t => {
  const { app, root, client, feed, frame, showChild, delegation } = await fixture(t);
  const at = new Date().toISOString();
  const requests = ['0', '1'].map(id => ({ id, at, status: 'pending', tool: '运行命令', detail: 'test ' + id }));
  const collaboration = app.current.session.collaboration;
  const pendingApprovals = requests.map(a => ({
    delegationId: delegation.id, childStageId: delegation.childStageId, childAttempt: 1,
    targetAgentId: 'codex', targetEngine: 'codex', approvalId: a.id, tool: a.tool, detail: a.detail, createdAt: at,
  }));
  const sent = [];
  client.cockpit = async () => app.data;
  client.decideStageApproval = async (...args) => { sent.push(args); };
  const card = (host, id) => root.querySelector(host + ' [data-approval-card="' + id + '"]');
  const child = id => card('[data-wb-dlg-approvals-slot]', id);
  const parent = id => card('[data-session-approvals]', id);
  showChild();
  feed('子先收到', 'child', { approvals: requests }); frame();
  for (const { id } of requests) {
    child(id).querySelector('[data-dlg-approve="deny"]').click();
    const note = child(id).querySelector('textarea');
    note.value = '请只读 ' + id;
    note.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  child('1').querySelector('[data-dlg-approve="deny"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(child('1').querySelector('[data-awaiting-decision]'));
  root.querySelector('[data-wb-close]').click(); frame();
  assert.equal(parent('0'), null, 'a closed tab alone is not a source of authority');
  feed('父稍后收到', 'main', { collaboration: { ...collaboration, pendingApprovals } }); frame();
  assert.equal(parent('0').querySelector('textarea').value, '请只读 0');
  assert.equal(parent('0').querySelector('textarea').hidden, false);
  assert.equal(parent('1').querySelector('textarea').value, '请只读 1');
  assert.ok(parent('1').querySelector('[data-awaiting-decision]'));
  parent('1').querySelector('[data-dlg-approve="allow"]').click();
  assert.deepEqual(sent, [['s-child', '1', 'deny', 1, '请只读 1', undefined]]);
  feed('权威撤销', 'main', { collaboration }); frame();
  assert.equal(parent('0'), null);
  assert.equal(parent('1'), null);
  assert.equal(app.decisions.drafts.size, 0);
  assert.equal(app.decisions.waiting.size, 0);
});

for (const state of ['cancelled', 'removed']) test('a delayed parent cannot revive a child request: ' + state, async t => {
  const { app, root, client, feed, showChild, frame, delegation } = await fixture(t);
  const at = '2026-12-27T11:00:00Z';
  const request = { id: '0', status: 'pending', tool: '运行命令', detail: 'pnpm test', at };
  const collab = app.current.session.collaboration;
  const bubble = { delegationId: delegation.id, childStageId: 's-child', childAttempt: 1, targetAgentId: 'codex',
    targetEngine: 'codex', tool: request.tool, approvalId: request.id, detail: request.detail, createdAt: at };
  const project = a => feed('同步', 'main', { collaboration: { ...collab, pendingApprovals: [a] } });
  const main = () => root.querySelector('[data-dlg-bubble-approval="0"]');
  const inspector = () => root.querySelector('[data-wb-dlg-approvals-slot] [data-request-key]');
  const calls = [];
  client.cockpit = async () => app.data;
  client.decideStageApproval = async (...args) => { calls.push(args); };
  showChild();
  project(bubble); frame();
  const old = main();
  assert.ok(old, 'no child evidence yet: parent remains actionable');
  feed('接手', 'child', { approvals: [request] }); frame();
  assert.equal(main(), null);
  inspector().querySelector('[data-dlg-approve="deny"]').click();
  const note = inspector().querySelector('textarea');
  note.value = '不能带到新请求';
  note.dispatchEvent(new window.Event('input', { bubbles: true }));
  feed('撤回', 'child', { approvals: state === 'removed' ? [] : [{ ...request, status: state }] });
  await app.decideChildApproval('s-child', '0', 'allow', 1, old);
  assert.equal(calls.length, 0, 'guard a stale action even before the next frame');
  if (state === 'cancelled') frame();
  root.querySelector('[data-wb-close]').click(); frame();
  project(bubble); frame();
  assert.equal(inspector(), null);
  assert.equal(main(), null);
  assert.equal(app.decisions.drafts.size, 0);
  project({ ...bubble, createdAt: '2026-12-27T11:01:00Z' }); frame();
  assert.equal(main().querySelector('textarea').value, '');
  await app.decideChildApproval('s-child', '0', 'allow', 1, old);
  assert.equal(calls.length, 0, 'old card must not decide a new request');
  main().querySelector('[data-dlg-approve="allow"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['s-child', '0', 'allow', 1, undefined, undefined]]);
});

test('a child-only question loses its draft on withdrawal or reassignment, not on a tab switch', async t => {
  const { app, root, feed, frame, showChild, showDiff, delegation } = await fixture(t);
  const question = { id: '0', tool: 'requestUserInput', status: 'pending', at: new Date().toISOString(),
    questions: [{ id: 'q', question: '选择目标', options: [{ label: '本机' }] }] };
  const choice = () => root.querySelector('[data-wb-dlg-approvals-slot] [data-question-choice]');
  const ask = () => { feed('问题', 'child', { approvals: [question] }); frame(); };
  showChild(); ask();
  const activeTabId = app.workbench.activeTabId;
  choice().click();
  showDiff(); frame();
  app.setWorkbenchState({ ...app.workbench, activeTabId }); frame();
  assert.ok(choice().checked);
  feed('撤回', 'child', { approvals: [] }); frame();
  ask();
  assert.equal(choice().checked, false);
  choice().click();
  root.querySelector('[data-wb-close]').click(); frame();
  const collaboration = app.current.session.collaboration;
  feed('改派', 'main', { collaboration: { ...collaboration, delegations: [{ ...delegation, childStageId: 'replacement' }] } });
  frame();
  assert.equal(app.decisions.drafts.size, 0);
  assert.equal(app.decisions.childRequests.size, 0);
});

test('accepted decision is not retryable when escalation fails', async t => {
  const { app, client, feed, frame, root } = await fixture(t);
  const approval = { id: 'p', tool: 'Bash', detail: 'test', status: 'pending', at: new Date().toISOString() };
  client.cockpit = async () => app.data;
  feed('执行', 'main', { approvals: [approval] }); frame();
  let calls = 0;
  client.decideStageApproval = async () => { calls++; };
  client.setSessionPermissionMode = async () => { throw Error('无权限'); };
  const button = () => root.querySelector('[data-approval="p"][data-escalate-mode="bypassPermissions"]');
  button().click(); button().click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls, 1);
  assert.match(root.textContent, /已允许，提权未生效/);
  assert.equal(button().disabled, true);
  assert.ok(root.querySelector('[data-awaiting-decision]'));
});

test('write-start confirmation is visible, versioned and cannot reuse an older decision', async t => {
  const { app, root, feed, frame, client, delegation } = await fixture(t);
  const pending = { ...delegation, mode: 'write', status: 'waiting_approval', startApprovalStatus: 'pending' };
  const send = revision => {
    feed('x', 'main', { collaboration: { ...app.current.session.collaboration,
      delegations: [{ ...pending, task: { ...pending.task, revision } }] } });
    frame();
  };
  const button = () => root.querySelector('[data-session-log] [data-cv-command="approve"]');
  const sent = [];
  client.cockpit = async () => app.data;
  client.controlDelegation = async (id, command) => { sent.push([id, command.revision]); return { delegation: pending }; };
  send(2);
  const old = button();
  assert.ok(old && !old.closest('details:not([open])'));
  old.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(button().disabled, true);
  send(3);
  await app.runCollabCommand(old);
  assert.equal(button().disabled, false);
  assert.deepEqual(sent, [['d1', 2]]);
  button().click();
  assert.deepEqual(sent, [['d1', 2], ['d1', 3]]);
});

test('a failed read followed by a successful read stays in the tool details, not the running or settled summary', async t => {
  const { app, root, feed, frame } = await fixture(t, 1);
  const name = 'File desktop/src/ui/delegation-ui.ts';
  const output = 'invalid line range: StartLine 1700 is greater than EndLine 350';
  const round = { ...app.current.session.rounds[0], steps: [
    { id: 'bad-range', kind: 'read', name, status: 'failed', output },
    { id: 'valid-range', kind: 'read', name, status: 'ok', input: { StartLine: 780, EndLine: 960 } },
    { id: 'progress', kind: 'text', name: 'text', text: '已读取文件。' },
  ] };
  const summary = () => root.querySelector('[data-session-log] .session-process > summary').textContent;
  feed('', 'main', { round }); frame();
  assert.match(summary(), /正在运行/);
  assert.doesNotMatch(summary(), /失败|delegation-ui\.ts|invalid line range/);

  feed('', 'main', { state: 'review', round: { ...round, state: 'review', durationMs: 192000, conclusion: '检查完成。' } });
  frame();
  assert.match(summary(), /用时/);
  assert.doesNotMatch(summary(), /失败|delegation-ui\.ts|invalid line range/);
  const step = root.querySelector('[data-step="bad-range"]');
  assert.match(step.querySelector('summary').textContent, /失败/);
  step.open = true;
  step.dispatchEvent(new window.Event('toggle'));
  assert.equal(step.querySelector('[data-session-output]').textContent, output);
});

test('quiet preview updates in place but an exception remains directly visible', async t => {
  const { root, app, delegation, feed, frame, counters } = await fixture(t);
  const summary = () => root.querySelector('[data-dlg-activity] > summary');
  const original = summary();
  assert.ok(original);
  original.click();
  counters.reads = 0;
  const patch = delta => ({ collaboration: { ...app.current.session.collaboration, delegations: [{ ...delegation, ...delta }] } });
  feed('a', 'main', patch({ livePreview: '刚刚复核' })); frame();
  assert.equal(counters.reads, 0);
  assert.equal(summary(), original);
  assert.equal(summary().parentElement.open, true);
  assert.equal(root.querySelector('[data-dlg-preview]').textContent, '刚刚复核');
  feed('b', 'main', patch({ status: 'failed', error: '文件不一致', readonlyBreachFiles: ['file.ts'] })); frame();
  assert.ok(root.querySelector('[data-dlg-card] .dlg-card-breach'));
  assert.equal(root.querySelector('[data-session="main"] .cockpit-session-dot.is-error').textContent, '只读越权');
  assert.equal(summary(), null);
});

test('integrated tools persist through list refresh; collapsed new-session navigation returns to the original log', async t => {
  const { root, app, feed, frame } = await fixture(t);
  const find = selector => root.querySelector(selector);
  const body = find('[data-cockpit-body]');
  assert.equal(body.style.getPropertyValue('--nav-w'), '268px');
  const core = find('[data-rail-popover="core"]');
  find('[data-rail-popover-toggle="core"]').click();
  feed('x', 'main', { approvals: [{ id: '0', tool: 'Bash', status: 'pending', detail: 'test' }] });
  frame();
  assert.equal(find('[data-rail-popover="core"]'), core);
  assert.equal(core.hidden, false);
  assert.equal(find('[data-session="main"] .cockpit-session-dot').textContent, '待批准');
  find('[data-rail-toggle-nav]').click();
  assert.equal(body.classList.contains('is-nav-collapsed'), true);
  const key = (key, metaKey = false) => document.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key, metaKey }));
  key('n', true);
  assert.ok(find('[data-return-session]'));
  key('Escape');
  assert.equal(app.current.workItem.id, 'main');
  assert.equal(document.activeElement, find('[data-session-log]'));
  assert.equal(body.classList.contains('is-nav-collapsed'), true);
  assert.equal(find('[data-rail-popover="core"]'), core);
});


test('an earlier correction cannot reuse the running round’s previous append marker', async t => {
  const { app, feed, frame, root } = await fixture(t);
  feed('末尾已更新'); frame();
  const old = app.current.session.rounds[2];
  const correction = { ...old, conclusion: '第三轮补正' };
  feed('', 'main', { round: correction }); frame();
  assert.match(root.querySelector('[data-session-log] [data-round="3"]').textContent, /第三轮补正/);
  assert.match(root.querySelector('[data-session-log] [data-round="10"]').textContent, /末尾已更新/);
});


test('three identical request and question IDs stay separate and a child answer reaches only its own stage', async t => {
  const { root, feed, frame, app, client } = await fixture(t);
  const at = new Date().toISOString();
  const q = label => [{ id: '0', question: label, options: [{ label }] }];
  const parent = { id: '0', tool: 'requestUserInput', status: 'pending', at, questions: q('父会话') };
  const bubbles = [1, 2].map(n => ({ delegationId: 'd' + n, childStageId: 'child' + n, childAttempt: n,
    targetEngine: 'codex', targetAgentId: 'codex', tool: parent.tool, approvalId: parent.id,
    kind: 'question', questions: q('子会话' + n), title: '检查' + n, createdAt: at }));
  const collab = { ...app.current.session.collaboration, pendingApprovals: bubbles };
  const calls = [];
  client.cockpit = async () => app.data;
  client.decideStageApproval = async (...args) => { calls.push(args); };
  feed('提问', 'main', { approvals: [parent], collaboration: collab }); frame();
  const radios = () => [...root.querySelectorAll('[data-session-approvals] [data-question-choice]')];
  assert.equal(new Set(radios().map(r => r.name)).size, 3);
  radios().forEach(r => r.click());
  feed('交换', 'main', { collaboration: { ...collab, pendingApprovals: bubbles.slice().reverse() } }); frame();
  assert.deepEqual(radios().filter(r => r.checked).map(r => r.value), ['父会话', '子会话2', '子会话1']);
  const allow = root.querySelector('button[data-child-stage-id="child2"][data-dlg-approve="allow"]');
  allow.click(); allow.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['child2', '0', 'allow', 2, undefined, { 0: ['子会话2'] }]]);
});
