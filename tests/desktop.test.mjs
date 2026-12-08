import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { createMockExecutor, RoutingExecutor } from '../src/task-center/executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { applyEvent, emptyBoard, fromSnapshot, groupCards, toCard } from '../desktop/src/board.ts';
import { SseParser } from '../desktop/src/sse.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { LiveBoard } from '../desktop/src/live-board.ts';
import { toDecisions } from '../desktop/src/decisions.ts';
import { listenTaskLinks, parseTaskLink } from '../desktop/src/deep-link.ts';
import { taskLink } from '../src/task-center/notifier.ts';
import { ProductFlowExecutor } from '../src/task-center/product.ts';

const project = { id: 'demo', name: '演示项目', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} };
const agents = new AgentRegistry([
  { id: 'tester', role: '测试员', capabilities: ['test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
  { id: 'pm', role: '产品', capabilities: ['product'], engine: 'codex', provider: 'openai', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
], [project]);

/** 等待条件成立 */
async function until(check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 30));
  }
}

/**
 * 一个可以「杀掉再重启」的核心：数据库文件保留，HTTP 服务与调度器每次重建，端口固定不变。
 * @param cli 替换 CLI 引擎的执行器（缺省为模拟 CLI）
 */
async function core(t, { cli } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tc.db');
  let state;
  let port = 0;
  let token;
  const start = async () => {
    const { db } = openDatabase(file);
    const store = new TaskStore(db);
    const tokens = new AdminTokenStore(db);
    token ??= tokens.issue();
    const server = createTaskCenterServer({
      store, tokens, projects: [project], ledger: new UsageLedger(db),
      corsOrigins: ['tauri://localhost'], heartbeatMs: 200,
    });
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    port = server.address().port;
    // 模拟执行稍慢一点，便于观察「进行中」
    const routing = new RoutingExecutor({ direct: createMockExecutor(30), cli: cli ?? createMockExecutor(30) });
    const scheduler = new TaskScheduler(store, new ProductFlowExecutor(store, routing), [project], {
      agents, owner: `core-${Date.now()}`, leaseMs: 90_000, pollIntervalMs: 20,
    });
    scheduler.start();
    state = { db, store, server, scheduler };
  };
  const kill = async () => {
    await state.scheduler.stop();
    state.server.closeAllConnections();
    await new Promise(resolve => state.server.close(resolve));
    state.db.close();
    state = undefined;
  };
  await start();
  t.after(async () => { if (state) await kill(); });
  return {
    get store() { return state.store; },
    get url() { return `http://127.0.0.1:${port}`; },
    get token() { return token; },
    /** 数据库文件：核心停机时测试可以直接写入 */
    file,
    start, kill,
  };
}

/** 启动实时看板，记录看板与连接状态 */
function watch(t, url, token) {
  const seen = { board: emptyBoard(), states: [] };
  const live = new LiveBoard(new CoreClient(url, token), {
    onBoard: board => { seen.board = board; },
    onState: state => { seen.states.push(state); },
    minRetryMs: 50, maxRetryMs: 200,
  });
  const running = live.start();
  t.after(async () => { live.stop(); await running; });
  return { seen, live };
}

/** 看板与核心数据库快照是否一致（只比较界面关心的字段） */
function sameAsSnapshot(board, snapshot) {
  const pick = item => ({ id: item.id, status: item.status, stages: item.stages.map(s => [s.id, s.status, s.attempts, s.result ?? null]) });
  const fromBoard = [...board.items.values()].map(pick).sort((a, b) => a.id.localeCompare(b.id));
  const fromCore = snapshot.workItems.map(pick).sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify(fromBoard) === JSON.stringify(fromCore) && board.seq === snapshot.seq;
}

