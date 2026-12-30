import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { HostIdentityService } from '../src/task-center/host-identity.ts';
import { PushRelayService, extractCockpitPushCandidate } from '../src/task-center/push-relay.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { StewardConversation } from '../src/task-center/steward/messages.ts';
import { StewardMandates } from '../src/task-center/steward/mandates.ts';
import { StewardAttentionService, isActivelyManagedWorkItem } from '../src/task-center/steward/attention.ts';
import { protectStewardPush } from '../src/task-center/steward/dispatch.ts';
import {
  approvalDedupKey,
  delegationApprovalDedupKey,
  pickHighestPriorityChildApproval,
  planApprovalDedupKey,
} from '../src/task-center/steward/attention-key.ts';
import { cockpitNotificationCandidate, CockpitNotificationTracker } from '../desktop/src/notifications.ts';
import { Greeting, setMark } from '../desktop/src/ui/steward/marks.ts';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><button id="host"></button></body></html>', { url: 'http://127.0.0.1:4173/' });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    SVGSVGElement: globalThis.SVGSVGElement,
  };
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, 'SVGSVGElement', { value: dom.window.SVGSVGElement, configurable: true });
  return {
    dom,
    restore() {
      Object.defineProperty(globalThis, 'window', { value: prev.window, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: prev.document, configurable: true });
      Object.defineProperty(globalThis, 'HTMLElement', { value: prev.HTMLElement, configurable: true });
      Object.defineProperty(globalThis, 'SVGSVGElement', { value: prev.SVGSVGElement, configurable: true });
      dom.window.close();
    },
  };
}

function makeItem(overrides = {}) {
  return {
    workItem: {
      id: 'wi-1',
      projectId: 'proj-b',
      title: '乙项目审批',
      status: 'running',
      template: 'session',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      ...(overrides.workItem ?? {}),
    },
    stage: {
      id: 'st-1',
      workItemId: 'wi-1',
      attempts: 1,
      status: 'claimed',
      agentId: 'claude-1',
      ...(overrides.stage ?? {}),
    },
    session: {
      state: 'running',
      approvals: [],
      rounds: [{ number: 1, inputs: [], conclusion: '阶段小结' }],
      ...(overrides.session ?? {}),
    },
  };
}

test('ST-11 应答与问候虚拟时钟临界点：独立 4000ms 与 600000ms 冷却、离线/隐藏/减少动态与超时自洁', async t => {
  const env = setupDom();
  t.after(() => env.restore());

  const host = document.getElementById('host');
  setMark(host, 'rabbit');
  const svg = host.querySelector('svg');
  svg.getClientRects = () => [{ width: 18, height: 18 }];
  svg.getAnimations = () => [];

  let nowMs = 0;
  let online = true;
  let hidden = false;
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  const ac = new env.dom.window.AbortController();
  const greeting = new Greeting(ac.signal, {
    now: () => nowMs,
    fallbackTimeoutMs: 25,
    isOnline: () => online,
  });

  // t=0 入场问候成功播放
  assert.equal(greeting.playGreeting(host), true);
  assert.equal(svg.classList.contains('is-acting'), true);
  // 等待 25ms fallback 自动释放（模拟 WebKit getAnimations 为空不死锁）
  await new Promise(r => setTimeout(r, 40));
  assert.equal(svg.classList.contains('is-acting'), false);

  // t=1000 首次受理应答不被 t=0 问候阻塞（H3 独立计时）
  nowMs = 1000;
  assert.equal(greeting.playAck(host), true);
  greeting.stop();

  // t=4999（距上次应答 3999ms）连发不重复播
  nowMs = 4999;
  assert.equal(greeting.playAck(host), false);

  // t=5000（正好 4000ms）再次允许播放
  nowMs = 5000;
  assert.equal(greeting.playAck(host), true);
  greeting.stop();

  // 10 分钟问候临界点（以最近一次应答 t=5000 为基准：599999ms 不播，600000ms 播）
  nowMs = 5000 + 599_999;
  assert.equal(greeting.playGreeting(host), false);
  nowMs = 5000 + 600_000;
  assert.equal(greeting.playGreeting(host), true);
  greeting.stop();

  // 离线与隐藏后不触发
  nowMs += 700_000;
  online = false;
  assert.equal(greeting.playGreeting(host), false);
  assert.equal(greeting.playAck(host), false);
  online = true;
  hidden = true;
  assert.equal(greeting.playAck(host), false);
  hidden = false;

  // 时钟倒退不会永久锁死
  nowMs = 10;
  assert.equal(greeting.playAck(host), true);
  ac.abort();
});

