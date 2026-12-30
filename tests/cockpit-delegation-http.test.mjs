import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import { codexTurnSettings } from '../src/task-center/codex-live.ts';
import { extractCockpitPushCandidate } from '../src/task-center/push-relay.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  buildOpenApiDocument,
  CockpitSchema,
  DelegationDetailResponseSchema,
  ProcessPolicyUpdateResponseSchema,
  SessionCollaborationStateSchema,
} from '../src/task-center/api-contract.ts';
import { stopLocalSessions } from './helpers/session-processes.mjs';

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
  assert.ok(doc.components.schemas.StageCollaborationDismiss);
  assert.ok(doc.components.schemas.DelegationCancel);
  assert.ok(doc.components.schemas.DelegationStartApproval);
  assert.ok(doc.components.schemas.DelegationReassign);
  assert.ok(doc.components.schemas.CollaborationRoute);
  assert.ok(doc.components.schemas.CollaborationRoutesResponse);
  assert.ok(doc.components.schemas.TaskCommand);
  assert.ok(doc.components.schemas.DelegationDetailResponse);
  assert.ok(doc.components.schemas.DelegationActionResponse);
  assert.ok(doc.paths['/api/v1/collaboration/routes']?.get.responses[200].content);
  assert.ok(doc.paths['/api/v1/delegations/{id}/control']?.post.responses[200].content);
  assert.ok(doc.paths['/api/v1/delegations/{id}/start-approval']?.post);
  assert.ok(doc.components.schemas.Error.properties.code);
  assert.ok(doc.components.schemas.Error.properties.activeDelegations);

  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration']?.patch);
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/pause']?.post.responses[409]);
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/extend-limit']?.post.responses[409]);
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/dismiss']?.post.responses[409]);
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
    // 管理视图（默认）排除 Armil 内置协作技能，底层完整目录（includeBuiltin: true）与 / 菜单完整保留
    const managedSnap = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [] });
    assert.equal(managedSnap.skills.some(s => s.name === 'collab-verify' || s.name === 'collab-dual-review'), false);
    const snap = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [], includeBuiltin: true });
    for (const engine of ['claude-code', 'codex', 'agy']) {
      const names = snap.skills.filter(s => s.engine === engine).map(s => s.name);
      assert.ok(names.includes('collab-verify'), `${engine} should include collab-verify`);
      assert.ok(names.includes('collab-dual-review'), `${engine} should include collab-dual-review`);
      const verify = snap.skills.find(s => s.engine === engine && s.name === 'collab-verify');
      assert.equal(verify.scope, 'builtin');
      assert.equal(verify.origin, 'armil_bundled');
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

async function createDelegationServer(t) {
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
let verificationDir;

function finishTurn(tid, text) {
  emit({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'm-' + tid, type: 'agentMessage', text } } });
  emit({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed', model: 'reported-test-model', reasoningEffort: 'medium' } } });
  activeTurnId = null;
}

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 901 && msg.result?.decision === 'accept') {
    emit({ method: 'item/commandExecution/requestApproval', id: 903, params: { turnId: activeTurnId,
      command: 'rm -rf "' + verificationDir + '/baseline"' } });
    return;
  }
  if (msg.id === 903 && msg.result?.decision === 'accept') {
    emit({ method: 'item/tool/requestUserInput', id: 902, params: { turnId: activeTurnId,
      questions: [{ id: 'choice', question: '怎么实现？', options: [{ label: '默认项' }] }] } });
    return;
  }
  if (msg.id === 902 && JSON.stringify(msg.result) === '{"answers":{}}') {
    finishTurn(activeTurnId, '已跳过选择，交回主控决定。\\n\\n状态：等你回答');
    return;
  }
  if (msg.method === 'initialize') {
    emit({ id: msg.id, result: { userAgent: 'codex-cli/0.173.0' } });
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    emit({ id: msg.id, result: { thread: { id: threadId, path: rollout } } });
  } else if (msg.method === 'turn/steer') {
    // UI 可能先看到 turn/completed，驱动稍后才清除 turnId。模拟真实拒绝，让驱动只补发一次 turn/start。
    emit(activeTurnId && activeTurnId === msg.params.expectedTurnId
      ? { id: msg.id, result: { turnId: activeTurnId } }
      : { id: msg.id, error: { code: -32600, message: 'no active turn to steer' } });
  } else if (msg.method === 'turn/interrupt') {
    emit({ id: msg.id, result: {} });
    if (activeTurnId) {
      emit({ method: 'turn/completed', params: { threadId, turn: { id: activeTurnId, status: 'interrupted' } } });
      activeTurnId = null;
    }
  } else if (msg.method === 'turn/start') {
    const tid = 't-' + (++n);
    const input = (msg.params?.input || []).map(p => p.text || '').join(' ');
    const rejection = { message: 'unexpected status 403 Forbidden: xingchi: 本站仅支持编程客户端使用 (HTTP 403, client_not_allowed), url: http://127.0.0.1:3425/v1/responses' };
    if (input.includes('V3_VERIFY') && process.env.YANSHI_COLLAB_DIR && !input.includes('[协作回传]')) {
      const output = JSON.parse(execFileSync('yanshi-collab', ['delegate', '--to', 'reviewer', '--task', 'V3_RELAY 复核 README', '--reason', '需要独立核验'], { encoding: 'utf8' }));
      emit({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      finishTurn(tid, '已发起 ' + output.data.delegationId + '\\n\\n状态：完成');
      return;
    }
    if (input.includes('V3_RELAY') && !process.env.YANSHI_COLLAB_DIR && process.env.CODEX_HOME.endsWith('/codex-home')) {
      emit({ id: msg.id, error: rejection });
      return;
    }
    if (input.includes('FAIL_BEFORE_TURN')) {
      emit({ id: msg.id, error: rejection });
      return;
    }
    activeTurnId = tid;
    emit({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    emit({ method: 'turn/started', params: { threadId, turn: { id: tid, status: 'inProgress' } } });
    const promptText = (msg.params?.input || []).map(p => p.text || '').join('\\n');
    if (input.includes('FAIL_DURING_TURN')) {
      emit({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'failed', error: rejection } } });
      return;
    }

    if (promptText.includes('FULL_AGENT') && process.env.YANSHI_COLLAB_DIR && !promptText.includes('[协作回传]')) {
      const out = JSON.parse(execFileSync('yanshi-collab', ['delegate', '--to', 'reviewer',
        '--mode', 'write', '--task', 'CHILD_DECIDE 自动核对'], { encoding: 'utf8' }));
      finishTurn(tid, '已派发：' + out.data.delegationId + '\\n\\n状态：完成');
      return;
    }
    if (promptText.includes('CHILD_DECIDE') && !process.env.YANSHI_COLLAB_DIR) {
      verificationDir = promptText.split('本任务专用目录 ')[1]?.split(String.fromCharCode(96))[1];
      if (!verificationDir) throw Error('missing verification dir in child prompt');
      const expected = msg.params.sandboxPolicy?.type === 'readOnly' ? 'untrusted' : 'on-request';
      if (msg.params.approvalPolicy !== expected) throw Error('missing host proxy: ' + msg.params.approvalPolicy);
      emit({ method: 'item/commandExecution/requestApproval', id: 901, params: { turnId: tid, command: 'git status' } });
      return;
    }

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
      emit({ method: 'model/rerouted', params: { threadId, turnId: tid, toModel: 'live-reported-model' } });
      emit({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'cmd-' + tid, type: 'commandExecution', command: 'echo scanning' } } });
      return;
    }

    if (promptText.includes('[协作回传]')) {
      const receipt = promptText.match(/receipt --id (\\S+) --revision (\\d+) --run (\\d+) --attempt (\\d+)/);
      if (receipt) {
        const poll = setInterval(() => {
          if (!fs.existsSync(path.join(__dirname, 'allow-receipt'))) return;
          clearInterval(poll);
          const [, id, revision, run, attempt] = receipt;
          const out = JSON.parse(execFileSync('yanshi-collab', [
            'receipt', '--id', id, '--revision', revision, '--run', run, '--attempt', attempt,
            '--decision', 'adopted', '--evidence', 'README.md:1', '--reason', '依据复核保留开头', '--verification', '已核对首行',
          ], { encoding: 'utf8' }));
          fs.writeFileSync(path.join(__dirname, 'receipt-result'), JSON.stringify(out));
        }, 50);
      }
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
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const attachments = new AttachmentStore(dataDir);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir });
  const host = engineAccounts.ensureHostDefaultAccount('codex', { routeKind: 'relay', routeLabel: '中转 · 测试', status: 'ready' });
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    engineAccounts,
    accountPool: new AccountPoolSelector({ registry: engineAccounts }),
    codexCommand: [process.execPath, fakeCodex],
    agyCredentialIsolation: false,
    env: { ...process.env, CODEX_HOME: codexHome, PATH: process.env.PATH.split(':').filter(p => !p.endsWith('/local-bin')).join(':') },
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
    // relay 会在核心停止后继续存活，删目录前必须先结束主会话与委派子会话
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor });
    db.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(leftovers, [], `测试结束后不应残留本机会话进程${stopErrors.length ? `（停止失败：${stopErrors.join('；')}）` : ''}`);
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

  return { api, baseUrl, adminToken, store, executor, config, engineAccounts, host, root };
}

