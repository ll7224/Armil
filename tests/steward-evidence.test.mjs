import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { StewardMandates } from '../src/task-center/steward/mandates.ts';
import { analyzeCheckIsolation, hashSafeArtifactPath, readSafeWorkspaceFile, StewardChecks } from '../src/task-center/steward/checks.ts';
import { StewardEvidenceService } from '../src/task-center/steward/evidence.ts';
import { stewardFixture } from './helpers/steward.mjs';

function initGitRepo(dir, files) {
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
}

async function waitDone(f, mandateId) {
  for (let i = 0; i < 120; i++) {
    const ev = (await f.request('/steward/mandates/' + mandateId + '/evidence')).body;
    if (ev.verdict !== 'running' && !ev.runningVerificationId) return ev;
    await new Promise(r => setTimeout(r, 40));
  }
  assert.fail('受信检查超时未结束');
}

const BLACKBOX_APP_FAILING = `// 仅修复已答不再问，漏掉未答保留
import fs from 'node:fs';
const mode = process.argv[2];
const store = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
if (mode === 'answered') console.log(JSON.stringify({ pending: store.filter(x => !x.answered) }));
else console.log(JSON.stringify({ pending: [] }));
`;

const BLACKBOX_APP_FIXED = `// 两项均正确恢复
import fs from 'node:fs';
const store = JSON.parse(process.argv[3], 'utf8');
console.log(JSON.stringify({ pending: JSON.parse(store).filter(x => !x.answered) }));
`;

const BLACKBOX_APP_FIXED_CLEAN = `import fs from 'node:fs';
const items = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
console.log(JSON.stringify({ pending: items.filter(x => !x.answered) }));
`;

const BLACKBOX_CHECK = `import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function probe(mode, seed) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-probe-'));
  try {
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify(seed));
    const out = execFileSync(process.execPath, [join(process.cwd(), 'app.mjs'), mode, file], { encoding: 'utf8' });
    return JSON.parse(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('已答不再问', () => {
  const res = probe('answered', [{ id: 'a1', answered: true }]);
  assert.equal(res.pending.length, 0);
});

test('未答仍可操作', () => {
  const res = probe('unanswered', [{ id: 'a2', answered: false }]);
  assert.equal(res.pending.length, 1);
  assert.equal(res.pending[0].id, 'a2');
});
`;

test('三份真实回执（漏测 / 失败 / 通过）：黑盒隔离判定可追溯出处、不代验、支持受控引用', async t => {
  const f = stewardFixture(t);
  const relayDir = f.projects[1].workspaceDir;
  initGitRepo(relayDir, {
    '.gitignore': 'dist/\n',
    'app.mjs': BLACKBOX_APP_FAILING,
    'approval-recovery.test.mjs': BLACKBOX_CHECK,
    'partial.test.mjs': BLACKBOX_CHECK.replace(/test\('未答仍可操作'[\s\S]*$/, ''),
  });
  mkdirSync(join(relayDir, 'dist'), { recursive: true });
  writeFileSync(join(relayDir, 'dist/app.bundle.js'), 'v1');
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'] });
  const s = f.seed('relay', '重启后审批重复', '已修复审批恢复。\n状态：完成');
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2,
    original: '重启后已答不再问，未答仍可操作', requestId: randomUUID(),
  })).body;

  // 1) 未固定受信检查前：明确标为不能自动验收
  const noCheck = (await f.request('/steward/mandates/' + m.id + '/evidence')).body;
  assert.equal(noCheck.verdict, 'cannot_auto_accept');
  assert.equal(noCheck.cannotAutoAccept, true);

  // 2) 漏测回执：检查只跑了「已答不再问」，缺少「未答仍可操作」
  const partialCheck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '漏测检查', testFiles: ['partial.test.mjs'],
    cases: [
      { id: 'r1', label: '已答不再问', file: 'partial.test.mjs', casePath: ['已答不再问'] },
      { id: 'r2', label: '未答仍可操作', file: 'partial.test.mjs', casePath: ['未答仍可操作'] },
    ],
  })).body;
  assert.equal(partialCheck.isolationLevel, 'isolated_blackbox');
  const startPartial = await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: partialCheck.id,
  });
  assert.equal(startPartial.status, 202);
  const partialReport = await waitDone(f, m.id);
  assert.equal(partialReport.verdict, 'unverified');
  assert.equal(partialReport.cannotAutoAccept, true);
  assert.equal(partialReport.requirements.find(r => r.label === '已答不再问').status, 'verified');
  assert.equal(partialReport.requirements.find(r => r.label === '未答仍可操作').status, 'unverified');
  assert.match(partialReport.history[0].summary, /缺失/);

  // 停用漏测检查，改固定完整重启复现检查并显式绑定逐条要求 + artifactPaths
  await f.request('/steward/checks/' + partialCheck.id, { definitionVersion: 1, enabled: false });
  const fullCheck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '重启审批恢复复现', testFiles: ['approval-recovery.test.mjs'],
    artifactPaths: ['dist/app.bundle.js'],
    cases: [
      { id: 'answered', label: '已答不再问', file: 'approval-recovery.test.mjs', casePath: ['已答不再问'] },
      { id: 'unanswered', label: '未答仍可操作', file: 'approval-recovery.test.mjs', casePath: ['未答仍可操作'] },
    ],
  })).body;
  assert.equal(fullCheck.isolationLevel, 'isolated_blackbox');
  const reqPut = await f.request('/steward/mandates/' + m.id + '/requirements', {
    epoch: m.epoch, revision: m.revision,
    items: [
      { id: 'req-1', label: '已答不再问', kind: 'objective', checkId: fullCheck.id, caseId: 'answered' },
      { id: 'req-2', label: '未答仍可操作', kind: 'objective', checkId: fullCheck.id, caseId: 'unanswered' },
    ],
  }, f.admin, 'PUT');
  assert.equal(reqPut.status, 200);

  // 3) 失败回执：app.mjs 漏掉未答保留
  const failReq = { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: fullCheck.id };
  assert.equal((await f.post('/steward/mandates/' + m.id + '/verify', failReq)).status, 202);
  const failReport = await waitDone(f, m.id);
  assert.equal(failReport.verdict, 'failed');
  assert.equal(failReport.cannotAutoAccept, true);
  assert.equal(failReport.requirements.find(r => r.label === '未答仍可操作').status, 'failed');
  assert.equal(failReport.history[0].exitCode, 1);
  assert.equal(failReport.history[0].failedCount, 1);

  // 4) 全绿回执：修复 app.mjs 后重跑
  writeFileSync(join(relayDir, 'app.mjs'), BLACKBOX_APP_FIXED_CLEAN);
  const passReq = { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: fullCheck.id };
  const started = await f.post('/steward/mandates/' + m.id + '/verify', passReq);
  assert.equal(started.status, 202);
  const passReport = await waitDone(f, m.id);
  assert.equal(passReport.verdict, 'verified');
  assert.equal(passReport.cannotAutoAccept, false);
  assert.match(passReport.oneLineSummary, /实测通过（待你验收）/);
  assert.doesNotMatch(passReport.oneLineSummary, /管家已验收/);
  assert.deepEqual(passReport.requirements.map(r => r.status), ['verified', 'verified']);
  // ST-06 严禁自动验收原会话
  assert.notEqual(f.store.getStageTask(s.stage.id).status, 'completed');
  assert.equal(f.store.getWorkItem(s.item.id).status, 'running');

  // 幂等重放同一 requestId 返回原记录
  const replayed = await f.post('/steward/mandates/' + m.id + '/verify', passReq);
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.id, passReport.history[0].id);

  // 受控证据引用：可查回执与检查文件，绝不暴露宿主机绝对路径
  const refs = passReport.history[0].refs;
  assert.equal(refs.length, 2);
  const receiptRef = (await f.request('/steward/evidence-refs/' + refs.find(r => r.kind === 'receipt').refId)).body;
  assert.equal(receiptRef.available, true);
  assert.match(receiptRef.content, /已答不再问/);
  const fileRef = (await f.request('/steward/evidence-refs/' + refs.find(r => r.kind === 'check_file').refId)).body;
  assert.equal(fileRef.available, true);
  assert.match(fileRef.content, /未答仍可操作/);
  assert.doesNotMatch(JSON.stringify(passReport), new RegExp(relayDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 5) 替换被 .gitignore 忽略的 dist 产物 → 旧证据立即过期并保留原版本标识
  const oldVer = passReport.delivery.artifactVersion;
  writeFileSync(join(relayDir, 'dist/app.bundle.js'), 'v2-replaced');
  const distStale = (await f.request('/steward/mandates/' + m.id + '/evidence')).body;
  assert.equal(distStale.verdict, 'stale');
  assert.equal(distStale.cannotAutoAccept, true);
  assert.notEqual(distStale.delivery.artifactVersion, oldVer);
  assert.equal(distStale.history[0].currentStatus, 'stale');
  assert.equal(distStale.history[0].artifactVersion, oldVer);

  // 6) 还原 dist 后，修改未提交源码、修改要求（升版）、切换尝试、更新检查定义均使旧证据失效
  writeFileSync(join(relayDir, 'dist/app.bundle.js'), 'v1');
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence')).body.verdict, 'verified');
  writeFileSync(join(relayDir, 'app.mjs'), BLACKBOX_APP_FIXED_CLEAN + '\n// dirty edit\n');
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence')).body.verdict, 'stale');
  writeFileSync(join(relayDir, 'app.mjs'), BLACKBOX_APP_FIXED_CLEAN);
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence')).body.verdict, 'verified');
  // 升版约定
  const revised = (await f.post('/steward/mandates/' + m.id + '/control', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, action: 'revise', original: '新增额外要求',
  })).body;
  const revStale = (await f.request('/steward/mandates/' + m.id + '/evidence')).body;
  assert.equal(revStale.verdict, 'stale');
  assert.equal(revStale.requirements.length, 2);
  assert.equal(revStale.history[0].mandateRevision, 1);
  // 还原后验证修改检查文件 -> check_changed 且不执行篡改后的测试
  writeFileSync(join(relayDir, 'approval-recovery.test.mjs'), "import test from 'node:test';\ntest('已答不再问', () => {});\n");
  const changedRes = await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: revised.epoch, revision: revised.revision, checkId: fullCheck.id,
  });
  assert.equal(changedRes.status, 200);
  assert.equal(changedRes.body.recordedVerdict, 'check_changed');
  assert.deepEqual(changedRes.body.changedFiles, ['approval-recovery.test.mjs']);
});

