import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { parseAgySessionRounds, agyPromptLine } from '../src/task-center/agy-live.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { diffStreamRound, roundBaseline } from '../src/task-center/session-stream.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';

function jsonl(rows) {
  return `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
}

test('agy: delivered prompt with logOffset opens running round immediately without full log reparse while queued prompt stays pending', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-agy-eager-round-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stage = {
    id: 'stage-agy-eager',
    workItemId: 'wi-agy-eager',
    stageKey: 'session',
    status: 'claimed',
    attempts: 1,
    updatedAt: '2026-12-01T00:00:00Z',
  };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'agy',
    controlDir: dir,
    worktree: root,
    isGitRepo: false,
    sessionId: 'sess-eager',
    startedAt: '2026-12-01T00:00:00Z',
    permissionMode: 'auto',
  }));
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });

  const inbox = new AttemptInbox(dir);
  const seq1 = inbox.send(seq => agyPromptLine(seq, 'sess-eager', '第一轮任务'), { text: '第一轮任务', method: 'session/prompt' });
  const round1Log = jsonl([
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-eager', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮完成。\n状态：完成' } } } },
    { jsonrpc: '2.0', id: seq1, result: { stopReason: 'end_turn' } },
  ]);
  writeFileSync(log, round1Log);
  const offsetAfterR1 = Buffer.byteLength(round1Log);
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1, offsets: { [seq1]: 0 } }));

  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt'), workspaceDir: root });
  const settled = local.session(stage);
  assert.equal(settled.rounds.length, 1);
  assert.equal(settled.rounds[0].state, 'review');
  assert.equal(settled.pendingInputs.length, 0);

  // Send follow-up prompt 2 before relay delivers it -> stays in pendingInputs (delivered: false)
  const seq2 = inbox.send(seq => agyPromptLine(seq, 'sess-eager', '排查卡顿'), { text: '排查卡顿', method: 'session/prompt' });
  stage.updatedAt = '2026-12-01T00:00:01Z';
  const beforeDelivery = local.session(stage);
  assert.equal(beforeDelivery.rounds.length, 1);
  assert.equal(beforeDelivery.pendingInputs.length, 1);
  assert.equal(beforeDelivery.pendingInputs[0].delivered, false);

  // Measure bytes read when relay delivers seq2 and writes offsets[seq2] without any new stdout yet
  let bytesRead = 0;
  const origReadRange = local.readLogRange.bind(local);
  local.readLogRange = (...args) => {
    const chunk = origReadRange(...args);
    bytesRead += Buffer.byteLength(chunk);
    return chunk;
  };
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq2, offsets: { [seq1]: 0, [seq2]: offsetAfterR1 } }));
  stage.updatedAt = '2026-12-01T00:00:02Z';

  const afterDelivery = local.session(stage);
  assert.equal(afterDelivery.state, 'running');
  assert.equal(afterDelivery.pendingInputs.length, 0, 'delivered agy prompt must immediately transition out of pendingInputs');
  assert.equal(afterDelivery.rounds.length, 2, 'delivered agy prompt opens running round 2 before first ACP stdout update');
  assert.equal(afterDelivery.rounds[1].state, 'running');
  assert.equal(afterDelivery.rounds[1].inputs[0].text, '排查卡顿');
  assert.equal(afterDelivery.rounds[1].inputs[0].delivered, true);
  assert.ok(bytesRead <= 1024, `logOffset fill should stay append-only without rereading full log (read ${bytesRead} bytes)`);

  // A 3rd prompt queued while round 2 is running stays in pendingInputs (delivered: false)
  const seq3 = inbox.send(seq => agyPromptLine(seq, 'sess-eager', '顺便看下测试'), { text: '顺便看下测试', method: 'session/prompt' });
  stage.updatedAt = '2026-12-01T00:00:03Z';
  const withQueued = local.session(stage);
  assert.equal(withQueued.rounds.length, 2);
  assert.equal(withQueued.pendingInputs.length, 1);
  assert.equal(withQueued.pendingInputs[0].seq, seq3);
  assert.equal(withQueued.pendingInputs[0].delivered, false);

  // Standalone parseAgySessionRounds also handles empty log + delivered logOffset=0 vs missing logOffset
  const promptLine1 = agyPromptLine(1, 'sess-eager', '首轮');
  const emptyWithOffset = parseAgySessionRounds('', [{ seq: 1, at: '2026-12-01T00:00:00Z', text: '首轮', method: 'session/prompt', line: promptLine1, logOffset: 0 }], 1);
  assert.equal(emptyWithOffset.rounds.length, 1);
  assert.equal(emptyWithOffset.rounds[0].state, 'running');
  assert.equal(emptyWithOffset.pendingInputs.length, 0);

  const emptyWithoutOffset = parseAgySessionRounds('', [{ seq: 1, at: '2026-12-01T00:00:00Z', text: '首轮', method: 'session/prompt', line: promptLine1 }], 1);
  assert.equal(emptyWithoutOffset.rounds.length, 0, 'without logOffset (e.g. truncated log), do not fabricate a round');
});

test('CockpitApp: incremental log patching preserves DOM nodes across SSE patches, 1s clock ticks live, and optimistic send avoids redundant cockpit polls', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://perf-ui.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame'].map(k => [k, globalThis[k]]));
  const store = new Map();
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 4),
    cancelAnimationFrame: id => clearTimeout(id),
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  });

  const startedAt = new Date(Date.now() - 12_000).toISOString();
  const earlierAt = '2026-11-30T00:00:00.000Z';
  const makeRound = num => ({
    number: num,
    state: 'review',
    durationMs: 42_000,
    inputs: [{ seq: num, text: `第 ${num} 轮指令`, at: earlierAt, delivered: true }],
    steps: [
      { id: `r${num}-s1`, kind: 'read', name: 'Read', status: 'ok', input: { file_path: `src/f${num}.ts` }, output: 'ok' },
      { id: `r${num}-s2`, kind: 'command', name: 'Bash', status: 'ok', input: { command: `test ${num}` }, output: 'pass' },
    ],
    conclusion: `第 ${num} 轮已完成，见 \`src/f${num}.ts\`。`,
  });

  const runningRound = {
    number: 10,
    state: 'running',
    inputs: [{ seq: 10, text: '排查卡顿原因', at: startedAt, delivered: true }],
    steps: [
      { id: 'r10-s1', kind: 'other', name: 'Run update_steps', status: 'ok', input: { steps: 3 }, output: 'OK' },
      { id: 'r10-s2', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'ls -lt /tmp' }, output: 'total 0' },
      { id: 'r10-run', kind: 'command', name: 'Bash', status: 'running', input: { command: 'node bench.mjs' }, output: 'line 1' },
    ],
  };

  const snapshot = {
    available: true,
    sessionStream: true,
    project: { id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true },
    projects: [{ id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true }],
    agents: [{ id: 'agy', name: 'agy', engine: 'agy' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'w-perf', projectId: 'p', title: '长会话卡顿测试', template: 'session', status: 'running', createdAt: earlierAt, updatedAt: startedAt },
      stage: { id: 's-perf', workItemId: 'w-perf', stageKey: 'session', agentId: 'agy', attempts: 1, status: 'claimed', updatedAt: startedAt },
      session: {
        stageId: 's-perf', attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false,
        approvals: [], pendingInputs: [], worktree: '/wt',
        rounds: [...Array.from({ length: 9 }, (_, i) => makeRound(i + 1)), runningRound],
      },
    }],
  };

  let cockpitPolls = 0;
  let eventController;
  let streamController;
  let resolveInputPost;
  let rejectNextInput = false;
  let nextInputSeq = 11;
  const sentInputs = [];
  const enc = new TextEncoder();

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(controller) {
          eventController = controller;
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') {
      cockpitPolls++;
      return Response.json(snapshot);
    }
    if (path === '/api/v1/cockpit/sessions/s-perf/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          streamController = controller;
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/stages/s-perf/input') {
      const body = JSON.parse(options.body);
      sentInputs.push(body);
      if (rejectNextInput) {
        rejectNextInput = false;
        return Response.json({ error: '测试发送失败' }, { status: 409 });
      }
      await new Promise(resolve => { resolveInputPost = resolve; });
      return Response.json({ seq: nextInputSeq++ }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp, sessionMarkdown } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  const app = new CockpitApp(new CoreClient('http://perf-ui.invalid', 'test'), root, () => {}, () => {}, snapshot, undefined, undefined, {
    pollIntervalMs: 50,
    reconcileIntervalMs: 60_000,
    minRetryMs: 20,
    maxRetryMs: 40,
  });
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  const until = async (check, timeout = 2500) => {
    const end = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > end) throw new Error('Timed out');
      await new Promise(r => setTimeout(r, 10));
    }
  };

  await app.start();
  app.focusTask('w-perf');
  await until(() => Boolean(streamController) && root.querySelectorAll('[data-round]').length === 10);

  // Capture DOM node identities BEFORE streaming patches
  const completedRound1 = root.querySelector('article[data-round="1"]');
  const completedRound9 = root.querySelector('article[data-round="9"]');
  const runningArticle = root.querySelector('article[data-round="10"]');
  const runningProcess = root.querySelector('details.session-process[data-turn="10"]');
  const runningProcessSummary = runningProcess.querySelector(':scope > summary');
  const activityGroup = runningProcess.querySelector('details.session-activity-group');
  const activitySummary = activityGroup.querySelector(':scope > summary');
  const step1El = activityGroup.querySelector('details[data-step="r10-s1"]');
  const runningTailEl = runningProcess.querySelector('details[data-step="r10-run"]');
  const sidebarBtn = root.querySelector('[data-cockpit-nav] button[data-session="w-perf"]');

  // Open the running tail tool so we also verify live output patching in-place
  runningTailEl.open = true;
  runningTailEl.dispatchEvent(new dom.window.Event('toggle'));
  assert.match(runningTailEl.textContent, /line 1/);

  // Push SSE patch: append output to r10-run, add a completed tool r10-s3, and update thinkingTokens
  streamController.enqueue(enc.encode(`id: 2\nevent: session.patch\ndata: ${JSON.stringify({
    revision: 2,
    attempt: 1,
    state: 'running',
    totalRounds: 10,
    round: {
      number: 10,
      state: 'running',
      thinkingTokens: 420,
      inputs: [{ seq: 10, text: '排查卡顿原因', at: startedAt, delivered: true }],
      steps: [
        { id: 'r10-s1', same: true, keepOutput: true },
        { id: 'r10-s2', same: true, keepOutput: true },
        { id: 'r10-s3', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'node -e "ok"' }, output: 'done' },
        { id: 'r10-run', same: true, outputAppend: { at: 6, value: '\nline 2' } },
      ],
    },
    pendingInputs: [],
    approvals: [],
  })}\n\n`));

  await until(() => runningProcess.textContent.includes('正在思考（约 420 tokens）'));

  // Assert STRICT DOM node preservation (===) across SSE patch
  assert.equal(root.querySelector('article[data-round="1"]'), completedRound1, 'completed round 1 DOM node must be reused untouched');
  assert.equal(root.querySelector('article[data-round="9"]'), completedRound9, 'completed round 9 DOM node must be reused untouched');
  assert.equal(root.querySelector('article[data-round="10"]'), runningArticle, 'running round article must be patched in place');
  assert.equal(root.querySelector('details.session-process[data-turn="10"]'), runningProcess, 'running process <details> must be preserved');
  assert.equal(runningProcess.querySelector(':scope > summary'), runningProcessSummary, 'running process <summary> must be preserved');
  assert.equal(runningProcess.querySelector('details.session-activity-group'), activityGroup, 'activity group <details> must be preserved');
  assert.equal(activityGroup.querySelector(':scope > summary'), activitySummary, 'activity group <summary> must be preserved');
  assert.equal(activityGroup.querySelector('details[data-step="r10-s1"]'), step1El, 'unchanged step DOM node must be preserved');
  assert.equal(runningProcess.querySelector('details[data-step="r10-run"]'), runningTailEl, 'running tail step DOM node must be preserved');
  assert.equal(root.querySelector('[data-cockpit-nav] button[data-session="w-perf"]'), sidebarBtn, 'sidebar button must not be rebuilt when nav state is unchanged');
  assert.ok(activityGroup.querySelector('details[data-step="r10-s3"]'), 'new completed tool step appended incrementally');
  assert.match(runningTailEl.textContent, /line 1\nline 2/, 'open running tool output updates in place');

  // Verify sessionMarkdown cache hits return identical sanitized HTML
  const md1 = sessionMarkdown('核对 `src/index.ts` 与 **性能**');
  const md2 = sessionMarkdown('核对 `src/index.ts` 与 **性能**');
  assert.equal(md1, md2);

  // Verify 1-second running clock ticks live WITHOUT any SSE patches or cockpit polls
  const pollsBeforeClock = cockpitPolls;
  const clockBefore = root.querySelector('[data-running-clock]').textContent;
  await until(() => root.querySelector('[data-running-clock]').textContent !== clockBefore, 2200);
  assert.equal(cockpitPolls, pollsBeforeClock, '1s running clock tick must not trigger /api/v1/cockpit polling');

  // Verify optimistic send: appears at 0ms before POST resolves, doesn't lock global UI, avoids extra /api/v1/cockpit
  const pollsBeforeSend = cockpitPolls;
  const textarea = root.querySelector('[data-session-compose] textarea[name="input"]');
  textarea.value = '下一轮请补充单测';
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const form = root.querySelector('[data-session-compose]');
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  assert.equal(textarea.value, '', 'composer clears immediately on submit');
  const queuedBubble = root.querySelector('.session-queued .session-user.is-pending');
  assert.ok(queuedBubble, 'optimistic pending bubble appears synchronously before POST resolves');
  assert.match(queuedBubble.textContent, /下一轮请补充单测/);
  assert.match(queuedBubble.textContent, /等待当前轮结束后开始/);
  assert.equal(root.querySelector('[data-session-diff-open]').disabled, false, 'sending must not set global busy that disables header buttons');

  await until(() => typeof resolveInputPost === 'function');
  resolveInputPost();
  // Simulate LiveBoard broadcasting stage_task.input and intervention.recorded for the active SSE session
  eventController.enqueue(enc.encode(`id: 1\nevent: stage_task.input\ndata: ${JSON.stringify({
    seq: 1, type: 'stage_task.input', payload: { workItemId: 'w-perf', stageId: 's-perf', attempt: 1, inputSeq: 11, body: '下一轮请补充单测', actor: 'admin' },
  })}\n\n`));
  eventController.enqueue(enc.encode(`id: 2\nevent: intervention.recorded\ndata: ${JSON.stringify({
    seq: 2, type: 'intervention.recorded', payload: { intervention: { id: 1, workItemId: 'w-perf', category: 'proactive', subtype: 'running_input' } },
  })}\n\n`));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(cockpitPolls, pollsBeforeSend, 'active SSE session send must not trigger redundant full /api/v1/cockpit reloads');
  assert.match(root.querySelector('[data-cockpit-today]').textContent, /主动\s*1/, 'suppressed intervention.recorded updates today counter locally');

  // When SSE echoes seq 11 inside pendingInputs, optimistic bubble is deduplicated cleanly (exactly 1 bubble)
  streamController.enqueue(enc.encode(`id: 3\nevent: session.patch\ndata: ${JSON.stringify({
    revision: 3, attempt: 1, state: 'running', totalRounds: 10,
    round: {
      number: 10, state: 'running',
      inputs: [{ seq: 10, text: '排查卡顿原因', at: startedAt, delivered: true }],
      steps: [
        { id: 'r10-s1', same: true, keepOutput: true },
        { id: 'r10-s2', same: true, keepOutput: true },
        { id: 'r10-s3', same: true, keepOutput: true },
        { id: 'r10-run', same: true, keepOutput: true },
      ],
    },
    pendingInputs: [{ seq: 11, text: '下一轮请补充单测', at: new Date().toISOString(), delivered: false }],
    approvals: [],
  })}\n\n`));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(root.querySelectorAll('.session-queued .session-user.is-pending').length, 1, 'server echo deduplicates optimistic bubble cleanly');

  // Verify identical follow-up text within 10s is NOT falsely pruned against prior server inputs
  resolveInputPost = undefined;
  textarea.value = '下一轮请补充单测';
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(root.querySelectorAll('.session-queued .session-user.is-pending').length, 2, 'duplicate text follow-up must keep its own optimistic bubble');
  await until(() => typeof resolveInputPost === 'function');
  resolveInputPost();
  await new Promise(r => setTimeout(r, 40));
  // Echo seq 12 so second duplicate optimistic bubble deduplicates cleanly (leaving 2 server pending bubbles)
  streamController.enqueue(enc.encode(`id: 4\nevent: session.patch\ndata: ${JSON.stringify({
    revision: 4, attempt: 1, state: 'running', totalRounds: 10,
    round: {
      number: 10, state: 'running',
      inputs: [{ seq: 10, text: '排查卡顿原因', at: startedAt, delivered: true }],
      steps: [
        { id: 'r10-s1', same: true, keepOutput: true },
        { id: 'r10-s2', same: true, keepOutput: true },
        { id: 'r10-s3', same: true, keepOutput: true },
        { id: 'r10-run', same: true, keepOutput: true },
      ],
    },
    pendingInputs: [
      { seq: 11, text: '下一轮请补充单测', at: new Date().toISOString(), delivered: false },
      { seq: 12, text: '下一轮请补充单测', at: new Date().toISOString(), delivered: false },
    ],
    approvals: [],
  })}\n\n`));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(root.querySelectorAll('.session-queued .session-user.is-pending').length, 2, 'second duplicate follow-up deduplicates 1-to-1 on seq 12');

  // Verify send-error rollback restores draft AND uploaded attachments, removing failed optimistic bubble
  const revokedUrls = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = url => { revokedUrls.push(url); };
  t.after(() => { URL.revokeObjectURL = origRevoke; });
  app.attachments.restore('w-perf', [{
    key: 'a-test-1',
    name: '截图-01.png',
    size: 1024,
    kind: 'image',
    status: 'ready',
    previewUrl: 'blob:test-preview-1',
    meta: { id: 'att-1', name: '截图-01.png', mediaType: 'image/png', size: 1024, kind: 'image' },
  }]);
  rejectNextInput = true;
  textarea.value = '会失败的消息';
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-cockpit-feedback]').textContent.includes('测试发送失败'));
  assert.equal(textarea.value, '会失败的消息', 'failed send restores draft text');
  assert.equal(app.attachments.list('w-perf').length, 1, 'failed send restores uploaded attachments');
  assert.equal(app.attachments.list('w-perf')[0].name, '截图-01.png');
  assert.equal(revokedUrls.length, 0, 'failed send must not revoke restored attachment preview URL');
  assert.equal(root.querySelectorAll('.session-queued .session-user.is-pending').length, 2, 'failed optimistic bubble is removed');
});