test('主会话全量：真实 CLI 派写、普通工具、方向题和主控回传无需用户操作；切档后处理存量卡片', async t => {
  const { api, store, executor } = await createDelegationServer(t);
  const created = await api('POST', '/api/v1/work-items', {
    projectId: 'p1', template: 'session', title: '权限跟随', goal: 'FULL_AGENT 修改校验器',
    permissionMode: 'bypassPermissions', agents: { develop: 'main' }, workspaceMode: 'worktree',
    collaboration: { version: 3, enabled: true, processEnabled: true },
  });
  assert.equal(created.status, 201, created.json.error);
  const stageId = (created.json.stageTasks ?? created.json.stages)[0].id;
  const base = '/api/v1/stages/' + stageId;
  const get = async () => (await api('GET', base + '/delegations')).json.collaboration;
  const first = await until(async () => {
    const c = await get();
    const d = c.delegations[0];
    assert.equal(c.pendingApprovals?.length ?? 0, 0);
    if (d?.status === 'failed') assert.fail(d.error);
    return d?.deliveredToParent && d;
  }, 15000, '首派直接启动并回传');
  assert.equal(first.status, 'needs_clarification');
  assert.equal(first.startApprovalStatus, undefined);
  assert.equal(first.effectivePermissionMode, 'bypassPermissions');
  assert.match(first.conclusion, /已跳过选择/);
  const child = store.getStageTask(first.childStageId);
  const push = { workItemId: store.getWorkItem(child.workItemId).parentWorkItemId, stageId: child.id, attempt: child.attempts,
    sessionState: executor.sessionSnapshotForRuntime(child).state, childDelegation: store.getDelegationByChildStage(child.id) };
  assert.equal(push.sessionState, 'question');
  assert.equal(extractCockpitPushCandidate(push), undefined, '文本澄清不应推给用户');
  for (const change of [
    { childDelegation: undefined }, { childDelegation: { ...first, effectivePermissionMode: 'default' } },
    { childDelegation: { ...first, task: { ...first.task, owner: 'user' } } }, { pendingQuestion: { id: 'secret' } },
  ]) assert.equal(extractCockpitPushCandidate({ ...push, ...change }).kind, 'question');
  assert.equal(extractCockpitPushCandidate({ ...push, pendingDelegationApproval: {
    delegationId: first.id, approvalId: 'safety', title: '越界写入',
  } }).kind, 'delegation_approval');
  const parent = () => executor.session(store.getStageTask(stageId));
  await until(() => parent().rounds.length === 2 && parent().rounds.at(-1).state === 'review', 15000, '主控续跑');
  const setMode = async mode => {
    const result = await api('POST', base + '/permission-mode?attempt=1', { mode });
    assert.equal(result.status, 202, result.json.error);
  };
  await setMode('default');
  const manual = await api('POST', base + '/delegations/dispatch', {
    mode: 'readonly', targetAgentId: 'reviewer', task: 'CHILD_DECIDE 检查并补充证据', includeContext: false,
  });
  assert.equal(manual.status, 201, manual.json.error);
  await until(async () => {
    const c = await get();
    const child = c.delegations.find(d => d.id !== first.id);
    if (child?.status === 'failed') assert.fail(child.error);
    return c.pendingApprovals?.some(a => a.approvalId === '901');
  }, 15000, '降档恢复审批');
  await setMode('bypassPermissions');
  const state = await until(async () => {
    const c = await get();
    return c.delegations.length === 2 && c.delegations.every(d => d.deliveredToParent) && c;
  }, 15000, '切回全量后存量工具和新提问都不悬挂');
  assert.equal(state.pendingApprovals?.length ?? 0, 0);
  assert.ok(state.delegations.every(d => d.status === 'needs_clarification'));
});