test('ST-11 统一 dedupKey、非 running 工具审批与多待办紧急优先级（B2）', () => {
  // 1. 非 running 状态下仍存在 pending 工具审批必须优先捕获，不能被漏检
  const waitingWithTool = makeItem({
    session: {
      state: 'waiting',
      approvals: [{ id: 'app-9', tool: 'Bash', detail: 'rm -rf dist', status: 'pending' }],
      rounds: [{ number: 2, inputs: [], conclusion: '等你批准' }],
    },
  });
  const desktopCand = cockpitNotificationCandidate(waitingWithTool, 'Claude');
  const pushCand = extractCockpitPushCandidate({
    workItemId: 'wi-1',
    stageId: 'st-1',
    attempt: 1,
    sessionState: 'waiting',
    pendingApproval: { id: 'app-9', tool: 'Bash', detail: 'rm -rf dist' },
  });
  assert.ok(desktopCand && pushCand);
  assert.equal(desktopCand.key, approvalDedupKey('wi-1', 1, 'app-9'));
  assert.equal(desktopCand.key, pushCand.key);
  assert.equal(desktopCand.urgency, 'urgent_once');

  // 2. 子任务 pendingApprovals 首位是普通提问，次位是工具审批时，必须选中工具审批而非被 [0] 遮蔽
  const picked = pickHighestPriorityChildApproval([
    { delegationId: 'd-q', approvalId: 'q-1', kind: 'question', title: '普通提问', questions: [{ id: 'q1', question: '用哪种颜色？' }] },
    { delegationId: 'd-a', approvalId: 'a-2', kind: 'approval', title: '修改配置', tool: 'Bash', detail: 'npm test' },
  ]);
  assert.equal(picked?.approvalId, 'a-2');

  const multiChild = makeItem({
    session: {
      state: 'running',
      approvals: [],
      rounds: [{ number: 1, inputs: [] }],
      collaboration: {
        delegations: [],
        pendingApprovals: [
          { delegationId: 'd-q', approvalId: 'q-1', kind: 'question', targetAgentId: 'codex', title: '颜色提问', questions: [{ id: 'q1', question: '主色？' }] },
          { delegationId: 'd-a', approvalId: 'a-2', kind: 'approval', targetAgentId: 'codex', title: '写文件', tool: 'Edit', detail: 'a.ts' },
        ],
      },
    },
  });
  const childCand = cockpitNotificationCandidate(multiChild, 'Claude');
  assert.equal(childCand?.key, delegationApprovalDedupKey('wi-1', 'd-a', 'a-2'));
  assert.equal(childCand?.urgency, 'urgent_once');

  // 3. 方案待批 key 对齐
  const planItem = makeItem({
    session: {
      state: 'waiting',
      approvals: [],
      rounds: [{ number: 1, inputs: [] }],
      collaboration: {
        delegations: [],
        lifecycle: { chainId: 'ch-1', phase: 'awaiting_plan_approval', plan: { version: 3, goalSummary: '上线迁移', escalationReasons: ['高风险迁移'] } },
      },
    },
  });
  const planDesk = cockpitNotificationCandidate(planItem, 'Claude');
  const planPush = extractCockpitPushCandidate({
    workItemId: 'wi-1',
    attempt: 1,
    sessionState: 'waiting',
    pendingPlanApproval: { chainId: 'ch-1', planVersion: 3, goalSummary: '上线迁移', riskLevel: 'high', escalationReasons: ['高风险迁移'] },
  });
  assert.equal(planDesk?.key, planApprovalDedupKey('wi-1', 'ch-1', 3));
  assert.equal(planDesk?.key, planPush?.key);
  assert.equal(planDesk?.urgency, 'urgent_once');
});

