import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import {
  captureFsSnapshot,
  diffFsSnapshotsStrict,
  formatFsSnapshotStat,
  hasGitAncestor,
  isFsSnapshotRef,
  parseFsSnapshotHash,
} from '../src/task-center/fs-snapshot.ts';

function makeTempDir(t, prefix = 'armil-fs-snap-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('fs-snapshot: deterministic hashing, A/M/D strict diff, exec-bit, prototype keys, and ignored noise', (t) => {
  const root = makeTempDir(t);
  const docs = join(root, 'docs');
  const store = join(root, 'store');
  mkdirSync(join(docs, 'sub'), { recursive: true });
  writeFileSync(join(docs, 'prd.md'), '# PRD v1\n', 'utf8');
  writeFileSync(join(docs, 'sub', 'script.sh'), '#!/bin/sh\necho hi\n', { mode: 0o644 });
  writeFileSync(join(docs, 'toString'), 'proto-key-safe', 'utf8');

  const s1 = captureFsSnapshot(docs, store);
  assert.ok(s1 && isFsSnapshotRef(s1));
  assert.match(s1, /^fs:[0-9a-f]{64}$/);
  assert.equal(captureFsSnapshot(docs, store), s1, 'unchanged directory must produce identical hash');

  // Ignored noise must not affect hash
  writeFileSync(join(docs, '.DS_Store'), 'mac-finder-noise');
  writeFileSync(join(docs, '~$prd.docx'), 'office-lock');
  writeFileSync(join(docs, '.#prd.md'), 'emacs-lock');
  mkdirSync(join(docs, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(docs, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
  assert.equal(captureFsSnapshot(docs, store), s1, 'ignored entries must not change snapshot hash');

  // Modify 1 byte, add file, delete file, flip exec bit
  writeFileSync(join(docs, 'prd.md'), '# PRD v2\n', 'utf8');
  writeFileSync(join(docs, 'notes.md'), 'added note', 'utf8');
  rmSync(join(docs, 'toString'));
  chmodSync(join(docs, 'sub', 'script.sh'), 0o755);

  const s2 = captureFsSnapshot(docs, store);
  assert.ok(s2 && s2 !== s1);

  const diff = diffFsSnapshotsStrict(store, s1, s2);
  assert.deepEqual(
    diff?.map(f => [f.status, f.path]),
    [
      ['A', 'notes.md'],
      ['M', 'prd.md'],
      ['M', 'sub/script.sh'],
      ['D', 'toString'],
    ],
  );
  assert.equal(diff?.find(f => f.path === 'notes.md')?.sizeAfter, 10);
  assert.equal(diff?.find(f => f.path === 'toString')?.sizeBefore, 14);
  const stat = formatFsSnapshotStat(diff ?? []);
  assert.match(stat, /A notes\.md \(\+10 B\)/);
  assert.match(stat, /M prd\.md \(9 B → 9 B\)/);
  assert.match(stat, /D toString \(-14 B\)/);
  assert.deepEqual(diffFsSnapshotsStrict(store, s2, s2), []);
});

test('fs-snapshot: never follows directory symlinks (handles cycles) and rejects symlink into Git repo', (t) => {
  const root = makeTempDir(t);
  const docs = join(root, 'docs');
  const outside = join(root, 'outside');
  const gitRepo = join(root, 'git-repo');
  const linkToDocs = join(root, 'docs-link');
  const linkToGit = join(root, 'git-link');
  const store = join(root, 'store');

  mkdirSync(docs, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(gitRepo, '.git'), { recursive: true });
  writeFileSync(join(docs, 'a.md'), 'hello', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8');

  // Cyclic directory symlink & symlink escaping outside root
  symlinkSync(docs, join(docs, 'loop-self'));
  symlinkSync(outside, join(docs, 'escape-dir'));
  symlinkSync(docs, linkToDocs);
  symlinkSync(gitRepo, linkToGit);

  const s1 = captureFsSnapshot(docs, store);
  assert.ok(s1 && isFsSnapshotRef(s1));
  assert.equal(captureFsSnapshot(linkToDocs, store), s1, 'symlinked non-Git root should resolve cleanly');
  assert.equal(captureFsSnapshot(linkToGit, store), undefined, 'symlink pointing into Git repo must fail closed');

  // Changing outside file does not change snapshot because symlinks are not traversed
  writeFileSync(join(outside, 'secret.txt'), 'mutated-secret', 'utf8');
  assert.equal(captureFsSnapshot(docs, store), s1);

  // Changing symlink target itself DOES change snapshot
  rmSync(join(docs, 'escape-dir'));
  symlinkSync(join(outside, 'other'), join(docs, 'escape-dir'));
  const s2 = captureFsSnapshot(docs, store);
  assert.ok(s2 && s2 !== s1);
  assert.deepEqual(diffFsSnapshotsStrict(store, s1, s2)?.map(f => [f.status, f.path]), [['M', 'escape-dir']]);
});

test('fs-snapshot: fails closed on limits, unreadable files, malformed/cross-type refs, corrupt manifests, and LRU prunes', (t) => {
  const root = makeTempDir(t);
  const docs = join(root, 'docs');
  const store = join(root, 'store');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'a.txt'), '12345', 'utf8');
  writeFileSync(join(docs, 'b.txt'), '67890', 'utf8');

  // Limits
  assert.equal(captureFsSnapshot(docs, store, { maxFiles: 1 }), undefined, 'maxFiles exceeded fails closed');
  assert.equal(captureFsSnapshot(docs, store, { maxTotalBytes: 8 }), undefined, 'maxTotalBytes exceeded fails closed');
  let tick = 1000;
  assert.equal(
    captureFsSnapshot(docs, store, { maxDurationMs: 5, now: () => (tick += 10) }),
    undefined,
    'maxDurationMs exceeded fails closed',
  );

  // Unreadable file fails closed (skip when running as root uid 0)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const locked = join(docs, 'locked.txt');
    writeFileSync(locked, 'secret', 'utf8');
    chmodSync(locked, 0o000);
    try {
      assert.equal(captureFsSnapshot(docs, store), undefined, 'EACCES must fail closed');
    } finally {
      chmodSync(locked, 0o600);
      rmSync(locked);
    }
  }

  // Valid snapshots + ref validation / path traversal / cross-type / corrupt manifest
  const s1 = captureFsSnapshot(docs, store);
  writeFileSync(join(docs, 'a.txt'), 'changed', 'utf8');
  const s2 = captureFsSnapshot(docs, store);
  assert.ok(s1 && s2 && s1 !== s2);

  assert.equal(parseFsSnapshotHash('fs:../etc/passwd'), undefined);
  assert.equal(parseFsSnapshotHash('fs:ZZZZ'), undefined);
  assert.equal(diffFsSnapshotsStrict(store, 'fs:../etc/passwd', s2), undefined);
  assert.equal(diffFsSnapshotsStrict(store, '4b825dc642cb6eb9a060e54bf8d69288fbee4904', s2), undefined);
  assert.equal(diffFsSnapshotsStrict(store, s1, '4b825dc642cb6eb9a060e54bf8d69288fbee4904'), undefined);

  // Corrupt manifest fails closed
  const h2 = parseFsSnapshotHash(s2);
  writeFileSync(join(store, `${h2}.json`), '{broken-json', 'utf8');
  assert.equal(diffFsSnapshotsStrict(store, s1, s2), undefined);
  writeFileSync(join(store, `${h2}.json`), JSON.stringify({ version: 1, entries: { 'a.txt': { kind: 'f', sha256: 'bad', size: -1 } } }), 'utf8');
  assert.equal(diffFsSnapshotsStrict(store, s1, s2), undefined);

  // LRU pruning retains at most maxStoredSnapshots manifests
  const lruStore = join(root, 'lru-store');
  let clock = 1_700_000_000_000;
  const refs = [];
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(docs, 'a.txt'), `rev-${i}`, 'utf8');
    clock += 1000;
    const ref = captureFsSnapshot(docs, lruStore, { maxStoredSnapshots: 3, now: () => clock });
    assert.ok(ref);
    refs.push(ref);
  }
  const stored = readdirSync(lruStore).filter(n => n.endsWith('.json'));
  assert.equal(stored.length, 3);
  assert.equal(diffFsSnapshotsStrict(lruStore, refs[0], refs[4]), undefined, 'evicted snapshot fails closed');
  assert.deepEqual(diffFsSnapshotsStrict(lruStore, refs[3], refs[4])?.map(f => [f.status, f.path]), [['M', 'a.txt']]);
});

