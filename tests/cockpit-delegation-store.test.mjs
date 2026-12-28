import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import {
  capDelegationPermission,
  isSafeYanshiCollabCommand,
  normalizeCollaborationPolicy,
} from '../src/task-center/delegation.ts';
import { FileBoxHostWatcher, sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { ensureCollabBinDir } from '../src/task-center/local-executor.ts';

const execFileAsync = promisify(execFile);

test('CD-01: capDelegationPermission enforces child <= parent permission ceiling', () => {
  assert.equal(capDelegationPermission('bypassPermissions', 'default'), 'default');
  assert.equal(capDelegationPermission('auto', 'default'), 'default');
  assert.equal(capDelegationPermission('bypassPermissions', 'auto'), 'auto');
  assert.equal(capDelegationPermission('default', 'auto'), 'default');
  assert.equal(capDelegationPermission('bypassPermissions', 'bypassPermissions'), 'bypassPermissions');
  assert.equal(capDelegationPermission('auto', 'bypassPermissions'), 'auto');
});

test('CD-01: isSafeYanshiCollabCommand strictly accepts single yanshi-collab calls and rejects shell chaining', () => {
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab receipt --id d_01 --revision 2 --run 1 --attempt 1 --decision adopted --reason 已应用 --evidence README:2'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab receipt --reason x; echo ignored'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab status --id d_01'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab delegate --to codex --title "校验导出" --task "检查边界条件" --mode readonly'), true);
  assert.equal(isSafeYanshiCollabCommand('/tmp/local-bin/yanshi-collab delegate --to claude --task \'audit\'', '/tmp/local-bin/yanshi-collab'), true);
  assert.equal(isSafeYanshiCollabCommand('./evil/yanshi-collab agents'), false);
  assert.equal(isSafeYanshiCollabCommand('/tmp/other/yanshi-collab agents', '/tmp/local-bin/yanshi-collab'), false);

  // Reject all shell injection / chaining / redirection / subshell patterns
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents; rm -rf /'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents && cat /etc/passwd'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents || id'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents | tee /tmp/x'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab delegate --task "$(whoami)"'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab delegate --task "`id`"'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents > /tmp/out'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab agents\nrm -rf /'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab unknown-sub'), false);
  assert.equal(isSafeYanshiCollabCommand('bash -lc "yanshi-collab agents"'), false);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab delegate --task "unclosed quote'), false);
});

test('AC-01: v67 → v68 preserves the old target without inventing a runtime confirmation or replaying it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-ac01-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'center.db');
  const legacy = new DatabaseSync(file);
  legacy.exec('PRAGMA foreign_keys=OFF');
  for (const step of MIGRATIONS.filter(m => m.version <= 67)) legacy.exec(step.sql);
  legacy.exec(`PRAGMA user_version=67;
    INSERT INTO work_items(id,project_id,template,title,goal,status,created_at,updated_at) VALUES
    ('p','p1','session','父会话','测试','pending','2026-12-12','2026-12-12'),
    ('c','p1','session','子会话','测试','completed','2026-12-12','2026-12-12');
    INSERT INTO session_delegations(id,parent_work_item_id,parent_stage_id,parent_attempt,parent_round_number,chain_id,chain_seq,
      child_work_item_id,child_stage_id,target_agent_id,target_engine,target_model,effective_permission_mode,mode,title,instruction,
      status,delivered_to_parent,client_request_id,created_at)
    VALUES ('old','p','ps',1,1,'chain',1,'c','cs','reviewer','codex','old-model','auto','readonly','检查','检查','completed',1,'r','2026-12-12');`);
  legacy.close();
  const { db, backupPath } = openDatabase(file);
  t.after(() => db.close());
  assert.ok(backupPath);
  const store = new TaskStore(db);
  const old = store.getDelegation('old');
  assert.equal(old.targetModel, 'old-model');
  assert.equal(old.execution, undefined);
  assert.equal(old.faultKind, undefined);
  assert.deepEqual(store.listUndeliveredDelegations('p'), []);
  assert.deepEqual(store.listActiveDelegations('p'), []);
});