test('ST-11 托管静音协调、非托管保留、分通道隔离、专注静默与发前复核（B1 / H1）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-att-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();

  const projA = { id: 'proj-a', name: '项目甲', workspaceDir: dir };
  const projB = { id: 'proj-b', name: '项目乙', workspaceDir: dir };
  const projects = [projA, projB];
  const prefs = new StewardPreferences(store, () => projects, d => d);
  const s0 = prefs.read();
  prefs.patch({ version: s0.version, enabled: true, projectIds: ['proj-a', 'proj-b'], manageProjectIds: ['proj-b'] });

  // 在项目乙建立手动跟踪会话（ST-03）与项目甲普通会话
  const wiB = store.createWorkItem({ projectId: 'proj-b', title: '乙托管会话', goal: '修审批', template: 'session' });
  const stB = store.listStageTasks(wiB.id)[0];
  db.prepare("UPDATE stage_tasks SET status='claimed', attempts=1 WHERE id=?").run(stB.id);
  const wiA = store.createWorkItem({ projectId: 'proj-a', title: '甲普通会话', goal: '正常开发', template: 'session' });
  const stA = store.listStageTasks(wiA.id)[0];
  db.prepare("UPDATE stage_tasks SET status='claimed', attempts=1 WHERE id=?").run(stA.id);

  let fakeApprovalPending = true;
  const fakeExecutor = {
    sessionSnapshotForRuntime: stage => {
      if (stage.workItemId === wiB.id) {
        return {
          state: fakeApprovalPending ? 'running' : 'waiting',
          approvals: fakeApprovalPending
            ? [{ id: 'app-b1', tool: 'Bash', detail: 'secret-cmd --token=123', status: 'pending' }]
            : [],
          rounds: [{ number: 1, inputs: [], conclusion: '阶段完成' }],
        };
      }
      return { state: 'question', approvals: [], rounds: [{ number: 1, inputs: [], conclusion: '普通提问' }] };
    },
    isSessionLeaving: () => false,
    hasExternalProcessForStage: () => false,
  };

  const mandates = new StewardMandates(store, prefs, fakeExecutor);
  const m1 = mandates.bind({
    requestId: 'req-bind-b',
    version: prefs.read().version,
    workItemId: wiB.id,
    stageId: stB.id,
    attempt: 1,
    original: '只改审批',
  });
  // B5：首次绑定 acknowledged=true，重复同 requestId 重放 acknowledged=false
  assert.equal(m1.acknowledged, true);
  const m1Replay = mandates.bind({
    requestId: 'req-bind-b',
    version: prefs.read().version,
    workItemId: wiB.id,
    stageId: stB.id,
    attempt: 1,
    original: '只改审批',
  });
  assert.equal(m1Replay.acknowledged, false);

  // B1：统一判定覆盖 ST-03 手动绑定；普通会话为 false；protectStewardPush 对 ST-03 也脱敏正文
  assert.equal(isActivelyManagedWorkItem(db, wiB.id), true);
  assert.equal(isActivelyManagedWorkItem(db, wiA.id), false);
  const protectedPush = protectStewardPush(db, wiB, {
    key: approvalDedupKey(wiB.id, 1, 'app-b1'),
    workItemId: wiB.id,
    stageId: stB.id,
    kind: 'approval',
    summary: 'secret-cmd --token=123',
  });
  assert.equal(protectedPush?.summary, undefined);

  let nowMs = Date.parse('2026-12-30T10:00:00.000Z');
  const attention = new StewardAttentionService({
    store,
    preferences: prefs,
    projects: () => projects,
    executor: fakeExecutor,
    hostId: () => hostIdentity.getHostId(),
    now: () => nowMs,
    hrtimeNs: () => BigInt(nowMs) * 1_000_000n,
  });
  t.after(() => attention.dispose());

  // 管家通道记录 urgent seen 后，绝不能压制 push_relay 通道（B1 分通道隔离）
  const snap = attention.reconcile({ reason: 'startup' });
  const bKey = approvalDedupKey(wiB.id, 1, 'app-b1');
  assert.equal(attention.hasSeen(bKey, 'steward'), true);
  assert.equal(attention.hasSeen(bKey, 'push_relay'), false);
  assert.deepEqual(snap.activeManagedWorkItemIds, [wiB.id]);

  // 接入 PushRelay（假接收器）
  const sentPushes = [];
  const pushRelay = new PushRelayService({
    db,
    hostIdentity,
    allowLoopbackHttp: true,
    now: () => nowMs,
    fetchImpl: async (_url, init) => {
      sentPushes.push(JSON.parse(String(init?.body ?? '{}')));
      return { ok: true, status: 200 };
    },
    isStillActionable: ev => ev.workItemId === wiB.id ? fakeApprovalPending : true,
    recheckBeforeDispatch: true,
    isFocusActive: () => attention.isFocusActive(nowMs),
    isAlreadySeen: key => attention.hasSeen(key, 'push_relay'),
    recordSeen: ev => { attention.markSeen(ev.key, 'push_relay', ev.workItemId, ev.kind); },
  });
  t.after(() => pushRelay.stop());
  pushRelay.updateSettings({ provider: 'webhook', serverUrl: 'http://127.0.0.1:19999/hook', redacted: true });

  // 1) 开启专注静默：推送被暂缓且不写 push_relay seen
  const focused = attention.patchFocus({
    hostId: hostIdentity.getHostId(),
    version: snap.version,
    focusUntil: new Date(nowMs + 60_000).toISOString(),
    focusReason: '编码专注中',
  });
  assert.equal(focused.focus.active, true);
  const resFocus = await pushRelay.dispatchEvent({ key: bKey, workItemId: wiB.id, stageId: stB.id, kind: 'approval' });
  assert.equal(resFocus.outcome, 'suppressed_focus');
  assert.equal(sentPushes.length, 0);
  assert.equal(attention.hasSeen(bKey, 'push_relay'), false);

  // 2) 专注期间设备先回答（fakeApprovalPending = false）-> 专注结束后复核失效直接丢弃不补发
  fakeApprovalPending = false;
  attention.patchFocus({ hostId: hostIdentity.getHostId(), version: focused.version, focusUntil: null });
  const flushedStale = await pushRelay.flushDeferred();
  assert.equal(flushedStale.length, 0);
  assert.equal(sentPushes.length, 0);

  // 3) 新紧急审批在非专注时正常推送一次，写 push_relay seen；重复派发不二催
  fakeApprovalPending = true;
  const bKey2 = approvalDedupKey(wiB.id, 1, 'app-b2');
  const firstPush = await pushRelay.dispatchEvent({ key: bKey2, workItemId: wiB.id, stageId: stB.id, kind: 'approval' });
  assert.equal(firstPush.outcome, 'sent');
  assert.equal(sentPushes.length, 1);
  assert.equal(attention.hasSeen(bKey2, 'push_relay'), true);
  const dupPush = await pushRelay.dispatchEvent({ key: bKey2, workItemId: wiB.id, stageId: stB.id, kind: 'approval' });
  assert.equal(dupPush.outcome, 'duplicate');
  assert.equal(sentPushes.length, 1);

  // 4) 桌面原生通知策略校验：
  //    - 乙托管会话的可等待 review/question 被静音；
  //    - 用户在普通会话（stewardViewActive: false）时，乙的紧急审批仍提醒一次（绝不无声吞没）；
  //    - 用户身处管家视图（stewardViewActive: true）时，同一已呈现在管家里的紧急审批不再重复弹系统通知；
  //    - 甲普通会话 100% 保持原通知策略照常弹出！
  const tracker = new CockpitNotificationTracker('http://127.0.0.1:4173', undefined, hostIdentity.getHostId());
  tracker.seed({ items: [], agents: [{ id: 'claude-1', name: 'Claude' }] });
  const desktopSnap = {
    agents: [{ id: 'claude-1', name: 'Claude' }],
    items: [
      makeItem({ workItem: { id: wiA.id, projectId: 'proj-a', title: '甲普通会话' }, session: { state: 'question', approvals: [], rounds: [{ number: 1, inputs: [], conclusion: '甲提问' }] } }),
      makeItem({ workItem: { id: wiB.id, projectId: 'proj-b', title: '乙托管会话' }, session: { state: 'review', approvals: [], rounds: [{ number: 2, inputs: [], conclusion: '乙交卷' }] } }),
    ],
  };
  const policy = {
    stewardEnabled: true,
    stewardViewActive: false,
    managedWorkItemIds: new Set([wiB.id]),
    focusActive: false,
    stewardSeenKeys: new Set([bKey]),
  };
  const desktopCands = tracker.newCandidates(desktopSnap, policy);
  assert.deepEqual(desktopCands.map(c => c.workItemId), [wiA.id]);

  // P1-5：后台普通会话中，乙的紧急审批不会被服务端预置 stewardSeenKeys 无声吞没，仍触发一次；管家视图激活时则去重不双催
  const urgentSnap = {
    agents: [{ id: 'claude-1', name: 'Claude' }],
    items: [
      makeItem({ workItem: { id: wiB.id, projectId: 'proj-b', title: '乙托管会话' }, session: { state: 'running', approvals: [{ id: 'app-b1', tool: 'Bash', detail: 'rm', status: 'pending' }], rounds: [] } }),
    ],
  };
  const trackerBg = new CockpitNotificationTracker('http://127.0.0.1:4173', undefined, 'host-bg');
  trackerBg.seed({ items: [], agents: [{ id: 'claude-1', name: 'Claude' }] });
  assert.equal(trackerBg.newCandidates(urgentSnap, { ...policy, stewardViewActive: false }).length, 1);
  assert.equal(trackerBg.newCandidates(urgentSnap, { ...policy, stewardViewActive: false }).length, 0);
  const trackerInSteward = new CockpitNotificationTracker('http://127.0.0.1:4173', undefined, 'host-st');
  trackerInSteward.seed({ items: [], agents: [{ id: 'claude-1', name: 'Claude' }] });
  assert.equal(trackerInSteward.newCandidates(urgentSnap, { ...policy, stewardViewActive: true }).length, 0);

  // 5) P1-2：暂停乙托管后无需 force: true，getSnapshot() 立即反映 activeManagedWorkItemIds 变化，乙立即恢复原通知策略
  mandates.control(m1.id, { requestId: 'req-pause-b', epoch: m1.epoch, revision: m1.revision, action: 'pause' });
  assert.equal(isActivelyManagedWorkItem(db, wiB.id), false);
  const snapAfterPause = attention.getSnapshot();
  assert.deepEqual(snapAfterPause.activeManagedWorkItemIds, []);
  const afterPauseCands = tracker.newCandidates(desktopSnap, {
    stewardEnabled: true,
    stewardViewActive: false,
    managedWorkItemIds: new Set(snapAfterPause.activeManagedWorkItemIds),
    focusActive: false,
    stewardSeenKeys: new Set(),
  });
  assert.deepEqual(afterPauseCands.map(c => c.workItemId), [wiB.id]);

  // P1-1b：开启专注静默后停用管家，focus_until 自动失效，绝不静音普通会话
  const focusedBeforeDisable = attention.patchFocus({
    hostId: hostIdentity.getHostId(),
    version: snapAfterPause.version,
    focusUntil: new Date(nowMs + 3600_000).toISOString(),
    focusReason: '长专注',
  });
  assert.equal(attention.isFocusActive(nowMs), true);
  prefs.patch({ version: prefs.read().version, enabled: false });
  assert.equal(attention.isFocusActive(nowMs), false);
  assert.equal(attention.getSnapshot().focus.active, false);
  prefs.patch({ version: prefs.read().version, enabled: true, projectIds: ['proj-a', 'proj-b'], manageProjectIds: ['proj-b'] });

  // P1-3：普通子任务提问与挂起确认不得遮蔽目标受阻或会话中断等紧急项
  const holdPlusInterrupted = makeItem({
    session: {
      state: 'interrupted',
      approvals: [],
      rounds: [{ number: 1, inputs: [], conclusion: '进程中断' }],
      collaboration: {
        delegations: [{ id: 'd1', title: '子任务', status: 'running', continuedFromRun: 1, task: { revision: 1, waived: false, stopping: false, hold: '等你确认' } }],
        pendingApprovals: [{ delegationId: 'd1', approvalId: 'q-hold', kind: 'question', targetAgentId: 'codex', title: '普通提问', questions: [{ id: 'q1', question: '样式？' }] }],
      },
    },
  });
  const urgentOverHold = cockpitNotificationCandidate(holdPlusInterrupted, 'Claude');
  assert.equal(urgentOverHold?.kind, 'interrupted');
  assert.equal(urgentOverHold?.urgency, 'urgent_once');

  // 6) StewardConversation.post 的 acknowledged 语义：首次 local=true，重放=false
  const conv = new StewardConversation(store, prefs, () => projects);
  t.after(() => conv.dispose());
  const msg1 = await conv.post({ clientMessageId: 'cm-1', version: prefs.read().version, text: '先整理一下乙的思路' });
  assert.equal(msg1.acknowledged, true);
  const msg1Replay = await conv.post({ clientMessageId: 'cm-1', version: prefs.read().version, text: '先整理一下乙的思路' });
  assert.equal(msg1Replay.acknowledged, false);

  // 7) 已在另一端回答时（fakeApprovalPending=false），发前实时复核直接丢弃不发推送
  fakeApprovalPending = false;
  const staleKey = approvalDedupKey(wiB.id, 1, 'app-already-answered');
  const staleRes = await pushRelay.dispatchEvent({ key: staleKey, workItemId: wiB.id, stageId: stB.id, kind: 'approval' });
  assert.equal(staleRes.outcome, 'not_actionable');
  assert.equal(sentPushes.length, 1);
  assert.equal(attention.hasSeen(staleKey, 'push_relay'), false);

  // 8) 托管专注窗口进行中，桌面 1 秒静默期内到达的非托管普通会话推送仅等桌面静默结束立即补发，不被 30 分钟专注拖延
  const fastRelaySent = [];
  let fastNow = Date.parse('2026-12-30T10:30:00.000Z');
  const fastRelay = new PushRelayService({
    db,
    hostIdentity,
    allowLoopbackHttp: true,
    now: () => fastNow,
    fetchImpl: async (_u, init) => {
      fastRelaySent.push(JSON.parse(String(init?.body ?? '{}')));
      return { ok: true, status: 200 };
    },
    isFocusActive: ev => ev.workItemId === wiB.id,
    remainingFocusQuietMs: () => 30 * 60_000,
  });
  t.after(() => fastRelay.stop());
  fastRelay.updateSettings({ provider: 'webhook', serverUrl: 'http://127.0.0.1:19999/hook', redacted: true, suppressWhenDesktopActiveSeconds: 1 });
  fastRelay.recordDesktopActivity(fastNow);
  await fastRelay.dispatchEvent({ key: approvalDedupKey(wiB.id, 1, 'app-focus-managed'), workItemId: wiB.id, kind: 'approval' });
  await fastRelay.dispatchEvent({ key: approvalDedupKey(wiA.id, 1, 'app-unmanaged-fast'), workItemId: wiA.id, kind: 'approval' });
  assert.equal(fastRelaySent.length, 0);
  // 推进虚拟时钟仅 1.1s（桌面静默结束，但 30 分钟专注仍在）-> 非托管普通会话 wiA 立即发出，托管 wiB 继续暂缓
  fastNow += 1100;
  await fastRelay.flushDeferred();
  assert.equal(fastRelaySent.length, 1);
  assert.match(fastRelaySent[0].deepLink, new RegExp(wiA.id));
});

