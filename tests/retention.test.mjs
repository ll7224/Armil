import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { RetentionService } from '../src/task-center/retention.ts';
import { readStageLog, stageLogPath } from '../src/task-center/docker-executor.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const DAY = 86_400_000;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

/** 假代码平台：记录评论、关闭与删除分支；可以让下一次关闭失败（模拟评论后、关闭前崩溃） */
function fakeHost() {
  const prs = new Map();
  const calls = { comments: [], closes: 0, deletes: [] };
  let failNextClose = false;
  return {
    prs, calls,
    failNextClose() { failNextClose = true; },
    async getPullRequest(_repo, number) { return { ...prs.get(number) }; },
    async commentOnPullRequest(_repo, number, body) { calls.comments.push({ number, body }); },
    async closePullRequest(_repo, number) {
      if (failNextClose) { failNextClose = false; throw new Error('网络中断'); }
      calls.closes++;
      prs.get(number).state = 'closed';
    },
    async deleteBranch(_repo, branch) { calls.deletes.push(branch); },
  };
}

function harness(t, retention = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'retention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  mkdirSync(source);
  git(source, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(source, 'app.js'), 'console.log(1);\n');
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'init');

  const dataDir = join(dir, 'data');
  const config = parseTaskCenterConfig({
    dataDir,
    projects: [{ id: 'demo', name: 'demo', workspaceDir: source, repository: { owner: 'acme', repo: 'demo' } }],
    retention,
  }, dir);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  let clock = Date.parse('2026-10-23T08:00:00Z');
  const store = new TaskStore(db, () => clock);
  const workspaces = new GitWorkspaces(dataDir);
  const host = fakeHost();
  const service = new RetentionService({
    store, workspaces, codeHost: host, projects: config.projects, retention: config.retention, dataDir, now: () => clock,
  });

  /** 工作项在 Worker 里提交过代码（一个 worktree） */
  const withCode = async item => {
    const ws = await workspaces.prepare('demo', source, 'HEAD', item.id, 'a1');
    writeFileSync(join(ws.worktree, 'feature.js'), 'export const x = 1;\n');
    git(ws.worktree, 'add', '.');
    git(ws.worktree, 'commit', '--quiet', '-m', '加功能');
    return ws;
  };
  /** 正常完成一个独立测试工作项 */
  const completed = () => {
    const item = store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: '完成的', goal: 'g' });
    for (const stage of store.listStageTasks(item.id)) {
      store.claimStage(stage.id, 'core', 90_000);
      store.completeStage(stage.id, 'core', 'ok');
    }
    return store.getWorkItem(item.id);
  };
  /** 方案审核被管理员停止的工作项，带一个打开中的草稿 PR */
  const stopped = (number = 7) => {
    const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: '停止的', goal: 'g' });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000);
    const { gate } = store.submitPlan({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, content: 'plan' });
    store.setPullRequest(item.id, { number, url: `https://gh/pull/${number}`, branch: `agent-os/${item.id}`, headSha: 'h' });
    host.prs.set(number, { number, state: 'open', merged: false, draft: true, headSha: 'h' });
    store.markNeedsAttention(stage.id, 'core', '待方案审核');
    store.decideGate(gate.id, 'stopped', 'admin', '方向不对');
    return store.getWorkItem(item.id);
  };
  return {
    db, dir, dataDir, store, workspaces, host, service, config, withCode, completed, stopped,
    advance: ms => { clock += ms; }, get now() { return clock; },
  };
}

test('stopping a task closes its PR with an explanation; the branch is deleted after 7 days', async t => {
  const h = harness(t);
  const item = h.stopped();
  assert.equal(item.status, 'failed');
  assert.equal(item.stopReason, '管理员停止了任务：方向不对');

  let report = await h.service.sweep();
  assert.deepEqual(report.done, [`close_pr:${item.id}`]);
  assert.equal(h.host.prs.get(7).state, 'closed');
  assert.equal(h.host.calls.comments.length, 1);
  assert.match(h.host.calls.comments[0].body, /原因：管理员停止了任务：方向不对[\s\S]*保留 7 天后删除/);
  assert.equal(h.store.getCleanup(`delete_branch:${item.id}`).status, 'pending');

  h.advance(6 * DAY);
  await h.service.sweep();
  assert.deepEqual(h.host.calls.deletes, []);
  h.advance(DAY + 1);
  report = await h.service.sweep();
  assert.deepEqual(report.done, [`delete_branch:${item.id}`]);
  assert.deepEqual(h.host.calls.deletes, [`agent-os/${item.id}`]);

  // 重复执行不会再动外部系统
  await h.service.sweep();
  assert.deepEqual([h.host.calls.comments.length, h.host.calls.closes, h.host.calls.deletes.length], [1, 1, 1]);
});

