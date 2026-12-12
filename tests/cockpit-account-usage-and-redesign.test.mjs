import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { JSDOM } from 'jsdom';

import { collectAccountUsageSummaries, resolvePriceForModel } from '../src/task-center/account-usage.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { agyTranscriptPath } from '../src/task-center/agy-live.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import {
  formatCompactTokens,
  formatResetCountdown,
  formatUsd,
  planFailoverOrder,
  renderEnginesAccountsView,
} from '../desktop/src/ui/engines-accounts.ts';
import { EnginesAccountsController } from '../desktop/src/ui/engines-accounts-controller.ts';

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function writePromptToInbox(controlDir, text, at, extra = {}) {
  const inbox = new AttemptInbox(controlDir);
  const seq = inbox.send('{}', { kind: 'prompt', text, ...extra });
  const file = join(controlDir, 'inbox', `${seq}.json`);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...parsed, at }));
  return seq;
}

test('account-usage reads real AttemptInbox timestamps, invalidates cache on inbox updates, and computes 5h/7d/total/cache/resumed deltas', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'acct-usage-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
  const twoHoursAgo = '2026-12-02T18:00:00.000Z';
  const threeDaysAgo = '2026-11-29T12:00:00.000Z';
  const tenDaysAgo = '2026-11-20T10:00:00.000Z';

  // 1. Claude Code attempt on managed account c-oauth-1 (turn 1: 10d ago, turn 2: 2h ago) via real AttemptInbox
  const claudeCtl = join(dataDir, 'control', 'st-claude-a1');
  mkdirSync(join(dataDir, 'logs', 'st-claude'), { recursive: true });
  writeJson(join(claudeCtl, 'local.json'), {
    engine: 'claude-code',
    accountId: 'c-oauth-1',
    runtimeModel: 'claude-sonnet-4-6',
    startedAt: tenDaysAgo,
    lastTurnEndedAt: twoHoursAgo,
  });
  writePromptToInbox(claudeCtl, 'turn1', tenDaysAgo);
  writePromptToInbox(claudeCtl, 'turn2', twoHoursAgo);
  writeFileSync(join(dataDir, 'logs', 'st-claude', 'attempt-1.log'), [
    JSON.stringify({
      type: 'result',
      usage: { input_tokens: 100_000, cache_read_input_tokens: 900_000, cache_creation_input_tokens: 0, output_tokens: 20_000 },
    }),
    JSON.stringify({
      type: 'result',
      total_cost_usd: 4.5,
      usage: { input_tokens: 50_000, cache_read_input_tokens: 450_000, cache_creation_input_tokens: 0, output_tokens: 10_000 },
    }),
  ].join('\n'));

  // 2. Codex multi-turn single attempt using real AttemptInbox (regression #1: old turn excluded from 5h/7d)
  const codexCtl1 = join(dataDir, 'control', 'st-codex-a1');
  mkdirSync(join(dataDir, 'logs', 'st-codex'), { recursive: true });
  writeJson(join(codexCtl1, 'local.json'), {
    engine: 'codex',
    accountId: 'x-acc-1',
    runtimeModel: 'gpt-5-codex',
    startedAt: tenDaysAgo,
    lastTurnEndedAt: '2026-12-02T19:00:00.000Z',
  });
  writePromptToInbox(codexCtl1, 'old-codex', tenDaysAgo, { method: 'turn/start' });
  writePromptToInbox(codexCtl1, 'new-codex', twoHoursAgo, { method: 'turn/start' });
  writeFileSync(join(dataDir, 'logs', 'st-codex', 'attempt-1.log'), [
    JSON.stringify({ method: 'turn/started' }),
    JSON.stringify({
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
          last: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
        },
      },
    }),
    JSON.stringify({ method: 'turn/started' }),
    JSON.stringify({
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: { inputTokens: 150_000, cachedInputTokens: 0, outputTokens: 15_000 },
          last: { inputTokens: 50_000, cachedInputTokens: 0, outputTokens: 5_000 },
        },
      },
    }),
  ].join('\n'));

  // 3. Codex cross-account resumed thread: Attempt 2 on x-acc-2 should only bill its `last` delta
  const codexCtl2 = join(dataDir, 'control', 'st-codex-a2');
  writeJson(join(codexCtl2, 'local.json'), {
    engine: 'codex',
    accountId: 'x-acc-2',
    runtimeModel: 'gpt-5-codex',
    startedAt: twoHoursAgo,
  });
  writeFileSync(join(dataDir, 'logs', 'st-codex', 'attempt-2.log'), [
    JSON.stringify({
      method: 'thread/tokenUsage/updated',
      timestamp: twoHoursAgo,
      params: {
        tokenUsage: {
          total: { inputTokens: 500_000, cachedInputTokens: 400_000, outputTokens: 30_000 },
          last: { inputTokens: 300_000, cachedInputTokens: 250_000, outputTokens: 20_000 },
        },
      },
    }),
  ].join('\n'));

  // 4. Pre-AP-04 agy attempt without accountId or authAccountKey -> attributed to host_default agy account
  const agySessionId = 'conv-agy-1';
  const agyCtl = join(dataDir, 'control', 'st-agy-a1');
  const agyTranscriptFile = agyTranscriptPath(join(agyCtl, 'agy-home'), agySessionId);
  mkdirSync(dirname(agyTranscriptFile), { recursive: true });
  writeJson(join(agyCtl, 'local.json'), {
    engine: 'agy',
    sessionId: agySessionId,
    runtimeModel: 'gemini-2.5-pro',
    startedAt: threeDaysAgo,
  });
  writeFileSync(agyTranscriptFile, [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: twoHoursAgo,
      input_tokens: 40_000,
      cache_read_tokens: 360_000,
      output_tokens: 8_000,
    }),
  ].join('\n'));

  const accounts = [
    { id: 'c-oauth-1', engine: 'claude-code', kind: 'oauth', label: 'Claude Pro', sortOrder: 0, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: tenDaysAgo, updatedAt: twoHoursAgo },
    { id: 'x-acc-1', engine: 'codex', kind: 'oauth', label: 'Codex 1', sortOrder: 0, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: tenDaysAgo, updatedAt: twoHoursAgo },
    { id: 'x-acc-2', engine: 'codex', kind: 'oauth', label: 'Codex 2', sortOrder: 1, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: tenDaysAgo, updatedAt: twoHoursAgo },
    { id: 'host-agy', engine: 'agy', kind: 'host_default', label: '本机默认', sortOrder: 0, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: tenDaysAgo, updatedAt: twoHoursAgo },
  ];

  const summaries = collectAccountUsageSummaries({
    dataDir,
    accounts,
    activeSessionsByAccount: new Map([['c-oauth-1', 2], ['host_default:agy', 1]]),
    nowMs,
  });

  const claudeSum = summaries.get('c-oauth-1');
  assert.equal(claudeSum.window5h.tokens, 510_000);
  assert.equal(claudeSum.window5h.costUsd, 4.5);
  assert.equal(claudeSum.total.tokens, 1_530_000);
  assert.equal(claudeSum.cacheHitRate, 0.9);
  assert.equal(claudeSum.activeSessions, 2);

  // Real AttemptInbox excludes the 10-day-old Codex turn from 5h/7d
  const codex1 = summaries.get('x-acc-1');
  assert.equal(codex1.window5h.tokens, 55_000);
  assert.equal(codex1.window5h.costUsd, 0.11);
  assert.equal(codex1.window7d.tokens, 55_000);
  assert.equal(codex1.total.tokens, 165_000);
  assert.equal(codex1.total.costUsd, 0.34);

  // Resumed Codex attempt does not double-count prior attempt
  const codex2 = summaries.get('x-acc-2');
  assert.equal(codex2.window5h.tokens, 320_000);
  assert.equal(codex2.total.tokens, 320_000);

  // Legacy pre-AP-04 agy transcript attributed to host_default
  const agyHost = summaries.get('host-agy');
  assert.equal(agyHost.window5h.tokens, 408_000);
  assert.equal(agyHost.activeSessions, 1);
  assert.equal(agyHost.cacheHitRate, 0.9);

  // Cache invalidation: moving inbox/2.json timestamp back 10 days immediately drops x-acc-1 5h tokens to 0
  const secondInbox = join(codexCtl1, 'inbox', '2.json');
  const prevEntry = JSON.parse(readFileSync(secondInbox, 'utf8'));
  writeFileSync(secondInbox, JSON.stringify({ ...prevEntry, at: tenDaysAgo, padding: 'invalidate-size' }));
  const refreshed = collectAccountUsageSummaries({ dataDir, accounts, nowMs }).get('x-acc-1');
  assert.equal(refreshed.window5h.tokens, 0);
  assert.equal(refreshed.total.tokens, 165_000);
});