test('ST-11 HTTP 接口与设备隔离：本机管理员开放 stewardAttention，手机/远端设备令牌 403 拦截', async t => {
  const { stewardFixture } = await import('./helpers/steward.mjs');
  const f = stewardFixture(t);
  f.trio();
  const base = await f.listen();
  const ch = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const deviceToken = f.tokens.redeemPairingChallenge({
    code: ch.code,
    deviceName: 'Test iPhone',
    platform: 'ios',
  }).token;

  // 1) 本机管理员 /health 含 stewardAttention: true，设备令牌不含
  const adminHealth = await fetch(`${base}/api/v1/health`, { headers: { authorization: `Bearer ${f.admin}` } }).then(r => r.json());
  assert.equal(adminHealth.capabilities.stewardAttention, true);
  const devHealth = await fetch(`${base}/api/v1/health`, { headers: { authorization: `Bearer ${deviceToken}` } }).then(r => r.json());
  assert.equal(devHealth.capabilities.stewardAttention, undefined);

  // 2) 设备令牌访问所有 /steward/attention* 一律 403
  for (const [method, path, body] of [
    ['GET', '/api/v1/steward/attention', undefined],
    ['PATCH', '/api/v1/steward/attention/focus', JSON.stringify({ hostId: adminHealth.hostId, version: 1, focusUntil: null })],
    ['POST', '/api/v1/steward/attention/reconcile', '{}'],
  ]) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${deviceToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body } : {}),
    });
    assert.equal(res.status, 403, `${method} ${path} 应对设备令牌返回 403`);
  }

  // 3) 启用管家后，本机管理员可读、切换专注窗口并强制校验乐观锁 version 与 hostId
  const sCur = (await f.request('/steward/settings')).body;
  await f.request('/steward/settings', { version: sCur.version, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'] });
  const att = await f.request('/steward/attention');
  assert.equal(att.status, 200);
  assert.equal(att.body.healthStatus, 'ok');
  const until = new Date(Date.now() + 15 * 60_000).toISOString();
  const focused = await f.request('/steward/attention/focus', {
    hostId: att.body.hostId,
    version: att.body.version,
    focusUntil: until,
    focusReason: '联调验证',
  });
  assert.equal(focused.status, 200);
  assert.equal(focused.body.focus.active, true);
  assert.equal(focused.body.version, att.body.version + 1);

  // 旧版本号被 409 拒绝
  const conflict = await f.request('/steward/attention/focus', {
    hostId: att.body.hostId,
    version: att.body.version,
    focusUntil: null,
  });
  assert.equal(conflict.status, 409);

  // 手动 reconcile 返回 200 且不调用任何外部模型
  const rec = await f.post('/steward/attention/reconcile', { reason: 'manual', force: true });
  assert.equal(rec.status, 200);
  assert.equal(rec.body.metrics.modelCalls, 0);
});