test('AC-04 / AC-05: 403 replaces the channel once and the final review needs an evidence receipt', async t => {
  const { api, store, executor, engineAccounts, host, root } = await createDelegationServer(t);
  const backup = engineAccounts.createAccount({ engine: 'codex', kind: 'oauth', label: '测试官方', routeLabel: '官方', accountKey: 'test-only', status: 'ready' });
  engineAccounts.updateEngine('codex', { rotationEnabled: true, acknowledgeTos: true });
  const health = await api('GET', '/api/v1/health');
  assert.equal(health.json.capabilities?.collaborationV3, true);
  const routes = (await api('GET', '/api/v1/collaboration/routes?projectId=p1')).json.routes;
  const relay = routes.find(r => r.agentId === 'reviewer' && r.accountId === host.id);
  assert.ok(relay);
  const created = await api('POST', '/api/v1/work-items', {
    projectId: 'p1', template: 'session', title: '接力验收', goal: 'V3_VERIFY 更新 README 后复核',
    agents: { develop: 'main' }, workspaceMode: 'worktree',
    collaboration: { version: 3, enabled: true, processEnabled: false, strategy: 'verify', strategyScope: 'turn',
      allowedAgentIds: ['reviewer'], reviewers: [{ agentId: 'reviewer' }], preferredRoutes: { reviewer: relay.id } },
  });
  assert.equal(created.status, 201, created.json.error);
  const parentId = created.json.id ?? created.json.workItem?.id;
  const stageId = (created.json.stageTasks ?? created.json.stages)[0].id;
  const get = async () => (await api('GET', `/api/v1/stages/${stageId}/delegations`)).json.collaboration;
  const state = await until(async () => {
    const c = await get();
    const d = c.delegations[0];
    if (d && ['failed', 'stop_unconfirmed', 'cancelled'].includes(d.status)) assert.fail(JSON.stringify([d.status, d.error, d.task]));
    const rounds = executor.session(store.getStageTask(stageId)).rounds;
    return d?.deliveredToParent && rounds.length >= 2 && rounds.at(-1)?.state === 'review' ? c : undefined;
  }, 15000, 'V3 channel relay and callback');
  assert.equal(state.activeChainUsed, 1);
  assert.equal(state.delegations.length, 1);
  const [d] = state.delegations;
  const detail = (await api('GET', `/api/v1/delegations/${d.id}`)).json;
  DelegationDetailResponseSchema.parse(detail);
  assert.deepEqual(detail.chainSummary, {
    chainId: d.chainId,
    used: 1,
    limit: 6,
    startedCount: 2,
    usage: { measuredAttempts: 0, unknownAttempts: 2 },
  });
  assert.deepEqual(state.activeChainSummary, detail.chainSummary);
  assert.deepEqual(detail.attempts.map(a => a.id), [d.id, d.id]);
  assert.deepEqual(detail.attempts.map(a => a.status), ['failed', 'completed']);
  assert.deepEqual(detail.attempts.map(a => a.task.route.accountId), [host.id, backup.id]);
  assert.deepEqual(detail.attempts.map(a => a.execution.accountLabel), [host.label, '测试官方']);
  assert.equal(detail.attempts[0].faultKind, 'client_not_allowed');
  assert.equal(detail.attempts[0].execution.reportedModel, undefined);
  assert.equal(detail.attempts[0].task.stopped, true);
  assert.equal(detail.attempts[1].execution.reportedModel, 'reported-test-model');
  assert.equal(engineAccounts.getAccount(host.id).status, 'ready');
  assert.equal(d.task.recoveries, 1);
  assert.equal(d.task.startedCount, 2);
  const session = executor.session(store.getStageTask(stageId));
  const callbacks = session.rounds.flatMap(r => r.inputs).filter(i => i.text.includes('[协作回传]') && i.text.includes(d.id));
  assert.equal(callbacks.length, 1);
  assert.match(callbacks[0].text, /第 2 次尝试/);
  assert.match(state.deliveryGap, /缺少当前版本/);
  const blocked = await api('POST', `/api/v1/stages/${stageId}/accept?attempt=1`, {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /缺少当前版本/);
  assert.equal(store.getWorkItem(parentId).collaboration.strategy, 'verify');
  writeFileSync(join(root, 'allow-receipt'), 'ok');
  await until(() => existsSync(join(root, 'receipt-result')), 5000, 'parent CLI receipt');
  const processed = await get();
  assert.equal(processed.deliveryGap, undefined);
  assert.equal(processed.policy.strategy, 'auto');
  assert.equal(processed.policy.processEnabled, false);
  assert.deepEqual(processed.delegations[0].task.findings, [{ decision: 'adopted', evidence: 'README.md:1', reason: '依据复核保留开头', verification: '已核对首行' }]);
  writeFileSync(join(session.worktree, 'README.md'), 'changed after approval\n');
  const stale = await api('POST', `/api/v1/stages/${stageId}/accept?attempt=1`, {});
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /缺少当前版本/);
  writeFileSync(join(session.worktree, 'README.md'), 'hello\n');
  const accepted = await api('POST', `/api/v1/stages/${stageId}/accept?attempt=1`, {});
  assert.equal(accepted.status, 202, accepted.json.error);
  assert.equal(accepted.json.accepted, true);
});

