import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { buildParentCollaborationHint, buildTurnCollaborationDirective } from '../src/task-center/delegation-briefing.ts';

const AGENTS = [
  { id: 'local-agy', name: 'Antigravity', engine: 'agy', model: 'gemini-3-pro' },
  { id: 'local-codex', name: 'Codex', engine: 'codex', model: 'gpt-5.3-codex' },
  { id: 'local-claude', name: 'Claude', engine: 'claude-code', model: 'claude-opus-4-6' },
];

test('CD2-03: auto hint defines autonomous triggers, restraint principles, write gate notice, and exposes user preferred reviewers', () => {
  const autoPolicy = {
    enabled: true,
    strategy: 'auto',
    reviewers: [{ agentId: 'local-codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '边界与回归' }],
    maxDelegationsPerChain: 6,
    maxParallelReadonly: 3,
    maxDepth: 1,
    longRunRemindMinutes: 30,
  };
  const hint = buildParentCollaborationHint(autoPolicy, AGENTS);
  assert.match(hint, /当前协作模式：目标驱动的自主闭环/);
  assert.match(hint, /collab_agents/);
  assert.match(hint, /yanshi-collab decide/);
  assert.match(hint, /简单问答/);
  assert.match(hint, /--reason/);
  assert.match(hint, /--mode write.*全量放开.*写任务直接启动/);
  assert.match(hint, /显式预确认和安全红线始终生效/);
  assert.match(hint, /子会话跟随主会话权限/);
  assert.match(hint, /用户预设专家偏好.*gpt-5\.3-codex \/ xhigh/);
  // auto 模式后续轮次不注入冗余强制指令
  assert.equal(buildTurnCollaborationDirective(autoPolicy, AGENTS), undefined);
});

test('CD2-03: verify and dual_review differentiate turn-scoped explicit directive vs session-locked restrained directive', () => {
  const verifyTurn = {
    enabled: true,
    strategy: 'verify',
    strategyScope: 'turn',
    reviewers: [{ agentId: 'local-codex', model: 'gpt-5.3-codex', effort: 'xhigh' }],
    maxDelegationsPerChain: 6,
    maxParallelReadonly: 3,
    maxDepth: 1,
    longRunRemindMinutes: 30,
  };
  const verifyTurnHint = buildParentCollaborationHint(verifyTurn, AGENTS);
  const verifyTurnDir = buildTurnCollaborationDirective(verifyTurn, AGENTS);
  assert.match(verifyTurnHint, /本轮显式指定：单引擎兜底校验/);
  assert.match(verifyTurnDir, /本轮显式指定：兜底校验（仅本轮）/);
  assert.match(verifyTurnDir, /自动恢复默认协作状态/);

  const verifySession = { ...verifyTurn, strategyScope: 'session' };
  const verifySessionHint = buildParentCollaborationHint(verifySession, AGENTS);
  const verifySessionDir = buildTurnCollaborationDirective(verifySession, AGENTS);
  assert.match(verifySessionHint, /持续锁定：单引擎兜底校验/);
  assert.match(verifySessionHint, /无需强拉校验/);
  assert.match(verifySessionDir, /持续协作工序：兜底校验/);
  assert.match(verifySessionDir, /小范围显而易见微调与纯问答可直接闭环跳过/);

  const dualTurn = {
    enabled: true,
    strategy: 'dual_review',
    strategyScope: 'turn',
    reviewers: [
      { agentId: 'local-codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '边界正确性' },
      { agentId: 'local-claude', model: 'claude-opus-4-6', effort: 'max', focus: '架构简洁性' },
    ],
    maxDelegationsPerChain: 6,
    maxParallelReadonly: 3,
    maxDepth: 1,
    longRunRemindMinutes: 30,
  };
  assert.match(buildTurnCollaborationDirective(dualTurn, AGENTS), /本轮显式指定：双引擎并行复核（仅本轮）/);
});

test('CD2-03: autonomous delegation inherits configured reviewer model/effort via engine alias, persists triggerReason (v65), and exposes preferredRole via yanshi-collab agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd2-03-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  try {
    assert.ok(LATEST_SCHEMA_VERSION >= 65);
    const store = new TaskStore(db);
    const parent = store.createWorkItem({
      projectId: 'p1',
      template: 'session',
      title: '按需自主与专家联动测试',
      goal: '重构核心编排',
      requestedAgents: { develop: 'local-agy' },
      permissionMode: 'auto',
      collaboration: {
        enabled: true,
        strategy: 'auto',
        reviewers: [{ agentId: 'local-codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '核心边界审查' }],
      },
    });
    const parentStage = store.listStageTasks(parent.id)[0];
    const agents = [
      { id: 'local-agy', name: 'Antigravity', engine: 'agy', model: 'gemini-3-pro', permissionMode: 'auto', projectIds: ['p1'], ready: true },
      { id: 'local-codex', name: 'Codex', engine: 'codex', model: 'gpt-5.2-codex', permissionMode: 'auto', projectIds: ['p1'], ready: true },
    ];
    const coordinator = new DelegationCoordinator(store, {
      listAgents: () => agents,
      getParentContext: () => ({
        parentStageId: parentStage.id,
        parentAttempt: 1,
        parentRoundNumber: 1,
        parentAgentId: 'local-agy',
        parentAgentLabel: 'Antigravity',
        parentPermissionMode: 'auto',
        worktree: dir,
        baseRef: 'tree-0',
        isRunningTurn: true,
      }),
      captureWorktreeTree: () => 'tree-1',
      diffWorktreeFiles: () => [],
      diffWorktreeFilesStrict: () => ({ ok: true, files: [] }),
      startChildSession: async () => {},
      continueChildSession: async () => {},
      stopChildSession: async () => {},
      wakeParentSession: async () => {},
      notifyParentChanged: () => {},
      longRunRemindMinutes: () => 30,
    }, dir);

    const attached = coordinator.attachParentSession(parent.id, parentStage.id, 1);
    try {
      // 1. 通过真实 yanshi-collab.cjs 查询 agents，应透出 preferredModel / preferredEffort / preferredRole
      const { stdout: agentsOut } = await execFileAsync(process.execPath, [
        join(process.cwd(), 'scripts/cockpit/yanshi-collab.cjs'),
        'agents',
      ], {
        env: {
          ...process.env,
          YANSHI_COLLAB_DIR: attached.collabDir,
          YANSHI_COLLAB_NONCE: attached.nonce,
          YANSHI_COLLAB_STAGE_ID: attached.stageId,
        },
        encoding: 'utf8',
      });
      const parsedAgents = JSON.parse(agentsOut.trim());
      assert.equal(parsedAgents.ok, true);
      const codexMeta = parsedAgents.data.agents.find(a => a.id === 'local-codex');
      assert.equal(codexMeta.preferredModel, 'gpt-5.3-codex');
      assert.equal(codexMeta.preferredEffort, 'xhigh');
      assert.equal(codexMeta.preferredRole, '核心边界审查');

      // 2. 通过引擎别名 --to codex 委派，且带 --reason，省略 --model / --effort -> 自动继承强模型 + 持久化 triggerReason
      const { stdout: delegateOut } = await execFileAsync(process.execPath, [
        join(process.cwd(), 'scripts/cockpit/yanshi-collab.cjs'),
        'delegate',
        '--to', 'codex',
        '--title', '核心状态机边界把关',
        '--reason', '涉及跨模块状态机与并发改动，主动请 Codex 只读复核',
        '--task', '检查并发竞态与异常路径',
      ], {
        env: {
          ...process.env,
          YANSHI_COLLAB_DIR: attached.collabDir,
          YANSHI_COLLAB_NONCE: attached.nonce,
          YANSHI_COLLAB_STAGE_ID: attached.stageId,
        },
        encoding: 'utf8',
      });
      const parsedDel = JSON.parse(delegateOut.trim());
      assert.equal(parsedDel.ok, true);
      const stored = store.getDelegation(parsedDel.data.delegationId);
      assert.equal(stored.targetAgentId, 'local-codex');
      assert.equal(stored.targetModel, 'gpt-5.3-codex');
      assert.equal(stored.targetEffort, 'xhigh');
      assert.equal(stored.triggerReason, '涉及跨模块状态机与并发改动，主动请 Codex 只读复核');
    } finally {
      coordinator.stop();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