test('backend caches: AttemptInbox countEntries/cache isolation, settled systemEvents cache, and diffStreamRound meta cache', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-backend-caches-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stage = { id: 'st-cache', workItemId: 'wi-cache', stageKey: 'session', status: 'claimed', attempts: 1, updatedAt: '2026-12-01T00:00:00Z' };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'agy', controlDir: dir, worktree: root, isGitRepo: false, sessionId: 'sess-cache', startedAt: '2026-12-01T00:00:00Z',
  }));

  const inbox = new AttemptInbox(dir);
  const s1 = inbox.send(seq => agyPromptLine(seq, 'sess-cache', '/compact'), { kind: 'command', commandName: 'compact', text: '/compact', method: 'session/prompt' });
  const s2 = inbox.send(seq => agyPromptLine(seq, 'sess-cache', 'hello'), {
    text: 'hello',
    method: 'session/prompt',
    attachments: [{ id: 'att-1', name: 'shot.png', mediaType: 'image/png', size: 100, kind: 'image' }],
  });
  assert.equal(inbox.countEntries(), 2);

  // Verify AttemptInbox cache returns defensive copies (including nested arrays/objects)
  const firstRead = inbox.entries();
  firstRead[0].logOffset = 99999;
  firstRead[1].attachments[0].name = 'mutated.png';
  const secondRead = inbox.entries();
  assert.equal(secondRead[0].logOffset, undefined, 'mutating returned entry must not pollute AttemptInbox cache');
  assert.equal(secondRead[1].attachments[0].name, 'shot.png', 'mutating nested attachments must not pollute AttemptInbox cache');

  // Verify settled systemEvents cache does not recompute when log grows OR when later user messages advance attemptAcked
  const log = stageLogPath(dataDir, stage.id, 1);
  writeFileSync(log, jsonl([
    { jsonrpc: '2.0', id: s1, result: { stopReason: 'end_turn' } },
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-cache', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在处理' } } } },
  ]));
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: s2, offsets: { [s1]: 0, [s2]: 50 } }));

  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt'), workspaceDir: root });
  const firstSession = local.session(stage);
  assert.equal(firstSession.systemEvents?.length, 1);
  assert.equal(firstSession.systemEvents[0].status, 'ok');
  const cachedRef = local.systemEventsCache.get(dir);
  assert.equal(cachedRef?.settled, true);

  // Append more output + send a later prompt that advances attemptAcked -> settled systemEvents entry stays cached
  const s3 = inbox.send(seq => agyPromptLine(seq, 'sess-cache', 'follow-up'), { text: 'follow-up', method: 'session/prompt' });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: s3, offsets: { [s1]: 0, [s2]: 50, [s3]: 200 } }));
  appendFileSync(log, jsonl([
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-cache', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续' } } } },
  ]));
  stage.updatedAt = '2026-12-01T00:00:05Z';
  const secondSession = local.session(stage);
  assert.equal(secondSession.systemEvents?.length, 1);
  assert.equal(local.systemEventsCache.get(dir), cachedRef, 'settled systemEvents cache entry must be reused even as attemptAcked and log grow');

  // Verify Claude /compact does NOT settle prematurely on compact_boundary before final result arrives
  const claudeStage = { id: 'st-claude-compact', workItemId: 'wi-cc', stageKey: 'session', status: 'claimed', attempts: 1, updatedAt: '2026-12-01T00:00:00Z' };
  const claudeDir = join(dataDir, 'control', `${claudeStage.id}-a1`);
  mkdirSync(join(claudeDir, 'receipts'), { recursive: true });
  mkdirSync(join(dataDir, 'logs', claudeStage.id), { recursive: true });
  writeFileSync(join(claudeDir, 'local.json'), JSON.stringify({
    engine: 'claude-code', controlDir: claudeDir, worktree: root, isGitRepo: false, sessionId: 'cc-1', startedAt: '2026-12-01T00:00:00Z',
  }));
  const claudeInbox = new AttemptInbox(claudeDir);
  const c1 = claudeInbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: '/compact' } }), { kind: 'command', commandName: 'compact', text: '/compact' });
  const claudeLog = stageLogPath(dataDir, claudeStage.id, 1);
  writeFileSync(claudeLog, jsonl([
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } },
  ]));
  writeFileSync(join(claudeDir, 'receipts', 'ack.json'), JSON.stringify({ seq: c1 }));
  const beforeResult = local.session(claudeStage);
  assert.equal(beforeResult.systemEvents?.[0]?.status, 'ok');
  assert.equal(local.systemEventsCache.get(claudeDir)?.settled, false, 'claude compact_boundary without result must not lock settled cache yet');
  appendFileSync(claudeLog, jsonl([
    { type: 'result', subtype: 'success', is_error: false, result: 'Compacted 120k -> 18k tokens' },
  ]));
  claudeStage.updatedAt = '2026-12-01T00:00:06Z';
  const afterResult = local.session(claudeStage);
  assert.equal(afterResult.systemEvents?.[0]?.detail, 'Compacted 120k -> 18k tokens', 'subsequent claude result detail must be picked up');
  assert.equal(local.systemEventsCache.get(claudeDir)?.settled, true, 'after claude result arrives, cache settles');

  // Verify diffStreamRound with shared input object references
  const sharedInput = { command: 'pnpm test', payload: 'x'.repeat(20_000) };
  const r1 = { number: 1, state: 'running', inputs: [], steps: [{ id: 'c1', kind: 'command', name: 'Bash', status: 'running', input: sharedInput, output: 'a' }] };
  const base = roundBaseline(r1);
  const d1 = diffStreamRound(base, { ...r1, steps: [{ ...r1.steps[0], output: 'ab' }] });
  assert.equal(d1.changed, true);
  assert.deepEqual(d1.patch.steps[0], { id: 'c1', same: true, outputAppend: { at: 1, value: 'b' } });
  const d2 = diffStreamRound(d1.next, { ...r1, steps: [{ ...r1.steps[0], status: 'ok', output: 'ab' }] });
  assert.equal(d2.changed, true);
  assert.equal(d2.patch.steps[0].status, 'ok');
  assert.equal(d2.patch.steps[0].keepOutput, true);
});