test('board reducer: duplicate or older events are ignored; appended stages are inserted in order', () => {
  const item = { id: 'w1', projectId: 'demo', template: 'triage', title: 't', goal: 'g', status: 'pending', createdAt: 'a', updatedAt: 'a' };
  const s0 = { id: 's0', workItemId: 'w1', seq: 0, stageKey: 'classify', capability: 'classify', status: 'ready', attempts: 0, updatedAt: 'a' };
  let board = fromSnapshot({ seq: 5, workItems: [{ ...item, stages: [s0] }] });
  board = applyEvent(board, { seq: 5, type: 'work_item.updated', payload: { workItem: { ...item, status: 'failed' } } });
  assert.equal(board.items.get('w1').status, 'pending', 'seq 5 was already in the snapshot');
  board = applyEvent(board, { seq: 6, type: 'stage_task.updated', payload: { stageTask: { ...s0, seq: 2, id: 's2', stageKey: 'test' } } });
  board = applyEvent(board, { seq: 7, type: 'stage_task.updated', payload: { stageTask: { ...s0, seq: 1, id: 's1', stageKey: 'develop', status: 'claimed', agentId: 'coder' } } });
  assert.deepEqual(board.items.get('w1').stages.map(s => s.id), ['s0', 's1', 's2']);
  board = applyEvent(board, { seq: 8, type: 'gate.updated', payload: {} });
  assert.equal(board.seq, 8, 'events the board does not show still advance the cursor');
});

test('cards show the current stage, owner, blocker and next step', () => {
  const base = { id: 'w', projectId: 'demo', template: 'development', title: 't', goal: 'g', createdAt: 'a', updatedAt: 'a' };
  const stage = (seq, key, status, extra = {}) => ({ id: key, workItemId: 'w', seq, stageKey: key, capability: key, status, attempts: 1, updatedAt: 'a', ...extra });
  const waiting = toCard({ ...base, status: 'needs_attention', stages: [stage(0, 'develop', 'completed'), stage(1, 'merge', 'needs_attention', { agentId: 'core-merge', attentionReason: '等待合并审批：PR #4' })] });
  assert.deepEqual([waiting.stage, waiting.owner, waiting.blocker, waiting.next], ['合并门禁', 'core-merge', '等待合并审批：PR #4', '需要你决定：合并门禁']);
  const noAgent = toCard({ ...base, status: 'running', stages: [stage(0, 'develop', 'ready', { waitingReason: '没有可执行「develop」的 Agent' })] });
  assert.deepEqual([noAgent.blocker, noAgent.next], ['没有可执行「develop」的 Agent', '研发等待中']);
  const failed = toCard({ ...base, status: 'failed', stages: [stage(0, 'test', 'failed', { error: '越界请求被拒绝' })] });
  assert.deepEqual([failed.blocker, failed.next], ['越界请求被拒绝', '已失败，需要人工查看原因']);
});