test('regressions #2-#6: non-overlapping agy transcript, unmeterable occupancy, deleted account isolation, unpriced models, provider-scoped pricing', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'acct-usage-reg-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
  const recent = '2026-12-02T18:00:00.000Z';

  // Regression #2: adjacent agy attempts sharing transcript_full.jsonl use half-open [startedAt, nextStartedAt)
  for (const [n, startedAt] of [[1, '2026-12-02T14:00:00.000Z'], [2, '2026-12-02T15:00:00.000Z']]) {
    writeJson(join(dataDir, 'control', `st-adj-a${n}`, 'local.json'), {
      engine: 'agy',
      accountId: 'a-shared',
      sessionId: 'same-session',
      runtimeModel: 'gemini-2.5-pro',
      startedAt,
    });
  }
  const sharedTranscript = agyTranscriptPath(join(dataDir, 'accounts', 'agy', 'a-shared'), 'same-session');
  mkdirSync(dirname(sharedTranscript), { recursive: true });
  writeFileSync(sharedTranscript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-02T14:59:59.000Z', input_tokens: 100_000, output_tokens: 10_000 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-02T15:00:00.000Z', input_tokens: 20_000, output_tokens: 5_000 }),
  ].join('\n'));

  // Regression #3: agy context-window occupancy alone does not fabricate input tokens or USD cost
  writeJson(join(dataDir, 'control', 'st-occ-a1', 'local.json'), {
    engine: 'agy',
    accountId: 'a-occ',
    runtimeModel: 'gemini-2.5-pro',
    startedAt: recent,
  });
  mkdirSync(join(dataDir, 'logs', 'st-occ'), { recursive: true });
  writeFileSync(join(dataDir, 'logs', 'st-occ', 'attempt-1.log'), JSON.stringify({
    method: 'session/update',
    params: { update: { sessionUpdate: 'usage_update', used: 50_000, size: 200_000 } },
  }));

  // Regression #4: deleted managed account ID never attributes usage to host_default
  writeJson(join(dataDir, 'control', 'st-del-a1', 'local.json'), {
    engine: 'codex',
    accountId: 'deleted-managed-api-key',
    runtimeModel: 'gpt-5-codex',
    startedAt: recent,
  });
  mkdirSync(join(dataDir, 'logs', 'st-del'), { recursive: true });
  writeFileSync(join(dataDir, 'logs', 'st-del', 'attempt-1.log'), JSON.stringify({
    method: 'thread/tokenUsage/updated',
    timestamp: recent,
    params: {
      tokenUsage: {
        total: { inputTokens: 100_000, outputTokens: 10_000 },
        last: { inputTokens: 100_000, outputTokens: 10_000 },
      },
    },
  }));

  // Regression #5: unpriced model (gemini-4-argon) keeps token count and marks costUsd: null (unpricedTokens)
  writeJson(join(dataDir, 'control', 'st-unp-a1', 'local.json'), {
    engine: 'agy',
    accountId: 'a-unpriced',
    sessionId: 'unpriced-session',
    runtimeModel: 'gemini-4-argon',
    startedAt: recent,
  });
  const unpTranscript = agyTranscriptPath(join(dataDir, 'accounts', 'agy', 'a-unpriced'), 'unpriced-session');
  mkdirSync(dirname(unpTranscript), { recursive: true });
  writeFileSync(unpTranscript, JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: recent,
    model: 'gemini-4-argon',
    input_tokens: 80_000,
    output_tokens: 20_000,
  }));

  assert.equal(resolvePriceForModel('agy', 'gemini-4-argon'), undefined);
  assert.equal(resolvePriceForModel('agy', 'gemini-4-argon-high'), undefined);
  assert.equal(resolvePriceForModel('agy', undefined), undefined);

  // Official Gemini 4 / GPT-6.2 built-in pricing + channel prefix & thinking effort suffix stripping
  assert.equal(resolvePriceForModel('codex', 'codex-2/gpt-6.1-sol')?.model, 'gpt-6.1-sol');
  assert.equal(resolvePriceForModel('codex', 'codex-2/gpt-6.2-sol')?.inputPerMTok, 2);
  assert.equal(resolvePriceForModel('codex', 'codex-2/gpt-6.2-astra')?.inputPerMTok, 8);
  assert.equal(resolvePriceForModel('claude-code', 'vm2api/claude-opus-5-5')?.model, 'claude-opus-5-5');
  assert.equal(resolvePriceForModel('agy', 'gemini-4-neon-high')?.inputPerMTok, 3);
  assert.equal(resolvePriceForModel('agy', 'gemini-4-neon-xhigh')?.outputPerMTok, 15);
  assert.equal(resolvePriceForModel('agy', 'gemini-4-carbon-high')?.inputPerMTok, 4);
  assert.equal(resolvePriceForModel('agy', 'gemini-4-hydrogen')?.inputPerMTok, 1.5);

  // Regression #6: custom pricing matches provider as well as model ID
  const customPrices = [
    { provider: 'google', model: 'shared-model', inputPerMTok: 100, outputPerMTok: 100 },
    { provider: 'openai', model: 'shared-model', inputPerMTok: 2, outputPerMTok: 10 },
  ];
  assert.equal(resolvePriceForModel('codex', 'shared-model', customPrices)?.provider, 'openai');
  assert.equal(resolvePriceForModel('agy', 'shared-model', customPrices)?.provider, 'google');
  assert.equal(resolvePriceForModel('claude-code', 'shared-model', customPrices), undefined);

  const accounts = [
    { id: 'a-shared', engine: 'agy', kind: 'oauth', label: 'Agy Shared', sortOrder: 0, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: recent, updatedAt: recent },
    { id: 'a-occ', engine: 'agy', kind: 'oauth', label: 'Agy Occ', sortOrder: 1, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: recent, updatedAt: recent },
    { id: 'a-unpriced', engine: 'agy', kind: 'oauth', label: 'Agy Argon', sortOrder: 2, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: recent, updatedAt: recent },
    { id: 'host-codex', engine: 'codex', kind: 'host_default', label: '本机默认', sortOrder: 0, enabled: true, routeKind: 'official', secretConfigured: false, status: 'ready', createdAt: recent, updatedAt: recent },
  ];

  const summaries = collectAccountUsageSummaries({ dataDir, accounts, nowMs });

  // #2: 110k (attempt 1) + 25k (attempt 2) = 135k, neither double-counted
  assert.equal(summaries.get('a-shared').total.tokens, 135_000);

  // #3: occupancy only -> 0 tokens, costUsd null, unmeterableCalls 1
  const occ = summaries.get('a-occ');
  assert.equal(occ.total.tokens, 0);
  assert.equal(occ.total.costUsd, null);
  assert.equal(occ.total.unmeterableCalls, 1);

  // #4: host-codex stays 0
  assert.equal(summaries.get('host-codex').total.tokens, 0);
  assert.equal(summaries.get('host-codex').total.costUsd, 0);

  // #5: unpriced model retains 100k tokens and explicitly reports costUsd: null
  const unp = summaries.get('a-unpriced');
  assert.equal(unp.total.tokens, 100_000);
  assert.equal(unp.total.costUsd, null);
  assert.equal(unp.total.unpricedTokens, 100_000);
});

