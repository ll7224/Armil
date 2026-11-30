import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProcessBlocks, coercePermissionMode, defaultPermissionModeForEngine, diffFileStatusLabel, effectiveAgentModels, formatSessionModelHint, groupActiveSessionsByProject, groupSessionSteps, isValidSessionModelDraft, normalizeSystemEvents, permissionModesForEngine, sessionDuration, sessionGroups, sessionLabel, sessionModelOptions, sessionStatusDot, splitDiffFilePath } from '../desktop/src/cockpit.ts';
import { sessionLogKey, sessionRoundsHtml, SESSION_ROUNDS_PER_PAGE, TOOL_OUTPUT_PREVIEW_LENGTH, sessionMatchesQuery, visibleSessionRounds } from '../desktop/src/ui/cockpit.ts';
import { CockpitNotificationTracker, cockpitNotificationCandidate, listenCockpitNotificationActionsWith, notificationTaskId, sendCockpitNotification, shouldSuppressCockpitNotification } from '../desktop/src/notifications.ts';

const at = seconds => new Date(Date.UTC(2026, 10, 20, 0, 0, seconds)).toISOString();
const item = (id, state, wait, approvals = []) => ({ workItem: { id, title: id, updatedAt: at(wait) }, stage: { status: 'claimed', updatedAt: at(0) }, session: { state, waitingSince: at(wait), approvals } });
test('cockpit inbox puts the longest wait first, includes approvals, and separates running, elsewhere, and accepted sessions', () => {
  const groups = sessionGroups([item('new', 'question', 20), item('done', 'accepted', 5), item('run', 'running', 0), item('old', 'review', 1), item('approval', 'running', 10, [{ tool: 'Bash', status: 'pending' }])]);
  assert.deepEqual(groups.map(group => [group.key, group.items.map(item => item.workItem.id)]), [['waiting', ['old', 'approval', 'new']], ['running', ['run']], ['elsewhere', []], ['ended', ['done']]]);
  assert.equal(sessionLabel(groups[0].items[1]), '想用 Bash');
});
test('sessionStatusDot maps running to green, completed/waiting to blue, errors/interrupted to red, and archived to null', () => {
  assert.equal(sessionStatusDot(item('r', 'running', 0)), 'running');
  assert.equal(sessionStatusDot({ ...item('p', 'running', 0), stage: { status: 'ready', updatedAt: at(0) } }), 'running');
  assert.equal(sessionStatusDot(item('rev', 'review', 1)), 'done');
  assert.equal(sessionStatusDot(item('q', 'question', 1)), 'done');
  assert.equal(sessionStatusDot(item('w', 'waiting', 1)), 'done');
  assert.equal(sessionStatusDot(item('app', 'running', 1, [{ tool: 'Bash', status: 'pending' }])), 'done');
  assert.equal(sessionStatusDot(item('int', 'interrupted', 1)), 'error');
  assert.equal(sessionStatusDot({ ...item('f', 'running', 1), stage: { status: 'failed', error: 'boom', updatedAt: at(1) } }), 'error');
  assert.equal(sessionStatusDot({ ...item('me', 'review', 1), session: { ...item('me', 'review', 1).session, model: { error: 'bad model' } } }), 'error');
  assert.equal(sessionStatusDot(item('acc', 'accepted', 1)), null);
  assert.equal(sessionStatusDot({ ...item('arch', 'question', 1), workItem: { id: 'arch', title: 'arch', updatedAt: at(1), archivedAt: at(2) } }), null);
  // Stale failed systemEvent from an earlier round must not keep a newer running/completed session stuck on red
  const staleSysErrRunning = {
    ...item('s-run', 'running', 2),
    session: { ...item('s-run', 'running', 2).session, rounds: [{ number: 1, state: 'review' }, { number: 2, state: 'running' }], systemEvents: [{ id: 'e1', seq: 1, at: at(1), afterRound: 1, command: 'compact', status: 'failed', summary: 'err' }] },
  };
  assert.equal(sessionStatusDot(staleSysErrRunning), 'running');
  const staleSysErrDone = {
    ...item('s-done', 'review', 2),
    session: { ...item('s-done', 'review', 2).session, rounds: [{ number: 1, state: 'review' }, { number: 2, state: 'review' }], systemEvents: [{ id: 'e1', seq: 1, at: at(1), afterRound: 1, command: 'compact', status: 'failed', summary: 'err' }] },
  };
  assert.equal(sessionStatusDot(staleSysErrDone), 'done');
  // Failed maintenance slash commands (e.g. /compact) must never turn the sidebar status dot red
  const currentSysErr = {
    ...item('s-err', 'review', 2),
    session: { ...item('s-err', 'review', 2).session, rounds: [{ number: 1, state: 'review' }, { number: 2, state: 'review' }], systemEvents: [{ id: 'e2', seq: 2, at: at(2), afterRound: 2, command: 'compact', status: 'failed', summary: 'err' }] },
  };
  assert.equal(sessionStatusDot(currentSysErr), 'done');
});
test('groupActiveSessionsByProject sorts safely with missing timestamps and preserves primary project bucket', () => {
  // 0 项目（LP-04）：不再虚构 agent-os 分组
  assert.deepEqual(groupActiveSessionsByProject([], undefined), []);
  assert.deepEqual(groupActiveSessionsByProject([], []), []);
  const a = { ...item('a', 'review', 10), workItem: { id: 'a', title: 'a', projectId: 'agent-os', updatedAt: 'not-a-date' }, stage: { status: 'claimed', updatedAt: '' } };
  const b = { ...item('b', 'running', 20), workItem: { id: 'b', title: 'b', projectId: 'agent-os', updatedAt: at(20) }, stage: { status: 'claimed', updatedAt: at(20) } };
  const c = { ...item('c', 'review', 30), workItem: { id: 'c', title: 'c', projectId: 'other', updatedAt: at(30) }, stage: { status: 'claimed', updatedAt: at(30) } };
  const grouped = groupActiveSessionsByProject([a, b, c, item('done', 'accepted', 40)], { id: 'agent-os', name: '偃师' });
  assert.deepEqual(grouped.map(p => [p.id, p.name, p.items.map(i => i.workItem.id)]), [
    ['agent-os', '偃师', ['b', 'a']],
    ['other', 'other', ['c']],
  ]);
});
test('only consecutive read/search steps form a group, and duration labels retain seconds', () => {
  const steps = ['read', 'search', 'text', 'read', 'edit', 'command', 'read', 'read'].map((kind, id) => ({ kind, id: String(id), name: kind }));
  assert.deepEqual(groupSessionSteps(steps).map(group => group.length), [2, 1, 1, 1, 1, 2]);
  assert.equal(sessionDuration(5630999), '93m 50s');
  assert.equal(sessionDuration(990), '0s');
});
test('all cockpit engines expose the unified 3-tier permission modes and default to auto', () => {
  for (const engine of ['claude-code', 'agy', 'codex']) {
    assert.deepEqual(permissionModesForEngine(engine), ['default', 'auto', 'bypassPermissions']);
    assert.equal(defaultPermissionModeForEngine(engine), 'auto');
  }
  assert.equal(coercePermissionMode('on-request'), 'auto');
  assert.equal(coercePermissionMode('untrusted'), 'default');
  assert.equal(coercePermissionMode('never'), 'bypassPermissions');
  assert.equal(coercePermissionMode('accept-edits'), 'auto');
});