test('CD-01: SQLite v61 migration, atomic delegation limits, continue, cascade archive/delete & auto_delegation accounting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd01-db-'));
  try {
    const dbPath = join(dir, 'center.db');
    const { db } = openDatabase(dbPath);
    assert.ok(LATEST_SCHEMA_VERSION >= 61);
    const store = new TaskStore(db);

    const parent = store.createWorkItem({
      projectId: 'p1',
      template: 'session',
      title: '实现导出功能',
      goal: '实现导出并校验',
      requestedAgents: { develop: 'local-agy' },
      permissionMode: 'auto',
      collaboration: { enabled: true, maxDelegationsPerChain: 2, maxParallelReadonly: 2 },
    });
    assert.equal(parent.collaboration?.enabled, true);
    assert.equal(parent.collaboration?.maxDelegationsPerChain, 2);
    assert.equal(parent.collaboration?.maxDepth, 1);
    const parentStage = store.listStageTasks(parent.id)[0];

    // 1. Create readonly delegation #1 (idempotent by clientRequestId)
    const d1 = store.createDelegationAtomic({
      id: 'd_001',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      chainId: 'chain_1',
      maxLimit: 2,
      maxParallelReadonly: 2,
      targetAgentId: 'local-codex',
      targetEngine: 'codex',
      effectivePermissionMode: 'auto',
      mode: 'readonly',
      title: 'Codex 兜底校验',
      instruction: '审查边界条件',
      clientRequestId: 'req-1',
      actor: 'agent:local-agy',
      childGoalPrompt: 'child prompt 1',
    });
    assert.equal(d1.created, true);
    assert.equal(d1.chain.usedCount, 1);

    const d1Dup = store.createDelegationAtomic({
      id: 'd_001_dup',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      chainId: 'chain_1',
      maxLimit: 2,
      maxParallelReadonly: 2,
      targetAgentId: 'local-codex',
      targetEngine: 'codex',
      effectivePermissionMode: 'auto',
      mode: 'readonly',
      title: 'Codex 兜底校验',
      instruction: '审查边界条件',
      clientRequestId: 'req-1',
      actor: 'agent:local-agy',
      childGoalPrompt: 'child prompt 1',
    });
    assert.equal(d1Dup.created, false);
    assert.equal(d1Dup.delegation.id, 'd_001');

    // Child work items must NOT pollute top-level session list
    const topSessions = store.listSessionWorkItems(['p1']);
    assert.deepEqual(topSessions.map(w => w.id), [parent.id]);
    assert.equal(store.listChildWorkItems(parent.id).length, 1);

    // 2. Write delegation blocked while readonly is active
    assert.throws(() => store.createDelegationAtomic({
      id: 'd_write_blocked',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      chainId: 'chain_1',
      maxLimit: 2,
      maxParallelReadonly: 2,
      targetAgentId: 'local-claude',
      targetEngine: 'claude-code',
      effectivePermissionMode: 'auto',
      mode: 'write',
      title: '尝试并发写',
      instruction: '写文件',
      clientRequestId: 'req-write-blocked',
      actor: 'agent:local-agy',
      childGoalPrompt: 'write prompt',
    }), /WRITE_LOCKED/);

    // 3. Complete d_001 and mark delivered atomically (idempotent)
    assert.equal(store.getDelegation('d_001').execution, undefined);
    const execution = { stageAttempt: 1, inputSeq: 4, requestedModel: 'review', reportedModel: 'review-2026', accountLabel: '开发号' };
    store.updateDelegation('d_001', { status: 'completed', conclusion: '发现 2 个边界问题', execution });
    assert.deepEqual(store.getDelegation('d_001').execution, execution);
    const claimed1 = store.claimUndeliveredDelegationsForWakeup(parent.id, ['d_001']);
    assert.equal(claimed1.length, 1);
    const claimed2 = store.claimUndeliveredDelegationsForWakeup(parent.id, ['d_001']);
    assert.equal(claimed2.length, 0);

    // 4. Continue d_001 for re-verification (consumes quota 2/2)
    const cont = store.continueDelegationAtomic({
      delegationId: 'd_001',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 2,
      chainId: 'chain_1',
      maxLimit: 2,
      maxParallelReadonly: 2,
      instruction: '复检 2 个问题是否修复',
      clientRequestId: 'req-2',
      actor: 'agent:local-agy',
    });
    assert.equal(cont.continued, true);
    assert.equal(cont.delegation.execution, undefined, '复检不能继承上一轮的模型确认');
    assert.equal(cont.delegation.continuedFromRun, 1);
    assert.equal(cont.chain.usedCount, 2);

    // Finish d_001 then hit chain limit 2/2
    store.updateDelegation('d_001', { status: 'completed', conclusion: '复检通过' });
    assert.throws(() => store.createDelegationAtomic({
      id: 'd_003',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 3,
      chainId: 'chain_1',
      maxLimit: 2,
      maxParallelReadonly: 2,
      targetAgentId: 'local-claude',
      targetEngine: 'claude-code',
      effectivePermissionMode: 'auto',
      mode: 'readonly',
      title: '超限调用',
      instruction: '再审一次',
      clientRequestId: 'req-3',
      actor: 'agent:local-agy',
      childGoalPrompt: 'over limit',
    }), /LIMIT_REACHED/);

    // 5. Extend chain limit (+6) & pause toggle
    const extended = store.extendDelegationChainLimit('chain_1', 6);
    assert.equal(extended.maxLimit, 8);
    const paused = store.setDelegationChainPaused('chain_1', true);
    assert.equal(paused.autoResumePaused, true);

    // 6. auto_delegation accounting: tracked separately, northStarTotal stays 0!
    const todayCounts = store.cockpitTodayInterventionCounts(['p1']);
    assert.equal(todayCounts.called, 0);
    assert.equal(todayCounts.proactive, 0);
    assert.equal(todayCounts.handoff, 0);
    assert.equal(todayCounts.auto_delegation, 2);
    const summary = store.cockpitInterventionSummary(['p1']);
    assert.equal(summary.averagePerTask.taskCount, 1);
    assert.equal(summary.averagePerTask.northStarTotal, 0);
    assert.equal(summary.totals.auto_delegation, 2);
    assert.equal(summary.byPermissionMode.length, 0, 'auto_delegation must not inflate human byPermissionMode counts');
    assert.equal(summary.byAgent.length, 0, 'auto_delegation must not inflate human byAgent counts');

    // Child work items must NOT leak into listWorkItems(), listEndedWorkItems(), or snapshot()
    assert.deepEqual(store.listWorkItems().map(w => w.id), [parent.id]);
    assert.equal(store.listWorkItems({ includeChildren: true }).length, 2);
    assert.deepEqual(store.snapshot().workItems.map(w => w.id), [parent.id]);

    // Lowering maxDelegationsPerChain lowers chain.maxLimit (down to >= usedCount)
    store.updateWorkItemCollaboration(parent.id, {
      enabled: true,
      maxDelegationsPerChain: 4,
      maxParallelReadonly: 2,
      maxDepth: 1,
      longRunRemindMinutes: 30,
    });
    assert.equal(store.getDelegationChain('chain_1')?.maxLimit, 4);

    // 7. Cascade archive and unarchive + cascade soft delete
    store.archiveSessionWorkItem(parent.id, true, 'admin');
    assert.ok(store.getWorkItem(d1.delegation.childWorkItemId)?.archivedAt);
    store.archiveSessionWorkItem(parent.id, false, 'admin');
    assert.equal(store.getWorkItem(d1.delegation.childWorkItemId)?.archivedAt, undefined);

    store.deleteSessionWorkItem(parent.id, 'admin');
    assert.equal(store.getWorkItem(parent.id), undefined);
    assert.equal(store.getWorkItem(d1.delegation.childWorkItemId), undefined);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CD-01: FileBoxHostWatcher + yanshi-collab.cjs CLI roundtrip and nonce validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd01-ipc-'));
  const collabDir = join(dir, 'collab');
  const cliPath = resolve('scripts/cockpit/yanshi-collab.cjs');
  const received = [];
  const watcher = new FileBoxHostWatcher({
    dir: collabDir,
    expectedNonce: 'secret-nonce-123',
    expectedStageId: 'stage-parent-1',
    pollMs: 15,
    handler: async req => {
      received.push(req);
      if (req.action === 'agents') {
        return { ok: true, data: { agents: [{ id: 'local-codex', engine: 'codex' }, { id: 'local-claude', engine: 'claude-code' }] } };
      }
      if (req.action === 'delegate') {
        return { ok: true, data: { delegationId: 'd_cli_1', status: 'running', echo: req.params } };
      }
      return { ok: true, data: { delegations: [] } };
    },
  });
  watcher.start();
  try {
    const env = {
      ...process.env,
      YANSHI_COLLAB_DIR: collabDir,
      YANSHI_COLLAB_NONCE: 'secret-nonce-123',
      YANSHI_COLLAB_STAGE_ID: 'stage-parent-1',
    };
    const { stdout: agentsOut } = await execFileAsync(process.execPath, [cliPath, 'agents'], { env });
    const agentsRes = JSON.parse(agentsOut);
    assert.equal(agentsRes.ok, true);
    assert.equal(agentsRes.data.agents.length, 2);

    const { stdout: delOut } = await execFileAsync(process.execPath, [
      cliPath, 'delegate',
      '--to', 'codex',
      '--title', '校验边界',
      '--task', '检查溢出与空指针',
      '--mode', 'readonly',
      '--files', 'src/a.ts,src/b.ts',
    ], { env });
    const delRes = JSON.parse(delOut);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.data.delegationId, 'd_cli_1');
    assert.deepEqual(delRes.data.echo.files, ['src/a.ts', 'src/b.ts']);

    // Invalid nonce rejected
    const badRes = await sendFileBoxRequest({
      dir: collabDir,
      nonce: 'wrong-nonce',
      stageId: 'stage-parent-1',
      timeoutMs: 2000,
    }, 'status');
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, 'UNAUTHORIZED');

    // Missing env (simulating child session depth=1) cleanly exits non-zero with COLLAB_DISABLED
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, 'agents'], { env: { PATH: process.env.PATH } }),
      err => {
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.code, 'COLLAB_DISABLED');
        return true;
      },
    );
    assert.equal(received.length, 2);
    assert.deepEqual(normalizeCollaborationPolicy({ enabled: true }).maxDepth, 1);

    // --task-file containment: inside cwd succeeds, outside cwd/tmpdir rejected with TASK_FILE_FORBIDDEN
    const workDir = join(dir, 'workspace');
    const secretDir = join(dir, 'outside-secret');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const allowedTaskFile = join(workDir, 'task.txt');
    const forbiddenTaskFile = join(secretDir, 'id_rsa');
    writeFileSync(allowedTaskFile, '合法工作区内任务说明');
    writeFileSync(forbiddenTaskFile, 'PRIVATE KEY DATA');

    const { stdout: fileOkOut } = await execFileAsync(process.execPath, [
      cliPath, 'delegate', '--to', 'codex', '--task-file', allowedTaskFile,
    ], { cwd: workDir, env });
    assert.equal(JSON.parse(fileOkOut).ok, true);

    await assert.rejects(
      execFileAsync(process.execPath, [
        cliPath, 'delegate', '--to', 'codex', '--task-file', forbiddenTaskFile,
      ], { cwd: workDir, env }),
      err => {
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.code, 'TASK_FILE_FORBIDDEN');
        return true;
      },
    );

    // Regression: real ensureCollabBinDir() placed inside a "type": "module" repo tree creates CJS package.json atomically and executes cleanly
    const esmRepo = join(dir, 'esm-repo');
    const esmDataDir = join(esmRepo, 'data', 'core');
    mkdirSync(esmDataDir, { recursive: true });
    writeFileSync(join(esmRepo, 'package.json'), '{"name":"esm-parent","type":"module"}\n');
    const esmBin = ensureCollabBinDir(esmDataDir);
    const { stdout: esmOut } = await execFileAsync(join(esmBin, 'yanshi-collab'), ['agents'], { env });
    assert.equal(JSON.parse(esmOut).ok, true);

    // Regression: newly created session with verify/dual_review stamps strategyActivatedAt automatically
    const { db: dbAct } = openDatabase(join(dir, 'act.db'));
    const storeAct = new TaskStore(dbAct);
    const verifyWi = storeAct.createWorkItem({
      projectId: 'p1',
      template: 'session',
      title: '新建即启用兜底校验',
      goal: '测试',
      requestedAgents: { develop: 'local-agy' },
      collaboration: { enabled: true, strategy: 'verify' },
    });
    assert.equal(verifyWi.collaboration?.strategyActivatedAt, verifyWi.createdAt);

    // Regression: transactional delta patch preserves unrelated concurrent field changes
    storeAct.patchWorkItemCollaboration(verifyWi.id, {
      reviewers: [{ agentId: 'local-codex', model: 'codex-2/gpt-6-astra', effort: 'high' }],
    });
    const deltaRes = storeAct.patchWorkItemCollaboration(verifyWi.id, { maxDelegationsPerChain: 9 });
    assert.equal(deltaRes.policy.maxDelegationsPerChain, 9);
    assert.deepEqual(deltaRes.policy.reviewers, [{ agentId: 'local-codex', model: 'codex-2/gpt-6-astra', effort: 'high' }]);
    dbAct.close();
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review regressions: atomic reassign rollback & zero extra quota burn, cancelled continue block, permission re-cap, stopChildDelegationWorkItem & unclaimDelegationsWakeup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd01-reg-'));
  try {
    const { db } = openDatabase(join(dir, 'center.db'));
    const store = new TaskStore(db);
    const parent = store.createWorkItem({
      projectId: 'p1',
      template: 'session',
      title: '原子性与权限降级测试',
      goal: '测试',
      requestedAgents: { develop: 'local-agy' },
      permissionMode: 'auto',
      collaboration: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 2 },
    });
    const parentStage = store.listStageTasks(parent.id)[0];

    const dWrite = store.createDelegationAtomic({
      id: 'd_write_429',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      chainId: 'ch_reg',
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-codex',
      targetEngine: 'codex',
      effectivePermissionMode: 'auto',
      mode: 'write',
      title: '可写修复',
      instruction: '修复 bug',
      clientRequestId: 'req-w1',
      actor: 'agent:local-agy',
      childGoalPrompt: 'fix',
    });
    store.updateDelegation(dWrite.delegation.id, { status: 'failed', error: 'rate limit' });

    // Start an active readonly delegation while dWrite is failed
    const dActiveRo = store.createDelegationAtomic({
      id: 'd_active_ro',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      chainId: 'ch_reg',
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-claude',
      targetEngine: 'claude-code',
      effectivePermissionMode: 'auto',
      mode: 'readonly',
      title: '并发只读',
      instruction: '只读检查',
      clientRequestId: 'req-ro1',
      actor: 'agent:local-agy',
      childGoalPrompt: 'ro',
    });
    assert.equal(store.getDelegationChain('ch_reg')?.usedCount, 2);

    // Reassigning write delegation while another delegation is active MUST throw WRITE_LOCKED AND leave d_write_429 untouched!
    assert.throws(() => store.reassignDelegationAtomic({
      previousDelegationId: 'd_write_429',
      newDelegationId: 'd_write_reassigned_fail',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-claude',
      targetEngine: 'claude-code',
      effectivePermissionMode: 'auto',
      cancelReason: '已改派',
      clientRequestId: 'req-reassign-blocked',
      actor: 'admin',
      childGoalPrompt: 'reassigned',
    }), /WRITE_LOCKED/);
    assert.equal(store.getDelegation('d_write_429')?.status, 'failed', 'atomic rollback must preserve original status');

    // Stop ready child stage via stopChildDelegationWorkItem
    store.stopChildDelegationWorkItem(dActiveRo.delegation.childWorkItemId, '测试取消排队子会话');
    const stoppedChildStage = store.listStageTasks(dActiveRo.delegation.childWorkItemId)[0];
    assert.equal(stoppedChildStage.status, 'failed');
    assert.ok(store.getWorkItem(dActiveRo.delegation.childWorkItemId)?.stoppedAt);
    store.updateDelegation('d_active_ro', { status: 'cancelled' });

    // Cancelled delegation cannot be continued
    assert.throws(() => store.continueDelegationAtomic({
      delegationId: 'd_active_ro',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 2,
      chainId: 'ch_reg',
      maxLimit: 6,
      maxParallelReadonly: 2,
      instruction: '尝试续接已取消子任务',
      clientRequestId: 'req-cont-cancelled',
      actor: 'agent:local-agy',
    }), /已取消/);

    // Reassign now succeeds and does NOT burn an extra usedCount slot (stays 2!)
    const reassigned = store.reassignDelegationAtomic({
      previousDelegationId: 'd_write_429',
      newDelegationId: 'd_write_reassigned_ok',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-claude',
      targetEngine: 'claude-code',
      effectivePermissionMode: 'auto',
      cancelReason: '已改派给 Claude',
      clientRequestId: 'req-reassign-ok',
      actor: 'admin',
      childGoalPrompt: 'reassigned ok',
    });
    assert.equal(reassigned.previous.status, 'cancelled');
    assert.equal(reassigned.chain.usedCount, 2, 'reassign must not burn extra chain quota');

    // Complete & test unclaimDelegationsWakeup rollback + permission re-cap on --continue
    store.updateDelegation('d_write_reassigned_ok', { status: 'completed', conclusion: 'done' });
    assert.equal(store.claimUndeliveredDelegationsForWakeup(parent.id, ['d_write_reassigned_ok']).length, 1);
    store.unclaimDelegationsWakeup(parent.id, ['d_write_reassigned_ok']);
    assert.equal(store.getDelegation('d_write_reassigned_ok')?.deliveredToParent, false);
    assert.equal(store.claimUndeliveredDelegationsForWakeup(parent.id, ['d_write_reassigned_ok']).length, 1);

    const recapped = store.continueDelegationAtomic({
      delegationId: 'd_write_reassigned_ok',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 2,
      chainId: 'ch_reg',
      maxLimit: 6,
      maxParallelReadonly: 2,
      instruction: '降级权限后复检',
      effectivePermissionMode: 'default',
      clientRequestId: 'req-cont-recap',
      actor: 'agent:local-agy',
    });
    assert.equal(recapped.delegation.effectivePermissionMode, 'default');
    assert.equal(store.getWorkItem(recapped.delegation.childWorkItemId)?.permissionMode, 'default');

    // Audit regressions:
    // 1) --continue advancing parentRoundNumber moves delegation to the tail of listDelegationsForParent (not stuck at old created_at)
    // 2) --continue into a new chain resets consecutive_failures to 0
    // 3) reassignDelegationAtomic honors parentRoundNumber override
    store.updateDelegation('d_write_reassigned_ok', { status: 'failed', error: 'err1', consecutiveFailures: 1 });
    store.createDelegationAtomic({
      id: 'd_mid_round3',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 3,
      chainId: 'ch_reg',
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-codex',
      targetEngine: 'codex',
      effectivePermissionMode: 'auto',
      mode: 'readonly',
      title: '中间轮校验',
      instruction: 'check r3',
      includeParentContext: false,
      clientRequestId: 'req-mid-r3',
      actor: 'agent:local-agy',
      childGoalPrompt: 'check r3',
    });
    store.updateDelegation('d_mid_round3', { status: 'completed', conclusion: 'ok' });
    const continuedNewChain = store.continueDelegationAtomic({
      delegationId: 'd_write_reassigned_ok',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 6,
      chainId: 'ch_reg_new',
      maxLimit: 6,
      maxParallelReadonly: 2,
      instruction: '新链复检',
      clientRequestId: 'req-cont-new-chain',
      actor: 'agent:local-agy',
    });
    assert.equal(continuedNewChain.delegation.consecutiveFailures, 0, 'continuing into a new chain must reset consecutive_failures');
    const orderedIds = store.listDelegationsForParent(parent.id).map(d => d.id);
    assert.equal(orderedIds.at(-1), 'd_write_reassigned_ok', 'continued delegation at round 6 must sort after round 3 delegation');

    store.updateDelegation('d_write_reassigned_ok', { status: 'rate_limited', error: '429' });
    const reassignedRound9 = store.reassignDelegationAtomic({
      previousDelegationId: 'd_write_reassigned_ok',
      newDelegationId: 'd_reassigned_r9',
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 9,
      maxLimit: 6,
      maxParallelReadonly: 2,
      targetAgentId: 'local-codex',
      targetEngine: 'codex',
      effectivePermissionMode: 'auto',
      cancelReason: '改派到第 9 轮',
      clientRequestId: 'req-reassign-r9',
      actor: 'admin',
      childGoalPrompt: 'reassigned r9',
    });
    assert.equal(reassignedRound9.delegation.parentRoundNumber, 9);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