test('HTTP E2E: collaboration session, real yanshi-collab File-Box delegation, child auto-run, wakeup, 409 guards, pause/extend/cancel/reassign/diff', async t => {
  const { api, baseUrl, adminToken, store, executor, config, engineAccounts, host } = await createDelegationServer(t);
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
  assert.equal(firstDelegation.execution.reportedModel, 'reported-test-model');
  assert.equal(firstDelegation.execution.reportedEffort, 'medium');
  assert.match(finalState.parentItem.session.rounds[1].inputs[0].text, /引擎报告 reported-test-model · medium/);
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
  await until(() => {
    const rounds = executor.session(store.getStageTask(parentStageId)).rounds;
    return rounds.length >= 4 && rounds.at(-1).state === 'review';
  }, 10_000, 'crash callback is processed before sending the next prompt');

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

  const dismissRes = await api('POST', `/api/v1/stages/${parentStageId}/collaboration/dismiss`, { kind: 'limit_reached' });
  assert.equal(dismissRes.status, 200);
  assert.equal(dismissRes.json.collaboration.blockedReason, undefined);

  // 6. Launch a long-running child (DELEGATE_HOLD) to test 409 ACTIVE_DELEGATIONS guards, reassign, and cancel
  const sendHold = await api('POST', `/api/v1/stages/${parentStageId}/input`, {
    body: '请执行 DELEGATE_HOLD 启动一个持续运行的子任务',
  });
  assert.equal(sendHold.status, 202);

  const activeHold = await until(async () => {
    const res = await api('GET', `/api/v1/stages/${parentStageId}/delegations`);
    const running = res.json.collaboration.delegations.find(d => d.title === '长耗时任务' && d.status === 'running');
    return running?.execution?.reportedModel ? running : null;
  }, 15_000, 'holding child delegation running');
  assert.equal(activeHold.execution.accountLabel, host.label);
  assert.equal(activeHold.execution.reportedModel, 'live-reported-model');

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

  // A client rejected before or during a turn must not silently become a cancelled delegation.
  for (const task of ['FAIL_DURING_TURN', 'FAIL_BEFORE_TURN']) {
    const dispatched = await api('POST', `/api/v1/stages/${parentStageId}/delegations/dispatch`, {
      targetAgentId: task === 'FAIL_DURING_TURN' ? 'reviewer' : 'backup', targetModel: 'gpt-5.3-codex', targetEffort: 'high', task,
    });
    assert.equal(dispatched.status, 201);
    const id = dispatched.json.delegations[0].id;
    const result = await until(async () => {
      const res = await api('GET', `/api/v1/delegations/${id}`);
      return ['failed', 'cancelled', 'needs_clarification'].includes(res.json.delegation?.status) ? res.json : null;
    }, 15_000, task);
    const d = result.delegation;
    assert.equal(d.status, 'failed');
    assert.equal(d.faultKind, 'client_not_allowed');
    assert.match(d.error, /渠道.*客户端.*403.*client_not_allowed/);
    assert.equal(d.conclusion, undefined, 'a failed request is not a review result');
    assert.equal(result.session.rounds.at(-1).error.kind, d.faultKind);
    assert.equal(result.session.fault?.kind, d.faultKind);
    assert.equal(engineAccounts.getAccount(host.id).status, 'ready');
    assert.equal(d.execution.requestedModel, 'gpt-5.3-codex');
    assert.equal(d.execution.requestedEffort, 'high');
    assert.equal(d.execution.accountLabel, host.label);
    assert.equal(d.execution.routeLabel, '中转 · 测试');
    assert.equal(d.execution.reportedModel, undefined, 'a turn/start ACK is not a model report');
    assert.doesNotMatch(JSON.stringify(d), /127\.0\.0\.1|认证失败|已取消/);
    const parent = await api('GET', `/api/v1/stages/${parentStageId}/delegations`);
    const card = SessionCollaborationStateSchema.parse(parent.json.collaboration).delegations.find(d => d.id === id);
    assert.deepEqual(card.execution, d.execution);
    assert.equal(card.faultKind, d.faultKind);
    const results = await until(() => {
      const rounds = executor.session(store.getStageTask(parentStageId)).rounds;
      const matches = rounds.flatMap(r => r.inputs).filter(i => i.text.includes('[协作回传]') && i.text.includes(id));
      return matches.length && rounds.at(-1).state === 'review' ? matches : null;
    }, 10_000, `parent receives ${task}`);
    assert.equal(results.length, 1);
    assert.match(results[0].text, /请求 gpt-5.3-codex · high · 实际未确认/);
    assert.match(results[0].text, /执行失败.*client_not_allowed/);
    assert.doesNotMatch(results[0].text, /127\.0\.0\.1|凭据已失效|已取消/);
  }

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

test('AC-02/03/06/07: first and live prompts persist their constraints before delegation, and controls validate the current attempt', async t => {
  const { api, store, executor } = await createDelegationServer(t);
  const create = await api('POST', '/api/v1/work-items', {
    projectId: 'p1', template: 'session', title: '点名和人工接管', goal: '请让 reviewer 复核文档',
    agents: { develop: 'main' }, workspaceMode: 'worktree',
    collaboration: { version: 3, enabled: true, processEnabled: true, confirmation: 'next' },
  });
  assert.equal(create.status, 201, create.json.error);
  const parentId = create.json.id ?? create.json.workItem.id;
  const stage = (create.json.stageTasks ?? create.json.stages)[0].id;
  const get = async () => (await api('GET', `/api/v1/stages/${stage}/delegations`)).json.collaboration;
  await until(() => executor.session(store.getStageTask(stage)).rounds.at(-1)?.state === 'review', 15000, 'first prompt');
  const initial = await get();
  assert.match(initial.deliveryGap ?? '', /点名/);
  assert.equal(store.getLatestDelegationChain(parentId).directive.locks.agentId, 'reviewer');
  const follow = await api('POST', `/api/v1/stages/${stage}/input`, { body: '进度如何？DELEGATE_HOLD' });
  assert.equal(follow.status, 202, follow.json.error);
  const d = await until(async () => {
    const state = await get();
    const task = state.delegations[0];
    if (task) {
      assert.equal(task.startApprovalStatus, 'pending', `首次委派应等待确认，实际状态：${task.status} / ${task.error ?? ''}`);
      return task;
    }
    const session = executor.session(store.getStageTask(stage));
    if (session.fault || session.rounds.at(-1)?.error) assert.fail(JSON.stringify(session.fault ?? session.rounds.at(-1)?.error));
  }, 15000, 'preconfirmation');
  assert.equal(d.chainId, initial.activeChainId);
  assert.equal(d.task.origin, 'user');
  assert.equal(d.execution, undefined);
  assert.equal(store.getStageTask(d.childStageId).attempts, 0);
  const control = (action, task, extra) => api('POST', `/api/v1/delegations/${d.id}/control`, { action, requestId: `${action}-${task.revision}`,
    revision: task.revision, runNo: task.runNo, attemptNo: task.attemptNo, ...extra });
  const ok = await control('approve', d.task);
  assert.equal(ok.status, 200, ok.json.error);
  const live = await until(async () => (await get()).delegations.find(d => d.execution?.reportedModel), 15000, 'launched approved task');
  assert.equal((await control('takeover', d.task)).status, 409);
  const taken = await control('takeover', live.task);
  assert.equal(taken.status, 200, taken.json.error);
  assert.equal(taken.json.delegation.task.owner, 'user');
  assert.equal((await api('POST', `/api/v1/delegations/${d.id}/cancel`, {})).status, 409);
  const supplement = (task, clientMessageId) => api('POST', `/api/v1/stages/${d.childStageId}/input`, {
    body: '保留测试数据', clientMessageId, delegation: { revision: task.revision, runNo: task.runNo, attemptNo: task.attemptNo },
  });
  assert.equal((await supplement(live.task, 'stale-draft')).status, 409);
  const sent = await supplement(taken.json.delegation.task, 'draft-1');
  assert.equal(sent.status, 202, sent.json.error);
  assert.equal((await supplement(taken.json.delegation.task, 'draft-1')).json.deduplicated, true);
  const updated = (await get()).delegations[0];
  assert.equal(updated.task.owner, 'user');
  assert.equal(updated.task.supplements.length, 1);
  const cancel = await control('cancel', updated.task);
  assert.equal(cancel.status, 200, cancel.json.error);
  assert.equal(cancel.json.delegation.status, 'cancelled');
  assert.ok((await get()).deliveryGap);
  const waived = await control('waive', cancel.json.delegation.task, { reason: '不再需要本次检查' });
  assert.equal(waived.status, 200, waived.json.error);
  assert.equal((await get()).deliveryGap, undefined);
  const next = await api('POST', `/api/v1/stages/${stage}/input`, { body: '请让 backup 复核文档' });
  assert.equal(next.status, 202, next.json.error);
  const chain = store.getLatestDelegationChain(parentId);
  assert.notEqual(chain.chainId, initial.activeChainId);
  assert.equal(chain.directive.locks.agentId, 'backup');
});