test('cleanups are keyed by business key and replay safely after a crash', async t => {
  const h = harness(t, { branchDays: 0 });
  const item = h.stopped();
  h.host.failNextClose();
  let report = await h.service.sweep();
  assert.deepEqual(report.failed.map(f => f.key), [`close_pr:${item.id}`]);
  assert.equal(h.store.getCleanup(`close_pr:${item.id}`).attempts, 1);
  assert.match(h.store.getCleanup(`close_pr:${item.id}`).lastError, /网络中断/);

  report = await h.service.sweep();
  assert.ok(report.done.includes(`close_pr:${item.id}`));
  assert.equal(h.host.calls.comments.length, 1, 'the explanation is not posted twice');
  assert.equal(h.host.calls.closes, 1);

  assert.deepEqual(h.host.calls.deletes, [`agent-os/${item.id}`]);

  // 核心重启：新的清理服务重新登记、重新扫描，不产生第二条记录，也不再动外部系统
  const restarted = new RetentionService({
    store: h.store, workspaces: h.workspaces, codeHost: h.host, projects: h.config.projects, retention: h.config.retention, dataDir: h.dataDir, now: () => h.now,
  });
  report = await restarted.sweep();
  assert.deepEqual([report.done, report.failed], [[], []]);
  assert.equal(h.store.listCleanups({ workItemId: item.id }).length, 2);
  assert.deepEqual([h.host.calls.comments.length, h.host.calls.closes, h.host.calls.deletes.length], [1, 1, 1]);
});

test('merged PRs are never closed and a reopened PR keeps its branch', async t => {
  const h = harness(t);
  const merged = h.stopped(1);
  h.host.prs.get(1).merged = true;
  const reopened = h.stopped(2);
  await h.service.sweep();
  assert.equal(h.host.prs.get(1).state, 'open');
  assert.match(h.store.getCleanup(`close_pr:${merged.id}`).result.skipped, /已合并/);
  assert.equal(h.host.prs.get(2).state, 'closed');
  // 有人在保留期内重新打开了 PR
  h.host.prs.get(2).state = 'open';
  h.advance(8 * DAY);
  await h.service.sweep();
  assert.deepEqual(h.host.calls.deletes, []);
  assert.match(h.store.getCleanup(`delete_branch:${reopened.id}`).result.skipped, /重新打开/);
  assert.match(h.store.getCleanup(`delete_branch:${merged.id}`).result.skipped, /已合并/);
});