test('running rounds start expanded with interleaved process flow, tail running step, and stripped worktree paths', () => {
  const worktree = '/Users/Apple/.agent-os/worktrees/d934592e-abc';
  const html = sessionRoundsHtml([{
    number: 1,
    inputs: [{ seq: 1, text: '检查', at: at(0), delivered: true }],
    state: 'running',
    steps: [
      { id: 's1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: `${worktree}/src/index.ts` }, output: 'ok' },
      { id: 's2', kind: 'text', name: '说明', text: '   ' },
      { id: 's3', kind: 'command', name: 'Bash', status: 'running', input: { command: `git status &&\nls -la ${worktree}/docs/spec.md\n  && echo ${'x'.repeat(200)}` } },
    ],
  }], new Set(), new Set(), 'Claude', worktree);
  assert.match(html, /<details class="session-process" data-turn="1" open\b/);
  assert.doesNotMatch(html, /session-process-preview/);
  assert.doesNotMatch(html, new RegExp(worktree));
  assert.match(html, /src\/index\.ts/);
  assert.match(html, /is-running-tail/);
  assert.match(html, /git status &amp;&amp; ls -la docs\/spec\.md &amp;&amp; echo x+…<\/code>/);
});

test('running round surfaces live thinkingTokens as tail status row and sessionLogKey tracks thinking progress', () => {
  const initialRound = {
    number: 1,
    inputs: [{ seq: 1, text: '排查卡顿', at: at(0), delivered: true }],
    state: 'running',
    thinkingTokens: 313,
    steps: [],
  };
  const htmlInitial = sessionRoundsHtml([initialRound], new Set(), new Set(), 'Claude');
  assert.match(htmlInitial, /正在思考（约 313 tokens）…/);
  assert.doesNotMatch(htmlInitial, /正在准备这一轮…/);

  const midTurnRound = {
    ...initialRound,
    thinkingTokens: 1500,
    steps: [
      { id: 's1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: 'src/a.ts' }, output: 'ok' },
      { id: 's2', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'git status' }, output: 'clean' },
    ],
  };
  const htmlMidTurn = sessionRoundsHtml([midTurnRound], new Set(), new Set(), 'Claude');
  assert.match(htmlMidTurn, /读取了文件、运行了命令/);
  assert.match(htmlMidTurn, /session-thinking-row/);
  assert.match(htmlMidTurn, /正在思考（约 1\.5k tokens）…/);

  const k1 = sessionLogKey([initialRound], [], new Set());
  const k2 = sessionLogKey([{ ...initialRound, thinkingTokens: 512 }], [], new Set());
  const k3 = sessionLogKey([{ ...initialRound, thinkingTokens: undefined }], [], new Set());
  assert.notEqual(k1, k2);
  assert.notEqual(k2, k3);
});

test('buildProcessBlocks groups mixed/same tools, auto-compact, viewed images, and tail running steps cleanly', () => {
  const worktree = '/wt';
  const blocks = buildProcessBlocks([
    { id: 'c1', kind: 'compact', name: '上下文已自动压缩', status: 'ok' },
    { id: 't1', kind: 'text', name: '说明', text: '先看改动' },
    { id: 'e1', kind: 'edit', name: 'Edit', status: 'ok', input: { file_path: '/wt/src/a.ts' } },
    { id: 'r1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/wt/src/b.ts' } },
    { id: 'cmd1', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'pnpm test' } },
    { id: 'img1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/wt/docs/a.png' } },
    { id: 'img2', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/wt/docs/b.webp' } },
    { id: 'cmd2', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'git status' } },
    { id: 'cmd3', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'git diff' } },
    { id: 'run1', kind: 'command', name: 'Bash', status: 'running', input: { command: 'pnpm build' } },
  ], { running: true, worktree });
  assert.deepEqual(blocks.map(b => b.kind), ['compact', 'text', 'activity', 'images', 'activity', 'running']);
  assert.equal(blocks[0].label, '上下文已自动压缩');
  assert.equal(blocks[2].label, '编辑了文件、读取了文件、运行了命令');
  assert.equal(blocks[2].icon, 'edit');
  assert.equal(blocks[2].single, false);
  assert.deepEqual(blocks[3].images.map(i => i.path), ['docs/a.png', 'docs/b.webp']);
  assert.equal(blocks[4].label, '运行了 2 条命令');
  assert.equal(blocks[4].icon, 'command');
  assert.equal(blocks[5].step.id, 'run1');

  // Out-of-worktree or traversal image reads remain regular Read steps instead of inline viewed images
  const externalBlocks = buildProcessBlocks([
    { id: 'ext1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/outside/attachments/shot.png' } },
    { id: 'ext2', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '../secret/shot.png' } },
  ], { worktree });
  assert.deepEqual(externalBlocks.map(b => b.kind), ['activity']);
  assert.equal(externalBlocks[0].label, '读取了 2 个文件');
});

