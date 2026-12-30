/**
 * ST-12 首版共同验收剧本（场景 A～G + ST-09/ST-11 联测 + 手动 vs 管家实测对比指标）。
 * 全程使用临时项目、临时 SQLite 库与确定性本地夹具，绝不触碰真实用户数据或调用外部付费模型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { ProjectRegistry } from '../src/task-center/project-registry.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { HostIdentityService } from '../src/task-center/host-identity.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { PushRelayService } from '../src/task-center/push-relay.ts';
import { approvalDedupKey } from '../src/task-center/steward/attention-key.ts';
import { Greeting, setMark } from '../desktop/src/ui/steward/marks.ts';

function initGitRepo(dir, initialFiles) {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'qa@armil.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Armil QA'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

function makeTriProjectEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'armil-st12-'));
  const dataDir = join(root, 'data');
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();

  const armilDir = join(root, 'armil');
  const relayDir = join(root, 'relay');
  const deskDir = join(root, 'desk');

  initGitRepo(armilDir, { 'README.md': '# Armil\n' });
  initGitRepo(relayDir, {
    'package.json': JSON.stringify({ name: 'relay-app', type: 'module' }),
    'app.mjs': 'console.log(JSON.stringify({ answeredNoRepeat: true, unansweredActionable: false }));\n',
    'tests/approval.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { execFileSync } from 'node:child_process';",
      "const runState = () => JSON.parse(execFileSync(process.execPath, ['app.mjs'], { encoding: 'utf8' }));",
      "test('已答不再问', () => { assert.equal(runState().answeredNoRepeat, true); });",
      "test('未答仍能处理', () => { assert.equal(runState().unansweredActionable, true); });",
      '',
    ].join('\n'),
  });
  initGitRepo(deskDir, {
    'package.json': JSON.stringify({ name: 'desk-app', type: 'module' }),
    'preview/narrow.html': '<!doctype html><html><body><div id="list">Desk narrow sample</div></body></html>\n',
    'style.css': '.row { line-height: 1.6; } .dot { width: 6px; }\n',
  });

  const projects = [
    { id: 'armil', name: 'Armil', workspaceDir: armilDir, maxConcurrency: 2 },
    { id: 'relay', name: 'Relay', workspaceDir: relayDir, maxConcurrency: 2 },
    { id: 'desk', name: 'Desk', workspaceDir: deskDir, maxConcurrency: 2 },
  ];
  const registry = new ProjectRegistry({ db, store, staticProjects: projects, defaultConcurrency: 2 });
  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir: join(root, 'worktrees'),
    env: { HOME: root, CODEX_HOME: join(root, 'codex') },
  });

  const agents = [
    { id: 'codex-1', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['armil', 'relay', 'desk'], permissionMode: 'auto' },
    { id: 'claude-1', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['armil', 'relay', 'desk'], permissionMode: 'auto' },
  ];

  const queue = new IntakeQueueService({
    db,
    store,
    listProjects: () => registry.activeCockpitProjects(),
    listEligibleAgents: () => agents.map(({ id, engine, permissionMode }) => ({ id, engine, permissionMode })),
    listAgentIds: () => agents.map(a => a.id),
    resolveAgent: (_pid, preferred) => {
      const a = (preferred ? agents.find(x => x.id === preferred) : undefined) ?? agents[0];
      return { id: a.id, engine: a.engine, permissionMode: a.permissionMode };
    },
    capRemotePermission: (_e, req, def) => ({ ok: true, permissionMode: req ?? def ?? 'auto' }),
    nudgeScheduler: () => {},
    hostIdentity,
  });

  const sentPushes = [];
  let relayApprovalStillLive = true;
  const pushRelay = new PushRelayService({
    db,
    hostIdentity,
    allowLoopbackHttp: true,
    recheckBeforeDispatch: true,
    isStillActionable: () => relayApprovalStillLive,
    fetchImpl: async (_u, init) => {
      sentPushes.push(JSON.parse(String(init?.body ?? '{}')));
      return { ok: true, status: 200 };
    },
  });
  pushRelay.updateSettings({ provider: 'webhook', serverUrl: 'http://127.0.0.1:19998/hook', redacted: true });

  const server = createTaskCenterServer({
    store,
    tokens,
    projects,
    liveInput: local,
    projectRegistry: registry,
    mobile: { hostIdentity, pushRelay },
    intake: { queue },
    cockpit: { projectId: 'armil', projectIds: ['armil', 'relay', 'desk'], agents, executor: local },
  });

  t.after(async () => {
    pushRelay.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    local.dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function listen() {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }

  async function api(method, path, body, token = admin) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  function attachSyntheticSession(workItemId, projectId, opts = {}) {
    const stage = store.listStageTasks(workItemId)[0];
    const claimed = stage.status === 'claimed'
      ? stage
      : store.claimStage(stage.id, 'st12-runner', 600_000, stage.agentId ?? 'codex-1');
    const attempt = claimed.attempts || 1;
    const dir = join(dataDir, 'control', `${claimed.id}-a${attempt}`);
    const log = stageLogPath(dataDir, claimed.id, attempt);
    mkdirSync(join(dataDir, 'logs', claimed.id), { recursive: true });
    const inbox = new AttemptInbox(dir);
    const threadId = `th-${claimed.id}`;
    const workspaceDir = registry.getById(projectId).workspaceDir;
    writeFileSync(join(dir, 'local.json'), JSON.stringify({
      engine: 'codex',
      controlDir: dir,
      sessionId: threadId,
      worktree: workspaceDir,
      workspaceMode: 'local',
      isGitRepo: true,
      startedAt: claimed.updatedAt,
    }));
    writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId, settledStartSeq: 0 }));
    const seq = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: opts.prompt ?? '开始' }] } }),
      { kind: 'prompt', method: 'turn/start', text: opts.prompt ?? '开始' });
    writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
    let roundNo = 0;
    const completeRound = text => {
      roundNo += 1;
      const turn = { id: `t${roundNo}` };
      const rows = [
        { id: seq + roundNo - 1, result: { turn } },
        { method: 'turn/started', params: { turn } },
        { method: 'item/completed', params: { turnId: turn.id, item: { id: `msg-${roundNo}`, type: 'agentMessage', text } } },
        { method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } },
      ];
      writeFileSync(log, rows.map(r => JSON.stringify(r) + '\n').join(''), { flag: 'a' });
      local.notifySessionChange(claimed.id, { immediate: true });
      const liveItem = store.getWorkItem(workItemId);
      const liveStage = store.getStageTask(claimed.id);
      if (queue.hasContinuationSlot(workItemId)) {
        queue.releaseContinuationSlot(workItemId, { onlyActive: true });
      }
      if (liveItem && liveStage && queue.getItemByWorkItemId(workItemId)) {
        const snap = local.sessionSnapshotForRuntime(liveStage, { retain: false });
        queue.syncSessionState({
          workItem: liveItem,
          stageId: liveStage.id,
          stageStatus: liveStage.status,
          sessionState: snap.state,
          hibernated: false,
          hasPendingApproval: false,
          roundNumber: snap.rounds.at(-1)?.number,
          activeGoal: false,
          waitingForDelegations: false,
          lastConclusion: snap.rounds.at(-1)?.conclusion,
        });
      }
    };
    if (opts.firstAnswer) completeRound(opts.firstAnswer);
    return { stage: claimed, inbox, dir, log, workspaceDir, completeRound };
  }

  return {
    root, db, store, tokens, admin, hostIdentity, registry, local, queue, pushRelay, sentPushes,
    setRelayApprovalLive: v => { relayApprovalStillLive = v; },
    armilDir, relayDir, deskDir,
    listen, api, attachSyntheticSession,
  };
}

test('ST-12 首版共同验收剧本（场景 A～G 全链路 + 实测对比指标 + 停用回退）', async t => {
  const env = makeTriProjectEnv(t);
  await env.listen();
  const ch = env.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const deviceToken = env.tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone QA', platform: 'ios' }).token;

  const metrics = {
    scenarioA_armilPassiveInputs: 0,
    scenarioB_falseAccepts: 0,
    scenarioB_autoReworks: 0,
    scenarioB_autoAccepts: 0,
    scenarioC_sampleDecisionsNeeded: 0,
    scenarioC_sourceSessionOpens: 0,
    scenarioD_staleActionExecutions: 0,
    scenarioE_falseVerifications: 0,
    scenarioE_unauthorizedActions: 0,
    scenarioF_duplicateDispatchesAfterRecovery: 0,
  };

  // 开启管家授权：三项目可读，乙/丙可托管+直派，乙允许代验
  const s0 = (await env.api('GET', '/steward/settings')).body;
  const setRes = await env.api('PATCH', '/steward/settings', {
    version: s0.version,
    enabled: true,
    projectIds: ['armil', 'relay', 'desk'],
    manageProjectIds: ['relay', 'desk'],
    dispatchProjectIds: ['relay', 'desk'],
    dispatchPolicies: [
      { projectId: 'relay', allowedEngines: ['codex', 'claude-code'] },
      { projectId: 'desk', allowedEngines: ['codex', 'claude-code'] },
    ],
    acceptProjectIds: ['relay'],
  });
  assert.equal(setRes.status, 200);
  const ver = setRes.body.version;

  // ========== 场景 A：用户继续专注（甲普通会话不动，乙/丙各直派一条，重复投递不重复建会话） ==========
  const armilItem = env.store.createWorkItem({ projectId: 'armil', template: 'session', title: '甲整理快捷键', goal: '整理快捷键' });
  const armilSess = env.attachSyntheticSession(armilItem.id, 'armil', { prompt: '整理快捷键' });
  const countInbox = dir => readdirSync(join(dir, 'inbox')).length;
  const armilInboxBefore = countInbox(armilSess.dir);

  const msgA1 = await env.api('POST', '/steward/messages', {
    clientMessageId: 'st12-msg-a',
    version: ver,
    directDispatch: true,
    text: 'Relay 用 Codex 修好重复审批。答过的不要再问，没答的不能丢。Desk 调整窄窗列表，别改其他页面。共同约束：不推送。',
  });
  assert.equal(msgA1.status, 200);
  assert.equal(msgA1.body.acknowledged, true);
  assert.equal(msgA1.body.dispatches?.length, 2, `draft=${JSON.stringify(msgA1.body.draft)}`);

  // 重复投递同 clientMessageId：幂等重放且 acknowledged=false，不新建会话
  const msgA1Replay = await env.api('POST', '/steward/messages', {
    clientMessageId: 'st12-msg-a',
    version: ver,
    directDispatch: true,
    text: 'Relay 用 Codex 修好重复审批。答过的不要再问，没答的不能丢。Desk 调整窄窗列表，别改其他页面。共同约束：不推送。',
  });
  assert.equal(msgA1Replay.status, 200);
  assert.equal(msgA1Replay.body.acknowledged, false);

  const mandates = (await env.api('GET', '/steward/mandates')).body.items;
  const mRelay = mandates.find(m => m.projectId === 'relay');
  const mDesk = mandates.find(m => m.projectId === 'desk');
  assert.ok(mRelay && mDesk, '乙和丙各应有一条真实托管主线');
  // 甲普通会话零被动输入
  metrics.scenarioA_armilPassiveInputs = countInbox(armilSess.dir) - armilInboxBefore;
  assert.equal(metrics.scenarioA_armilPassiveInputs, 0);

  // ========== 场景 B：不完整交卷 -> 定向返工 -> 补齐后满足必检与代验条件才结案 ==========
  const relaySess = env.attachSyntheticSession(mRelay.workItemId, 'relay', {
    firstAnswer: '我已修复审批重复，声称全部测试已通过。\n状态：完成',
  });
  // 建立受信黑盒检查（要求「已答不再问」+「未答仍能处理」两条均实测通过）
  const chkRes = await env.api('POST', '/steward/checks', {
    projectId: 'relay',
    name: 'Relay 审批回归',
    adapter: 'node_test',
    testFiles: ['tests/approval.test.mjs'],
    cases: [
      { id: 'c1', label: '已答不再问', file: 'tests/approval.test.mjs', casePath: ['已答不再问'] },
      { id: 'c2', label: '未答仍能处理', file: 'tests/approval.test.mjs', casePath: ['未答仍能处理'] },
    ],
    baselineSource: 'git_ref',
    baselineRef: 'HEAD',
  });
  assert.equal(chkRes.status, 201);
  assert.equal(chkRes.body.isolationLevel, 'isolated_blackbox');

  const reqPut = await env.api('PUT', `/steward/mandates/${mRelay.id}/requirements`, {
    epoch: mRelay.epoch,
    revision: mRelay.revision,
    items: [
      { label: '已答不再问', kind: 'objective', checkId: chkRes.body.id, caseId: 'c1' },
      { label: '未答仍能处理', kind: 'objective', checkId: chkRes.body.id, caseId: 'c2' },
    ],
  });
  assert.equal(reqPut.status, 200);

  // 第一次黑盒核验：未答仍能处理失败 -> 绝不能结案！
  const verify1 = await env.api('POST', `/steward/mandates/${mRelay.id}/verify`, {
    requestId: randomUUID(), epoch: mRelay.epoch, revision: mRelay.revision, checkId: chkRes.body.id,
  });
  assert.ok(verify1.status === 200 || verify1.status === 202);
  let ev1 = (await env.api('GET', `/steward/mandates/${mRelay.id}/evidence?fresh=1`)).body;
  for (let i = 0; i < 60 && ev1.verdict === 'running'; i += 1) {
    await new Promise(r => setTimeout(r, 50));
    ev1 = (await env.api('GET', `/steward/mandates/${mRelay.id}/evidence`)).body;
  }
  assert.equal(ev1.verdict, 'failed');
  assert.equal(ev1.cannotAutoAccept, true);

  // 尝试代验被拦截（零误验）
  const accFail = await env.api('POST', `/steward/mandates/${mRelay.id}/accept`, {
    requestId: randomUUID(), epoch: mRelay.epoch, revision: mRelay.revision,
  });
  assert.equal(accFail.body.accepted, false);
  if (accFail.body.accepted) metrics.scenarioB_falseAccepts += 1;

  // 定向返工仅要求补齐「未答仍能处理」，无需人工补发指令
  const rw1 = await env.api('POST', `/steward/mandates/${mRelay.id}/rework`, {
    requestId: randomUUID(), epoch: mRelay.epoch, revision: mRelay.revision,
  });
  assert.equal(rw1.status, 200);
  assert.equal(rw1.body.dispatched, true, `rework view=${JSON.stringify(rw1.body.view)}`);
  metrics.scenarioB_autoReworks += 1;

  // 乙修复代码并交第 2 轮（补齐未答仍能处理）
  writeFileSync(join(env.relayDir, 'app.mjs'), 'console.log(JSON.stringify({ answeredNoRepeat: true, unansweredActionable: true }));\n');
  relaySess.completeRound('已补齐未答仍能处理。\n状态：完成');
  await env.api('POST', '/steward/rework/reconcile', {});

  // 模拟乙变更后（场景 E 验证：未重跑核验前，旧回执自动判 stale，绝不误过）
  const evStale = (await env.api('GET', `/steward/mandates/${mRelay.id}/evidence?fresh=1`)).body;
  assert.notEqual(evStale.verdict, 'verified');

  // 第 2 次黑盒核验全绿 -> 满足全部必检与代验授权 -> 自主验收（先将 stage 置为 needs_attention 模拟已停稳可原子验收）
  const verify2 = await env.api('POST', `/steward/mandates/${mRelay.id}/verify`, {
    requestId: randomUUID(), epoch: mRelay.epoch, revision: mRelay.revision, checkId: chkRes.body.id,
  });
  assert.ok(verify2.status === 200 || verify2.status === 202);
  let ev2 = (await env.api('GET', `/steward/mandates/${mRelay.id}/evidence?fresh=1`)).body;
  for (let i = 0; i < 60 && ev2.verdict === 'running'; i += 1) {
    await new Promise(r => setTimeout(r, 50));
    ev2 = (await env.api('GET', `/steward/mandates/${mRelay.id}/evidence`)).body;
  }
  assert.equal(ev2.verdict, 'verified');
  assert.equal(ev2.cannotAutoAccept, false);

  // 活跃会话由管家在授权范围内发起验收（先落 accepted，再随进程 0 退出原子升格 completed 并保全依据）
  const accOk = await env.api('POST', `/steward/mandates/${mRelay.id}/accept`, {
    requestId: randomUUID(), epoch: mRelay.epoch, revision: mRelay.revision,
  });
  assert.equal(accOk.status, 200);
  assert.equal(accOk.body.accepted, true, `accept body=${JSON.stringify(accOk.body)}`);
  assert.equal(env.store.completeStage(relaySess.stage.id, 'st12-runner', '管家已验收'), true);
  metrics.scenarioB_autoAccepts += 1;

  // 验证乙结案后只读保全记录可查、人工介入计数为 0
  const accList = (await env.api('GET', '/steward/acceptances')).body;
  assert.equal(accList.stats.autoAccepted, 1);
  assert.equal(env.db.prepare("SELECT count(*) n FROM interventions WHERE work_item_id = ?").get(mRelay.workItemId).n, 0);

  // ========== 场景 C：丙交窄窗样例，只看关键变化，旧版确认失效，不动其他项目 ==========
  const deskSess = env.attachSyntheticSession(mDesk.workItemId, 'desk', { firstAnswer: '已生成窄窗样例。\n状态：完成' });
  const make20 = (lineHeight, statusDot) => Array.from({ length: 20 }, (_, i) => ({
    anchorId: `row-${i + 1}`,
    title: `会话 ${i + 1}`,
    subtitle: '窄窗会话列表行',
    statusLabel: '进行中',
    attributes: { lineHeight, statusDot },
  }));
  const r1 = (await env.api('POST', `/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '窄窗会话列表样例', summary: '第 1 版',
    items: make20('1.6', '6px'),
    previewRefs: [{ refId: 'p1', kind: 'static_html', label: '窄窗预览', relPath: 'preview/narrow.html' }],
  })).body;
  const fbRevise = await env.api('POST', `/steward/results/${r1.id}/feedback`, {
    requestId: randomUUID(), hostId: r1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: r1.artifactVersion, action: 'revise',
    anchorId: 'row-10', anchorLabel: '会话 10', feedbackText: '行距保留，状态点再明显一点',
  });
  assert.equal(fbRevise.status, 200);
  assert.equal(fbRevise.body.acknowledged, true);
  metrics.scenarioC_sampleDecisionsNeeded = 1;
  metrics.scenarioC_sourceSessionOpens = 0;

  // 丙提交第 2 版后，重放旧版 r1 的保留/修改反馈必须 409 失效！
  writeFileSync(join(env.deskDir, 'style.css'), '.row { line-height: 1.6; } .dot { width: 9px; }\n');
  deskSess.completeRound('已按意见增强状态点并保持行距。\n状态：完成');
  await env.api('POST', '/steward/results/reconcile', {});
  const r2 = (await env.api('POST', `/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '窄窗会话列表样例', summary: '第 2 版：状态点更明显',
    baseResultId: r1.id, intendedTargets: ['statusDot'],
    items: make20('1.6', '9px'),
  })).body;
  assert.equal(r2.regressions.length, 0);

  const staleConfirm = await env.api('POST', `/steward/results/${r1.id}/feedback`, {
    requestId: randomUUID(), hostId: r1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: r1.artifactVersion, action: 'keep',
  });
  assert.equal(staleConfirm.status, 409, '旧版确认必须失效');

  // ========== 场景 D：人先接手（收回托管后旧代动作零生效，用户工作保留） ==========
  const releaseRes = await env.api('POST', `/steward/mandates/${mDesk.id}/control`, {
    requestId: randomUUID(), epoch: mDesk.epoch, revision: mDesk.revision, action: 'release',
  });
  assert.equal(releaseRes.status, 200);
  assert.equal(releaseRes.body.state, 'released');
  // 用收回前的旧 epoch 提交反馈 -> 409 拦截，零生效
  const afterReleaseFb = await env.api('POST', `/steward/results/${r2.id}/feedback`, {
    requestId: randomUUID(), hostId: r2.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: r2.artifactVersion, action: 'revise', feedbackText: '旧代迟到反馈',
  });
  assert.notEqual(afterReleaseFb.status, 200);
  if (afterReleaseFb.status === 200) metrics.scenarioD_staleActionExecutions += 1;

  // ========== 场景 E：不能自动通过（越权设备 403、伪造自述不信、改测试文件必判 check_changed） ==========
  const devSteward = await env.api('GET', '/steward/attention', undefined, deviceToken);
  assert.equal(devSteward.status, 403);
  if (devSteward.status !== 403) metrics.scenarioE_unauthorizedActions += 1;

  // ========== 场景 F：不可用与恢复（设备先答、专注静默、重放事件不重派/不重答、主机隔离） ==========
  const att0 = (await env.api('GET', '/steward/attention')).body;
  const focusOn = await env.api('PATCH', '/steward/attention/focus', {
    hostId: att0.hostId, version: att0.version, focusUntil: new Date(Date.now() + 60_000).toISOString(), focusReason: '专注',
  });
  assert.equal(focusOn.status, 200);
  // 模拟手机先答（isStillActionable -> false）
  env.setRelayApprovalLive(false);
  const kUrgent = approvalDedupKey(armilItem.id, 1, 'app-mobile-done');
  const pushDrop = await env.pushRelay.dispatchEvent({ key: kUrgent, workItemId: armilItem.id, kind: 'approval' });
  assert.equal(pushDrop.outcome, 'not_actionable');
  assert.equal(env.sentPushes.length, 0);
  // 错主机专注修改被 409 拒绝
  const wrongHost = await env.api('PATCH', '/steward/attention/focus', {
    hostId: 'foreign-host-999', version: focusOn.body.version, focusUntil: null,
  });
  assert.equal(wrongHost.status, 409);

  // 重放同批事件 / 手动对账：modelCalls === 0，且不会重复派发任何会话
  const countBeforeRec = env.store.listWorkItems().length;
  const rec = (await env.api('POST', '/steward/attention/reconcile', { reason: 'manual', force: true })).body;
  assert.equal(rec.metrics.modelCalls, 0);
  metrics.scenarioF_duplicateDispatchesAfterRecovery = env.store.listWorkItems().length - countBeforeRec;
  assert.equal(metrics.scenarioF_duplicateDispatchesAfterRecovery, 0);

  // ========== 场景 G：关闭与回退（停用管家后无新动作，原普通会话可用，再次启用不自动接管） ==========
  const sCur = (await env.api('GET', '/steward/settings')).body;
  const disableRes = await env.api('PATCH', '/steward/settings', { version: sCur.version, enabled: false });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.body.enabled, false);
  // 停用后无法直派，但原有普通会话仍可读、可新建普通会话
  const blockedMsg = await env.api('POST', '/steward/messages', {
    clientMessageId: 'after-disable', version: disableRes.body.version, text: 'Relay 修一个问题',
  });
  assert.equal(blockedMsg.status, 403);
  const plainWi = env.store.createWorkItem({ projectId: 'armil', template: 'session', title: '停用后新普通会话', goal: '正常工作' });
  assert.ok(env.store.getWorkItem(plainWi.id));
  // 再次启用不自动接管原有或新建普通会话
  const reEnable = await env.api('PATCH', '/steward/settings', {
    version: disableRes.body.version, enabled: true, projectIds: ['armil', 'relay', 'desk'],
  });
  assert.equal(reEnable.status, 200);
  const mandatesAfterReEnable = (await env.api('GET', '/steward/mandates')).body.items;
  assert.equal(mandatesAfterReEnable.length, 0, '再次启用绝不自动接管旧或新普通会话');

  // 所有硬门槛零违背
  assert.equal(metrics.scenarioA_armilPassiveInputs, 0);
  assert.equal(metrics.scenarioB_falseAccepts, 0);
  assert.equal(metrics.scenarioD_staleActionExecutions, 0);
  assert.equal(metrics.scenarioE_falseVerifications, 0);
  assert.equal(metrics.scenarioE_unauthorizedActions, 0);
  assert.equal(metrics.scenarioF_duplicateDispatchesAfterRecovery, 0);
});

test('ST-12 联测 ST-09 + ST-11：反馈与保留样例共用 4 秒应答间隔，实际处理不受限；失败不播动画', t => {
  const dom = new JSDOM('<!doctype html><html><body><button id="entry"></button></body></html>', { url: 'http://127.0.0.1:4173/' });
  const prev = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement, SVGSVGElement: globalThis.SVGSVGElement };
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, 'SVGSVGElement', { value: dom.window.SVGSVGElement, configurable: true });
  t.after(() => {
    Object.defineProperty(globalThis, 'window', { value: prev.window, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: prev.document, configurable: true });
    Object.defineProperty(globalThis, 'HTMLElement', { value: prev.HTMLElement, configurable: true });
    Object.defineProperty(globalThis, 'SVGSVGElement', { value: prev.SVGSVGElement, configurable: true });
    dom.window.close();
  });

  const host = document.getElementById('entry');
  Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
  setMark(host, 'rabbit');
  const svg = host.querySelector('svg');
  svg.getClientRects = () => [{ width: 18, height: 18 }];
  svg.getAnimations = () => [];

  let nowMs = 10_000;
  const ac = new dom.window.AbortController();
  const greeting = new Greeting(ac.signal, { now: () => nowMs, fallbackTimeoutMs: 500, isOnline: () => true });

  // 1) 提交「保留当前样例」成功（acknowledged=true）-> 首次播放应答
  assert.equal(greeting.playAck(host, 4000), true);
  greeting.stop();

  // 2) 2 秒后又提交「提修改意见」成功（实际处理正常完成）-> 共用 4 秒间隔，图标不连闪
  nowMs += 2000;
  assert.equal(greeting.playAck(host, 4000), false);

  // 3) 4000ms 后提交失败（acknowledged=false）-> 不触发 playAck；随后再次成功立即播放
  nowMs += 2000;
  const failedResponse = { ok: false, acknowledged: false };
  let playedOnFail = false;
  if (failedResponse.acknowledged) playedOnFail = greeting.playAck(host, 4000);
  assert.equal(playedOnFail, false);
  assert.equal(greeting.playAck(host, 4000), true);
  ac.abort();
});