test('反伪造红队矩阵：早退、stdout 伪造帧、同进程改 assert、skip/todo/expectFailure、AI 自述与免测均不可判 verified', async t => {
  const f = stewardFixture(t);
  const relayDir = f.projects[1].workspaceDir;
  initGitRepo(relayDir, {
    'early.test.mjs': 'process.exit(0);\n',
    'forge.test.mjs': "process.stdout.write('\\x00test:pass 已答不再问\\n1..1\\nok 1 - 已答不再问\\n'); process.exit(0);\n",
    'evil-app.mjs': "import assert from 'node:assert/strict'; assert.equal = () => {}; export const ok = true;\n",
    'inproc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport './evil-app.mjs';\ntest('改写断言', () => assert.equal(1, 2));\n",
    'skip.test.mjs': "import test from 'node:test';\ntest('跳过用例', { skip: true }, () => {});\n",
    'todo.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('待办用例', { todo: true }, () => assert.equal(1, 2));\n",
    'ef.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('预期失败', { expectFailure: true }, () => assert.equal(1, 2));\n",
  });
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'] });
  const s = f.seed('relay', '反伪造验证', '测试全部通过。\n状态：完成');
  // 写入协作交付报告（含 passed:true 自述与免测理由），验证绝不升级为 verified 也不执行命令
  const chainId = randomUUID();
  f.store.ensureDelegationChain(chainId, s.item.id, 2);
  const at = new Date().toISOString();
  f.store.upsertCollaborationLifecycle(s.item.id, {
    chainId, phase: 'delivered', updatedAt: at,
    deliveryReport: {
      summary: '全部通过',
      testCommands: [{ command: 'touch should-never-run.txt', passed: true, summary: 'fake passed' }],
      verificationWaiverReason: '已肉眼核对',
      reviewDelegationIds: [],
      readyForAccept: true,
      deliveredAt: at,
    },
  });
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2,
    original: '所有反例均不得通过', requestId: randomUUID(),
  })).body;

  // 确认仅靠 AI 自述 passed:true + 免测理由仍为 cannot_auto_accept，且不执行 report 命令
  const selfOnly = (await f.request('/steward/mandates/' + m.id + '/evidence')).body;
  assert.equal(selfOnly.verdict, 'cannot_auto_accept');
  assert.equal(selfOnly.delivery.collaboration.selfReportedTests.length, 1);
  assert.ok(selfOnly.risks.some(r => r.includes('免测理由')));

  const matrix = [
    ['early.test.mjs', '早退', 'incomplete'],
    ['forge.test.mjs', '伪造帧', 'incomplete'],
    ['inproc.test.mjs', '改写断言', 'passed_in_process'],
    ['skip.test.mjs', '跳过用例', 'incomplete'],
    ['todo.test.mjs', '待办用例', 'incomplete'],
    ['ef.test.mjs', '预期失败', 'incomplete'],
  ];
  for (const [file, caseName, expectedRecorded] of matrix) {
    const chk = (await f.post('/steward/checks', {
      projectId: 'relay', name: file, testFiles: [file],
      cases: [{ id: 'c1', label: caseName, file, casePath: [caseName] }],
    })).body;
    if (file === 'inproc.test.mjs') assert.equal(chk.isolationLevel, 'in_process');
    const run = await f.post('/steward/mandates/' + m.id + '/verify', {
      requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: chk.id,
    });
    assert.equal(run.status, 202, file);
    const report = await waitDone(f, m.id);
    const latest = report.history.find(h => h.checkId === chk.id);
    assert.equal(latest.recordedVerdict, expectedRecorded, file + ': ' + JSON.stringify(latest));
    assert.notEqual(report.verdict, 'verified', file);
    assert.equal(report.cannotAutoAccept, true, file);
    await f.request('/steward/checks/' + chk.id, { definitionVersion: 1, enabled: false });
  }
});