test('normalizeSystemEvents collapses consecutive compacts, respects dismissed ids, and marks stale events', () => {
  const events = [
    { id: 'e1', seq: 1, at: at(1), afterRound: 1, command: 'compact', status: 'failed', summary: '压缩上下文失败', detail: 'timeout' },
    { id: 'e2', seq: 2, at: at(2), afterRound: 1, command: 'compact', status: 'ok', summary: '已压缩上下文' },
    { id: 'e3', seq: 3, at: at(3), afterRound: 2, command: 'compact', status: 'failed', summary: '压缩上下文失败' },
    { id: 'e4', seq: 4, at: at(4), afterRound: 2, command: 'clear', status: 'ok', summary: '已清空上下文' },
  ];
  const normalized = normalizeSystemEvents(events, 2, new Set(['e3']));
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].id, 'e2');
  assert.equal(normalized[0].stale, true);
  assert.equal(normalized[0].supersededCount, 1);
  assert.equal(normalized[1].id, 'e4');
  assert.equal(normalized[1].stale, false);
});

test('diff path/status helpers and round file-changes cards render latest expanded and history collapsed', () => {
  assert.deepEqual(splitDiffFilePath('desktop/src/ui/cockpit.ts'), { dir: 'desktop/src/ui/', name: 'cockpit.ts' });
  assert.deepEqual(splitDiffFilePath('README.md'), { dir: '', name: 'README.md' });
  assert.equal(diffFileStatusLabel('A'), '新增');
  assert.equal(diffFileStatusLabel('D'), '删除');
  assert.equal(diffFileStatusLabel('R100'), '重命名');
  assert.equal(diffFileStatusLabel('M'), undefined);

  const fileList = [
    { status: 'M', path: 'src/a.ts', additions: 10, deletions: 2 },
    { status: 'A', path: 'src/b.ts', additions: 20, deletions: 0 },
    { status: 'M', path: 'src/c.ts', additions: 5, deletions: 1 },
    { status: 'D', path: 'src/d.ts', additions: 0, deletions: 8 },
  ];
  const html = sessionRoundsHtml([
    { number: 1, inputs: [], steps: [], state: 'review', diff: { attempt: 1, index: 1, files: 2, additions: 3, deletions: 1, fileList: fileList.slice(0, 2) } },
    { number: 2, inputs: [], steps: [], state: 'review', diff: { attempt: 1, index: 2, files: 60, additions: 35, deletions: 11, fileList } },
  ], new Set(), new Set(), 'Claude', undefined, [], undefined, { showAllDiffCards: new Set([2]) });
  assert.match(html, /session-diff-card is-collapsed" data-diff-card="1"/);
  assert.match(html, /data-diff-card-toggle="1"/);
  assert.match(html, /session-diff-card" data-diff-card="2"/);
  assert.match(html, /收起文件列表/);
  assert.match(html, /还有 56 个文件未在此列出，点击「查看变更」浏览全部/);
  assert.match(html, /data-session-diff-round="2" data-session-diff-round-file="src\/b\.ts"/);
  assert.match(html, /session-diff-badge">新增/);
});

test('a tool result without an execution status is shown neutrally instead of guessed successful', () => {
  const html = sessionRoundsHtml([{ number: 1, inputs: [], state: 'review', steps: [{ id: 'refused', kind: 'command', name: 'exec_command', input: { cmd: 'write outside' }, output: 'rejected by policy' }] }]);
  assert.match(html, /session-tool-state">已返回/);
  assert.match(html, /write outside/);
  assert.doesNotMatch(html, /session-tool-state">完成/);
});

test('cockpit log update keys stay bounded for huge outputs and notice output changes', () => {
  const output = 'x'.repeat(8_000_000);
  const rounds = [{ number: 1, inputs: [], state: 'running', steps: [{ kind: 'command', id: 'tool-1', name: '命令', status: 'running', input: { content: output }, output }] }];
  const key = sessionLogKey(rounds, [], new Set());
  assert.ok(key.length < 2000, 'the polling key stays bounded for large inputs and outputs');

  rounds[0].steps[0].output = `${output.slice(0, -1)}y`;
  assert.notEqual(sessionLogKey(rounds, [], new Set()), key, 'a changed tail is observable after an output is expanded');
  const changedOutputKey = sessionLogKey(rounds, [], new Set());
  rounds[0].steps[0].input = { content: rounds[0].steps[0].output };
  assert.notEqual(sessionLogKey(rounds, [], new Set()), changedOutputKey, 'a changed tail in structured tool input is observed');
  assert.notEqual(sessionLogKey(rounds, [], new Set(['tool-1'])), sessionLogKey(rounds, [], new Set()), 'expansion changes the render key');
  assert.equal(TOOL_OUTPUT_PREVIEW_LENGTH, 12_000);
});

test('ended-session search includes agent identity and older rounds load from the newest page', () => {
  const ended = { workItem: { id: 'w-123', title: '修复终端接管' } };
  assert.equal(sessionMatchesQuery(ended, 'Codex', 'codex'), true);
  assert.equal(sessionMatchesQuery(ended, 'Claude', 'codex'), false);
  const rounds = Array.from({ length: 25 }, (_, index) => ({ number: index + 1 }));
  assert.deepEqual(visibleSessionRounds(rounds, SESSION_ROUNDS_PER_PAGE).map(round => round.number), [16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  assert.deepEqual(visibleSessionRounds(rounds, 20).map(round => round.number), Array.from({ length: 20 }, (_, index) => index + 6));
});

test('cockpit notifications classify waits, suppress the visible session, and deduplicate per wait across restarts', () => {
  const base = {
    workItem: { id: 'abcdef-1', title: '修复接管' },
    stage: { attempts: 2, agentId: 'claude' },
    session: { attempts: 2, rounds: [{ number: 4, conclusion: '请确认这个名字。\n更多细节' }], approvals: [] },
  };
  const question = { ...base, session: { ...base.session, state: 'question' } };
  const candidate = cockpitNotificationCandidate(question, 'Claude');
  assert.equal(candidate.kind, 'question');
  assert.equal(candidate.title, '#ABCDEF Claude 问你');
  assert.equal(candidate.body, '请确认这个名字。');
  assert.equal(shouldSuppressCockpitNotification(true, question.workItem.id, candidate), true);
  assert.equal(shouldSuppressCockpitNotification(false, question.workItem.id, candidate), false);
  assert.equal(shouldSuppressCockpitNotification(true, 'other', candidate), false);
  assert.equal(notificationTaskId({ workItemId: question.workItem.id }), question.workItem.id);
  assert.equal(notificationTaskId({ workItemId: '<script>' }), undefined);

  const approval = cockpitNotificationCandidate({ ...base, session: { ...base.session, state: 'running', approvals: [
    { id: 'approval-1', status: 'pending', tool: 'Bash', detail: 'git push origin work' },
  ] } });
  assert.equal(approval.kind, 'approval');
  assert.match(approval.body, /想用 Bash/);
  assert.equal(cockpitNotificationCandidate({ ...base, session: { ...base.session, state: 'accepted' } }), undefined);

  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const snapshot = { items: [question], agents: [{ id: 'claude', name: 'Claude' }] };
  const first = new CockpitNotificationTracker('core-a', storage);
  first.seed({ items: [], agents: [] });
  assert.equal(first.newCandidates(snapshot).length, 1);
  assert.equal(first.newCandidates(snapshot).length, 0);
  const afterRestart = new CockpitNotificationTracker('core-a', storage);
  afterRestart.seed({ items: [], agents: [] });
  assert.equal(afterRestart.newCandidates(snapshot).length, 0);
  const nextWait = { ...question, session: { ...question.session, state: 'review' } };
  assert.equal(afterRestart.newCandidates({ ...snapshot, items: [nextWait] })[0].kind, 'review');
});

test('notification baseline survives cockpit remounts and failed deliveries can be retried', () => {
  const at = '2026-11-20T00:00:00.000Z';
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const tracker = new CockpitNotificationTracker('core-remount', storage);
  const snapshot = { items: [], agents: [] };
  tracker.seed(snapshot);

  const waiting = {
    workItem: { id: 'wait-1', title: '等待中的任务' },
    stage: { attempts: 1, agentId: 'claude' },
    session: { state: 'waiting', rounds: [{ number: 1 }], approvals: [] },
  };
  const updated = { items: [waiting], agents: [{ id: 'claude', name: 'Claude' }] };
  const remounted = new CockpitNotificationTracker('core-remount', storage);
  remounted.seed(updated);
  const [candidate] = remounted.newCandidates(updated);
  assert.equal(candidate.kind, 'waiting', 'a remount must not treat a new wait as the initial baseline');

  remounted.release(candidate);
  assert.equal(remounted.newCandidates(updated)[0].key, candidate.key, 'failed delivery releases the same wait for retry');
});

test('notification delivery isolates availability, permission, and send failures without system APIs', async () => {
  const candidate = { key: 'wait-key', workItemId: 'wait-1', title: '等你', body: '请处理', kind: 'waiting' };
  let requested = 0;
  let sent = 0;
  const allowed = {
    available: () => true,
    isPermissionGranted: async () => false,
    requestPermission: async () => { requested += 1; return 'granted'; },
    sendNotification: payload => { sent += 1; assert.equal(payload.extra.workItemId, 'wait-1'); },
  };
  assert.equal(await sendCockpitNotification(candidate, allowed), 'sent');
  assert.equal(requested, 1);
  assert.equal(sent, 1);

  const denied = { ...allowed, requestPermission: async () => 'denied' };
  assert.equal(await sendCockpitNotification(candidate, denied), 'denied');
  assert.equal(sent, 1);

  const failed = { ...allowed, isPermissionGranted: async () => true, sendNotification: () => { throw new Error('send failed'); } };
  assert.equal(await sendCockpitNotification(candidate, failed), 'failed');
  const asyncFailed = { ...allowed, isPermissionGranted: async () => true, sendNotification: async () => { throw new Error('async send failed'); } };
  assert.equal(await sendCockpitNotification(candidate, asyncFailed), 'failed');
  assert.equal(await sendCockpitNotification(candidate, { ...allowed, available: () => false }), 'unavailable');

  let requestedViaState = 0;
  const nativeUnavailable = { ...allowed, permissionState: async () => 'unavailable', requestPermission: async () => { requestedViaState += 1; return 'granted'; } };
  assert.equal(await sendCockpitNotification(candidate, nativeUnavailable), 'unavailable');
  assert.equal(requestedViaState, 0);

  const nativeDenied = { ...allowed, permissionState: async () => 'denied' };
  assert.equal(await sendCockpitNotification(candidate, nativeDenied), 'denied');

  const nativePromptAllowed = { ...allowed, permissionState: async () => 'prompt', requestPermission: async () => { requestedViaState += 1; return 'granted'; } };
  assert.equal(await sendCockpitNotification(candidate, nativePromptAllowed), 'sent');
  assert.equal(requestedViaState, 1);
});

test('notification action listener forwards only validated work item ids', async () => {
  let handler;
  const routed = [];
  let unregistered = false;
  const stop = await listenCockpitNotificationActionsWith(id => routed.push(id), {
    available: () => true,
    onAction: async callback => { handler = callback; return { unregister: async () => { unregistered = true; } }; },
  });
  handler({ notification: { extra: { workItemId: 'task-123' } } });
  handler({ notification: { extra: { workItemId: '<invalid>' } } });
  assert.deepEqual(routed, ['task-123']);
  stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unregistered, true);
});

test('session model helpers deduplicate catalogs, validate drafts, and format engine hints', () => {
  assert.equal(isValidSessionModelDraft('claude-opus-5-5[1m]'), true);
  assert.equal(isValidSessionModelDraft('bad model'), false);
  const agent = {
    id: 'claude', name: 'Claude', engine: 'claude-code', defaultModel: 'claude-opus-5-5', allowCustomModel: true,
    models: [{ value: 'default', label: '默认 (claude-opus-5-5)', source: 'default' }, { value: 'sonnet', label: 'Sonnet', source: 'cli' }],
  };
  assert.deepEqual(effectiveAgentModels(agent, 'my-custom-id').map(o => o.value), ['default', 'sonnet', 'my-custom-id']);
  assert.deepEqual(sessionModelOptions({ requested: 'haiku', value: 'claude-haiku-4-5', options: [{ value: 'sonnet', label: 'Sonnet', source: 'cli' }] }, agent).map(o => o.value),
    ['default', 'sonnet', 'haiku', 'claude-haiku-4-5']);
  assert.deepEqual(formatSessionModelHint({ requested: 'default', value: 'claude-opus-5-5', switchable: true }), { note: '当前 claude-opus-5-5' });
  assert.deepEqual(formatSessionModelHint({ requested: 'gpt-6.2-sol', value: 'gpt-5.4', pending: true, appliesNextTurn: true, error: 'rate limit' }),
    { note: '下一轮生效', error: 'rate limit' });
  assert.deepEqual(formatSessionModelHint({ requested: 'sonnet', value: 'claude-sonnet-5-5' }), { note: '实际 claude-sonnet-5-5' });
});
