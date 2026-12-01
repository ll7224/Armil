import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit context popover shows prompt cache hit rate and cold hint; threshold bar offers compact and fork-summary', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://context-threshold.invalid/' });
  const originals = new Map(['window', 'document', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, AbortController: dom.window.AbortController });
  const at = '2026-12-01T00:00:00.000Z';
  const item = {
    workItem: { id: 'w', projectId: 'p', title: '长会话', template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: 's', workItemId: 'w', stageKey: 'session', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
    session: { stageId: 's', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, pendingInputs: [], approvals: [],
      waitingSince: new Date(Date.now() - 6 * 60_000).toISOString(),
      contextUsage: { usedTokens: 160_000, contextWindowTokens: 200_000, source: 'claude', inputTokens: 158_000, outputTokens: 2_000, cacheReadTokens: 150_000, cacheWriteTokens: 3_000, cacheHitRate: 0.9494 },
      rounds: [{ number: 1, state: 'review', conclusion: '完成', inputs: [{ seq: 1, text: '开始', at, delivered: true }], steps: [] }] },
  };
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }], items: [item], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/v1/cockpit') return Response.json(snapshot);
    if (pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (pathname === '/api/v1/events') return new Response(new ReadableStream({ start(controller) {
      options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
    if (pathname.endsWith('/command')) { calls.push(['command', JSON.parse(options.body)]); return Response.json({ accepted: true, seq: 3, isMaintenanceCommand: true }, { status: 202 }); }
    if (pathname.endsWith('/fork-summary')) { calls.push(['fork', JSON.parse(options.body)]); return Response.json({ accepted: true, pending: false }, { status: 202 }); }
    throw new Error(`Unexpected request: ${pathname}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { contextThreshold, promptCacheLines } = await import('../desktop/src/cockpit.ts');
  const { handoffDividerText } = await import('../desktop/src/session-switch.ts');
  const app = new CockpitApp(new CoreClient('http://context-threshold.invalid', 'fixture'), document.querySelector('#app'), () => {}, () => {}, snapshot);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start(); app.focusTask('w');

  // 纯函数
  assert.deepEqual(contextThreshold({ usedTokens: 140_000, contextWindowTokens: 200_000 }), undefined);
  assert.deepEqual(contextThreshold({ usedTokens: 150_000, contextWindowTokens: 200_000 }), { level: 'warn', percent: 75 });
  assert.deepEqual(contextThreshold({ usedTokens: 170_000, contextWindowTokens: 200_000 }), { level: 'high', percent: 85 });
  assert.equal(contextThreshold({ usedTokens: 170_000 }), undefined, '没有窗口上限不提示');
  assert.equal(promptCacheLines({ usedTokens: 1 }, false, undefined).hitLine, undefined, '没有缓存细分不显示');
  const hot = promptCacheLines(item.session.contextUsage, true, at);
  assert.equal(hot.cold, false, '运行中不算冷');
  assert.match(hot.stateLine, /切换模型/);
  assert.match(handoffDividerText({ toAgentId: 'claude', fromAttempt: 1, at, fresh: true }, 4, id => id), /带摘要新开会话 · claude 换了干净的上下文 · 第 4 轮起/);

  // 浮层
  assert.match(document.querySelector('[data-context-cache]').textContent, /缓存命中 95%（读取 150k \/ 提示 158k）/);
  const state = document.querySelector('[data-context-cache-state]');
  assert.match(state.textContent, /超过 5 分钟/);
  assert.ok(state.classList.contains('is-cold'));

  // 阈值条：80% → warn
  const bar = document.querySelector('[data-context-threshold]');
  assert.equal(bar.dataset.contextThreshold, 'warn');
  assert.match(bar.textContent, /上下文已用 80%/);
  const settle = async count => {
    const deadline = Date.now() + 2500;
    while (calls.length < count || app.busy) { if (Date.now() > deadline) throw new Error('action not sent'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  document.querySelector('[data-context-compact]').click();
  await settle(1);
  document.querySelector('[data-context-fork]').click();
  await settle(2);
  assert.deepEqual(calls.find(call => call[0] === 'command')[1], { name: 'compact' });
  assert.match(calls.find(call => call[0] === 'fork')[1].requestId, /^[0-9a-f-]{36}$/);

  // 关掉后同一级别不再出现；升到 85% 再提示一次
  document.querySelector('[data-context-dismiss]').click();
  assert.equal(document.querySelector('[data-context-threshold]'), null);
  item.session.contextUsage = { ...item.session.contextUsage, usedTokens: 176_000 };
  while (app.reading) await new Promise(resolve => setTimeout(resolve, 5));
  await app.refresh();
  assert.equal(document.querySelector('[data-context-threshold]')?.dataset.contextThreshold, 'high');

  // 已登记换上下文：阈值条让位给交接条
  item.session.pendingSwitch = { requestId: 'r', agentId: 'claude', requestedAt: at, fresh: true };
  while (app.reading) await new Promise(resolve => setTimeout(resolve, 5));
  await app.refresh();
  assert.equal(document.querySelector('[data-context-threshold]'), null);
  assert.match(document.querySelector('[data-session-switch-strip]').textContent, /这一轮结束后带摘要新开会话/);
});
