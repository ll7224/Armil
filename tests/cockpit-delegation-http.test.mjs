import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import { codexTurnSettings } from '../src/task-center/codex-live.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  buildOpenApiDocument,
  CockpitSchema,
  ProcessPolicyUpdateResponseSchema,
  SessionCollaborationStateSchema,
} from '../src/task-center/api-contract.ts';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
}

async function until(fn, timeoutMs = 15_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('OpenAPI spec includes Collaboration & Delegation schemas and all 8 endpoints', () => {
  const doc = buildOpenApiDocument('1.0.0');
  assert.ok(doc.components.schemas.CollaborationStrategy);
  assert.ok(doc.components.schemas.CollaborationStrategyScope);
  assert.ok(doc.components.schemas.SafetyRedlineHit);
  assert.ok(doc.components.schemas.CollaborationReviewerSpec);
  assert.ok(doc.components.schemas.SessionCollaborationPolicy);
  assert.ok(doc.components.schemas.DelegationRecord);
  assert.ok(doc.components.schemas.DelegationPendingApproval);
  assert.ok(doc.components.schemas.SessionCollaborationState);
  assert.ok(doc.components.schemas.StageCollaborationPatch);
  assert.ok(doc.components.schemas.StageDelegationDispatch);
  assert.ok(doc.components.schemas.StageCollaborationPause);
  assert.ok(doc.components.schemas.StageCollaborationExtend);
  assert.ok(doc.components.schemas.DelegationCancel);
  assert.ok(doc.components.schemas.DelegationStartApproval);
  assert.ok(doc.components.schemas.DelegationReassign);
  assert.ok(doc.components.schemas.DelegationDetailResponse);
  assert.ok(doc.components.schemas.DelegationActionResponse);
  assert.ok(doc.paths['/api/v1/delegations/{id}/start-approval']?.post);
  assert.ok(doc.components.schemas.Error.properties.code);
  assert.ok(doc.components.schemas.Error.properties.activeDelegations);

  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration']?.patch);
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/pause']?.post.responses[409]);
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/extend-limit']?.post.responses[409]);
  assert.ok(doc.paths['/api/v1/stages/{id}/delegations']?.get.responses[409]);
  assert.ok(doc.paths['/api/v1/stages/{id}/delegations/dispatch']?.post.responses[201]);
  assert.ok(doc.paths['/api/v1/delegations/{id}']?.get.responses[200].content);
  assert.ok(doc.paths['/api/v1/delegations/{id}/cancel']?.post.responses[200].content);
  assert.ok(doc.paths['/api/v1/delegations/{id}/reassign']?.post.responses[200].content);
  assert.ok(doc.paths['/api/v1/delegations/{id}/diff']?.get.responses[409]);
});

test('codexTurnSettings maps readonly and extraWritableRoots cleanly', () => {
  const ro = codexTurnSettings('auto', { readonly: true });
  assert.equal(ro.sandbox, 'read-only');
  assert.deepEqual(ro.sandboxPolicy, { type: 'readOnly' });
  assert.equal(ro.approvalPolicy, 'on-request');

  const rw = codexTurnSettings('auto', { extraWritableRoots: ['/tmp/collab-a', '/tmp/collab-a'] });
  assert.equal(rw.sandbox, 'workspace-write');
  assert.equal(rw.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(rw.sandboxPolicy.writableRoots, ['/tmp/collab-a']);
});

test('LocalSkillCatalog discovers built-in collab-verify and collab-dual-review across all 3 engines without polluting ~/.codex/config.toml', async () => {
  const root = mkdtempSync(join(tmpdir(), 'collab-skills-'));
  try {
    const emptyHome = join(root, 'empty-home');
    const codexHome = join(emptyHome, '.codex');
    mkdirSync(codexHome, { recursive: true });
    let codexCliToggleCalled = false;
    const catalog = new LocalSkillCatalog(root, {
      env: { ...process.env, HOME: emptyHome, CODEX_HOME: codexHome },
      toggleCodex: async () => {
        codexCliToggleCalled = true;
        return { effectiveEnabled: false };
      },
    });
    const snap = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [] });
    for (const engine of ['claude-code', 'codex', 'agy']) {
      const names = snap.skills.filter(s => s.engine === engine).map(s => s.name);
      assert.ok(names.includes('collab-verify'), `${engine} should include collab-verify`);
      assert.ok(names.includes('collab-dual-review'), `${engine} should include collab-dual-review`);
      const verify = snap.skills.find(s => s.engine === engine && s.name === 'collab-verify');
      assert.equal(verify.scope, 'builtin');
      assert.equal(verify.toggleCapability, engine === 'claude-code' ? 'cockpit_session' : 'menu_hide_only');
    }

    // Toggling Codex builtin collab-verify MUST only hide in menu and NEVER call Codex config writer!
    const codexVerify = snap.skills.find(s => s.engine === 'codex' && s.name === 'collab-verify');
    const toggled = await catalog.toggleSkill({
      engine: 'codex',
      skillId: codexVerify.id,
      enabled: false,
      engines: ['claude-code', 'codex', 'agy'],
      projects: [],
    });
    assert.equal(codexCliToggleCalled, false, 'must never invoke writeCodexSkillConfigCli for builtin collab skills');
    assert.equal(existsSync(join(codexHome, 'config.toml')), false, 'must not create or pollute ~/.codex/config.toml');
    assert.equal(toggled.effectScope, 'menu_hide_only');
    assert.equal(toggled.skill.hiddenInMenu, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP E2E: collaboration session, real yanshi-collab File-Box delegation, child auto-run, wakeup, 409 guards, pause/extend/cancel/reassign/diff', async t => {
  const root = mkdtempSync(join(tmpdir(), 'delegation-http-'));
  const repo = join(root, 'repo');
  makeRepo(repo);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const codexHome = join(root, 'codex-home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  // Fake codex CLI that acts as BOTH parent (calls real yanshi-collab via PATH + File-Box)
  // and child (verifies YANSHI_COLLAB_DIR is stripped, responds with conclusion or blocks when requested).
  const fakeCodex = join(root, 'fake-codex-collab.cjs');
  writeFileSync(fakeCodex, `
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const threadId = '019c0000-0000-7000-8000-' + String(process.pid).padStart(12, '0');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '04');
fs.mkdirSync(dir, { recursive: true });
const rollout = path.join(dir, 'rollout-' + threadId + '.jsonl');
fs.writeFileSync(rollout, '');
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let n = 0;
let activeTurnId = null;

function finishTurn(tid, text) {
  emit({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'm-' + tid, type: 'agentMessage', text } } });
  emit({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
  activeTurnId = null;
}

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    emit({ id: msg.id, result: { userAgent: 'codex-cli/0.173.0' } });
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    emit({ id: msg.id, result: { thread: { id: threadId, path: rollout } } });
  } else if (msg.method === 'turn/interrupt') {
    emit({ id: msg.id, result: {} });
    if (activeTurnId) {
      emit({ method: 'turn/completed', params: { threadId, turn: { id: activeTurnId, status: 'interrupted' } } });
      activeTurnId = null;
    }
  } else if (msg.method === 'turn/start') {
    const tid = 't-' + (++n);
    activeTurnId = tid;
    emit({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    emit({ method: 'turn/started', params: { threadId, turn: { id: tid, status: 'inProgress' } } });
    const promptText = (msg.params?.input || []).map(p => p.text || '').join('\\n');

    if (promptText.includes('DELEGATE_NOW')) {
      // Parent calls real yanshi-collab CLI over File-Box IPC!
      const agentsOut = JSON.parse(execFileSync('yanshi-collab', ['agents'], { encoding: 'utf8' }));
      const delOut = JSON.parse(execFileSync('yanshi-collab', [
        'delegate',
        '--to', 'reviewer',
        '--title', '兜底校验',
        '--task', '检查 README 并确认一切正常',
        '--mode', 'readonly',
      ], { encoding: 'utf8' }));
      finishTurn(tid, '已委派 reviewer 校验：' + JSON.stringify({ agentsCount: agentsOut.agents?.length, delegationId: delOut.delegationId }) + '\\n\\n状态：完成');
      return;
    }

    if (promptText.includes('DELEGATE_HOLD')) {
      const delOut = JSON.parse(execFileSync('yanshi-collab', [
        'delegate',
        '--to', 'reviewer',
        '--title', '长耗时任务',
        '--task', 'HOLD_FOREVER 直到取消',
        '--mode', 'readonly',
      ], { encoding: 'utf8' }));
      finishTurn(tid, '已委派长耗时任务：' + delOut.delegationId + '\\n\\n状态：完成');
      return;
    }

    if (promptText.includes('DELEGATE_CRASH')) {
      const delOut = JSON.parse(execFileSync('yanshi-collab', [
        'delegate',
        '--to', 'reviewer',
        '--title', '崩溃子任务',
        '--task', 'CRASH_IMMEDIATELY 模拟启动失败',
        '--mode', 'readonly',
      ], { encoding: 'utf8' }));
      finishTurn(tid, '已委派崩溃子任务：' + delOut.delegationId + '\\n\\n状态：完成');
      return;
    }

    if (promptText.includes('CRASH_IMMEDIATELY')) {
      process.stderr.write('fatal child crash\\n');
      process.exit(2);
    }

    if (promptText.includes('HOLD_FOREVER')) {
      // Child intentionally stays running so 409 guard & cancel/reassign can be tested
      emit({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'cmd-' + tid, type: 'commandExecution', command: 'echo scanning' } } });
      return;
    }

    if (promptText.includes('[协作回传]')) {
      finishTurn(tid, '已收到子任务回传结论并完成最终收尾。\\n\\n状态：完成');
      return;
    }

    // Normal child run: assert mechanical depth=1 (no YANSHI_COLLAB_DIR env and local-bin stripped from PATH)
    const hasCollabEnv = Boolean(process.env.YANSHI_COLLAB_DIR);
    const hasLocalBinInPath = (process.env.PATH || '').includes('local-bin');
    finishTurn(tid, '子任务校验完成（hasCollabEnv=' + hasCollabEnv + ',hasLocalBin=' + hasLocalBinInPath + '）。\\n\\n状态：完成');
  }
});
`);

  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;

  // Tighten concurrency to 1 across global, project, and agents + dynamic agents array populated AFTER server creation
  // to regression-test Review Findings #2a (scheduler deadlock) & #2b (cold-start dynamic agents)!
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: repo, baseRef: 'HEAD', maxConcurrency: 1 }],
    agents: [
      { id: 'main', role: 'Codex Main', engine: 'codex', model: 'default', provider: 'openai', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 1 },
      { id: 'reviewer', role: 'Codex Reviewer', engine: 'codex', model: 'default', provider: 'openai', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 1 },
      { id: 'backup', role: 'Backup Reviewer', engine: 'codex', model: 'default', provider: 'openai', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 1 },
    ],
  }, root);

  const { db } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const attachments = new AttachmentStore(dataDir);
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    codexCommand: [process.execPath, fakeCodex],
    agyCredentialIsolation: false,
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  const registry = new AgentRegistry(config.agents, config.projects, [], { OPENAI_API_KEY: 'fake-key' }, true);
  const scheduler = new TaskScheduler(store, executor, config.projects, {
    owner: 'delegation-http-core',
    agents: registry,
    engineUnavailable: () => undefined,
    leaseMs: 60_000,
    pollIntervalMs: 30,
    globalConcurrency: 1,
  });
  const dynamicCockpitAgents = [];
  const server = createTaskCenterServer({
    store,
    projects: config.projects,
    ledger,
    tokens,
    attachments,
    controls: scheduler,
    liveInput: executor,
    sessionStreamThrottleMs: 15,
    cockpit: {
      dataDir,
      projectId: 'p1',
      projectIds: ['p1'],
      agents: dynamicCockpitAgents,
      executor,
    },
  });
  // Simulate async CLI discovery populating cockpit.agents AFTER server & coordinator creation!
  dynamicCockpitAgents.push(...config.agents);

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: `Bearer ${adminToken}`,
    'content-type': 'application/json',
  };

  t.after(async () => {
    await scheduler.stop();
    await new Promise(resolve => server.close(resolve));
    executor.stopProcessGovernance?.();
    db.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(root, { recursive: true, force: true });
  });

  scheduler.start();

  const api = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  // 1. Non-session work item must reject collaboration field
  const badNonSession = await api('POST', '/api/v1/work-items', {
    projectId: 'p1',
    template: 'quick',
    title: '非会话协作拒绝',
    goal: 'test',
    collaboration: { enabled: true },
  });
  assert.equal(badNonSession.status, 400);

  // 2. Process settings persist delegationLongRunRemindMinutes
  const settingsRes = await api('PATCH', '/api/v1/cockpit/processes/settings', {
    delegationLongRunRemindMinutes: 45,
  });
  assert.equal(settingsRes.status, 200);
  const parsedSettings = ProcessPolicyUpdateResponseSchema.parse(settingsRes.json);
  assert.equal(parsedSettings.delegationLongRunRemindMinutes, 45);

  // 3. Create cockpit session with collaboration enabled and trigger real File-Box delegation
  const created = await api('POST', '/api/v1/work-items', {
    projectId: 'p1',
    template: 'session',
    title: '协作端到端验证',
    goal: '请先执行 DELEGATE_NOW 发起校验',
    agents: { develop: 'main' },
    workspaceMode: 'worktree',
    collaboration: { enabled: true, maxDelegationsPerChain: 4 },
  });
  assert.equal(created.status, 201);
  const parentWorkItemId = created.json.id ?? created.json.workItem?.id;
  const parentStageId = (created.json.stageTasks ?? created.json.stages)[0].id;

  // Wait until parent ran round 1 (delegated), child ran and completed, and parent automatically woke up for round 2!
  const finalState = await until(async () => {
    const res = await api('GET', `/api/v1/stages/${parentStageId}/delegations`);
    if (res.status !== 200) return null;
    const collab = res.json.collaboration;
    if (!collab.delegations.length) return null;
    const d = collab.delegations[0];
    if (d.status !== 'completed' || !d.deliveredToParent) return null;
    const cockpit = await api('GET', '/api/v1/cockpit');
    const parentItem = cockpit.json.items.find(i => i.workItem.id === parentWorkItemId);
    if (!parentItem || parentItem.session.rounds.length < 2) return null;
    if (parentItem.session.rounds[1].state !== 'review') return null;
    return { collab, cockpit: cockpit.json, parentItem };
  }, 15_000, 'parent delegation + child completion + automatic parent wakeup round 2');

  // Validate CockpitSchema & SessionCollaborationStateSchema against real HTTP payloads
  CockpitSchema.parse(finalState.cockpit);
  SessionCollaborationStateSchema.parse(finalState.collab);

  // Child session must NOT appear in top-level cockpit items!
  assert.equal(finalState.cockpit.items.length, 1);
  assert.equal(finalState.cockpit.items[0].workItem.id, parentWorkItemId);
  assert.equal(finalState.collab.activeChainUsed, 1);
  assert.equal(finalState.collab.activeChainLimit, 4);
  assert.equal(finalState.parentItem.session.rounds[1].conclusion.includes('已收到子任务回传结论'), true);

  const firstDelegation = finalState.collab.delegations[0];
  assert.equal(firstDelegation.targetAgentId, 'reviewer');
  assert.equal(firstDelegation.mode, 'readonly');
  assert.match(firstDelegation.conclusion ?? '', /hasCollabEnv=false,hasLocalBin=false/);

  // 3b. Verify child sessions do NOT leak into /work-items, /snapshot, or /cockpit/processes (#14)
  const workItemsRes = await api('GET', '/api/v1/work-items?projectId=p1');
  assert.deepEqual(workItemsRes.json.workItems.map(w => w.id), [parentWorkItemId]);
  const snapshotRes = await api('GET', '/api/v1/snapshot');
  assert.deepEqual(snapshotRes.json.workItems.map(w => w.id), [parentWorkItemId]);
  const procRes = await api('GET', '/api/v1/cockpit/processes');
  assert.equal(procRes.json.items.some(p => p.workItemId === firstDelegation.childWorkItemId), false);

  // 3c. Verify SSE /cockpit/sessions/:stageId/stream emits session.collaboration on snapshot (#4)
  {
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${parentStageId}/stream`, {
      headers: { authorization: `Bearer ${adminToken}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!buf.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    const dataLine = buf.split('\n').find(l => l.startsWith('data: '));
    assert.ok(dataLine, 'SSE stream should emit initial session.snapshot frame');
    const frame = JSON.parse(dataLine.slice(6));
    assert.ok(frame.item?.session?.collaboration, 'SSE session.snapshot MUST include session.collaboration');
    assert.equal(frame.item.session.collaboration.delegations.length, 1);
  }

  // 3d. Verify Worktree LRU & Inventory safety + Child Stage route escape blocks (#1 & #8)
  await api('POST', `/api/v1/cockpit/sessions/${parentWorkItemId}/worktree/pin`, { pinned: true });
  const lruRes = await executor.enforceWorktreeLru({
    store,
    projects: config.projects,
    autoCleanup: true,
    maxRetained: 1,
  });
  assert.equal(lruRes.evicted.length, 0, 'settled child must NEVER cause parent worktree to be evicted');
  assert.equal(existsSync(finalState.parentItem.session.worktree), true, 'parent worktree directory must remain intact');
  const wtInv = await api('GET', '/api/v1/cockpit/worktrees?projectId=p1');
  assert.equal(wtInv.json.items.length, 1);
  assert.equal(wtInv.json.items[0].workItemId, parentWorkItemId);
  assert.equal(wtInv.json.items[0].pinned, true);
  assert.equal(wtInv.json.items[0].safeDefault, false);

  // Direct child stage lifecycle / privilege-escalation routes must all return 409
  assert.equal((await api('POST', `/api/v1/cockpit/sessions/${firstDelegation.childWorkItemId}/archive`, { archived: true })).status, 409);
  assert.equal((await api('POST', `/api/v1/cockpit/sessions/${firstDelegation.childWorkItemId}/delete`, {})).status, 409);
  assert.equal((await api('POST', `/api/v1/stages/${firstDelegation.childStageId}/accept?attempt=1`, {})).status, 409);
  assert.equal((await api('POST', `/api/v1/stages/${firstDelegation.childStageId}/goal?attempt=1`, { objective: 'escape' })).status, 409);
  assert.equal((await api('PUT', `/api/v1/stages/${firstDelegation.childStageId}/files?attempt=1`, { path: 'README.md', content: 'hack', expectedEtag: 'x' })).status, 409);
  assert.equal((await api('POST', `/api/v1/stages/${firstDelegation.childStageId}/permission-mode?attempt=1`, { mode: 'bypassPermissions' })).status, 409);

  // 3e. Child process crash settles delegation as 'failed' (#5)
  await api('POST', `/api/v1/stages/${parentStageId}/input`, { body: '请执行 DELEGATE_CRASH 测试子进程异常退出' });
  const crashedDel = await until(async () => {
    const res = await api('GET', `/api/v1/stages/${parentStageId}/delegations`);
    return res.json.collaboration.delegations.find(d => d.title === '崩溃子任务' && d.status === 'failed') ?? null;
  }, 15_000, 'crashed child delegation settles as failed');
  assert.equal(crashedDel.status, 'failed');

  // 4. Inspect child session detail & diff via /api/v1/delegations/:id and /diff
  const delDetail = await api('GET', `/api/v1/delegations/${firstDelegation.id}`);
  assert.equal(delDetail.status, 200);
  assert.equal(delDetail.json.delegation.id, firstDelegation.id);
  assert.equal(delDetail.json.workItem.parentWorkItemId, parentWorkItemId);
  assert.ok(delDetail.json.session.rounds.length >= 1);

  const delDiff = await api('GET', `/api/v1/delegations/${firstDelegation.id}/diff`);
  assert.equal(delDiff.status, 200);
  assert.equal(delDiff.json.current.files.length, 0);

  // 5. PATCH /stages/:id/collaboration (including B+C strategy & SOTA reviewer model/effort) + pause + extend-limit
  const patchRes = await api('PATCH', `/api/v1/stages/${parentStageId}/collaboration`, {
    strategy: 'verify',
    reviewers: [{ agentId: 'reviewer', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '兜底校验' }],
    allowedAgentIds: ['reviewer', 'backup'],
    maxDelegationsPerChain: 6,
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.collaboration.policy.strategy, 'verify');
  assert.equal(patchRes.json.collaboration.policy.strategyScope, 'turn');
  assert.deepEqual(patchRes.json.collaboration.policy.returnAfterTurn, { enabled: true, strategy: 'auto' });
  assert.deepEqual(patchRes.json.collaboration.policy.reviewers, [{ agentId: 'reviewer', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '兜底校验' }]);
  assert.deepEqual(patchRes.json.collaboration.policy.allowedAgentIds, ['reviewer', 'backup']);
  assert.equal(patchRes.json.collaboration.policy.maxDelegationsPerChain, 6);
  assert.equal(patchRes.json.collaboration.envReady, true);

  const pauseRes = await api('POST', `/api/v1/stages/${parentStageId}/collaboration/pause`, { paused: true });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.json.collaboration.autoResumePaused, true);

  const resumePauseRes = await api('POST', `/api/v1/stages/${parentStageId}/collaboration/pause`, { paused: false });
  assert.equal(resumePauseRes.status, 200);
  assert.equal(resumePauseRes.json.collaboration.autoResumePaused, false);

  const extendRes = await api('POST', `/api/v1/stages/${parentStageId}/collaboration/extend-limit`, { delta: 4, resumeNow: false });
  assert.equal(extendRes.status, 200);
  assert.equal(extendRes.json.collaboration.activeChainLimit, 10);

  // 6. Launch a long-running child (DELEGATE_HOLD) to test 409 ACTIVE_DELEGATIONS guards, reassign, and cancel
  const sendHold = await api('POST', `/api/v1/stages/${parentStageId}/input`, {
    body: '请执行 DELEGATE_HOLD 启动一个持续运行的子任务',
  });
  assert.equal(sendHold.status, 202);

  const activeHold = await until(async () => {
    const res = await api('GET', `/api/v1/stages/${parentStageId}/delegations`);
    const running = res.json.collaboration.delegations.find(d => d.title === '长耗时任务' && d.status === 'running');
    return running ?? null;
  }, 15_000, 'holding child delegation running');

  // Verify 409 ACTIVE_DELEGATIONS across accept, archive, switch, escape, unload
  const guardAccept = await api('POST', `/api/v1/stages/${parentStageId}/accept?attempt=1`, {});
  assert.equal(guardAccept.status, 409);
  assert.equal(guardAccept.json.code, 'ACTIVE_DELEGATIONS');
  assert.equal(guardAccept.json.activeDelegations.length, 1);

  const guardArchive = await api('POST', `/api/v1/cockpit/sessions/${parentWorkItemId}/archive`, { archived: true });
  assert.equal(guardArchive.status, 409);
  assert.equal(guardArchive.json.code, 'ACTIVE_DELEGATIONS');

  const guardSwitch = await api('POST', `/api/v1/stages/${parentStageId}/switch?attempt=1`, {
    requestId: '11111111-1111-4111-8111-111111111111',
    agentId: 'reviewer',
  });
  assert.equal(guardSwitch.status, 409);
  assert.equal(guardSwitch.json.code, 'ACTIVE_DELEGATIONS');

  const guardUnload = await api('POST', `/api/v1/cockpit/sessions/${parentWorkItemId}/worktree/unload`, {});
  assert.equal(guardUnload.status, 409);
  assert.equal(guardUnload.json.code, 'ACTIVE_DELEGATIONS');

  // Cancel active delegation via POST /api/v1/delegations/:id/cancel
  const cancelRes = await api('POST', `/api/v1/delegations/${activeHold.id}/cancel`, { reason: '测试手动取消' });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.delegation.status, 'cancelled');

  // B+C: Manual one-click dispatch via POST /api/v1/stages/:id/delegations/dispatch uses configured SOTA reviewer model & effort
  const manualDispatchRes = await api('POST', `/api/v1/stages/${parentStageId}/delegations/dispatch`, { preset: 'verify', roundNumber: 2, includeContext: false });
  assert.equal(manualDispatchRes.status, 201);
  assert.equal(manualDispatchRes.json.delegations.length, 1);
  assert.equal(manualDispatchRes.json.delegations[0].targetAgentId, 'reviewer');
  assert.equal(manualDispatchRes.json.delegations[0].targetModel, 'gpt-5.3-codex');
  assert.equal(manualDispatchRes.json.delegations[0].targetEffort, 'xhigh');
  const manualDelId = manualDispatchRes.json.delegations[0].id;
  await until(async () => {
    const res = await api('GET', `/api/v1/delegations/${manualDelId}`);
    return res.json.delegation.status === 'completed' ? res.json : null;
  }, 15_000, 'manual dispatched SOTA review completes');

  // Reassign the cancelled delegation to backup agent
  const reassignRes = await api('POST', `/api/v1/delegations/${activeHold.id}/reassign`, { targetAgentId: 'backup' });
  assert.equal(reassignRes.status, 200);
  assert.equal(reassignRes.json.delegation.targetAgentId, 'backup');
  const reassignedId = reassignRes.json.delegation.id;

  // Now test archive with ?stopActiveDelegations=1 cascade stop
  const cascadeArchive = await api('POST', `/api/v1/cockpit/sessions/${parentWorkItemId}/archive?stopActiveDelegations=1`, { archived: true });
  assert.equal(cascadeArchive.status, 200);
  assert.equal(cascadeArchive.json.workItem.archivedAt !== undefined, true);
  const afterArchiveDel = await api('GET', `/api/v1/delegations/${reassignedId}`);
  assert.equal(afterArchiveDel.json.delegation.status, 'cancelled');
  // Cancelled child stage MUST be stopped in SQLite so TaskScheduler never claims it later (#3)
  const cancelledChildStage = store.getStageTask(afterArchiveDel.json.delegation.childStageId);
  assert.equal(cancelledChildStage.status, 'failed');
  assert.ok(store.getWorkItem(afterArchiveDel.json.delegation.childWorkItemId)?.stoppedAt);
});