test('suggestion area: candidates follow the decisions, highest score first; cards show the 来源已更新 mark', () => {
  const board = fromSnapshot({ seq: 1, workItems: [] });
  const candidate = (id, score) => ({
    id, projectId: 'demo', repo: 'acme/b', number: score, url: `https://gh/${id}`, title: `Issue ${id}`, author: 'eve',
    sourceAuthorized: false, authorizationReason: 'eve（非协作者）创建，且没有可信标签', status: 'suggested', reason: '来源未授权',
    latestScore: { score, verdict: { summary: '', reasoning: '有用', clarity: 'ambiguous', risk: 'low' } }, createdAt: `2026-10-0${score % 9}`,
  });
  const decisions = toDecisions({
    gates: [], escalations: [], candidates: [candidate('low', 40), candidate('high', 95)],
    intakes: [{
      projectId: 'demo', mode: 'shadow', configThreshold: 80, state: { startedAt: '2026-10-01' },
      shadow: { endsAt: '2026-10-15T00:00:00Z', scoredCandidates: 30, targetCandidates: 30, complete: true },
      calibration: { approved: 2, rejected: 1, approvedUnauthorized: 1, recommended: 65, rows: [0, 40, 65].map(threshold => ({ threshold, wouldAdmit: 1, falseAdmits: 0, misses: 0 })) },
    }],
    clarifications: [{ id: 'c1', workItemId: 'w', stageId: 's', kind: 'clarification', version: 1, content: '', questions: ['?'], status: 'pending', createdAt: '2026-10-09' }],
  }, board);
  assert.deepEqual(decisions.map(d => d.id), ['c1', 'demo', 'high', 'low'], 'decisions, then shadow-mode projects, then suggestions');
  const intake = decisions[1];
  assert.deepEqual([intake.title, intake.complete, intake.suggested, intake.rows.map(r => r.threshold)], ['影子模式：demo（已可确认阈值）', true, 65, [40, 65]]);
  assert.match(intake.body, /已评分 30\/30 个候选[\s\S]*1 个批准的来源未授权/);
  assert.match(decisions[2].title, /acme\/b#95 Issue high（评分 95）/);
  assert.match(decisions[2].body, /批准后先进入产品阶段/);
  const item = { id: 'w', projectId: 'demo', template: 'development', title: 't', goal: 'g', status: 'running', createdAt: 'a', updatedAt: 'a', stages: [],
    source: { kind: 'issue', repo: 'acme/b', number: 2, url: 'https://gh/2' }, sourceUpdatedAt: '2026-10-23' };
  assert.deepEqual([toCard(item).sourceUpdated, toCard(item).sourceUrl], [true, 'https://gh/2']);
});

test('SSE parser handles split chunks, comments, multi-line data and CRLF', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('retry: 2000\n\n: ping\n\nid: 1\nevent: work_item.cre'), []);
  assert.deepEqual(parser.push('ated\ndata: {"a":\ndata: 1}\n\nid: 2\r\ndata: x\r\n\r\n'), [
    { id: '1', event: 'work_item.created', data: '{"a":\n1}' },
    { id: '2', data: 'x' },
  ]);
});

test('a task published from the desktop client shows up and progresses live on the board', async t => {
  const c = await core(t);
  const { seen } = watch(t, c.url, c.token);
  await until(() => seen.states.some(s => s.kind === 'live'));

  const client = new CoreClient(c.url, c.token);
  assert.deepEqual((await client.projects()).projects, [{ id: 'demo', name: '演示项目', issues: false }]);
  const published = await client.publish({ projectId: 'demo', template: 'standalone-test', title: '桌面端发布', goal: '回归首页' });

  // 看板依次经历「待开始 / 进行中」，最终「已完成」，且与核心一致
  await until(() => seen.board.items.get(published.id)?.status === 'completed');
  const card = toCard(seen.board.items.get(published.id));
  assert.equal(card.next, '已完成');
  assert.ok(sameAsSnapshot(seen.board, c.store.snapshot()));
  assert.deepEqual([...groupCards(seen.board).get('completed')].map(x => x.title), ['桌面端发布']);
});

test('after the core is killed and restarted the board reconnects by itself and matches the database', async t => {
  const c = await core(t);
  const { seen } = watch(t, c.url, c.token);
  const client = new CoreClient(c.url, c.token);
  await until(() => seen.states.some(s => s.kind === 'live'));
  await client.publish({ projectId: 'demo', template: 'standalone-test', title: '第一条', goal: 'g' });
  await until(() => seen.board.items.size === 1 && [...seen.board.items.values()][0].status === 'completed');

  await c.kill();
  await until(() => seen.states.at(-1)?.kind === 'reconnecting');

  await c.start();
  await new CoreClient(c.url, c.token).publish({ projectId: 'demo', template: 'standalone-test', title: '重启后发布', goal: 'g' });
  await until(() => [...seen.board.items.values()].filter(i => i.status === 'completed').length === 2);
  assert.equal(seen.states.at(-1).kind, 'live');
  assert.ok(sameAsSnapshot(seen.board, c.store.snapshot()), 'board equals the database after reconnecting');
});

