import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DEFAULT_AGENT_CATALOG, defaultAcpCapabilities, defaultPiRpcCapabilities, createPiRpcReplayParser, piPromptLine } from '../src/task-center/engines/index.ts';
import {
  FollowUpQueueError,
  SessionFollowUpCoordinator,
  SessionFollowUpQueueStore,
  resolveMidTurnInputCapability,
} from '../src/task-center/session-followup-queue.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { Readable } from 'node:stream';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'armil-followup-'));
  const { db } = openDatabase(join(dir, 'core.db'));
  const store = new TaskStore(db);
  const item = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: '引导队列测试会话',
    goal: '初始任务',
    requestedAgents: { develop: 'local-codex' },
  });
  const stage = store.listStageTasks(item.id)[0];
  return { dir, db, store, item, stage, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('MF-01: EngineCapabilities.midTurnInput 诚实覆盖四协议与动态升级', () => {
  assert.equal(LATEST_SCHEMA_VERSION >= 71, true);
  assert.equal(DEFAULT_AGENT_CATALOG.capabilitiesFor('claude-code').midTurnInput, 'native-steer');
  assert.equal(DEFAULT_AGENT_CATALOG.capabilitiesFor('codex').midTurnInput, 'native-steer');
  assert.equal(DEFAULT_AGENT_CATALOG.capabilitiesFor('pi').midTurnInput, 'native-steer');
  assert.equal(DEFAULT_AGENT_CATALOG.capabilitiesFor('omp').midTurnInput, 'native-steer');
  assert.equal(DEFAULT_AGENT_CATALOG.capabilitiesFor('agy').midTurnInput, 'interrupt-redirect');
  assert.equal(defaultAcpCapabilities().midTurnInput, 'interrupt-redirect');
  assert.equal(defaultAcpCapabilities({ interrupt: false }).midTurnInput, 'queue-only');
  assert.equal(defaultPiRpcCapabilities().midTurnInput, 'native-steer');

  // 运行态 ACP 扩展声明 steer 时可自动升级为 Tier 1
  assert.equal(
    resolveMidTurnInputCapability(defaultAcpCapabilities(), { supportsNativeSteer: true }),
    'native-steer',
  );
});

test('MF-01: SQLite v71 队列持久化、幂等去重、编辑、置顶与撤回', () => {
  const env = setupDb();
  try {
    const qStore = new SessionFollowUpQueueStore(env.db);
    assert.equal(qStore.hasActiveItems(env.stage.id), false);

    const first = qStore.enqueue({
      workItemId: env.item.id,
      stageId: env.stage.id,
      text: '第一条追加',
      actor: 'admin',
      clientMessageId: 'cid-1',
    });
    assert.equal(first.deduplicated, false);

    // 同一 clientMessageId 幂等返回原条目
    const dup = qStore.enqueue({
      workItemId: env.item.id,
      stageId: env.stage.id,
      text: '重复发送',
      actor: 'admin',
      clientMessageId: 'cid-1',
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.row.id, first.row.id);

    const second = qStore.enqueue({
      workItemId: env.item.id,
      stageId: env.stage.id,
      text: '第二条追加',
      actor: 'mobile:iphone',
    });
    assert.equal(qStore.listActive(env.stage.id).map(i => i.text).join(','), '第一条追加,第二条追加');

    // 编辑并置顶第二条
    const edited = qStore.update(env.stage.id, second.row.id, { text: '第二条改写', moveToTop: true });
    assert.equal(edited.text, '第二条改写');
    assert.equal(qStore.listActive(env.stage.id).map(i => i.text).join(','), '第二条改写,第一条追加');
    assert.equal(qStore.listActive(env.stage.id)[0].actor, 'mobile:iphone');
    assert.equal(qStore.listActive(env.stage.id)[1].actor, undefined);

    // 撤回第一条
    qStore.cancel(env.stage.id, first.row.id);
    assert.equal(qStore.listActive(env.stage.id).map(i => i.text).join(','), '第二条改写');

    // 已撤回条目不可再次编辑
    assert.throws(
      () => qStore.update(env.stage.id, first.row.id, { text: '再改' }),
      err => err instanceof FollowUpQueueError && err.code === 'QUEUE_ITEM_ALREADY_DISPATCHED',
    );
  } finally {
    env.cleanup();
  }
});

test('MF-01: Coordinator 顺序排空、5 大 Pause Guard、Tier 1 原生引导与竞态降级', async () => {
  const env = setupDb();
  try {
    let view = {
      state: 'running',
      rounds: [{ state: 'running' }],
      approvals: [],
      pendingSwitch: undefined,
    };
    let capability = 'native-steer';
    let waitingDelegations = false;
    const dispatched = [];
    let nextSeq = 10;

    const coord = new SessionFollowUpCoordinator({
      db: env.db,
      withStageInputLock: async (_sid, fn) => fn(),
      getStageAndItem: () => ({ stage: env.stage, item: env.item }),
      getSessionView: () => view,
      getMidTurnCapability: () => capability,
      isStageLiveAvailable: async () => true,
      dispatchInput: async (_wi, _st, payload, options) => {
        const seq = nextSeq++;
        dispatched.push({ seq, text: payload.text, options });
        return seq;
      },
      interruptStage: async () => 99,
      notifyChange: () => {},
      isWaitingForDelegations: () => waitingDelegations,
    });

    // 1. 运行中按 queue 提交 2 条，不立即下发
    const q1 = await coord.submitInput(env.stage.id, {
      text: '先修单测', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue',
    });
    const q2 = await coord.submitInput(env.stage.id, {
      text: '再补文档', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue',
    });
    assert.ok(q1.queued && q2.queued);
    assert.equal(dispatched.length, 0);

    // 2. 点击第二条「立即引导」→ Tier 1 native-steer 直通当前轮
    const steered = await coord.steerItem(env.stage.id, q2.queued.id, 'admin');
    assert.equal(steered.status, 'dispatched');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].text, '再补文档');
    assert.equal(dispatched[0].options.midTurnSteer, true);
    assert.equal(dispatched[0].options.injectionKind, 'native-steer');
    assert.equal(coord.snapshot(env.stage.id).queuedInputs.length, 1);

    // 3. Pause Guard：存在 pending approval 时自动暂停排空
    view = { state: 'waiting', rounds: [{ state: 'waiting' }], approvals: [{ status: 'pending' }], pendingSwitch: undefined };
    await coord.onRoundSettled(env.stage.id);
    assert.equal(dispatched.length, 1);
    assert.equal(coord.snapshot(env.stage.id).queuePausedReason, 'approval');

    // 4. 审批清空后且协作等待中：仍不抢跑
    waitingDelegations = true;
    view = { state: 'review', rounds: [{ state: 'review' }], approvals: [], pendingSwitch: undefined };
    await coord.onRoundSettled(env.stage.id);
    assert.equal(dispatched.length, 1);

    // 5. 协作解除后自动顺序排空剩余队首 q1（midTurnSteer: false）
    waitingDelegations = false;
    await coord.onRoundSettled(env.stage.id);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].text, '先修单测');
    assert.equal(dispatched[1].options.midTurnSteer, false);
    assert.equal(coord.snapshot(env.stage.id).queuedInputs.length, 0);

    // 6. Pause Guard：报错轮暂停，需手动 resumeQueue 恢复
    view = { state: 'running', rounds: [{ state: 'running' }], approvals: [], pendingSwitch: undefined };
    await coord.submitInput(env.stage.id, { text: '报错后待发', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue' });
    view = { state: 'interrupted', rounds: [{ state: 'interrupted', error: { kind: 'network' } }], approvals: [], pendingSwitch: undefined };
    await coord.onRoundSettled(env.stage.id);
    assert.equal(coord.snapshot(env.stage.id).queuePausedReason, 'error');
    assert.equal(dispatched.length, 2);

    const resumed = await coord.resumeQueue(env.stage.id);
    assert.equal(resumed.resumed, true);
    assert.equal(dispatched.length, 3);
    assert.equal(dispatched[2].text, '报错后待发');

    // 7. Tier 3 queue-only 拒绝引导
    capability = 'queue-only';
    view = { state: 'running', rounds: [{ state: 'running' }], approvals: [], pendingSwitch: undefined };
    const q3 = await coord.submitInput(env.stage.id, { text: '仅排队', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue' });
    await assert.rejects(
      () => coord.steerItem(env.stage.id, q3.queued.id, 'admin'),
      err => err instanceof FollowUpQueueError && err.code === 'MID_TURN_STEER_UNSUPPORTED',
    );

    coord.dispose();
  } finally {
    env.cleanup();
  }
});

test('MF-01: Tier 2 (ACP) 无损打断接力与超时回滚兜底', async () => {
  const env = setupDb();
  try {
    let view = { state: 'running', rounds: [{ state: 'running' }], approvals: [], pendingSwitch: undefined };
    const dispatched = [];
    let interrupts = 0;

    const coord = new SessionFollowUpCoordinator({
      db: env.db,
      withStageInputLock: async (_sid, fn) => fn(),
      getStageAndItem: () => ({ stage: env.stage, item: env.item }),
      getSessionView: () => view,
      getMidTurnCapability: () => 'interrupt-redirect',
      isStageLiveAvailable: async () => true,
      dispatchInput: async (_wi, _st, payload, options) => {
        dispatched.push({ text: payload.text, options });
        return 50 + dispatched.length;
      },
      interruptStage: async () => {
        interrupts++;
        return 900 + interrupts;
      },
      notifyChange: () => {},
      redirectTimeoutMs: 120,
    });

    // 入队两条，对第二条点击「打断并引导」→ 置顶 + 发 session/cancel
    await coord.submitInput(env.stage.id, { text: '第一条排队', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue' });
    const q2 = await coord.submitInput(env.stage.id, { text: '紧急改方案', actor: 'admin', attachments: [], skills: [], deliveryMode: 'queue' });
    const res = await coord.steerItem(env.stage.id, q2.queued.id, 'admin');
    assert.equal(res.status, 'steering');
    assert.equal(interrupts, 1);
    assert.equal(coord.snapshot(env.stage.id).queuedInputs[0].id, q2.queued.id);
    assert.equal(coord.snapshot(env.stage.id).queuedInputs[0].status, 'steering');

    // 模拟当前轮被打断收尾 → 自动置顶派发「紧急改方案」且不误暂停
    view = { state: 'interrupted', rounds: [{ state: 'interrupted' }], approvals: [], pendingSwitch: undefined };
    await coord.onRoundSettled(env.stage.id);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].text, '紧急改方案');
    assert.equal(dispatched[0].options.injectionKind, 'interrupt-redirect');
    assert.equal(coord.snapshot(env.stage.id).queuedInputs.map(i => i.text).join(','), '第一条排队');

    // 测试超时回滚：再次触发打断但模拟进程迟迟不收敛
    view = { state: 'running', rounds: [{ state: 'running' }], approvals: [], pendingSwitch: undefined };
    const remainingId = coord.snapshot(env.stage.id).queuedInputs[0].id;
    await coord.steerItem(env.stage.id, remainingId, 'admin');
    assert.equal(coord.snapshot(env.stage.id).queuedInputs[0].status, 'steering');

    await new Promise(resolve => setTimeout(resolve, 200));
    const afterTimeout = coord.snapshot(env.stage.id).queuedInputs[0];
    assert.equal(afterTimeout.status, 'queued');
    assert.match(afterTimeout.lastError ?? '', /尚未响应打断/);

    coord.dispose();
  } finally {
    env.cleanup();
  }
});

test('MF-01: PiRpcReplayParser 支持轮内 streamingBehavior=steer 并记录插入锚点', () => {
  const parser = createPiRpcReplayParser();
  const entries = [
    { seq: 1, at: '2026-12-16T10:00:00Z', method: 'prompt', text: '初始问题', line: piPromptLine(1, '初始问题'), logOffset: 0 },
    { seq: 2, at: '2026-12-16T10:00:05Z', method: 'prompt', text: '轮内插话', midTurnSteer: true, injectionKind: 'native-steer', line: piPromptLine(2, '轮内插话', [], 'steer'), logOffset: 50 },
  ];
  const lines = [
    JSON.stringify({ type: 'agent_start' }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.ts' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: 'ok', isError: false }),
    JSON.stringify({ type: 'response', id: 'pi-2', command: 'prompt', success: true }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已按引导处理。\n状态：完成' } }),
    JSON.stringify({ type: 'agent_end', messages: [] }),
  ];
  parser.feedLines(lines, entries, 2);
  assert.equal(parser.stableRounds.length, 1);
  const round = parser.stableRounds[0];
  assert.equal(round.inputs.length, 2);
  assert.equal(round.inputs[0].text, '初始问题');
  assert.equal(round.inputs[1].text, '轮内插话');
  assert.equal(round.inputs[1].injectedMidTurn, true);
  assert.equal(round.inputs[1].injectionKind, 'native-steer');
  assert.equal(round.inputs[1].insertedAfterStepId, 't1');
  assert.equal(parser.stableSnapshotKeys[0], 'pi:1');
});

test('MF-01: HTTP 队列端点鉴权、移动端白名单与工厂 403 DESKTOP_ONLY 隔离', async () => {
  const env = setupDb();
  const tokens = new AdminTokenStore(env.db);
  const adminToken = tokens.issue();
  const challenge = tokens.createPairingChallenge({});
  const { token: deviceToken } = tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios', appVersion: '1.0' });
  const factoryItem = env.store.createWorkItem({ projectId: 'p1', template: 'development', title: '工厂任务', goal: '开发' });
  const factoryStage = env.store.listStageTasks(factoryItem.id)[0];

  const executor = new LocalStageExecutor({ dataDir: env.dir, worktreeDir: join(env.dir, 'wt') });
  // 模拟正在运行的会话视图
  const origSession = executor.session.bind(executor);
  executor.session = (stage, ...rest) => {
    const base = origSession(stage, ...rest);
    if (stage.id === env.stage.id) {
      return { ...base, state: 'running', rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }] };
    }
    return base;
  };
  executor.liveState = async () => ({ available: true, inputs: [], approvals: [] });
  const sent = [];
  executor.sendInput = async (_stage, text, _actor, _att, _skills, _cid, _goal, _dk, _replay, steerOpts) => {
    sent.push({ text, steerOpts });
    return 100 + sent.length;
  };

  const handler = createTaskCenterHandler({
    store: env.store,
    tokens,
    projects: [{ id: 'p1', name: 'P1', workspaceDir: env.dir }],
    liveInput: executor,
    cockpit: {
      projectIds: ['p1'],
      executor,
      agents: [{ id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'default', permissionMode: 'auto', capabilities: ['develop'], projects: ['p1'] }],
    },
  });
  const req = (method, path, token, body) => new Promise((resolve, reject) => {
    const raw = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const mockReq = Readable.from(raw.length ? [raw] : []);
    mockReq.method = method;
    mockReq.url = path;
    mockReq.headers = {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const chunks = [];
    const mockRes = {
      statusCode: 200,
      headers: {},
      writableEnded: false,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, hdrs = {}) { this.statusCode = code; for (const [k, v] of Object.entries(hdrs)) this.headers[k.toLowerCase()] = v; },
      write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        this.writableEnded = true;
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: this.statusCode, data: text ? JSON.parse(text) : undefined }); }
        catch (err) { reject(err); }
      },
      on() { return this; },
      once() { return this; },
      off() { return this; },
    };
    handler(mockReq, mockRes);
  });

  try {
    // 1. 移动端可以向驾驶舱会话入队、编辑、触发引导
    const enq = await req('POST', `/api/v1/stages/${env.stage.id}/input`, deviceToken, {
      body: '手机端排队消息',
      deliveryMode: 'queue',
      clientMessageId: 'mob-1',
    });
    assert.equal(enq.status, 202);
    assert.equal(enq.data.queued.text, '手机端排队消息');
    const qid = enq.data.queued.id;

    const patched = await req('PATCH', `/api/v1/stages/${env.stage.id}/queue/${qid}`, deviceToken, {
      body: '手机端改写后',
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.queued.text, '手机端改写后');

    const steered = await req('POST', `/api/v1/stages/${env.stage.id}/queue/${qid}/steer`, deviceToken, {});
    assert.equal(steered.status, 202);
    assert.equal(steered.data.status, 'dispatched');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, '手机端改写后');
    assert.equal(sent[0].steerOpts.midTurnSteer, true);

    // 2. 桌面端入队并撤回
    const enq2 = await req('POST', `/api/v1/stages/${env.stage.id}/input`, adminToken, {
      body: '桌面端待撤回',
      deliveryMode: 'queue',
    });
    assert.equal(enq2.status, 202);
    const del = await req('DELETE', `/api/v1/stages/${env.stage.id}/queue/${enq2.data.queued.id}`, adminToken);
    assert.equal(del.status, 200);

    // 3. 移动端访问非驾驶舱工厂阶段队列端点被 403 DESKTOP_ONLY 机械拦截
    const forbidden = await req('POST', `/api/v1/stages/${factoryStage.id}/queue/resume`, deviceToken, {});
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.data.code, 'DESKTOP_ONLY');
  } finally {
    handler.__disposeFollowUp?.();
    handler.__disposeDelegation?.();
    handler.__disposeKeepAwake?.();
    handler.__disposeCliInstaller?.();
    env.cleanup();
  }
});