test('regression #7: failover preview matches AccountPoolSelector across quota, preempt threshold, and cooling states', t => {
  const dir = mkdtempSync(join(tmpdir(), 'failover-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
  const { db } = openDatabase(join(dir, 'db.sqlite'));
  t.after(() => db.close());

  const registry = new EngineAccountRegistry({ db, dataDir: dir, now: () => nowMs });
  const a = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'A-high-used', accountKey: 'a', status: 'ready' });
  const b = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'B-low-used', accountKey: 'b', status: 'ready' });
  const c = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'C-cooling', accountKey: 'c', status: 'ready' });
  registry.markAccountCooling(c.id, new Date(nowMs + 600_000).toISOString(), '429');

  const quotas = new Map([
    [a.id, { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 90 }] }],
    [b.id, { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 10 }] }],
    [c.id, { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 100 }] }],
  ]);
  const selector = new AccountPoolSelector({ registry, getQuota: (_e, id) => quotas.get(id), now: () => nowMs });

  const buildView = () => ({
    ...registry.getEngine('codex'),
    installed: true,
    accounts: registry.listAccounts('codex').map(x => ({ ...x, active: x.id === registry.getEngine('codex').activeAccountId, quota: quotas.get(x.id) })),
    candidates: [],
    poolSummary: registry.poolSummary('codex'),
    installHint: { command: 'codex', docsUrl: 'https://example.com', note: '' },
  });

  // Case 1: quota strategy picks B (10%) before A (90%), excludes cooling C
  registry.updateEngine('codex', { rotationEnabled: true, acknowledgeTos: true, rotationStrategy: 'quota', rotationPreemptPercent: null });
  const pickedQuota = selector.pickAccount({ engine: 'codex' });
  assert.equal(pickedQuota.kind, 'picked');
  assert.equal(pickedQuota.account.id, b.id);
  assert.deepEqual(selector.failoverOrder('codex').map(x => x.id), [b.id, a.id]);

  const viewQuota = buildView();
  assert.deepEqual(planFailoverOrder(viewQuota).map(x => x.id), [b.id, a.id]);
  const htmlQuota = renderEnginesAccountsView({ engines: [viewQuota], selectedTab: 'codex', selectedEngine: 'codex', loading: false, scanning: false, refreshingAccounts: false, online: true });
  const chainQuota = htmlQuota.match(/<div class="ea-failover-chain"[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.match(chainQuota, /#1 B-low-used \(10%\)/);
  assert.match(chainQuota, /#2 A-high-used \(90%\)/);
  assert.match(chainQuota, /1 冷却\/不可用/);

  // Case 2: priority sticky with preempt threshold 90% skips A (90%) and picks B (10%) first
  registry.activateAccount('codex', a.id);
  registry.updateEngine('codex', { rotationStrategy: 'priority', rotationPreemptPercent: 90 });
  const pickedPreempt = selector.pickAccount({ engine: 'codex' });
  assert.equal(pickedPreempt.kind, 'picked');
  assert.equal(pickedPreempt.account.id, b.id);
  assert.deepEqual(selector.failoverOrder('codex').map(x => x.id), [b.id, a.id]);
  assert.deepEqual(planFailoverOrder(buildView()).map(x => x.id), [b.id, a.id]);
});

test('redesigned engines-accounts view renders iconic category cards, compact tiles, spend/tokens, unpriced state, failover chain, and all-pool switching', async () => {
  assert.equal(formatCompactTokens(0), '0 tok');
  assert.equal(formatCompactTokens(654_200_000), '654.2M tok');
  assert.equal(formatCompactTokens(1_920_000_000), '1.92B tok');
  assert.equal(formatUsd(1028.03), '$1,028.03');
  const now = Date.parse('2026-12-02T20:00:00.000Z');
  assert.equal(formatResetCountdown('2026-12-03T05:47:00.000Z', now), '9h47m');

  const enginesFixture = [
    {
      engine: 'claude-code',
      kind: 'builtin',
      displayName: 'Claude Code',
      enabled: true,
      installed: true,
      selectedPath: '/opt/homebrew/bin/claude',
      version: '2.1.4',
      activeAccountId: 'c1',
      rotationEnabled: true,
      rotationStrategy: 'priority',
      tosAcknowledgedAt: '2026-12-02T10:00:00Z',
      candidates: [],
      installHint: { command: 'npm i -g @anthropic-ai/claude-code', docsUrl: 'https://claude.ai', note: '' },
      poolSummary: { total: 2, enabled: 2, ready: 2, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: true, rotationStrategy: 'priority' },
      accounts: [
        {
          id: 'c1',
          engine: 'claude-code',
          kind: 'oauth',
          label: '工作主号',
          accountLabel: 'qinfe...@gmail.com',
          sortOrder: 0,
          enabled: true,
          active: true,
          routeKind: 'official',
          routeLabel: 'Pro',
          secretConfigured: false,
          status: 'ready',
          quota: {
            windows: [
              { label: '5h', usedPercent: 0 },
              { label: '7d', usedPercent: 95, resetsAt: new Date(Date.now() + (9 * 3600 + 47 * 60) * 1000).toISOString() },
            ],
          },
          usageSummary: {
            window5h: { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
            window7d: { tokens: 654_200_000, inputTokens: 54_200_000, outputTokens: 10_000_000, cacheReadTokens: 590_000_000, cacheWriteTokens: 0, costUsd: 286.38 },
            total: { tokens: 1_920_000_000, inputTokens: 120_000_000, outputTokens: 40_000_000, cacheReadTokens: 1_760_000_000, cacheWriteTokens: 0, costUsd: 1028.03 },
            cacheHitRate: 0.93,
            activeSessions: 2,
          },
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
        },
        {
          id: 'c2',
          engine: 'claude-code',
          kind: 'relay',
          label: '本地中转',
          baseUrl: 'http://127.0.0.1:8317/v1',
          sortOrder: 1,
          enabled: true,
          active: false,
          routeKind: 'relay',
          routeLabel: 'Relay',
          secretConfigured: true,
          status: 'ready',
          usageSummary: {
            window5h: { tokens: 4_100_000, inputTokens: 400_000, outputTokens: 100_000, cacheReadTokens: 3_600_000, cacheWriteTokens: 0, costUsd: 1.85 },
            window7d: { tokens: 29_800_000, inputTokens: 2_800_000, outputTokens: 1_000_000, cacheReadTokens: 26_000_000, cacheWriteTokens: 0, costUsd: 13.22 },
            total: { tokens: 204_000_000, inputTokens: 20_000_000, outputTokens: 4_000_000, cacheReadTokens: 180_000_000, cacheWriteTokens: 0, costUsd: 89.15 },
            cacheHitRate: 0.9,
            activeSessions: 0,
          },
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
        },
      ],
    },
    {
      engine: 'agy',
      kind: 'builtin',
      displayName: 'agy',
      enabled: true,
      installed: true,
      selectedPath: '/Users/Apple/.local/bin/agy',
      version: '1.5.22',
      activeAccountId: 'a1',
      rotationEnabled: false,
      rotationStrategy: 'priority',
      candidates: [],
      installHint: { command: 'brew install agy', docsUrl: 'https://antigravity.google', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [
        {
          id: 'a1',
          engine: 'agy',
          kind: 'host_default',
          label: '本机默认',
          accountLabel: 'apple...@gmail.com',
          sortOrder: 0,
          enabled: true,
          active: true,
          routeKind: 'official',
          routeLabel: 'Google AI Ultra',
          secretConfigured: false,
          status: 'ready',
          quota: {
            windows: [
              { label: 'Gemini · 5h', usedPercent: 6 },
              { label: 'Gemini · 7d', usedPercent: 4 },
              { label: 'Claude/GPT · 5h', usedPercent: 0 },
              { label: 'Claude/GPT · 7d', usedPercent: 12 },
            ],
          },
          usageSummary: {
            window5h: { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unmeterableCalls: 1 },
            window7d: { tokens: 80_000, inputTokens: 60_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpricedTokens: 80_000 },
            total: { tokens: 80_000, inputTokens: 60_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpricedTokens: 80_000 },
            activeSessions: 1,
          },
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
        },
      ],
    },
  ];

  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;

  const activatedCalls = [];
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => ({ engines: enginesFixture }),
    activateCockpitAccount: async (engine, accountId) => {
      activatedCalls.push({ engine, accountId });
      return { account: enginesFixture[0].accounts[1], retiredSessions: 0, engine: enginesFixture[0] };
    },
  };

  const host = dom.window.document.getElementById('host');
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client: fakeClient,
    opener: {},
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
  });

  await ctrl.open();

  const overviewCard = host.querySelector('.ea-cat-card');
  assert.ok(overviewCard?.querySelector('svg'), 'overview card must include an SVG icon');
  const railRows = host.querySelectorAll('[data-ea-rail-engine]');
  assert.equal(railRows.length, 2, 'installed engines rendered in unified switch rail');
  for (const row of railRows) {
    assert.ok(row.querySelector('svg'), `rail row "${row.textContent.trim()}" must include an SVG icon`);
    assert.ok(row.querySelector('[data-ea-toggle-engine]'), 'rail row must include inline enable switch');
  }

  // Proposal A: all account rows start collapsed by default
  const ledgerItems = host.querySelectorAll('.ea-ledger-item');
  assert.equal(ledgerItems.length, 3);
  for (const item of ledgerItems) {
    assert.equal(item.classList.contains('is-open'), false, 'account rows must start collapsed by default');
    assert.equal(item.querySelector('.ea-ledger-expand').hidden, true);
  }
  assert.ok(host.querySelector('.ea-status-dot'), 'active account badge should include live emerald status dot');
  assert.ok(host.querySelector('.ea-cache-pill.is-high'), 'high cache hit rate should render semantic cache pill');
  assert.ok(host.querySelector('.ea-q-label.is-grp-g'), 'Antigravity Gemini window should carry group color class');
  assert.ok(host.querySelector('.ea-q-label.is-grp-c'), 'Antigravity Claude/GPT window should carry group color class');
  assert.match(host.textContent, /Antigravity/);
  assert.match(host.textContent, /\$286\.38/);
  assert.match(host.textContent, /654\.2M tok/);
  assert.match(host.textContent, /\$1,028\.03/);
  assert.match(host.textContent, /1\.92B tok/);
  assert.match(host.textContent, /临近闸线/);
  assert.match(host.textContent, /Cache 93%/);
  assert.match(host.textContent, /费用未知/);
  assert.match(host.textContent, /缺少明细/);
  // Global 7D summary includes priced Claude spend + unpriced agy spend -> displays "+" suffix
  assert.match(host.querySelector('.ea-global-stat').textContent, /\$299\.60\+/);

  // Clicking a collapsed row expands its full telemetry; clicking "全部展开" opens all rows
  host.querySelector('[data-ea-toggle-expand="c1"]').click();
  assert.equal(host.querySelector('[data-ea-account="c1"]').classList.contains('is-open'), true);
  assert.equal(host.querySelector('[data-ea-account="c1"] .ea-ledger-expand').hidden, false);
  host.querySelector('[data-ea-toggle-expand-all]').click();
  for (const item of host.querySelectorAll('.ea-ledger-item')) {
    assert.equal(item.classList.contains('is-open'), true);
  }
  host.querySelector('[data-ea-toggle-expand-all]').click();
  for (const item of host.querySelectorAll('.ea-ledger-item')) {
    assert.equal(item.classList.contains('is-open'), false);
  }

  host.querySelector('[data-ea-activate="c2"]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(activatedCalls, [{ engine: 'claude-code', accountId: 'c2' }]);

  host.querySelector('[data-ea-rail-engine="claude-code"]').click();
  assert.ok(host.querySelector('.ea-failover-chain'), 'failover chain should render when rotation is enabled');

  // Audit CSS in cockpit.css: verify strict 4px spacing grid on .ea-* and .cockpit-engine-popover declarations
  const css = readFileSync(new URL('../desktop/src/cockpit.css', import.meta.url), 'utf8');
  const eaStart = css.indexOf('/* 引擎与账号管理');
  const eaEnd = css.indexOf('/* 目标模式停靠条', eaStart);
  const eaBlock = eaStart >= 0 ? css.slice(eaStart, eaEnd > eaStart ? eaEnd : undefined) : '';
  const popoverStart = css.indexOf('.cockpit-engine-popover {');
  const popoverEnd = css.indexOf('.cockpit-core-meta {');
  const popoverBlock = popoverStart >= 0 && popoverEnd > popoverStart ? css.slice(popoverStart, popoverEnd) : '';
  const spacingProps = /(?:padding|margin|gap|top|right|bottom|left)(?:-(?:top|right|bottom|left))?\s*:\s*([^;{}]+)/g;
  for (const block of [eaBlock, popoverBlock]) {
    let m;
    while ((m = spacingProps.exec(block)) !== null) {
      const val = m[1].trim();
      if (val.includes('calc(') || val.includes('var(')) continue;
      for (const numStr of val.matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
        const px = Number(numStr[1]);
        if (Math.abs(px) === 3) continue;
        assert.equal(px % 4, 0, `CSS spacing "${m[0]}" uses ${px}px which violates DESIGN.md 4px grid`);
      }
    }
  }
});