test('LocalStageExecutor: damaged Git repos NEVER downgrade to fs: while non-Git dirs support snapshot, strict diff, and delegationDiff', (t) => {
  const root = makeTempDir(t);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });

  // 1. Damaged Git repo (empty .git dir) and nested subdir MUST fail closed (undefined, never fs:)
  const brokenGit = join(root, 'broken-git');
  const brokenSub = join(brokenGit, 'docs');
  mkdirSync(join(brokenGit, '.git'), { recursive: true });
  mkdirSync(brokenSub, { recursive: true });
  writeFileSync(join(brokenSub, 'spec.md'), 'hello', 'utf8');
  assert.equal(hasGitAncestor(brokenGit), true);
  assert.equal(hasGitAncestor(brokenSub), true);
  assert.equal(executor.captureWorktreeTree(brokenGit), undefined);
  assert.equal(executor.captureWorktreeTree(brokenSub), undefined);

  // 2. Dangling .git symlink MUST also be treated as Git ancestor and fail closed
  const danglingGit = join(root, 'dangling-git');
  mkdirSync(danglingGit, { recursive: true });
  symlinkSync(join(root, 'missing-target'), join(danglingGit, '.git'));
  writeFileSync(join(danglingGit, 'doc.md'), 'hi', 'utf8');
  assert.equal(hasGitAncestor(danglingGit), true);
  assert.equal(executor.captureWorktreeTree(danglingGit), undefined);

  // 3. Genuine non-Git directory works end-to-end
  const docDir = join(root, 'non-git-docs');
  mkdirSync(docDir, { recursive: true });
  writeFileSync(join(docDir, 'prd.md'), 'draft 1', 'utf8');
  const t1 = executor.captureWorktreeTree(docDir);
  assert.ok(t1 && isFsSnapshotRef(t1));

  writeFileSync(join(docDir, 'prd.md'), 'draft 2 updated', 'utf8');
  writeFileSync(join(docDir, 'appendix.md'), 'extra', 'utf8');
  const t2 = executor.captureWorktreeTree(docDir);
  assert.ok(t2 && isFsSnapshotRef(t2) && t2 !== t1);

  const strict = executor.diffWorktreeTreesStrict(docDir, t1, t2);
  assert.deepEqual(strict?.map(f => [f.status, f.path]), [['A', 'appendix.md'], ['M', 'prd.md']]);

  const diffAll = executor.delegationDiff(docDir, t1, t2);
  assert.equal(diffAll.rounds.length, 1);
  assert.equal(diffAll.current?.files.length, 2);
  assert.match(diffAll.current?.stat ?? '', /A appendix\.md/);
  assert.match(diffAll.current?.patch ?? '', /非 Git 目录内容摘要比对/);

  const diffOne = executor.delegationDiff(docDir, t1, t2, 'prd.md');
  assert.equal(diffOne.current?.selectedFile, 'prd.md');
  assert.match(diffOne.current?.stat ?? '', /M prd\.md/);
  assert.doesNotMatch(diffOne.current?.stat ?? '', /appendix\.md/);

  // Missing manifest fails closed in delegationDiff too
  const missingDiff = executor.delegationDiff(docDir, `fs:${'0'.repeat(64)}`, t2);
  assert.equal(missingDiff.current, undefined);
  assert.match(missingDiff.reason ?? '', /不可用|过期/);
});