test('worktrees are removed 3 days after the task ends, and the diff summary stays viewable', async t => {
  const h = harness(t);
  const item = h.completed();
  await h.withCode(item);
  await h.service.sweep();
  assert.ok(existsSync(h.workspaces.worktreeDir(item.id)), 'kept during the retention window');
  const summary = h.store.getDiffSummary(item.id);
  assert.deepEqual(summary.commits.map(c => c.subject), ['加功能']);
  assert.deepEqual(summary.files, [{ status: 'A', path: 'feature.js' }]);
  assert.match(summary.stat, /feature\.js \| 1 \+/);

  h.advance(3 * DAY + 1);
  await h.service.sweep();
  assert.ok(!existsSync(h.workspaces.worktreeDir(item.id)));
  assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: h.workspaces.mirrorPath('demo'), encoding: 'utf8' }).trim().split('\n').length, 1);

  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: h.config.projects, ledger: new UsageLedger(h.db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/work-items/${item.id}`, { headers: { authorization: `Bearer ${token}` } });
  const detail = WorkItemDetailSchema.parse(await res.json());
  assert.equal(detail.diffSummary.head, summary.head);
  assert.deepEqual(detail.cleanups.map(c => [c.kind, c.status]), [['remove_worktrees', 'done']]);
  assert.ok(detail.endedAt);
});

test('over the disk limit, worktrees of the earliest-ended tasks go first; running tasks are untouched', async t => {
  const h = harness(t, { worktreeDiskLimitGb: 1e-12 });
  const first = h.completed();
  await h.withCode(first);
  h.advance(1000);
  const second = h.completed();
  await h.withCode(second);
  const running = h.store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: '进行中', goal: 'g' });
  await h.withCode(running);

  const report = await h.service.sweep();
  assert.deepEqual(report.early, [first.id, second.id]);
  assert.ok(!existsSync(h.workspaces.worktreeDir(first.id)));
  assert.ok(existsSync(h.workspaces.worktreeDir(running.id)));
  assert.ok(h.store.getDiffSummary(first.id), 'the summary is saved before an early removal too');
});

test('logs of finished stages are compressed and deleted after 30 days', async t => {
  const h = harness(t);
  const item = h.completed();
  const [stage] = h.store.listStageTasks(item.id);
  const path = stageLogPath(h.dataDir, stage.id, 1);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '{"type":"result"}\n');
  const old = new Date(h.now - DAY);
  utimesSync(path, old, old);

  let report = await h.service.sweep();
  assert.equal(report.compressedLogs, 1);
  assert.ok(!existsSync(path) && existsSync(`${path}.gz`));
  assert.deepEqual(await readStageLog(h.dataDir, stage), { attempt: 1, text: '{"type":"result"}\n' });

  h.advance(29 * DAY);
  report = await h.service.sweep();
  assert.equal(report.deletedLogs, 0);
  h.advance(2 * DAY);
  report = await h.service.sweep();
  assert.equal(report.deletedLogs, 1);
  assert.ok(!existsSync(join(path, '..')));
});

test('one database snapshot per day, never more than the retention limit', async t => {
  const h = harness(t, { snapshotKeep: 3 });
  await h.service.sweep();
  await h.service.sweep();
  const dir = join(h.dataDir, 'snapshots');
  assert.equal(readdirSync(dir).length, 1, 'only one snapshot per day');
  for (let day = 0; day < 5; day++) {
    h.advance(DAY);
    await h.service.sweep();
  }
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['task-center-2026-10-26.db', 'task-center-2026-10-27.db', 'task-center-2026-10-28.db']);
  // 快照是可打开的完整数据库
  const { db } = openDatabase(join(dir, files.at(-1)));
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM work_items').get());
  db.close();
});

test('manual stop of a blocked task reuses PR cleanup and branch retention', async t => {
  const h = harness(t);
  const item = h.store.createWorkItem({ projectId: 'demo', template: 'development', title: '受阻任务', goal: 'g' });
  const [stage] = h.store.listStageTasks(item.id);
  h.store.claimStage(stage.id, 'core', 90000);
  h.store.markNeedsAttention(stage.id, 'core', '预算不足');
  h.store.setPullRequest(item.id, { number: 77, url: 'https://gh/pull/77', branch: `agent-os/${item.id}`, headSha: 'h' });
  h.host.prs.set(77, { number: 77, state: 'open', merged: false, draft: true, headSha: 'h' });
  h.store.controlWorkItem(item.id, 'stop', { stageId: stage.id, attempt: 1, note: '不再推进' }, 'admin');
  await h.service.sweep();
  assert.equal(h.host.prs.get(77).state, 'closed');
  assert.equal(h.host.calls.comments.length, 1);
  assert.equal(h.store.getCleanup(`delete_branch:${item.id}`).status, 'pending');
  h.advance(7 * DAY + 1);
  await h.service.sweep();
  assert.deepEqual(h.host.calls.deletes, [`agent-os/${item.id}`]);
});

test('retention does not schedule worktree deletion if a failed task resumes while diff is collected', async t => {
  const h = harness(t);
  const item = h.store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: 'retry', goal: 'g' });
  const [stage] = h.store.listStageTasks(item.id);
  h.store.claimStage(stage.id, 'core', 90000);
  h.store.failStage(stage.id, 'core', 'failed');
  await h.withCode(item);
  const record = h.service.recordDiff.bind(h.service);
  h.service.recordDiff = async current => {
    await record(current);
    h.store.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 1 }, 'admin');
  };
  await h.service.sweep();
  assert.equal(h.store.getWorkItem(item.id).status, 'running');
  assert.equal(h.store.getCleanup(`remove_worktrees:${item.id}`), undefined);
  assert.ok(existsSync(h.workspaces.worktreeDir(item.id)));
});

test('the Claude Code session records kept for resuming (PC-07) go with the worktrees', async t => {
  const h = harness(t);
  const item = h.completed();
  await h.withCode(item);
  const sessions = join(h.dataDir, 'sessions', item.id, 'claude', 'projects', '-wt');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'session.jsonl'), '{"tool_result":"可能含仓库内容"}\n');
  await h.service.sweep();
  assert.ok(existsSync(sessions), 'kept during the retention window, so a blocked task can still be resumed');
  h.advance(3 * DAY + 1);
  await h.service.sweep();
  assert.ok(!existsSync(join(h.dataDir, 'sessions', item.id)));
  assert.equal(h.store.getCleanup(`remove_worktrees:${item.id}`).result.sessionsRemoved, true);
});

test('cockpit work-item attachments go with the worktrees', async t => {
  const h = harness(t);
  const item = h.completed();
  await h.withCode(item);
  const attachments = join(h.dataDir, 'attachments', 'work-items', item.id);
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(attachments, 'deadbeef-shot.png'), 'png\n');
  await h.service.sweep();
  assert.ok(existsSync(attachments), 'kept during the worktree retention window');
  h.advance(3 * DAY + 1);
  await h.service.sweep();
  assert.ok(!existsSync(attachments));
  assert.equal(h.store.getCleanup(`remove_worktrees:${item.id}`).result.attachmentsRemoved, true);
});

test('stray files in logs root or subdirectories in stage logs do not block log rotation or daily snapshots', async t => {
  const h = harness(t);
  const item = h.completed();
  const [stage] = h.store.listStageTasks(item.id);
  const path = stageLogPath(h.dataDir, stage.id, 1);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '{"type":"result"}\n');
  const old = new Date(h.now - DAY);
  utimesSync(path, old, old);

  // 普通文件既可能排在 UUID 目录前（如 .DS_Store），也可能排在后面（如 task-center.log）
  writeFileSync(join(h.dataDir, 'logs', '.DS_Store'), 'finder\n');
  writeFileSync(join(h.dataDir, 'logs', 'task-center.log'), 'lock error\n');
  // 阶段日志目录内若出现意外子目录也不应中断轮转
  mkdirSync(join(path, '..', 'nested.log'), { recursive: true });

  const report = await h.service.sweep();
  assert.equal(report.compressedLogs, 1);
  assert.ok(!existsSync(path) && existsSync(`${path}.gz`));
  assert.equal(report.snapshot, 'task-center-2026-10-23.db');
  assert.ok(existsSync(join(h.dataDir, 'snapshots', 'task-center-2026-10-23.db')));
  // 未知文件原样保留，不误删
  assert.ok(existsSync(join(h.dataDir, 'logs', 'task-center.log')));
  assert.ok(existsSync(join(path, '..', 'nested.log')));
});

test('an unexpected failure in log rotation still reports the error without blocking daily database snapshots', async t => {
  const h = harness(t);
  const errors = [];
  const isolated = new RetentionService({
    store: h.store, workspaces: h.workspaces, codeHost: h.host, projects: h.config.projects,
    retention: h.config.retention, dataDir: h.dataDir, now: () => h.now, onError: error => errors.push(error),
  });
  isolated.rotateLogs = async () => { throw new Error('disk io error'); };

  const report = await isolated.sweep();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /disk io error/);
  assert.equal(report.snapshot, 'task-center-2026-10-23.db');
  assert.ok(existsSync(join(h.dataDir, 'snapshots', 'task-center-2026-10-23.db')));

  // 未提供 onError 时，仍会先完成后续步骤，再将错误抛给调用方（不静默吞错）
  h.advance(DAY);
  h.service.rotateLogs = async () => { throw new Error('second io error'); };
  await assert.rejects(() => h.service.sweep(), /second io error/);
  assert.ok(existsSync(join(h.dataDir, 'snapshots', 'task-center-2026-10-24.db')));
});

test('ops health ignores non-snapshot files such as .DS_Store when checking snapshot age and count', async t => {
  const h = harness(t);
  const snapshotsDir = join(h.dataDir, 'snapshots');
  mkdirSync(snapshotsDir, { recursive: true });
  const staleSnapshot = join(snapshotsDir, 'task-center-2026-10-20.db');
  writeFileSync(staleSnapshot, 'placeholder');
  const staleTime = new Date(Date.now() - 48 * 3_600_000);
  utimesSync(staleSnapshot, staleTime, staleTime);
  // 刚写入的杂项文件不能掩盖过期快照，也不应计入快照份数
  writeFileSync(join(snapshotsDir, '.DS_Store'), 'finder');

  const configPath = join(h.dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    dataDir: h.dataDir,
    projects: [{ id: 'demo', name: 'demo', workspaceDir: join(h.dir, 'source') }],
  }));

  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, ['--import', 'tsx', resolve('scripts/ops/health.ts'), '--json'], {
      env: { PATH: process.env.PATH, HOME: h.dir, DOTENV_CONFIG_PATH: join(h.dir, 'none.env'), TASK_CENTER_CONFIG: configPath },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // 核心未启动时 health.ts 退出码为 1，但仍会输出完整 JSON 检查结果
    stdout = String(error.stdout ?? '');
  }
  const checks = JSON.parse(stdout);
  const snapshotCheck = checks.find(c => c.name === '每日快照');
  assert.ok(snapshotCheck, 'snapshot check is present');
  assert.equal(snapshotCheck.level, 'warn');
  assert.match(snapshotCheck.detail, /共 1 份/);
});
