import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { followupComposerHintText, followupDockHtml } from '../desktop/src/ui/followup-dock.ts';
import { applySessionStreamPatch } from '../desktop/src/cockpit.ts';
import { createClaudeReplayParser } from '../src/task-center/session.ts';
import { parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import { claudeUserLine } from '../src/task-center/live-input.ts';
import { codexRequestLine } from '../src/task-center/codex-live.ts';

test('MF-02: followupDockHtml 按三层能力诚实渲染按钮、折叠、暂停态与 XSS 转义', () => {
  const items = [
    { id: 'q1', sortOrder: 100, text: '先跑 <script>alert(1)</script> 单测', at: '2026-12-16T10:00:00Z', status: 'queued', dispatchMode: 'queue' },
    { id: 'q2', sortOrder: 200, text: '再更新文档', at: '2026-12-16T10:00:01Z', status: 'queued', dispatchMode: 'queue', attachments: [{ id: 'a1', name: 'spec.png', mediaType: 'image/png', size: 120, kind: 'image' }] },
  ];

  // Tier 1: native-steer
  const tier1 = followupDockHtml({
    queuedInputs: items,
    capability: 'native-steer',
    sessionState: 'running',
    expanded: false,
    online: true,
    busy: false,
  });
  assert.match(tier1, /立即引导/);
  assert.match(tier1, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(tier1, /<script>/);
  assert.match(tier1, /data-followup-top="q2"/);
  assert.match(tier1, /data-followup-edit="q1"/);
  assert.match(tier1, /data-followup-delete="q1"/);

  // Tier 2: interrupt-redirect
  const tier2 = followupDockHtml({
    queuedInputs: [items[0]],
    capability: 'interrupt-redirect',
    sessionState: 'running',
    expanded: false,
    online: true,
    busy: false,
  });
  assert.match(tier2, /打断并引导/);

  // Tier 3: queue-only 不渲染引导按钮
  const tier3 = followupDockHtml({
    queuedInputs: [items[0]],
    capability: 'queue-only',
    sessionState: 'running',
    expanded: false,
    online: true,
    busy: false,
  });
  assert.doesNotMatch(tier3, /data-followup-steer/);
  assert.match(tier3, /data-followup-edit="q1"/);

  // 超过 3 条折叠 & 暂停恢复按钮
  const four = [1, 2, 3, 4].map(n => ({
    id: `q${n}`, sortOrder: n * 100, text: `任务 ${n}`, at: '2026-12-16T10:00:00Z', status: 'queued', dispatchMode: 'queue',
  }));
  const folded = followupDockHtml({
    queuedInputs: four,
    pausedReason: 'error',
    capability: 'native-steer',
    sessionState: 'interrupted',
    expanded: false,
    online: true,
    busy: false,
  });
  assert.match(folded, /展开其余 2 条排队/);
  assert.match(folded, /上一轮出错 · 队列已暂停/);
  assert.match(folded, /data-followup-resume/);

  // steering 状态禁用操作并展示进行态
  const steering = followupDockHtml({
    queuedInputs: [{ ...items[0], status: 'steering', dispatchMode: 'interrupt_redirect' }],
    capability: 'interrupt-redirect',
    sessionState: 'running',
    expanded: false,
    online: true,
    busy: false,
  });
  assert.match(steering, /正在打断并接力/);
  assert.doesNotMatch(steering, /data-followup-delete/);

  // 快捷键提示文案
  assert.match(followupComposerHintText('running', 'native-steer', true), /↑ 编辑队尾 · ↩ 排队 · ⌥↩ 立即引导/);
  assert.match(followupComposerHintText('running', 'interrupt-redirect', false), /↩ 排队 · ⌥↩ 打断并引导/);
  assert.equal(followupComposerHintText('running', 'queue-only', false), '↩ 排队 · ⇧↩ 换行');
});

test('MF-02: applySessionStreamPatch 增量同步 queuedInputs、queuePausedReason 与 midTurnInputCapability', () => {
  const baseItem = {
    workItem: { id: 'wi-1', projectId: 'p1', title: 'T', goal: 'G', template: 'session', status: 'running', createdAt: '2026-12-16T10:00:00Z', updatedAt: '2026-12-16T10:00:00Z' },
    stage: { id: 'st-1', workItemId: 'wi-1', seq: 0, stageKey: 'session', capability: 'develop', status: 'claimed', attempts: 1, createdAt: '2026-12-16T10:00:00Z', updatedAt: '2026-12-16T10:00:00Z' },
    session: {
      stageId: 'st-1',
      attempt: 1,
      state: 'running',
      permissionMode: 'auto',
      canAccept: false,
      pendingInputs: [],
      approvals: [],
      rounds: [{ number: 1, inputs: [{ seq: 1, text: 'hi', at: '2026-12-16T10:00:00Z', delivered: true }], steps: [], state: 'running' }],
    },
  };
  const patched = applySessionStreamPatch(baseItem, {
    revision: 2,
    attempt: 1,
    state: 'running',
    round: { number: 1, inputs: [{ seq: 1, text: 'hi', at: '2026-12-16T10:00:00Z', delivered: true }], steps: [], state: 'running' },
    totalRounds: 1,
    pendingInputs: [],
    queuedInputs: [{ id: 'q1', sortOrder: 100, text: '插队', at: '2026-12-16T10:00:02Z', status: 'queued', dispatchMode: 'queue' }],
    queuePausedReason: 'approval',
    midTurnInputCapability: 'native-steer',
    approvals: [],
  });
  assert.ok(patched);
  assert.equal(patched.session.queuedInputs?.length, 1);
  assert.equal(patched.session.queuedInputs?.[0].text, '插队');
  assert.equal(patched.session.queuePausedReason, 'approval');
  assert.equal(patched.session.midTurnInputCapability, 'native-steer');

  const cleared = applySessionStreamPatch(patched, {
    revision: 3,
    attempt: 1,
    state: 'running',
    round: { number: 1, inputs: [{ seq: 1, text: 'hi', at: '2026-12-16T10:00:00Z', delivered: true }], steps: [], state: 'running' },
    totalRounds: 1,
    pendingInputs: [],
    queuedInputs: [],
    queuePausedReason: null,
    approvals: [],
  });
  assert.equal(cleared.session.queuedInputs, undefined);
  assert.equal(cleared.session.queuePausedReason, undefined);
});

test('MF-02: Claude 与 Codex 回放解析器对轮内引导确定性记录 insertedAfterStepId', () => {
  // ClaudeReplayParser
  const claudeParser = createClaudeReplayParser();
  const claudeEntries = [
    { seq: 1, kind: 'prompt', at: '2026-12-16T10:00:00Z', text: '读一下配置', line: claudeUserLine('读一下配置') },
    { seq: 2, at: '2026-12-16T10:00:05Z', text: '顺便改下超时', midTurnSteer: true, injectionKind: 'native-steer', line: claudeUserLine('顺便改下超时') },
  ];
  const claudeLines = [
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '读一下配置' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '顺便改下超时' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '已修改。\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
  ];
  claudeParser.feedLines(claudeLines, claudeEntries, 2);
  assert.equal(claudeParser.stableRounds.length, 1);
  assert.equal(claudeParser.stableRounds[0].inputs.length, 2);
  assert.equal(claudeParser.stableRounds[0].inputs[1].injectedMidTurn, true);
  assert.equal(claudeParser.stableRounds[0].inputs[1].insertedAfterStepId, 'toolu_1');

  // CodexReplayParser
  const codexEntries = [
    { seq: 1, kind: 'prompt', method: 'turn/start', at: '2026-12-16T10:00:00Z', text: '分析日志', line: codexRequestLine(1, 'turn/start', { threadId: 'th1', input: [{ type: 'text', text: '分析日志' }] }) },
    { seq: 2, method: 'turn/steer', at: '2026-12-16T10:00:03Z', text: '跳过压缩文件', midTurnSteer: true, injectionKind: 'native-steer', line: codexRequestLine(2, 'turn/steer', { threadId: 'th1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: '跳过压缩文件' }] }) },
  ];
  const codexLines = [
    JSON.stringify({ id: 1, result: { turn: { id: 'turn-1' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }),
    JSON.stringify({ method: 'item/started', params: { turnId: 'turn-1', item: { id: 'cmd-1', type: 'commandExecution', command: 'ls' } } }),
    JSON.stringify({ method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'cmd-1', type: 'commandExecution', command: 'ls', status: 'completed' } } }),
    JSON.stringify({ id: 2, result: { turnId: 'turn-1' } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }),
  ];
  const codexRounds = parseCodexSessionRounds(codexLines.join('\n'), codexEntries, 2).rounds;
  assert.equal(codexRounds.length, 1);
  assert.equal(codexRounds[0].inputs.length, 2);
  assert.equal(codexRounds[0].inputs[1].injectedMidTurn, true);
  assert.equal(codexRounds[0].inputs[1].insertedAfterStepId, 'cmd-1');
});

test('MF-02: CockpitApp DOM 渲染上方引导条、原地插入气泡、独立停止按钮与交互操作', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://127.0.0.1:7420/' });
  const originals = new Map();
  const setGlobal = (key, value) => { originals.set(key, globalThis[key]); globalThis[key] = value; };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLTextAreaElement', 'HTMLInputElement', 'HTMLFormElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'CustomEvent', 'AbortController', 'AbortSignal', 'localStorage', 'sessionStorage']) {
    setGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  setGlobal('requestAnimationFrame', cb => setTimeout(() => cb(Date.now()), 0));
  setGlobal('cancelAnimationFrame', id => clearTimeout(id));
  setGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  dom.window.matchMedia = globalThis.matchMedia;

  const calls = [];
  const snapshot = {
    available: true,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo', isGitRepo: true }],
    agents: [{ id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'default', permissionMode: 'auto', capabilities: ['develop'], projects: ['p1'] }],
    engines: [{ engine: 'codex', displayName: 'Codex', enabled: true, installed: true, capabilities: { streaming: true, interrupt: true, midTurnInput: 'native-steer' } }],
    items: [{
      workItem: { id: 'wi-1', projectId: 'p1', title: '测试会话', goal: '初始问题', template: 'session', status: 'running', requestedAgents: { develop: 'local-codex' }, createdAt: '2026-12-16T10:00:00Z', updatedAt: '2026-12-16T10:00:00Z' },
      stage: { id: 'st-1', workItemId: 'wi-1', seq: 0, stageKey: 'session', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'local-codex', createdAt: '2026-12-16T10:00:00Z', updatedAt: '2026-12-16T10:00:00Z' },
      session: {
        stageId: 'st-1',
        attempt: 1,
        state: 'running',
        permissionMode: 'auto',
        canAccept: false,
        midTurnInputCapability: 'native-steer',
        pendingInputs: [],
        queuedInputs: [
          { id: 'q-1', sortOrder: 100, text: '先检查错误边界', at: '2026-12-16T10:00:02Z', status: 'queued', dispatchMode: 'queue' },
        ],
        approvals: [],
        rounds: [{
          number: 1,
          state: 'running',
          inputs: [
            { seq: 1, text: '初始问题', at: '2026-12-16T10:00:00Z', delivered: true },
            { seq: 2, text: '中途插入的引导', at: '2026-12-16T10:00:01Z', delivered: true, injectedMidTurn: true, insertedAfterStepId: 'step-1', injectionKind: 'native-steer' },
          ],
          steps: [
            { kind: 'command', id: 'step-1', name: 'Bash', input: { command: 'pnpm test' }, output: 'ok', status: 'ok' },
            { kind: 'text', id: 'step-2', name: '说明', text: '收到你的引导，继续处理中…' },
          ],
        }],
      },
    }],
    today: { called: 0, proactive: 0, escape: 0 },
  };

  setGlobal('fetch', async (url, options = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/events') {
      const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': ping\n\n')); } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path.startsWith('/api/v1/cockpit/sessions/') && !path.endsWith('/stream')) return Response.json(snapshot.items[0]);
    if (path.endsWith('/stream')) {
      const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': ping\n\n')); } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/cockpit/archived') return Response.json({ items: [], hasMore: false, total: 0 });
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ commands: [], skills: [], version: '1' });
    if (path === '/api/v1/cockpit/skills') return Response.json({ skills: [], version: '1' });
    if (path.endsWith('/queue/q-1/steer')) {
      calls.push(['steer', path]);
      snapshot.items[0].session.queuedInputs = [];
      return Response.json({ status: 'dispatched', seq: 3 }, { status: 202 });
    }
    if (path.endsWith('/queue/q-1') && options.method === 'DELETE') {
      calls.push(['delete', path]);
      snapshot.items[0].session.queuedInputs = [];
      return Response.json({ ok: true });
    }
    if (path.endsWith('/input')) {
      const body = JSON.parse(options.body);
      calls.push(['input', body]);
      const q = { id: 'q-2', sortOrder: 200, text: body.body, at: '2026-12-16T10:00:05Z', status: 'queued', dispatchMode: 'queue' };
      snapshot.items[0].session.queuedInputs = [...(snapshot.items[0].session.queuedInputs ?? []), q];
      return Response.json({ queued: q, deliveryMode: body.deliveryMode }, { status: 202 });
    }
    return Response.json({});
  });

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('app');
  const app = new CockpitApp(new CoreClient('http://cockpit-followup.invalid', 'test-token'), root, () => {}, () => {}, structuredClone(snapshot));
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });

  await app.start();
  app.select('wi-1');
  const until = async (fn, ms = 2000) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('DOM state timed out'); await new Promise(r => setTimeout(r, 10)); }
  };
  await until(() => Boolean(root.querySelector('[data-session-followup-dock]')) && !root.querySelector('[data-session-compose] textarea[name="input"]')?.disabled);

  // 1. 输入框上方引导队列条已渲染
  const dock = root.querySelector('[data-session-followup-dock]');
  assert.ok(dock && !dock.hidden);
  assert.match(dock.textContent, /先检查错误边界/);
  assert.match(dock.textContent, /立即引导/);

  // 2. 轮内引导气泡原地渲染在 .session-process-body 中，且带 ↳ 轮内引导微标
  const processBody = root.querySelector('.session-process-body');
  assert.ok(processBody);
  const inlineSteer = processBody.querySelector('[data-inline-steer-after="step-1"]');
  assert.ok(inlineSteer, '轮内引导气泡应原地插入在步骤流内');
  assert.match(inlineSteer.textContent, /轮内引导/);
  assert.match(inlineSteer.textContent, /中途插入的引导/);

  // 3. 运行中输入文字时，右侧出现独立停止按钮 [data-session-stop]
  const stopBtn = root.querySelector('[data-session-stop]');
  assert.ok(stopBtn);
  assert.equal(stopBtn.hidden, true, '空输入时主按钮本身即停止按钮，不重复显示两个停止按钮');
  const textarea = root.querySelector('[data-session-compose] textarea[name="input"]');
  textarea.value = '再追加一条';
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(stopBtn.hidden, false, '输入文字时独立停止按钮显现，不丢打断入口');

  // 4. 运行中提交表单默认以 deliveryMode: 'queue' 入队
  const form = root.querySelector('[data-session-compose]');
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.some(c => c[0] === 'input'));
  const inputCall = calls.find(c => c[0] === 'input');
  assert.equal(inputCall[1].deliveryMode, 'queue');
  assert.equal(inputCall[1].body, '再追加一条');

  // 5. 点击「立即引导」触发 steerStageQueueItem 并从上方队列移除
  const steerBtn = root.querySelector('[data-followup-steer="q-1"]');
  assert.ok(steerBtn);
  steerBtn.click();
  await until(() => calls.some(c => c[0] === 'steer'));
  assert.equal(calls.find(c => c[0] === 'steer')[1], '/api/v1/stages/st-1/queue/q-1/steer');
});
