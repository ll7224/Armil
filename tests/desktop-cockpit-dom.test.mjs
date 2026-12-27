import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit DOM: publish the filled goal, preserve drafts, submit answers, accept, and disable on disconnect', async t => {
  // 纯内存组件测试，不打开浏览器、不导航任何地址，也不发出网络请求。
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-20T00:00:00.000Z';
  const requests = [];
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'default', model: 'magpie-agent-config-model' }], todayInterventions: { called: 3, proactive: 2, acceptance: 1, handoff: 0, escape: 1 }, items: [] };
  let eventController;
  let offline = false;
  globalThis.fetch = async (url, options = {}) => {
    if (offline) throw new Error('component test disconnect');
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { eventController = controller; options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/work-items') {
      const input = JSON.parse(options.body); requests.push({ path, input });
      const workItem = { ...input, requestedAgents: input.agents, id: 'w-component', status: 'running', createdAt: at, updatedAt: at };
      snapshot.items.push({ workItem, stage: { id: 's-component', workItemId: workItem.id, stageKey: 'session', agentId: 'agy', status: 'claimed', attempts: 1, updatedAt: at },
        session: { stageId: 's-component', attempt: 1, state: 'question', permissionMode: 'default', model: { value: 'gemini-acp-runtime-model', source: 'acp' }, canAccept: false, approvals: [], pendingInputs: [], rounds: [
          { number: 1, inputs: [{ seq: 1, text: input.goal, at, delivered: true }], steps: [], state: 'question', conclusion: '**你想怎么命名？**', durationMs: 500 },
        ] } });
      return Response.json({ ...workItem, stages: [snapshot.items[0].stage] }, { status: 201 });
    }
    if (path.endsWith('/permission-mode')) { const input = JSON.parse(options.body); requests.push({ path, input }); snapshot.items[0].session.permissionMode = input.mode; return Response.json({ permissionMode: input.mode }, { status: 202 }); }
    if (path.includes('/approvals/')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ seq: 3, approval: { status: 'denied' } }, { status: 202 }); }
    if (path.endsWith('/input')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ seq: 2 }, { status: 202 }); }
    if (path.endsWith('/accept')) { requests.push({ path }); return Response.json({ accepted: true }, { status: 202 }); }
    if (path.endsWith('/resume')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ ok: true }); }
    throw new Error(`Unexpected component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp, sessionMarkdown, TOOL_OUTPUT_PREVIEW_LENGTH } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-component.invalid', 'component-test'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 50, minRetryMs: 20, maxRetryMs: 50 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (test, timeoutMs = 2500) => {
    const end = Date.now() + timeoutMs;
    while (!test()) { if (Date.now() > end) throw new Error('Component state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const input = (element, value) => { element.value = value; element.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const submit = form => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const update = seq => eventController.enqueue(new TextEncoder().encode(`id: ${seq}\nevent: stage_task.updated\ndata: ${JSON.stringify({ seq, type: 'stage_task.updated', createdAt: at, payload: { stageTask: snapshot.items[0].stage } })}\n\n`));
  await app.start();
  await until(() => !document.querySelector('[data-session-new] button').disabled);
  assert.match(document.querySelector('[data-cockpit-today]').textContent, /被叫 3　主动 2　逃生 1/);
  assert.equal(document.querySelector('.cockpit-local-note'), null, 'new-session local isolation disclaimer is removed');
  input(document.querySelector('[name="goal"]'), '修复变量命名\n保留现有行为');
  submit(document.querySelector('[data-session-new]'));
  await until(() => document.querySelector('[data-session-compose]'));
  assert.deepEqual(requests[0].input, { projectId: 'p', template: 'session', title: '修复变量命名', goal: '修复变量命名\n保留现有行为', agents: { develop: 'agy' }, permissionMode: 'default', workspaceMode: 'local' });
  assert.equal(document.querySelector('.session-meta [data-session-mode]'), null, 'permission mode moved to compose bar');
  assert.equal(document.querySelector('.session-meta [data-session-model]'), null, 'model picker moved to compose bar');
  assert.match(document.querySelector('[data-session-compose]').textContent, /ACP 模型 gemini-acp-runtime-model/);
  assert.doesNotMatch(document.querySelector('[data-session-compose]').textContent, /magpie-agent-config-model/);
  delete snapshot.items[0].session.model;
  update(0);
  await until(() => document.querySelector('[data-session-compose]').textContent.includes('ACP 未报告模型'));
  assert.equal(document.querySelector('.session-markdown strong').textContent, '你想怎么命名？');
  snapshot.items[0].session.approvals = [{ id: 'approval-1', tool: 'Bash', detail: 'rm -rf build', at, status: 'pending' }];
  update(0);
  await until(() => document.querySelector('[data-approval="approval-1"]'));
  assert.ok(document.querySelector('[data-approval="approval-1"][data-escalate-mode="auto"]'), 'default mode shows 1-click auto escalation');
  assert.ok(document.querySelector('[data-approval="approval-1"][data-escalate-mode="bypassPermissions"]'), 'default mode shows 1-click bypass escalation');
  document.querySelector('[data-approval="approval-1"][data-decision="deny"]').click();
  const approvalMessage = document.querySelector('[data-approval-message]');
  input(approvalMessage, '保留构建产物，改用增量构建。');
  document.querySelector('[data-approval="approval-1"][data-decision="deny"]').click();
  await until(() => requests.some(request => request.path.includes('/approvals/')));
  assert.deepEqual(requests.find(request => request.path.includes('/approvals/')).input, { decision: 'deny', message: '保留构建产物，改用增量构建。' });
  await until(() => document.querySelector('[data-approval="approval-1"][data-escalate-mode="bypassPermissions"]').disabled);
  // A successful rejection stays locked until the authority removes it. Escalation needs a new request.
  snapshot.items[0].session.approvals = [{ id: 'approval-2', tool: 'Bash', detail: 'pnpm build', at, status: 'pending' }];
  update(0);
  await until(() => document.querySelector('[data-approval="approval-2"][data-escalate-mode="bypassPermissions"]:not(:disabled)'));
  document.querySelector('[data-approval="approval-2"][data-escalate-mode="bypassPermissions"]').click();
  await until(() => requests.some(request => request.path.includes('/permission-mode')));
  assert.deepEqual(requests.filter(request => request.path.includes('/approvals/')).at(-1).input, { decision: 'allow' });
  assert.deepEqual(requests.find(request => request.path.includes('/permission-mode')).input, { mode: 'bypassPermissions' });
  await until(() => document.querySelector('[data-session-mode]')?.dataset.permissionValue === 'bypassPermissions');
  assert.equal(document.querySelector('.session-bypass-note'), null, 'static bypass footer note is removed');
  snapshot.items[0].session.approvals = [];
  update(0);
  const compose = document.querySelector('[name="input"]');
  await until(() => !compose.disabled);
  input(compose, '已经写到一半的回答');
  update(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(document.querySelector('[name="input"]').value, '已经写到一半的回答');
  compose.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, metaKey: true, key: 'Enter' }));
  await until(() => requests.some(request => request.path.endsWith('/input')));
  await until(() => document.querySelector('[name="input"]').value === '');
  assert.equal(requests.find(request => request.path.endsWith('/input')).input.body, '已经写到一半的回答');
  snapshot.items[0].session.state = 'running';
  snapshot.items[0].session.rounds.push({ number: 2, inputs: [{ seq: 2, text: '回答', at, delivered: true }], state: 'running', steps: [
    { kind: 'read', id: 'r1', name: 'Read', input: { file_path: 'a.ts' }, output: 'A', status: 'ok' },
    { kind: 'read', id: 'r2', name: 'Read', input: { file_path: 'b.ts' }, output: 'B', status: 'ok' },
  ] });
  update(2);
  await until(() => document.querySelector('[data-turn="2"]'));
  assert.equal(document.querySelector('[data-turn="2"]').open, true, 'running process starts expanded');
  const readGroup = document.querySelector('[data-read-group="r1"]'); readGroup.open = true;
  readGroup.dispatchEvent(new dom.window.Event('toggle'));
  snapshot.items[0].session.rounds[1].steps.push({ kind: 'text', id: 't', name: '说明', text: '正在核对' });
  update(3);
  await until(() => document.querySelector('.session-process-text'));
  assert.equal(document.querySelector('[data-turn="2"]').open, true, 'polling keeps running turn open');
  assert.equal(document.querySelector('[data-read-group="r1"]').open, true, 'a refresh preserves an expanded activity group');
  const longOutput = `${'0123456789'.repeat(1300)}<img src=x onerror="window.pwned=1">`;
  snapshot.items[0].session.rounds[1].steps.push({ kind: 'command', id: 'long-output', name: '运行命令', input: { command: 'print-long-output' }, output: longOutput, status: 'ok' });
  update(3);
  assert.equal(document.querySelector('[data-session-output="long-output"]'), null, 'collapsed tools do not attach their output to the DOM');
  await until(() => document.querySelector('[data-step="long-output"]'));
  const longOutputDetails = document.querySelector('[data-step="long-output"]');
  longOutputDetails.open = true;
  longOutputDetails.dispatchEvent(new dom.window.Event('toggle'));
  await until(() => document.querySelector('[data-session-output-expand="long-output"]'));
  const preview = document.querySelector('[data-session-output="long-output"] pre code').textContent;
  assert.equal(preview.length, TOOL_OUTPUT_PREVIEW_LENGTH, 'long tool output is truncated to the preview limit');
  document.querySelector('[data-session-output-expand="long-output"]').click();
  assert.equal(document.querySelector('[data-session-output="long-output"] pre code').textContent, longOutput, 'show all restores the complete tool output');
  assert.equal(document.querySelector('[data-session-output="long-output"] img'), null, 'tool output is rendered as text, not HTML');
  assert.equal(document.querySelector('[data-session-output-expand="long-output"]'), null, 'show all control is removed after expansion');
  snapshot.items[0].session.state = 'review'; snapshot.items[0].session.canAccept = true;
  Object.assign(snapshot.items[0].session.rounds[1], { state: 'review', conclusion: '已经完成。', durationMs: 1234 });
  update(4);
  await until(() => document.querySelector('[data-session-accept]'));
  assert.equal(document.querySelector('[data-turn="2"]').open, true, 'a turn whose inner steps were manually opened stays open after finishing');
  document.querySelector('[data-session-accept]').click();
  await until(() => requests.some(request => request.path.endsWith('/accept')));
  snapshot.items[0].stage.status = 'needs_attention';
  snapshot.items[0].stage.attentionReason = 'Claude 进程已退出';
  snapshot.items[0].session.state = 'interrupted';
  snapshot.items[0].session.canAccept = false;
  snapshot.items[0].session.resume = { available: true };
  update(5);
  await until(() => document.querySelector('[data-session-resume]'));
  document.querySelector('[data-session-resume]').click();
  await until(() => requests.some(request => request.path.endsWith('/resume')));
  assert.deepEqual(requests.find(request => request.path.endsWith('/resume')).input, { stageId: 's-component', attempt: 1 });
  offline = true; eventController.error(new Error('component disconnect'));
  await until(() => document.querySelector('[data-cockpit-connection]').textContent.includes('重连'));
  assert.equal(document.querySelector('[name="input"]').disabled, true);
  assert.match(document.querySelector('[data-cockpit-connection]').textContent, /重连/);
  offline = false;
  await until(() => document.querySelector('[data-cockpit-connection]').textContent === '核心已连接');
  await until(() => document.querySelector('[data-cockpit-feedback]').hidden);
  snapshot.items[0].session.state = 'accepted';
  snapshot.items[0].stage.status = 'completed';
  snapshot.agents.push({ id: 'codex', name: 'Codex', engine: 'codex' });
  const stressOutput = `${'line\n'.repeat(30_000)}<img src=x onerror="window.pwned=1">`;
  const older = JSON.parse(JSON.stringify(snapshot.items[0]));
  older.workItem = { ...older.workItem, id: 'w-codex', title: '终端旧任务', updatedAt: new Date(Date.parse(at) - 1000).toISOString() };
  older.stage = { ...older.stage, id: 's-codex', workItemId: older.workItem.id, status: 'completed', agentId: 'codex' };
  older.session = { ...older.session, stageId: older.stage.id, state: 'accepted', rounds: Array.from({ length: 30 }, (_, index) => ({
    number: index + 1, inputs: [{ seq: index + 1, text: `第 ${index + 1} 轮`, at, delivered: true }], steps: Array.from({ length: 200 }, (_, stepIndex) => ({
      kind: 'command', id: `r${index + 1}-tool-${stepIndex + 1}`, name: '运行命令', input: { command: `synthetic-${stepIndex + 1}` },
      output: index === 29 && stepIndex === 0 ? stressOutput : 'ok', status: 'ok',
    })), state: 'accepted', conclusion: `结论 ${index + 1}`, durationMs: 100,
  })) };
  snapshot.items.push(older);
  update(6);
  await until(() => document.querySelectorAll('.cockpit-group.is-ended [data-session]').length === 2);
  const endedSearch = document.querySelector('[data-ended-search]');
  endedSearch.focus();
  input(endedSearch, 'codex');
  await until(() => document.querySelectorAll('.cockpit-group.is-ended [data-session]').length === 1);
  assert.equal(document.querySelector('.cockpit-group.is-ended [data-session]').dataset.session, 'w-codex');
  assert.equal(document.activeElement.hasAttribute('data-ended-search'), true, 'search keeps focus while navigation refreshes');
  input(document.querySelector('[data-ended-search]'), '');
  await until(() => document.querySelectorAll('.cockpit-group.is-ended [data-session]').length === 2);

  const endedButtons = [...document.querySelectorAll('.cockpit-group.is-ended [data-session]')];
  endedButtons[0].focus();
  endedButtons[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, altKey: true, key: 'ArrowDown' }));
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-codex');
  assert.equal(document.activeElement.dataset.session, 'w-codex', 'Option-Down selects and focuses the next session');
  const stressStartedAt = Date.now();
  await until(() => document.querySelectorAll('[data-session-log] [data-round]').length === 10
    && document.querySelectorAll('[data-session-log] details[data-step]').length === 2000, 5000);
  assert.ok(Date.now() - stressStartedAt < 5000, '30 rounds × 200 tool calls settle into the visible page within five seconds');
  assert.equal(document.querySelectorAll('[data-session-log] [data-round]').length, 10, 'only the newest ten rounds render initially');
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '21');
  assert.equal(document.querySelectorAll('[data-session-log] .session-tool-content pre code').length, 0, 'collapsed tool inputs and outputs stay out of the DOM');
  const stressTool = document.querySelector('[data-step="r30-tool-1"]');
  stressTool.open = true;
  stressTool.dispatchEvent(new dom.window.Event('toggle'));
  assert.equal(document.querySelector('[data-session-output="r30-tool-1"] pre code').textContent.length, TOOL_OUTPUT_PREVIEW_LENGTH, 'opening one tool mounts only its bounded output preview');
  document.querySelector('[data-session-output-expand="r30-tool-1"]').click();
  assert.equal(document.querySelector('[data-session-output="r30-tool-1"] pre code').textContent, stressOutput, 'a 30,000-line output can be expanded in full');
  assert.equal(document.querySelector('[data-session-output="r30-tool-1"] img'), null, 'expanded tool output is still rendered as text');
  const sessionLog = document.querySelector('[data-session-log]');
  sessionLog.scrollTop = 0;
  sessionLog.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
  assert.equal(document.querySelectorAll('[data-session-log] [data-round]').length, 20, 'scrolling to the top loads one older page');
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '11');
  document.querySelector('[data-session-load-older]').click();
  assert.equal(document.querySelectorAll('[data-session-log] [data-round]').length, 30, 'loading older rounds reveals remaining history');
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '1');
  const html = sessionMarkdown('# 标题\n\n<script>window.pwned=1</script><img src=x onerror="window.pwned=1">\n\n[危险](javascript:alert(1))\n\n```js\nconst x = 1;\n```');
  const template = document.createElement('template'); template.innerHTML = html;
  assert.equal(template.content.querySelector('h1').textContent, '标题');
  assert.equal(template.content.querySelector('pre code').textContent.trim(), 'const x = 1;');
  assert.equal(template.content.querySelector('script, img, [onerror], [href^="javascript:"]'), null);
});

test('cockpit DOM: composer model picker resets per agent, keeps custom Enter inside input, and header switches all 3 engines safely', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-model-dom.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-23T00:00:00.000Z';
  const requests = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', defaultModel: 'claude-opus-5-5', allowCustomModel: true,
        models: [{ value: 'default', label: '默认 (claude-opus-5-5)', source: 'default' }, { value: 'sonnet', label: 'Sonnet', source: 'cli' }],
      },
      {
        id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', defaultModel: 'gpt-5.4', allowCustomModel: true,
        models: [{ value: 'default', label: '默认 (gpt-5.4)', source: 'default' }, { value: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', source: 'cli' }],
      },
      {
        id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', defaultModel: 'gemini-4-neon', allowCustomModel: false,
        models: [{ value: 'default', label: '默认 (gemini-4-neon)', source: 'default' }, { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };
  let eventController;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { eventController = controller; options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/work-items') {
      const input = JSON.parse(options.body);
      requests.push({ path, input });
      const workItem = { ...input, requestedAgents: input.agents, id: 'w-model', status: 'running', createdAt: at, updatedAt: at };
      snapshot.items.push({
        workItem,
        stage: { id: 's-model', workItemId: workItem.id, stageKey: 'session', agentId: input.agents.develop, status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-model', attempt: 1, state: 'review', permissionMode: input.permissionMode ?? 'auto',
          model: { requested: input.model ?? 'default', value: 'gpt-5.4', source: 'codex', switchable: true, appliesNextTurn: true },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: input.goal, at, delivered: true }], steps: [], state: 'review', conclusion: 'ok', durationMs: 100 }],
        },
      });
      return Response.json({ ...workItem, stages: [snapshot.items[0].stage] }, { status: 201 });
    }
    if (path.endsWith('/model')) {
      const input = JSON.parse(options.body);
      requests.push({ path, input });
      snapshot.items[0].session.model = {
        ...snapshot.items[0].session.model,
        requested: input.model,
        pending: true,
        appliesNextTurn: true,
      };
      return Response.json({ model: input.model, appliesNextTurn: true, session: snapshot.items[0].session }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-model-dom.invalid', 'test'), document.querySelector('#app'), () => {}, () => {}, snapshot);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, timeoutMs = 2500) => {
    const end = Date.now() + timeoutMs;
    while (!fn()) { if (Date.now() > end) throw new Error('DOM state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const input = (el, val) => { el.value = val; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const change = (el, val) => { el.value = val; el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
  const emitSse = () => eventController.enqueue(new TextEncoder().encode(`id: 1\nevent: stage_task.updated\ndata: ${JSON.stringify({ seq: 1, type: 'stage_task.updated', createdAt: at, payload: { stageTask: snapshot.items[0].stage } })}\n\n`));

  await app.start();
  await until(() => !document.querySelector('[data-session-new] button[type="submit"]').disabled);

  // 选自定义模型并验证 Enter 只确认自定义输入、不提前提交新建表单；Escape 可取消。
  document.querySelector('[data-model-toggle="new"]').click();
  assert.equal(document.querySelector('[data-model-popover="new"]').hidden, false);
  document.querySelector('[data-model-popover="new"] [data-model-pick="__custom__"]').click();
  const customInput = document.querySelector('[data-new-model-input]');
  assert.ok(customInput);
  input(customInput, 'claude-custom-beta');
  customInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(requests.length, 0, 'Enter inside custom model input must not submit the session form');
  assert.equal(document.querySelector('[data-new-model]').dataset.modelValue, 'claude-custom-beta');
  assert.equal(document.querySelector('[data-session-new] input[name="model"]').value, 'claude-custom-beta');

  // 切换到 agy 时重置回默认，且禁用自定义选项；再切到 codex 并使用自定义模型创建会话。
  const pickAgent = id => {
    document.querySelector('[data-session-new] [data-agent-toggle]').click();
    document.querySelector(`[data-agent-popover] [data-agent-pick="${id}"]`).click();
  };
  pickAgent('agy');
  assert.equal(document.querySelector('[data-new-model]').dataset.modelValue, 'default');
  document.querySelector('[data-model-toggle="new"]').click();
  assert.equal(document.querySelector('[data-model-popover="new"] [data-model-pick="__custom__"]'), null, 'agy disallows custom model');

  pickAgent('codex');
  document.querySelector('[data-model-toggle="new"]').click();
  document.querySelector('[data-model-popover="new"] [data-model-pick="__custom__"]').click();
  input(document.querySelector('[data-new-model-input]'), 'gpt-draft-keep');
  document.querySelector('[data-new-model-input]').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-new-model]').dataset.modelValue, 'default', 'Escape cancels custom draft cleanly');

  document.querySelector('[data-model-popover="new"] [data-model-pick="__custom__"]').click();
  input(document.querySelector('[data-new-model-input]'), 'gpt-6.3-experimental');
  document.querySelector('[data-new-model-confirm]').click();
  input(document.querySelector('[name="goal"]'), '使用自定义 Codex 模型测试');
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-session-model]'));
  assert.equal(requests[0].input.model, 'gpt-6.3-experimental');
  assert.match(document.querySelector('[data-session-compose]').textContent, /下一轮生效/);

  // 浮层内联自定义模型输入框在后台刷新时保留焦点与草稿，Enter 才提交切换。
  document.querySelector('[data-model-toggle="session"]').click();
  document.querySelector('[data-model-popover="session"] [data-model-pick="__custom__"]').click();
  const headInput = document.querySelector('[data-session-model-input]');
  assert.ok(headInput);
  headInput.focus();
  input(headInput, 'gpt-6.2-sol');
  emitSse();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(document.querySelector('[data-session-model-input]').value, 'gpt-6.2-sol', 'polling preserves header custom draft');
  assert.equal(document.activeElement, document.querySelector('[data-session-model-input]'), 'polling preserves header custom input focus');
  document.querySelector('[data-session-model-input]').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await until(() => requests.some(r => r.path.endsWith('/model')));
  assert.deepEqual(requests.at(-1), { path: '/api/v1/stages/s-model/model', input: { model: 'gpt-6.2-sol' } });
  await until(() => document.querySelector('[data-session-model]')?.dataset.modelValue === 'gpt-6.2-sol');
});