test('needs-my-decision: answer the clarification and review the plan from the desktop client', async t => {
  /** 产品 Agent 替身：没收到回答先提问，收到回答后出方案 */
  const cli = {
    async run({ stage, briefing = [] }) {
      if (stage.stageKey !== 'product') return { output: 'ok' };
      if (!briefing.some(line => line.startsWith('答：'))) return { output: 'PRODUCT_QUESTIONS_BEGIN\n- 给谁用？\nPRODUCT_QUESTIONS_END' };
      return { output: 'PRODUCT_PLAN_BEGIN\n## 问题\na\n## 范围\nb\n## 方案\nc\n## 验收条件\nd\nPRODUCT_PLAN_END' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const c = await core(t, { cli });
  const { seen } = watch(t, c.url, c.token);
  const client = new CoreClient(c.url, c.token);
  const published = await client.publish({ projectId: 'demo', template: 'product-analysis', title: '含糊需求', goal: '做个报表' });

  const decisionsNow = async () => toDecisions(await client.pendingDecisions(), seen.board);
  let [question] = await until(async () => { const d = await decisionsNow(); return d.length > 0 && d; });
  assert.equal(question.kind, 'clarification');
  assert.deepEqual(question.questions, ['给谁用？']);
  await until(() => seen.board.items.get(published.id)?.status === 'needs_attention');
  assert.equal(toCard(seen.board.items.get(published.id)).next, '需要你回答澄清问题');
  await client.answerClarification(question.id, ['财务团队']);

  const [review] = await until(async () => { const d = await decisionsNow(); return d[0]?.kind === 'gate' && d; });
  assert.equal(review.title, '方案审核：第 1 版');
  assert.match(review.body, /## 验收条件/);
  assert.deepEqual(review.actions, ['approve', 'request-changes', 'reject']);
  assert.equal(review.workItemTitle, '含糊需求');
  await client.decideGate(review.id, 'approve');
  await until(() => seen.board.items.get(published.id)?.status === 'completed');
  assert.deepEqual(await decisionsNow(), []);
});

test('when the events the board missed were pruned, it rebuilds from a fresh snapshot', async t => {
  const c = await core(t);
  const { seen } = watch(t, c.url, c.token);
  await until(() => seen.states.some(s => s.kind === 'live'));
  const seqBefore = seen.board.seq;
  await c.kill();
  // 核心停机期间直接往数据库写入任务并清理旧事件：桌面端重连时要的事件已经不在了
  const { db } = openDatabase(c.file);
  const offline = new TaskStore(db);
  for (let i = 0; i < 3; i++) offline.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: `停机期间 ${i}`, goal: 'g' });
  offline.pruneEvents(1);
  assert.ok(offline.oldestEventSeq() > seqBefore + 1, 'the board\'s cursor now falls into the pruned range');
  db.close();
  await c.start();
  await until(() => seen.board.items.size === 3 && sameAsSnapshot(seen.board, c.store.snapshot()));
  assert.ok(seen.board.seq > seqBefore);
});

test('an invalid token stops reconnecting and asks for a new one', async t => {
  const c = await core(t);
  const { seen } = watch(t, c.url, 'aos_wrong');
  await until(() => seen.states.at(-1)?.kind === 'unauthorized');
  const count = seen.states.length;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(seen.states.length, count, 'no further retries');
});

test('CORS: only the Tauri app origins are allowed, and the token is still required', async t => {
  const c = await core(t);
  const preflight = await fetch(`${c.url}/api/v1/snapshot`, { method: 'OPTIONS', headers: { origin: 'tauri://localhost', 'access-control-request-headers': 'authorization' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'tauri://localhost');
  assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/);
  const evil = await fetch(`${c.url}/api/v1/snapshot`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const noToken = await fetch(`${c.url}/api/v1/snapshot`, { headers: { origin: 'tauri://localhost' } });
  assert.equal(noToken.status, 401);
});

test('the desktop app never writes the token to localStorage or files', () => {
  const credentials = readFileSync('desktop/src/credentials.ts', 'utf8');
  const notifications = readFileSync('desktop/src/notifications.ts', 'utf8');
  const main = readFileSync('desktop/src/main.ts', 'utf8');
  // localStorage 只记录非机密连接偏好、通知去重键、上次在场时刻，以及具名的界面偏好（最近命令、最近模型与忽略的系统事件）
  assert.deepEqual([...credentials.matchAll(/localStorage\.setItem\(([^,]+),/g)].map(m => m[1]), ['PREFERENCE_KEYS[name]', 'URL_KEY', 'THEME_KEY', '`${SEEN_KEY}:${coreUrl}`']);
  assert.match(credentials, /savePreference\(name: PreferenceName,/, 'preferences only accept the named keys, never an arbitrary one');
  assert.match(notifications, /STORAGE_PREFIX/);
  assert.ok(!/localStorage|sessionStorage|indexedDB/.test(main));
  // 只核对产品代码：文件末尾 #[cfg(test)] 的单元测试会用 std::fs 搭临时目录（LP-03）
  const rust = readFileSync('desktop/src-tauri/src/lib.rs', 'utf8').split('#[cfg(test)]')[0];
  assert.ok(/keyring::Entry::new/.test(rust) && !/std::fs/.test(rust), 'the Rust side only talks to the keychain');
});

test('deep link: agent-os://task/<id> from a notification resolves to the work item; anything else is ignored', () => {
  const id = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  assert.equal(parseTaskLink(taskLink(id)), id);
  assert.equal(parseTaskLink(`agent-os://task/${id}/`), id);
  assert.equal(parseTaskLink(` agent-os://task/${id} `), id);
  for (const link of [
    'agent-os://task/', 'agent-os://settings/x', `https://task/${id}`, 'agent-os://task/a/b',
    'agent-os://task/%3Cscript%3E', 'agent-os://task/x%22onmouseover', 'not a url', '',
  ]) assert.equal(parseTaskLink(link), undefined, link);
});

test('notification action focuses the window and routes the work item without macOS APIs', async () => {
  let action;
  let openHandler;
  let shown = false;
  let focused = 0;
  const routed = [];
  await listenTaskLinks(id => routed.push(id), {
    available: () => true,
    onOpenUrl: async handler => { openHandler = handler; },
    getCurrent: async () => [],
    listenNotificationActions: async handler => { action = handler; },
    getCurrentWindow: () => ({ show: async () => { shown = true; }, setFocus: async () => { focused += 1; } }),
  });
  assert.equal(typeof openHandler, 'function');
  action('3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(routed, ['3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b']);
  assert.equal(shown, true);
  assert.equal(focused, 1);
});

test('a notification listener failure does not discard a cold-start task link', async () => {
  const routed = [];
  await listenTaskLinks(id => routed.push(id), {
    available: () => true,
    onOpenUrl: async () => {},
    getCurrent: async () => ['agent-os://task/cold-start-1'],
    listenNotificationActions: async () => { throw new Error('notification plugin unavailable'); },
    getCurrentWindow: () => ({ show: async () => {}, setFocus: async () => {} }),
  });
  assert.deepEqual(routed, ['cold-start-1']);
});

test('the desktop app registers the agent-os and armil schemes and only reads deep links', () => {
  const conf = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
  assert.deepEqual(conf.plugins['deep-link'].desktop.schemes, ['agent-os', 'armil']);
  const capability = JSON.parse(readFileSync('desktop/src-tauri/capabilities/default.json', 'utf8'));
  // deep-link:default 只允许读取冷启动链接（事件监听来自 core:default），不能在运行时注册 / 注销协议
  assert.deepEqual(capability.permissions, ['core:default', 'deep-link:default', 'notification:default']);
  assert.ok(/tauri_plugin_deep_link::init\(\)/.test(readFileSync('desktop/src-tauri/src/lib.rs', 'utf8')));
});