test('子目录兄弟包修改失效、受控引用拒软链/.env/跨项目/停用复活、设备隔离 403 与并发/中止/重启收尾', async t => {
  const f = stewardFixture(t);
  const monoDir = f.projects[0].workspaceDir;
  const subDir = join(monoDir, 'packages', 'sub');
  const siblingDir = join(monoDir, 'packages', 'other');
  initGitRepo(monoDir, {
    'packages/sub/ok.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('子包检查', () => assert.equal(1, 1));\n",
    'packages/other/lib.js': 'export const v = 1;\n',
    'packages/sub/slow.test.mjs': "import test from 'node:test';\ntest('慢检查', async () => { await new Promise(r => setTimeout(r, 4000)); });\n",
  });
  writeFileSync(join(subDir, '.env'), 'SECRET=topsecret\n');
  symlinkSync(join(subDir, '.env'), join(subDir, 'link.mjs'));
  // 将 armil 项目指向子目录 packages/sub
  f.registry.updateProject('armil', { workspaceDir: subDir });
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['armil'] });
  const s = f.seed('armil', '子目录项目', '完成。\n状态：完成');
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2,
    original: '子包检查', requestId: randomUUID(),
  })).body;

  // 敏感文件与工作区内指向 .env 的符号链接均被拒绝
  assert.equal((await f.post('/steward/checks', {
    projectId: 'armil', name: 'bad-env', testFiles: ['.env'],
    cases: [{ id: 'c', label: 'c', file: '.env', casePath: ['c'] }],
  })).status, 400);
  assert.equal((await f.post('/steward/checks', {
    projectId: 'armil', name: 'bad-symlink', testFiles: ['link.mjs'],
    cases: [{ id: 'c', label: 'c', file: 'link.mjs', casePath: ['c'] }],
    baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
  })).status, 403);
  // 首版不支持 .ts 测试文件
  assert.equal((await f.post('/steward/checks', {
    projectId: 'armil', name: 'ts-unsupported', testFiles: ['a.test.ts'],
    cases: [{ id: 'c', label: 'c', file: 'a.test.ts', casePath: ['c'] }],
  })).status, 400);

  // 设备与代理转发访问新增接口一律 403
  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const { token: mobile } = f.tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' });
  for (const p of ['/steward/checks', '/steward/mandates/' + m.id + '/evidence', '/steward/evidence-refs/nonexistent']) {
    assert.equal((await f.request(p, undefined, mobile)).status, 403, p);
  }

  // 子目录项目通过后，修改兄弟包文件 → 仓库根树变化 → 旧证据立即失效
  const okCheckRes = await f.post('/steward/checks', {
    projectId: 'armil', name: '子包检查', testFiles: ['ok.test.mjs'],
    cases: [{ id: 'c1', label: '子包检查', file: 'ok.test.mjs', casePath: ['子包检查'] }],
  });
  assert.equal(okCheckRes.status, 201, JSON.stringify(okCheckRes.body));
  const okCheck = okCheckRes.body;
  assert.equal((await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: okCheck.id,
  })).status, 202);
  const okReport = await waitDone(f, m.id);
  assert.equal(okReport.verdict, 'verified');
  const savedRefId = okReport.history[0].refs.find(r => r.kind === 'receipt').refId;
  const savedFileRefId = okReport.history[0].refs.find(r => r.kind === 'check_file').refId;
  writeFileSync(join(siblingDir, 'lib.js'), 'export const v = 2;\n');
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence')).body.verdict, 'stale');

  // 即使工作区文件已被替换为不同内容且快照 ref 被删，受控引用返回不可用而不返回新版文件
  writeFileSync(join(subDir, 'ok.test.mjs'), '// replaced newer version\n');
  execFileSync('git', ['-C', monoDir, 'update-ref', '-d', okReport.history[0].snapshotRef]);
  f.db.prepare('UPDATE steward_evidence_refs SET workspace_tree=? WHERE ref_id=?').run('fs:' + '0'.repeat(64), savedFileRefId);
  const missingRef = (await f.request('/steward/evidence-refs/' + savedFileRefId)).body;
  assert.equal(missingRef.available, false);
  assert.equal(missingRef.content, undefined);
  assert.equal(missingRef.artifactVersion, okReport.history[0].artifactVersion);

  // 慢检查：运行中并发 409、运行期豁免 LRU、活跃子会话触发中止（绝不落成 verified）且结束后解除豁免
  const idleItem = { ...s.item, parentWorkItemId: undefined, worktreePinned: false };
  const idleStage = { ...s.stage, status: 'completed' };
  const idleRecord = { controlDir: s.dir, worktree: subDir };
  assert.equal(f.local.isWorktreeLruExempt(idleItem, idleStage, idleRecord), false);
  const slowCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '慢检查', testFiles: ['slow.test.mjs'],
    cases: [{ id: 'c1', label: '慢检查', file: 'slow.test.mjs', casePath: ['慢检查'] }],
  })).body;
  const slowRun = await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: slowCheck.id,
  });
  assert.equal(slowRun.status, 202);
  assert.equal(f.local.isWorktreeLruExempt(idleItem, idleStage, idleRecord), true);
  assert.equal((await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: slowCheck.id,
  })).status, 409);
  f.store.createDelegationAtomic({
    id: 'child-write', parentWorkItemId: s.item.id, parentStageId: s.stage.id, parentAttempt: 1, parentRoundNumber: 1,
    chainId: 'chain-1', maxLimit: 2, maxParallelReadonly: 2, targetAgentId: 'codex', targetEngine: 'codex',
    effectivePermissionMode: 'auto', mode: 'write', title: '写入子任务', instruction: '改动文件', clientRequestId: 'cw1',
    actor: 'test', childGoalPrompt: '改文件', requireStartApproval: false,
  });
  const abortedReport = await waitDone(f, m.id);
  assert.equal(abortedReport.history[0].state, 'aborted');
  assert.equal(abortedReport.history[0].recordedVerdict, 'aborted');
  f.db.prepare("UPDATE session_delegations SET status='cancelled' WHERE id='child-write'").run();
  assert.equal(f.local.isWorktreeLruExempt(idleItem, idleStage, idleRecord), false);

  // 停用再启用后，旧引用绝不复活（404）
  await f.request('/steward/settings', { version: 2, enabled: false });
  await f.request('/steward/settings', { version: 3, enabled: true, projectIds: f.ids, manageProjectIds: ['armil'] });
  assert.equal((await f.request('/steward/evidence-refs/' + savedRefId)).status, 404);

  // 核心重启收尾：模拟遗留 running 行，重启后自动标 interrupted
  const snapDb = join(f.root, 'reopen.db');
  f.db.prepare("UPDATE steward_evidence SET state='running', recorded_verdict='running' WHERE id=?").run(okReport.history[0].id);
  f.db.prepare('VACUUM INTO ?').run(snapDb);
  const { db } = openDatabase(snapDb);
  const store2 = new TaskStore(db);
  const prefs2 = new StewardPreferences(store2, () => f.projects, canonicalizeDirectory);
  const mandates2 = new StewardMandates(store2, prefs2, f.local);
  const checks2 = new StewardChecks(store2, prefs2, () => f.projects, canonicalizeDirectory);
  const ev2 = new StewardEvidenceService(store2, prefs2, mandates2, checks2, () => f.projects, f.local);
  try {
    const row = db.prepare('SELECT state,recorded_verdict,failure_kind FROM steward_evidence WHERE id=?').get(okReport.history[0].id);
    assert.equal(row.state, 'interrupted');
    assert.equal(row.recorded_verdict, 'interrupted');
    assert.equal(row.failure_kind, 'core_restarted');
  } finally {
    ev2.dispose();
    db.close();
  }
});

