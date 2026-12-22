import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { RetentionService } from '../src/task-center/retention.ts';
import { readStageLog, stageLogPath } from '../src/task-center/stage-logs.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

const DAY = 86_400_000;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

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
    projects: [{ id: 'demo', name: 'demo', workspaceDir: source }],
    retention,
  }, dir);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  let clock = Date.parse('2026-10-23T08:00:00Z');
  const store = new TaskStore(db, () => clock);
  const service = new RetentionService({
    store, projects: config.projects, retention: config.retention, dataDir, now: () => clock,
  });

  const completed = () => {
    const item = store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: '完成的', goal: 'g' });
    for (const stage of store.listStageTasks(item.id)) {
      store.claimStage(stage.id, 'core', 90_000);
      store.completeStage(stage.id, 'core', 'ok');
    }
    return store.getWorkItem(item.id);
  };
  return {
    db, dir, dataDir, store, service, config, completed,
    advance: ms => { clock += ms; }, get now() { return clock; },
  };
}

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
  const { db } = openDatabase(join(dir, files.at(-1)));
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM work_items').get());
  db.close();
});

test('ended work item session directories and attachments are cleaned after the retention window', async t => {
  const h = harness(t);
  const item = h.completed();
  const sessions = join(h.dataDir, 'sessions', item.id, 'claude', 'projects', '-wt');
  const attachments = join(h.dataDir, 'attachments', 'work-items', item.id);
  mkdirSync(sessions, { recursive: true });
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(sessions, 'session.jsonl'), '{"tool_result":"kept"}\n');
  writeFileSync(join(attachments, 'deadbeef-shot.png'), 'png\n');

  await h.service.sweep();
  assert.ok(existsSync(sessions), 'kept during the retention window');
  assert.ok(existsSync(attachments), 'kept during the retention window');

  h.advance(3 * DAY + 1);
  await h.service.sweep();
  assert.ok(!existsSync(join(h.dataDir, 'sessions', item.id)));
  assert.ok(!existsSync(attachments));
  const rec = h.store.getCleanup(`remove_worktrees:${item.id}`);
  assert.equal(rec.status, 'done');
  assert.equal(rec.result.sessionsRemoved, true);
  assert.equal(rec.result.attachmentsRemoved, true);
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

  writeFileSync(join(h.dataDir, 'logs', '.DS_Store'), 'finder\n');
  writeFileSync(join(h.dataDir, 'logs', 'task-center.log'), 'lock error\n');
  mkdirSync(join(path, '..', 'nested.log'), { recursive: true });

  const report = await h.service.sweep();
  assert.equal(report.compressedLogs, 1);
  assert.ok(!existsSync(path) && existsSync(`${path}.gz`));
  assert.equal(report.snapshot, 'task-center-2026-10-23.db');
  assert.ok(existsSync(join(h.dataDir, 'snapshots', 'task-center-2026-10-23.db')));
  assert.ok(existsSync(join(h.dataDir, 'logs', 'task-center.log')));
  assert.ok(existsSync(join(path, '..', 'nested.log')));
});

test('an unexpected failure in log rotation still reports the error without blocking daily database snapshots', async t => {
  const h = harness(t);
  const errors = [];
  const isolated = new RetentionService({
    store: h.store, projects: h.config.projects,
    retention: h.config.retention, dataDir: h.dataDir, now: () => h.now, onError: error => errors.push(error),
  });
  isolated.rotateLogs = async () => { throw new Error('disk io error'); };

  const report = await isolated.sweep();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /disk io error/);
  assert.equal(report.snapshot, 'task-center-2026-10-23.db');
  assert.ok(existsSync(join(h.dataDir, 'snapshots', 'task-center-2026-10-23.db')));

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
    stdout = String(error.stdout ?? '');
  }
  const checks = JSON.parse(stdout);
  const snapshotCheck = checks.find(c => c.name === '每日快照');
  assert.ok(snapshotCheck, 'snapshot check is present');
  assert.equal(snapshotCheck.level, 'warn');
  assert.match(snapshotCheck.detail, /共 1 份/);
});