test('AC-05 non-Git E2E: DelegationCoordinator + LocalStageExecutor reuses frozen review, invalidates on edit, and detects readonly breach', async (t) => {
  const root = makeTempDir(t);
  const dataDir = join(root, 'data');
  const docDir = join(root, 'product-docs');
  mkdirSync(docDir, { recursive: true });
  writeFileSync(join(docDir, 'prd.md'), '# 产品方案 v1\n', 'utf8');
  writeFileSync(join(docDir, 'notes.txt'), 'original\n', 'utf8');

  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  const dbPath = join(root, 'center.db');
  let db = openDatabase(dbPath).db;
  let store = new TaskStore(db);

  const routes = [{
    id: 'official', agentId: 'codex', name: 'Codex', engine: 'codex', model: 'gpt-5',
    tier: 1, accountId: 'official', channel: 'official', accountLabel: 'official', routeLabel: 'official',
  }];
  const parent = store.createWorkItem({
    template: 'session',
    projectId: 'demo',
    title: '评审非 Git 文档方案',
    goal: '核对文档方案并完成复核',
    requestedAgents: { develop: 'main' },
    collaboration: {
      enabled: true,
      version: 3,
      processEnabled: true,
      strategy: 'verify',
      strategyScope: 'session',
      reviewers: [{ agentId: 'codex', focus: '需求一致性' }],
    },
  });
  const stageId = store.listStageTasks(parent.id)[0].id;

  const runtime = {
    listAgents: () => [{ id: 'codex', engine: 'codex', name: 'Codex', projectIds: ['demo'], permissionMode: 'auto' }],
    listRoutes: () => routes,
    getParentContext: () => ({
      parentStageId: stageId,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'main',
      parentAgentLabel: '主会话',
      parentPermissionMode: 'auto',
      worktree: docDir,
      isRunningTurn: false,
    }),
    captureWorktreeTree: (wt) => executor.captureWorktreeTree(wt),
    diffWorktreeFiles: (wt, a, b) => executor.diffWorktreeTrees(wt, a, b),
    diffWorktreeFilesStrict: (wt, a, b) => executor.diffWorktreeTreesStrict(wt, a, b),
    startChildSession: (d) => { store.claimStage(d.childStageId, 'fake', 30000, d.targetAgentId); },
    continueChildSession: () => {},
    stopChildSession: async () => {},
    inspectChildAfterRestart: () => ({ alive: false }),
    listChildPendingApprovals: () => [],
    wakeParentSession: () => {},
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  };

  let coordinator = new DelegationCoordinator(store, runtime, root);
  let { collabDir, nonce } = coordinator.attachParentSession(parent.id, stageId, 1);
  let ipc = { dir: collabDir, nonce, stageId, timeoutMs: 2000, pollMs: 5 };
  t.after(() => { coordinator.stop(); db.close(); });

  coordinator.bindCollaborationTurn(parent.id, 1, 1);
  coordinator.beginUserChain(parent.id, '核对文档方案并完成复核');

  // 1. Dispatch review on non-Git docs dir -> beforeTree is fs:<sha256>
  const req1 = await sendFileBoxRequest(ipc, 'delegate', {
    to: 'codex',
    task: '复核产品方案 PRD',
    mode: 'readonly',
    intent: '验证',
    expected: '需求一致性',
  });
  assert.equal(req1.ok, true, req1.error);
  const d1 = store.getDelegation(req1.data.delegationId);
  assert.ok(d1?.beforeTree && isFsSnapshotRef(d1.beforeTree));

  // Settle cleanly without modifying files -> readonlyVerification === 'clean'
  await coordinator.onChildRoundSettled(d1.childStageId, {
    sessionState: 'review',
    conclusion: 'PRD 结构完整，无逻辑冲突',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', reportedModel: 'gpt-5' },
  });
  const settled1 = store.getDelegation(d1.id);
  assert.equal(settled1?.status, 'completed');
  assert.equal(settled1?.afterTree, d1.beforeTree);
  assert.equal(settled1?.readonlyVerification, 'clean');

  // Without processing receipt, deliveryGap still blocks
  assert.ok(coordinator.deliveryGap(parent.id, true), 'missing receipt must still block delivery');

  // Submit processing receipt -> deliveryGap clears (review frozen & valid!)
  const rcpt = await sendFileBoxRequest(ipc, 'receipt', {
    delegationId: d1.id,
    revision: settled1.task.revision,
    runNo: settled1.task.runNo,
    attemptNo: settled1.task.attemptNo,
    findings: [{ evidence: 'prd.md:1', decision: 'adopted', reason: '已核对', verification: '无冲突' }],
  });
  assert.equal(rcpt.ok, true, rcpt.error);
  assert.equal(coordinator.deliveryGap(parent.id, true), undefined, 'unchanged non-Git docs must reuse frozen review');

  // Re-delegating the same review on unchanged non-Git docs reuses d1 without spawning a duplicate child
  const reused = await sendFileBoxRequest(ipc, 'delegate', {
    to: 'codex',
    task: '再次复核产品方案 PRD',
    mode: 'readonly',
    intent: '验证',
    expected: '需求一致性',
  });
  assert.equal(reused.ok, true, reused.error);
  assert.equal(reused.data.reused, true);
  assert.equal(reused.data.delegationId, d1.id);

  // Even after coordinator/DB restart, unchanged non-Git directory still reuses the frozen review
  coordinator.stop();
  db.close();
  db = openDatabase(dbPath).db;
  store = new TaskStore(db);
  coordinator = new DelegationCoordinator(store, runtime, root);
  ({ collabDir, nonce } = coordinator.attachParentSession(parent.id, stageId, 1));
  ipc = { dir: collabDir, nonce, stageId, timeoutMs: 2000, pollMs: 5 };
  assert.equal(coordinator.deliveryGap(parent.id, true), undefined, 'frozen review must remain valid across restart');

  // 2. Edit 1 byte in prd.md -> previous review immediately invalidates!
  writeFileSync(join(docDir, 'prd.md'), '# 产品方案 v2\n', 'utf8');
  const gapAfterEdit = coordinator.deliveryGap(parent.id, true);
  assert.ok(gapAfterEdit, 'editing non-Git document must invalidate previous review');

  // 3. Readonly subtask secretly writes files -> detected as readonly breach without Git!
  const req2 = await sendFileBoxRequest(ipc, 'delegate', {
    to: 'codex',
    task: '只读核查新版 PRD',
    mode: 'readonly',
    intent: '验证',
    expected: '需求一致性',
  });
  assert.equal(req2.ok, true, req2.error);
  const d2 = store.getDelegation(req2.data.delegationId);
  assert.ok(d2?.beforeTree && d2.beforeTree !== d1.beforeTree);

  writeFileSync(join(docDir, 'notes.txt'), 'tampered!\n', 'utf8');
  writeFileSync(join(docDir, 'extra.md'), 'unauthorized\n', 'utf8');

  await coordinator.onChildRoundSettled(d2.childStageId, {
    sessionState: 'review',
    conclusion: '核查完成',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', reportedModel: 'gpt-5' },
  });
  const settled2 = store.getDelegation(d2.id);
  assert.equal(settled2?.readonlyVerification, 'breach');
  assert.deepEqual(settled2?.readonlyBreachFiles, ['extra.md', 'notes.txt']);

  const breachDiff = executor.delegationDiff(docDir, settled2.beforeTree, settled2.afterTree);
  assert.deepEqual(breachDiff.current?.files.map(f => [f.status, f.path]), [['A', 'extra.md'], ['M', 'notes.txt']]);
});