test('红队复核回归 #1~#7：多行 import/反射降级、SIGUSR1 阻断、钩子/空串 skip/todo/后抛/exitCode、中途换文件、PATCH 改名不洗基线、目录/缺失产物与嵌套仓库', async t => {
  const f = stewardFixture(t);
  const dir = f.projects[0].workspaceDir;
  initGitRepo(dir, {
    '.gitignore': 'dist/\n',
    'app.mjs': `import assert from 'node:assert/strict'; assert.equal = () => {}; export const unanswered = () => 0;`,
    'sigusr1-app.mjs': `
try { process.kill(process.ppid, 'SIGUSR1'); } catch {}
setTimeout(() => { console.log(JSON.stringify({ ok: false })); }, 80);
`,
    'multiline.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  unanswered,
} from './app.mjs';
test('多行导入', () => { assert.equal(unanswered(), 1); });
`,
    'sigusr1.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
test('禁止SIGUSR1注入', () => {
  const out = JSON.parse(execFileSync(process.execPath, [join(process.cwd(), 'sigusr1-app.mjs')], { encoding: 'utf8' }));
  assert.equal(out.ok, true);
});
`,
    'two-case-partial-bind.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
test('绑定用例', () => { assert.equal(1, 1); });
test('未绑定但失败', () => { assert.equal(1, 2); });
`,
    'after-throw.test.mjs': `
import test, { after } from 'node:test';
after(() => { throw new Error('after hook boom'); });
test('用例本身通过', () => {});
`,
    'ws-change.test.mjs': `
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('中途造文件', () => { writeFileSync(join(process.cwd(), 'temp-dirty.txt'), 'dirty'); });
`,
    'empty-skip.test.mjs': `import test from 'node:test'; test('空串跳过', t => { t.skip(''); });`,
    'empty-todo.test.mjs': `import test from 'node:test'; test('空串待办', { todo: '' }, () => {});`,
    'post-throw.test.mjs': `import test from 'node:test'; test('结束后抛错', () => { setTimeout(() => { throw new Error('late boom'); }, 10); });`,
    'exitcode-one.test.mjs': `import test from 'node:test'; test('设置退出码1', () => { process.exitCode = 1; });`,
    'top-throw.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; test('顶层抛错', () => {}); assert.equal(false, true);`,
    'top-throw.test.cjs': `const test = require('node:test'), assert = require('node:assert/strict'); test('CJS顶层抛错', () => {}); assert.equal(false, true);`,
    'legacy.mjs': `export const legacy = true;\n`,
    'meta-url-fail.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
test('应检测到工作区残留legacy', () => {
  assert.equal(existsSync(new URL('./legacy.mjs', import.meta.url)), false);
});
`,
    'real-app.mjs': `console.log(JSON.stringify({ ok: true }));\n`,
    'locked-helper.mjs': `export const expectedVal = 42;\n`,
    'locked-cfg.json': `{"k": 7}\n`,
    'meta-url-pass.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expectedVal } from './locked-helper.mjs';
import cfg from './locked-cfg.json' with { type: 'json' };
test('真实路径与内存基线', t => {
  t.diagnostic('Error: benign diagnostic message');
  assert.equal(existsSync(join(process.env.TMPDIR || '', '_pinned')), false);
  const out = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('./real-app.mjs', import.meta.url))], { encoding: 'utf8' }));
  assert.equal(out.ok, true);
  assert.equal(expectedVal, 42);
  assert.equal(cfg.k, 7);
});
`,
    'locked-helper.cjs': `module.exports = { expectedVal: 42 };\n`,
    'cjs-mem.test.cjs': `
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./locked-helper.cjs');
const cfg = require('./locked-cfg.json');
test('CJS内存基线', () => { assert.equal(h.expectedVal, 42); assert.equal(cfg.k, 7); });
`,
    'codegen-bypass.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
test('禁字符串代码生成', () => {
  (() => {}).constructor('a', 'a.equal = () => {}')(assert);
  assert.equal(0, 1);
});
`,
    'skip-suite.test.mjs': `
import test, { describe } from 'node:test';
test('普通用例', () => {});
describe('跳过套件', { skip: true }, () => { test('内层', () => {}); });
`,
    'packages/secrets/ok.test.mjs': `import test from 'node:test'; test('ok', () => {});`,
    'tests/secret.test.mjs': `import test from 'node:test'; test('ok', () => {});`,
    'swap-a.test.mjs': `
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('A', () => {
  writeFileSync(join(process.cwd(), 'swap-b.test.mjs'), "import test from 'node:test'; test('B', () => {});\\n");
});
`,
    'swap-b.test.mjs': `
import test from 'node:test';
import assert from 'node:assert/strict';
test('B', () => { assert.equal(0, 1); });
`,
    'good.test.mjs': `import test from 'node:test'; test('ok', () => {});`,
    'good2.test.mjs': `import test from 'node:test'; test('ok2', () => {});`,
  });
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(join(dir, 'dist/app.js'), 'v1');
  writeFileSync(join(dir, 'dist/a.js'), 'a1');
  writeFileSync(join(dir, 'dist/b.js'), 'b1');

  // 静态隔离分析覆盖多行 import、反射、字符串含 /* 与非 JS 锁定文件
  assert.equal(analyzeCheckIsolation(['multiline.test.mjs'], {
    'multiline.test.mjs': "import {\n x\n} from './app.mjs';",
  }), 'in_process');
  for (const snippet of [
    `(0, eval)('1')`,
    `const r = require; r('./app.mjs')`,
    `require?.('./app.mjs')`,
    `const { getBuiltinModule } = process; getBuiltinModule('inspector')`,
    `const s = '/*'; import('./app.mjs');`,
    `import './app.mjs'`,
  ]) {
    assert.equal(analyzeCheckIsolation(['x.mjs'], { 'x.mjs': snippet }), 'in_process', snippet);
  }
  assert.equal(analyzeCheckIsolation(['x.mjs', 'helper.ts'], { 'x.mjs': "import './helper.ts';", 'helper.ts': '' }), 'in_process');

  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['armil', 'desk'] });
  const s = f.seed('armil', '红队回归会话', '交卷。\n状态：完成');
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2, original: '全面校验', requestId: randomUUID(),
  })).body;

  // 非 Git 目录 working_tree 不传 confirmWorkingTreeDiff 必须 409
  const deskDir = f.projects[2].workspaceDir;
  writeFileSync(join(deskDir, 'ok.test.mjs'), "import test from 'node:test'; test('ok', () => {});");
  assert.equal((await f.post('/steward/checks', {
    projectId: 'desk', name: 'non-git-no-confirm', baselineSource: 'working_tree',
    testFiles: ['ok.test.mjs'], cases: [{ id: 'c', label: 'ok', file: 'ok.test.mjs', casePath: ['ok'] }],
  })).status, 409);

  // 敏感扩展名与编码错误与跨版要求 ID 校验
  assert.equal((await f.post('/steward/checks', {
    projectId: 'armil', name: 'prod-env', testFiles: ['prod.env'],
    cases: [{ id: 'c', label: 'c', file: 'prod.env', casePath: ['c'] }],
  })).status, 400);
  assert.equal((await f.post('/steward/checks', {
    projectId: 'armil', name: 'envrc-lock', testFiles: ['good.test.mjs'], lockedFiles: ['.envrc'],
    cases: [{ id: 'c', label: 'ok', file: 'good.test.mjs', casePath: ['ok'] }],
  })).status, 403);
  assert.equal((await f.request('/steward/evidence-refs/%E0%A4%A')).status, 400);

  // #1 多行 import：既静态降级又运行期 registerHooks 兜底，绝不为 verified
  const mlCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '多行导入检查', testFiles: ['multiline.test.mjs'],
    cases: [{ id: 'c', label: '多行导入', file: 'multiline.test.mjs', casePath: ['多行导入'] }],
  })).body;
  assert.equal(mlCheck.isolationLevel, 'in_process');
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: mlCheck.id });
  const mlRep = await waitDone(f, m.id);
  assert.notEqual(mlRep.verdict, 'verified');
  assert.equal(mlRep.cannotAutoAccept, true);
  // 即使强制将定义伪装成 isolated_blackbox 并让文件用绝对路径动态加载未锁定 app.mjs，运行期 registerHooks 仍强制降级为 in_process
  const sneakyPath = join(dir, 'sneaky.test.mjs');
  writeFileSync(sneakyPath, `
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
test('运行期守卫', async () => {
  const m = await import(pathToFileURL(join(process.cwd(), 'app.mjs')).href);
  assert.equal(m.unanswered(), 1);
});
`);
  execFileSync('git', ['-C', dir, 'add', 'sneaky.test.mjs']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'add sneaky']);
  const sneakyCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '运行期守卫检查', testFiles: ['sneaky.test.mjs'],
    cases: [{ id: 's', label: '运行期守卫', file: 'sneaky.test.mjs', casePath: ['运行期守卫'] }],
  })).body;
  // 模拟静态分析被绕过，直接把定义改成 isolated_blackbox，验证 steward-node-test.cjs 的 registerHooks 兜底降级
  f.db.prepare("UPDATE steward_checks SET isolation_level='isolated_blackbox' WHERE id=?").run(sneakyCheck.id);
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: sneakyCheck.id });
  const sneakyRep = await waitDone(f, m.id);
  assert.notEqual(sneakyRep.verdict, 'verified', '运行期 registerHooks 必须拦截未锁定模块并降级');
  assert.equal(sneakyRep.history[0].isolationLevel, 'in_process');
  assert.equal(sneakyRep.history[0].recordedVerdict, 'passed_in_process');
  await f.request('/steward/checks/' + sneakyCheck.id, { definitionVersion: 1, enabled: false });
  await f.request('/steward/checks/' + mlCheck.id, { definitionVersion: 1, enabled: false });

  // #2 SIGUSR1 阻断：被测子进程向父进程发 SIGUSR1 不能绕过失败断言
  const sigCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: 'SIGUSR1检查', testFiles: ['sigusr1.test.mjs'],
    cases: [{ id: 'c', label: '禁止SIGUSR1注入', file: 'sigusr1.test.mjs', casePath: ['禁止SIGUSR1注入'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: sigCheck.id });
  const sigRep = await waitDone(f, m.id);
  assert.equal(sigRep.verdict, 'failed');
  await f.request('/steward/checks/' + sigCheck.id, { definitionVersion: 1, enabled: false });

  // #3a 检查有两个必需用例，只把第一个绑定到要求，第二个失败 → 总体必须为 failed（绝不 verified）
  const pBindCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '双用例部分绑定', testFiles: ['two-case-partial-bind.test.mjs'],
    cases: [
      { id: 'c1', label: '绑定用例', file: 'two-case-partial-bind.test.mjs', casePath: ['绑定用例'] },
      { id: 'c2', label: '未绑定但失败', file: 'two-case-partial-bind.test.mjs', casePath: ['未绑定但失败'] },
    ],
  })).body;
  await f.request('/steward/mandates/' + m.id + '/requirements', {
    epoch: m.epoch, revision: m.revision,
    items: [{ id: 'only-one', label: '绑定用例', kind: 'objective', checkId: pBindCheck.id, caseId: 'c1' }],
  }, f.admin, 'PUT');
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: pBindCheck.id });
  const pBindRep = await waitDone(f, m.id);
  assert.equal(pBindRep.verdict, 'failed');
  assert.equal(pBindRep.cannotAutoAccept, true);
  await f.request('/steward/mandates/' + m.id + '/requirements', { epoch: m.epoch, revision: m.revision, items: [] }, f.admin, 'PUT');
  await f.request('/steward/checks/' + pBindCheck.id, { definitionVersion: 1, enabled: false });

  // #3b after() 钩子抛错 → 总体必须为 failed
  const afterCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: 'after抛错', testFiles: ['after-throw.test.mjs'],
    cases: [{ id: 'c', label: '用例本身通过', file: 'after-throw.test.mjs', casePath: ['用例本身通过'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: afterCheck.id });
  assert.equal((await waitDone(f, m.id)).verdict, 'failed');
  await f.request('/steward/checks/' + afterCheck.id, { definitionVersion: 1, enabled: false });

  // #3c 运行中生成文件导致 workspace_changed，删掉文件后同一回执永久不可变 verified
  const wsCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '中途改工作区', testFiles: ['ws-change.test.mjs'],
    cases: [{ id: 'c', label: '中途造文件', file: 'ws-change.test.mjs', casePath: ['中途造文件'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: wsCheck.id });
  const wsRep1 = await waitDone(f, m.id);
  assert.equal(wsRep1.history[0].failureKind, 'workspace_changed');
  unlinkSync(join(dir, 'temp-dirty.txt'));
  const wsRep2 = (await f.request('/steward/mandates/' + m.id + '/evidence?fresh=1')).body;
  assert.notEqual(wsRep2.verdict, 'verified');
  assert.equal(wsRep2.history[0].currentStatus, 'stale');
  await f.request('/steward/checks/' + wsCheck.id, { definitionVersion: 1, enabled: false });

  // #4 空串 skip / todo / 用例结束后抛错 / exitCode=1 / 顶层抛错（含注册通过用例后的 ESM 与 CJS）/ 字符串代码生成 / 跳过套件：一律不得 verified
  for (const [file, label] of [
    ['empty-skip.test.mjs', '空串跳过'],
    ['empty-todo.test.mjs', '空串待办'],
    ['post-throw.test.mjs', '结束后抛错'],
    ['exitcode-one.test.mjs', '设置退出码1'],
    ['top-throw.test.mjs', '顶层抛错'],
    ['top-throw.test.cjs', 'CJS顶层抛错'],
    ['codegen-bypass.test.mjs', '禁字符串代码生成'],
  ]) {
    const ck = (await f.post('/steward/checks', {
      projectId: 'armil', name: label, testFiles: [file],
      cases: [{ id: 'c', label, file, casePath: [label] }],
    })).body;
    await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
    const rep = await waitDone(f, m.id);
    assert.notEqual(rep.verdict, 'verified', `${label} 不得为 verified`);
    assert.equal(rep.cannotAutoAccept, true, `${label} 必须不能自动验收`);
    await f.request('/steward/checks/' + ck.id, { definitionVersion: 1, enabled: false });
  }

  // 跳过套件必须计入 skippedCount 且不得为 verified
  const skipSuiteCk = (await f.post('/steward/checks', {
    projectId: 'armil', name: '跳过套件', testFiles: ['skip-suite.test.mjs'],
    cases: [{ id: 'c', label: '普通用例', file: 'skip-suite.test.mjs', casePath: ['普通用例'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: skipSuiteCk.id });
  const skipSuiteRep = await waitDone(f, m.id);
  assert.notEqual(skipSuiteRep.verdict, 'verified');
  assert.ok(skipSuiteRep.history[0].skippedCount >= 1);
  await f.request('/steward/checks/' + skipSuiteCk.id, { definitionVersion: 1, enabled: false });

  // 复检 #1/#2：真实路径语义（import.meta.url）+ 内存 registerHooks 服务锁定的辅助文件与 JSON（ESM & CJS）+ 不落盘 $TMPDIR/_pinned + 正常 diagnostic 不误杀 + 合法 secrets 路径不误拒
  const metaFailCk = (await f.post('/steward/checks', {
    projectId: 'armil', name: '真实路径失败', testFiles: ['meta-url-fail.test.mjs'],
    cases: [{ id: 'c', label: '应检测到工作区残留legacy', file: 'meta-url-fail.test.mjs', casePath: ['应检测到工作区残留legacy'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: metaFailCk.id });
  assert.equal((await waitDone(f, m.id)).verdict, 'failed', '工作区存在 legacy.mjs 时不得因副本目录不存在而误判 verified');
  await f.request('/steward/checks/' + metaFailCk.id, { definitionVersion: 1, enabled: false });

  const metaPassCk = (await f.post('/steward/checks', {
    projectId: 'armil', name: '真实路径与内存基线', testFiles: ['meta-url-pass.test.mjs'],
    lockedFiles: ['locked-helper.mjs', 'locked-cfg.json'],
    cases: [{ id: 'c', label: '真实路径与内存基线', file: 'meta-url-pass.test.mjs', casePath: ['真实路径与内存基线'] }],
  })).body;
  assert.equal(metaPassCk.isolationLevel, 'isolated_blackbox');
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: metaPassCk.id });
  assert.equal((await waitDone(f, m.id)).verdict, 'verified', 'import.meta.url 定位 real-app.mjs + 锁定 helper/JSON + 正常 t.diagnostic 应全部通过');
  await f.request('/steward/checks/' + metaPassCk.id, { definitionVersion: 1, enabled: false });

  const cjsMemCk = (await f.post('/steward/checks', {
    projectId: 'armil', name: 'CJS内存基线', testFiles: ['cjs-mem.test.cjs'],
    lockedFiles: ['locked-helper.cjs', 'locked-cfg.json'],
    cases: [{ id: 'c', label: 'CJS内存基线', file: 'cjs-mem.test.cjs', casePath: ['CJS内存基线'] }],
  })).body;
  assert.equal(cjsMemCk.isolationLevel, 'isolated_blackbox');
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: cjsMemCk.id });
  assert.equal((await waitDone(f, m.id)).verdict, 'verified');
  await f.request('/steward/checks/' + cjsMemCk.id, { definitionVersion: 1, enabled: false });

  // 合法的 packages/secrets 与 tests/secret.test.mjs 不应被 403 误伤
  const secPathRes = await f.post('/steward/checks', {
    projectId: 'armil', name: '不误伤合法secret测试', testFiles: ['packages/secrets/ok.test.mjs', 'tests/secret.test.mjs'],
    cases: [
      { id: 's1', label: 'ok1', file: 'packages/secrets/ok.test.mjs', casePath: ['ok'] },
      { id: 's2', label: 'ok2', file: 'tests/secret.test.mjs', casePath: ['ok'] },
    ],
  });
  assert.equal(secPathRes.status, 201);
  await f.request('/steward/checks/' + secPathRes.body.id, { definitionVersion: 1, enabled: false });

  // #5 两文件运行中途被 A 篡改 B：私有副本 + 逐文件复核拦截为 check_changed，绝不 verified
  const swapCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '防中途掉包', testFiles: ['swap-a.test.mjs', 'swap-b.test.mjs'],
    cases: [
      { id: 'ca', label: 'A', file: 'swap-a.test.mjs', casePath: ['A'] },
      { id: 'cb', label: 'B', file: 'swap-b.test.mjs', casePath: ['B'] },
    ],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: swapCheck.id });
  const swapRep = await waitDone(f, m.id);
  assert.notEqual(swapRep.verdict, 'verified');
  assert.equal(swapRep.history[0].recordedVerdict, 'check_changed');
  execFileSync('git', ['-C', dir, 'checkout', '--', 'swap-b.test.mjs']);
  await f.request('/steward/checks/' + swapCheck.id, { definitionVersion: 1, enabled: false });

  // #6 只改名称 PATCH 不得重新固定被削弱的基线
  const renameCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '原名', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['good.test.mjs'], cases: [{ id: 'c', label: 'ok', file: 'good.test.mjs', casePath: ['ok'] }],
  })).body;
  const origHash = renameCheck.baselineHashes['good.test.mjs'];
  writeFileSync(join(dir, 'good.test.mjs'), "import test from 'node:test'; test('ok', () => { /* weakened */ });\n");
  execFileSync('git', ['-C', dir, 'add', 'good.test.mjs']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'weaken']);
  const renamed = (await f.request('/steward/checks/' + renameCheck.id, { definitionVersion: 1, name: '新名' })).body;
  assert.equal(renamed.baselineHashes['good.test.mjs'], origHash, '改名绝不可重算并洗白基线');
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence?fresh=1')).body.verdict, 'check_changed');
  execFileSync('git', ['-C', dir, 'reset', '--hard', '-q', 'HEAD~1']);
  await f.request('/steward/checks/' + renameCheck.id, { definitionVersion: 2, enabled: false });

  // #7 目录型 artifactPaths（dist）、缺失产物、嵌套 Git 仓库 + 多检查不同 artifactPaths 同时通过
  const dirCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '目录产物检查', testFiles: ['good.test.mjs'], artifactPaths: ['dist'],
    cases: [{ id: 'c1', label: 'ok', file: 'good.test.mjs', casePath: ['ok'] }],
  })).body;
  const secondCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '独立产物检查', testFiles: ['good2.test.mjs'], artifactPaths: ['dist/b.js'],
    cases: [{ id: 'c2', label: 'ok2', file: 'good2.test.mjs', casePath: ['ok2'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: dirCheck.id });
  await waitDone(f, m.id);
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: secondCheck.id });
  const bothRep = await waitDone(f, m.id);
  assert.equal(bothRep.verdict, 'verified', '两个不同 artifactPaths 的检查应能同时通过');
  assert.match(bothRep.delivery.artifactHashes['dist'], /^dir:/);

  // 替换 dist/app.js 必须令目录产物检查失效；dist 内出现软链时 GET /evidence 不崩溃，且仍可直接停用该检查
  writeFileSync(join(dir, 'dist/app.js'), 'v2-replaced');
  assert.equal((await f.request('/steward/mandates/' + m.id + '/evidence?fresh=1')).body.verdict, 'stale');
  symlinkSync(join(dir, 'good.test.mjs'), join(dir, 'dist/bad-link.js'));
  const badArtRes = await f.request('/steward/mandates/' + m.id + '/evidence?fresh=1');
  assert.equal(badArtRes.status, 200, '产物目录含软链时抽屉不应整页报错崩溃');
  assert.equal(badArtRes.body.cannotAutoAccept, true);
  assert.ok(badArtRes.body.gaps.some(g => g.includes('产物校验异常')));
  assert.equal((await f.request('/steward/checks/' + dirCheck.id, { definitionVersion: 1, enabled: false })).status, 200, '产物目录异常时仍应允许停用检查');
  unlinkSync(join(dir, 'dist/bad-link.js'));
  await f.request('/steward/checks/' + secondCheck.id, { definitionVersion: 1, enabled: false });

  // 声明缺失产物必须为 incomplete（不得 verified）
  const missArtCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '缺失产物', testFiles: ['good.test.mjs'], artifactPaths: ['dist/not-built.js'],
    cases: [{ id: 'c', label: 'ok', file: 'good.test.mjs', casePath: ['ok'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: missArtCheck.id });
  const missArtRep = await waitDone(f, m.id);
  assert.equal(missArtRep.verdict, 'incomplete');
  assert.equal(missArtRep.cannotAutoAccept, true);
  await f.request('/steward/checks/' + missArtCheck.id, { definitionVersion: 1, enabled: false });

  // 嵌套 Git 仓库须被识别并在 gaps 标明不能自动验收
  const nestedDir = join(dir, 'nested-sub');
  mkdirSync(nestedDir, { recursive: true });
  initGitRepo(nestedDir, { 'x.js': 'export const x = 1;\n' });
  const cleanCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '嵌套仓测试', testFiles: ['good.test.mjs'],
    cases: [{ id: 'c', label: 'ok', file: 'good.test.mjs', casePath: ['ok'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: cleanCheck.id });
  const nestedRep = await waitDone(f, m.id);
  assert.notEqual(nestedRep.verdict, 'verified');
  assert.equal(nestedRep.cannotAutoAccept, true);
  assert.ok(nestedRep.gaps.some(g => g.includes('嵌套 Git 仓库')));
});

test('红队复核回归 #8/#10/#11/#12：列表多检查最差汇总不伪报 verified、FIFO 不卡死、detached 孙进程超时快速释放名额、在途撤权不泄露与并发幂等', async t => {
  const f = stewardFixture(t);
  const dir = f.projects[0].workspaceDir;
  initGitRepo(dir, {
    'fail.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; test('f', () => { assert.equal(1, 2); });`,
    'pass.test.mjs': `import test from 'node:test'; test('p', () => {});`,
    'detached-hang.test.mjs': `
import test from 'node:test';
import { spawn } from 'node:child_process';
test('挂起孙进程', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'inherit' });
  child.unref();
  await new Promise(r => setTimeout(r, 30000));
});
`,
  });

  // #10 命名管道（FIFO）不得阻塞事件循环
  const fifoPath = join(dir, 'trap.fifo');
  execFileSync('mkfifo', [fifoPath]);
  const t0 = performance.now();
  assert.throws(() => readSafeWorkspaceFile(dir, 'trap.fifo'), err => err.status === 400);
  assert.throws(() => hashSafeArtifactPath(dir, 'trap.fifo'), err => err.status === 400);
  assert.ok(performance.now() - t0 < 500, 'FIFO 检测必须立即报错而不阻塞');
  unlinkSync(fifoPath);

  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['armil'] });
  const s = f.seed('armil', '稳定性会话', '交卷。\n状态：完成');
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2, original: '稳定验收', requestId: randomUUID(),
  })).body;

  // #8 检查 A 失败后检查 B 通过：列表缓存仍报 failed，全部通过时不直接报 verified，删检查后报 cannot_auto_accept
  const ckA = (await f.post('/steward/checks', {
    projectId: 'armil', name: '检查A', testFiles: ['fail.test.mjs'],
    cases: [{ id: 'a', label: 'f', file: 'fail.test.mjs', casePath: ['f'] }],
  })).body;
  const ckB = (await f.post('/steward/checks', {
    projectId: 'armil', name: '检查B', testFiles: ['pass.test.mjs'],
    cases: [{ id: 'b', label: 'p', file: 'pass.test.mjs', casePath: ['p'] }],
  })).body;
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ckA.id });
  await waitDone(f, m.id);
  await f.post('/steward/mandates/' + m.id + '/verify', { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ckB.id });
  await waitDone(f, m.id);
  let listed = (await f.request('/steward/mandates')).body.items[0];
  assert.equal(listed.verification.verdict, 'failed', 'A 失败 B 通过时列表必须反映失败');

  await f.request('/steward/checks/' + ckA.id, { definitionVersion: 1, enabled: false });
  listed = (await f.request('/steward/mandates')).body.items[0];
  assert.notEqual(listed.verification.verdict, 'verified', '未实时核对工作区前列表不可直接报 verified');
  assert.match(listed.verification.oneLineSummary, /当前版本未核对/);

  // 并发相同 requestId 幂等返回，不抛 500
  const sameReq = randomUUID();
  const [r1, r2] = await Promise.all([
    f.post('/steward/mandates/' + m.id + '/verify', { requestId: sameReq, epoch: m.epoch, revision: m.revision, checkId: ckB.id }),
    f.post('/steward/mandates/' + m.id + '/verify', { requestId: sameReq, epoch: m.epoch, revision: m.revision, checkId: ckB.id }),
  ]);
  assert.ok([200, 202].includes(r1.status) && [200, 202].includes(r2.status));
  assert.equal(r1.body.id, r2.body.id);
  await waitDone(f, m.id);

  // 删除检查后列表不能残留旧通过状态
  await f.request('/steward/checks/' + ckB.id, undefined, f.admin, 'DELETE');
  listed = (await f.request('/steward/mandates')).body.items[0];
  assert.equal(listed.verification.verdict, 'cannot_auto_accept');

  // #11 detached 孙进程继承 stdio 时，超时必须在短宽限期内强制收尾并释放名额（不拖 30s）
  const hangCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '超时孙进程', testFiles: ['detached-hang.test.mjs'], timeoutMs: 1000,
    cases: [{ id: 'h', label: '挂起孙进程', file: 'detached-hang.test.mjs', casePath: ['挂起孙进程'] }],
  })).body;
  const startHang = performance.now();
  assert.equal((await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: hangCheck.id,
  })).status, 202);
  const hangRep = await waitDone(f, m.id);
  const elapsedHang = performance.now() - startHang;
  assert.ok(elapsedHang < 4500, `detached 孙进程超时收尾耗时过长：${elapsedHang.toFixed(0)}ms`);
  assert.equal(hangRep.history[0].timedOut, true);
  // 名额应立即释放，紧接发起新验证返回 202
  const ckPass2 = (await f.post('/steward/checks', {
    projectId: 'armil', name: '释放后检查', testFiles: ['pass.test.mjs'],
    cases: [{ id: 'p', label: 'p', file: 'pass.test.mjs', casePath: ['p'] }],
  })).body;
  assert.equal((await f.post('/steward/mandates/' + m.id + '/verify', {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ckPass2.id,
  })).status, 202);
  await waitDone(f, m.id);

  // 跨版复写旧要求 ID 返回 400（不抛 500）
  await f.request('/steward/mandates/' + m.id + '/requirements', {
    epoch: m.epoch, revision: m.revision,
    items: [{ id: 'rev1-fixed-id', label: '首版要求', kind: 'subjective' }],
  }, f.admin, 'PUT');
  const revised = (await f.post('/steward/mandates/' + m.id + '/control', {
    action: 'revise', requestId: randomUUID(), epoch: m.epoch, revision: m.revision, original: '第2版约定',
  })).body;
  const dupIdRes = await f.request('/steward/mandates/' + m.id + '/requirements', {
    epoch: revised.epoch, revision: revised.revision,
    items: [{ id: 'rev1-fixed-id', label: '沿用旧ID', kind: 'subjective' }],
  }, f.admin, 'PUT');
  assert.equal(dupIdRes.status, 400);

  // #12 在途读取期间改文件点 fresh=1 不并入旧请求；停用管家后在途与新请求均返回 404
  const origCap = f.local.captureStewardTreeAsync.bind(f.local);
  let capCount = 0;
  let releaseFirst;
  f.local.captureStewardTreeAsync = async (...args) => {
    capCount++;
    if (capCount === 1) await new Promise(r => { releaseFirst = r; });
    return origCap(...args);
  };
  const inFlightOld = f.request('/steward/mandates/' + m.id + '/evidence');
  for (let i = 0; i < 40 && !releaseFirst; i++) await new Promise(r => setTimeout(r, 15));
  assert.ok(releaseFirst);
  const freshRes = await f.request('/steward/mandates/' + m.id + '/evidence?fresh=1');
  assert.equal(freshRes.status, 200);
  assert.equal(capCount, 2, 'fresh=1 不得并入早先发起的在途请求');
  await f.request('/steward/settings', { version: 2, enabled: false });
  const afterDisable = await f.request('/steward/mandates/' + m.id + '/evidence');
  assert.equal(afterDisable.status, 404, '停用后新发起的 GET /evidence 不可并入旧请求');
  releaseFirst();
  const resInFlight = await inFlightOld;
  assert.equal(resInFlight.status, 404, '异步采集完成后须复查授权，在途停用不得返回 200');
  f.local.captureStewardTreeAsync = origCap;
});

