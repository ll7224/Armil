import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';

test('backups restore nested data and rotate only completed backups, never after a failed export', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-os-backup-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const file = join(dataDir, 'task-center.db');
  openDatabase(file).db.close();
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ dataDir, projects: [{ id: 'p', name: 'p', workspaceDir: root }] }));
  const write = (relative, contents) => {
    const path = join(dataDir, relative);
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, contents);
  };
  write('worktree-recovery/t1/worktree/fixture.db', 'kept database');
  write('worktree-recovery/t1/worktree/snapshots/note.txt', 'kept snapshot');
  write('snapshots/core.db', 'separate core snapshot');
  write('backup-v31-123456.db', 'separate migration copy');
  write('desktop-setup.json', JSON.stringify({ revision: 'fixture', connections: [], projects: [], agents: [], secrets: {} }));
  const run = (...args) => execFileSync(process.execPath, ['--import', 'tsx', resolve('scripts/ops/backup.ts'), ...args], {
    env: { PATH: process.env.PATH, HOME: root, DOTENV_CONFIG_PATH: join(root, 'does-not-exist.env'), TASK_CENTER_CONFIG: config }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const full = join(root, 'migration-copy');
  run('--out', full, '--with-data');
  const restored = join(root, 'restore');
  mkdirSync(restored);
  execFileSync('tar', ['-xzf', join(full, 'data.tar.gz'), '-C', restored]);
  assert.equal(readFileSync(join(restored, 'worktree-recovery/t1/worktree/fixture.db'), 'utf8'), 'kept database');
  assert.equal(readFileSync(join(restored, 'worktree-recovery/t1/worktree/snapshots/note.txt'), 'utf8'), 'kept snapshot');
  assert.ok(existsSync(join(restored, 'desktop-setup.json')));
  for (const name of ['snapshots', 'task-center.db', 'backup-v31-123456.db']) assert.equal(existsSync(join(restored, name)), false);

  const backups = join(root, 'rotation');
  const unrelated = '2018-01-01T00-00-00-000Z';
  mkdirSync(join(backups, unrelated), { recursive: true });
  writeFileSync(join(backups, unrelated, 'notes.txt'), 'leave alone');
  run('--root', backups, '--keep', '1');
  const previous = readdirSync(backups).find(name => name !== unrelated);
  const metadata = JSON.parse(readFileSync(join(backups, previous, 'manifest.json'), 'utf8'));
  assert.match(metadata.desktopSetup, /未包含/);
  run('--root', backups, '--keep', '1');
  assert.equal(existsSync(join(backups, previous)), false);
  const beforeFailure = readdirSync(backups);
  writeFileSync(file, 'not sqlite');
  assert.throws(() => run('--root', backups, '--keep', '1'), /not a database/);
  assert.deepEqual(readdirSync(backups), beforeFailure);
  assert.equal(readFileSync(join(backups, unrelated, 'notes.txt'), 'utf8'), 'leave alone');
});

test('a copy that fails the integrity check is not published and the staging directory is removed', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-os-backup-integrity-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const file = join(dataDir, 'task-center.db');
  openDatabase(file).db.close();
  // 造一个 VACUUM INTO 照样复制、但完整性检查不通过的数据库：索引按 a 建好后，把它的定义改成按 b
  const db = new DatabaseSync(file, { defensive: false });
  try {
    db.exec("CREATE TABLE corrupt_fixture(a, b); CREATE INDEX corrupt_fixture_i ON corrupt_fixture(a); INSERT INTO corrupt_fixture VALUES (1, 20), (2, 10), (3, 5);");
    db.exec("PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql = 'CREATE INDEX corrupt_fixture_i ON corrupt_fixture(b)' WHERE name = 'corrupt_fixture_i'; PRAGMA writable_schema=OFF;");
  } catch (error) {
    t.skip(`这个 Node 版本的 node:sqlite 不能关闭 defensive，造不出损坏的索引：${error.message}`);
    return;
  } finally { db.close(); }
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ dataDir, projects: [{ id: 'p', name: 'p', workspaceDir: root }] }));
  const backups = join(root, 'backups');
  mkdirSync(backups);
  const out = join(backups, 'manual');
  assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', resolve('scripts/ops/backup.ts'), '--out', out], {
    env: { PATH: process.env.PATH, HOME: root, DOTENV_CONFIG_PATH: join(root, 'does-not-exist.env'), TASK_CENTER_CONFIG: config }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), error => /数据库完整性检查失败：.*missing from index/.test(String(error.stderr)));
  assert.equal(existsSync(out), false, 'the backup is not published');
  assert.deepEqual(readdirSync(backups), [], 'no .backup-* staging directory is left behind');
});