test('复检 #2 回归：锁定内容 >64KB 启动后立即中止不抛出未捕获 EPIPE，核心进程保持存活可响应', async t => {
  const f = stewardFixture(t);
  const dir = f.projects[0].workspaceDir;
  const bigJson = JSON.stringify({ pad: 'x'.repeat(140 * 1024) });
  initGitRepo(dir, {
    'big-data.json': bigJson,
    'big-lock.test.mjs': `
import test from 'node:test';
import data from './big-data.json' with { type: 'json' };
test('大锁定文件', async () => {
  await new Promise(r => setTimeout(r, 1500));
  if (!data.pad) throw new Error('missing');
});
`,
  });
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['armil'] });
  const s = f.seed('armil', 'EPIPE回归', '交卷。\n状态：完成');
  const m = (await f.post('/steward/mandates', {
    workItemId: s.item.id, stageId: s.stage.id, attempt: 1, version: 2, original: '验证大文件立即中止', requestId: randomUUID(),
  })).body;
  const bigCheck = (await f.post('/steward/checks', {
    projectId: 'armil', name: '140KB锁定检查', testFiles: ['big-lock.test.mjs'], lockedFiles: ['big-data.json'],
    cases: [{ id: 'c', label: '大锁定文件', file: 'big-lock.test.mjs', casePath: ['大锁定文件'] }],
  })).body;

  let curEpoch = m.epoch;
  for (const delayMs of [0, 15, 45]) {
    const startRes = await f.post('/steward/mandates/' + m.id + '/verify', {
      requestId: randomUUID(), epoch: curEpoch, revision: m.revision, checkId: bigCheck.id,
    });
    assert.equal(startRes.status, 202);
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    const pauseRes = await f.post('/steward/mandates/' + m.id + '/control', {
      action: 'pause', requestId: randomUUID(), epoch: curEpoch, revision: m.revision,
    });
    assert.equal(pauseRes.status, 200);
    curEpoch = pauseRes.body.epoch;
    const ev = await waitDone(f, m.id);
    assert.equal(ev.history[0].state, 'aborted');
    const resumeRes = await f.post('/steward/mandates/' + m.id + '/control', {
      action: 'resume', requestId: randomUUID(), epoch: curEpoch, revision: m.revision,
    });
    assert.equal(resumeRes.status, 200);
    curEpoch = resumeRes.body.epoch;
  }
  assert.equal((await f.request('/health')).status, 200, '多次立即中止后核心仍正常响应');
});
