import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { StewardChecks } from '../src/task-center/steward/checks.ts';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { stewardFixture } from './helpers/steward.mjs';

test('v79 已启用时仅迁移可读范围，反复勾选、改名不重置代次，停用不保留写权', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-v79-'));
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 79)) old.exec(m.sql);
  old.exec('PRAGMA user_version = 79; UPDATE steward_settings SET enabled=1,version=5');
  old.prepare('INSERT INTO steward_grants VALUES(?,?)').run('one', canonicalizeDirectory(dir));
  old.close();
  const {db,backupPath} = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }); });
  assert.ok(existsSync(backupPath));
  const p = new StewardPreferences(new TaskStore(db), () => [{id:'one',workspaceDir:dir}], canonicalizeDirectory);
  assert.deepEqual(p.read(), { enabled:true, version:5, projectIds:['one'], displayName:'管家', iconId:'bow' });
  assert.equal(p.generation('one','manage'),undefined);
  assert.equal(p.generation('one','outbound'),undefined);
  const first = p.generation('one','read');
  p.patch({version:5,projectIds:['one'],manageProjectIds:['one']});
  const managed = p.generation('one','manage');
  assert.ok(managed);
  p.patch({version:6,displayName:'小满'});
  assert.equal(p.generation('one','read'),first);
  assert.equal(p.generation('one','manage'),managed);
  assert.throws(()=>p.patch({version:7,outboundProjectIds:['one']}), {status:409});
  p.patch({version:7,enabled:false});
  assert.equal(p.patch({version:8,enabled:true}).manageProjectIds,undefined);
  p.patch({version:9,projectIds:[]});
  p.patch({version:10,projectIds:['one']});
  assert.notEqual(p.generation('one','read'),first);
});

test('无读取行也会撤权；转发的管理员请求无入口、无管家操作或标记', async t => {
  const f = stewardFixture(t);
  f.db.prepare("INSERT INTO steward_access(project_id,canonical_dir,purpose) VALUES(?,?,'manage')")
    .run('desk',canonicalizeDirectory(f.projects[2].workspaceDir));
  f.db.prepare("INSERT INTO steward_dispatch_access(project_id,canonical_dir,allowed_engines_json,updated_at) VALUES(?,?,'[]','test')")
    .run('relay',canonicalizeDirectory(f.projects[1].workspaceDir));
  const version = () => f.db.prepare('SELECT version FROM steward_settings').get().version;
  const before = version();
  f.registry.hideProject('relay');
  assert.equal(version(),before+1);
  assert.equal(f.db.prepare('SELECT * FROM steward_dispatch_access').get(),undefined);
  f.registry.addLocalProject(f.projects[1].workspaceDir);
  f.registry.hideProject('desk');
  f.registry.addLocalProject(f.projects[2].workspaceDir);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM steward_access').get().n,0);
  const url = await f.listen();
  for (const key of ['forwarded','x-forwarded-for','x-real-ip','cf-connecting-ip','x-client-ip','true-client-ip','tailscale-user-login']) {
    const read = path => fetch(url + '/api/v1/' + path,{headers:{[key]:'proxy',authorization:'Bearer ' + f.admin}});
    assert.equal((await (await read('health')).json()).capabilities.steward,undefined);
    assert.equal((await read('steward/settings')).status,403);
    assert.equal((await read('steward/messages')).status,403);
    assert.equal((await (await read('cockpit?view=sidebar')).json()).stewardChange,undefined);
  }
});

test('v76 升级备份，显示偏好和范围重启保留，配置移走再加回不复活', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-upgrade-'));
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 76)) old.exec(m.sql);
  old.exec('PRAGMA user_version = 76');
  old.close();
  const first = openDatabase(path);
  assert.ok(existsSync(first.backupPath));
  const scope = [{ id: 'old', workspaceDir: dir }];
  const prefs = db => new StewardPreferences(new TaskStore(db), () => scope, canonicalizeDirectory);
  const p = prefs(first.db);
  assert.deepEqual(p.read(), { enabled: false, projectIds: [], version: 1, displayName: '管家', iconId: 'bow' });
  p.patch({ version: 1, enabled: true, projectIds: ['old'], displayName: ' 小满 ', iconId: 'rabbit' });
  first.db.close();
  const { db } = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(prefs(db).read(), { enabled: true, projectIds: ['old'], version: 2, displayName: '小满', iconId: 'rabbit' });
  const project = scope.pop();
  prefs(db);
  scope.push(project);
  assert.deepEqual(prefs(db).read().projectIds, []);
});

test('范围绑定项目和规范目录；隐去、同 ID 恢复、换目录再换回、旧页面 PATCH', t => {
  const f = stewardFixture(t);
  const { registry, root, store } = f;
  const prefs = new StewardPreferences(store, () => registry.activeCockpitProjects(), canonicalizeDirectory);
  const initial = prefs.patch({ version: 1, enabled: true, projectIds: ['armil', 'desk'] });
  const alias = join(root, 'alias');
  symlinkSync(f.projects[0].workspaceDir, alias);
  registry.updateProject('armil', { name: '别名', workspaceDir: alias });
  registry.reorderProjects(['desk', 'relay', 'armil']);
  assert.deepEqual(prefs.read(), initial);
  registry.hideProject('desk');
  const restored = registry.addLocalProject(f.projects[2].workspaceDir);
  assert.equal(restored.status, 'restored');
  assert.deepEqual(prefs.read().projectIds, ['armil']);
  assert.throws(() => prefs.patch({ version: initial.version, projectIds: ['armil','desk'] }), { status: 409 });
  const moved = join(root, 'elsewhere');
  mkdirSync(moved);
  registry.updateProject('armil', { workspaceDir: moved });
  registry.updateProject('armil', { workspaceDir: alias });
  assert.deepEqual(prefs.read().projectIds, []);
  const events = store.listEventsAfter(0).filter(e => e.type === 'steward.settings.updated');
  assert.deepEqual(events.map(e => e.payload), [{ version: 2 }, { version: 3 }, { version: 4 }]);
});

test('撤权事件写入失败与项目变更一起回滚；显示字段不改权限', t => {
  const f = stewardFixture(t);
  const p = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);
  const saved = p.patch({ version: 1, enabled: true, projectIds: ['desk'] });
  const name = '🐇'.repeat(16);
  const named = p.patch({ version: saved.version, displayName: name, iconId: 'joint' });
  assert.deepEqual(named, { ...saved, version: 3, displayName: name, iconId: 'joint' });
  for (const data of [{ displayName: '' }, { displayName: '  ' }, { displayName: name+'a' }, { displayName: 'a\u202eb' },
    { iconId: 'https://example.invalid' }, { execute: true }, { projectIds: ['missing'] }]) {
    assert.throws(() => p.patch({ version: named.version, ...data }));
  }
  f.db.exec(`CREATE TRIGGER fail_steward BEFORE INSERT ON events WHEN NEW.type='steward.settings.updated'
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`);
  assert.throws(() => f.registry.hideProject('desk'), /test rollback/);
  f.registry.reload();
  assert.ok(f.registry.getById('desk'));
  assert.deepEqual(p.read(), named);
});

test('v80→v82 升级备份；先取消勾选再隐藏项目、停用再启用，旧受信检查定义均不复活且不阻断隐藏', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-v80-'));
  const path = join(dir, 'v80.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 80)) old.exec(m.sql);
  old.exec('PRAGMA user_version = 80; UPDATE steward_settings SET enabled=1,version=3');
  old.prepare("INSERT INTO steward_access(project_id,canonical_dir,purpose) VALUES(?,?,'read')").run('repo', canonicalizeDirectory(dir));
  old.close();
  const { db, backupPath } = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.ok(existsSync(backupPath));

  const f = stewardFixture(t);
  const repoDir = f.projects[1].workspaceDir;
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@example.invalid']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'T']);
  const testCode = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('已答不再问', () => assert.equal(1, 1));\n";
  writeFileSync(join(repoDir, 'check.test.mjs'), testCode);
  execFileSync('git', ['-C', repoDir, 'add', 'check.test.mjs']);
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'pin']);

  const prefs = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);
  const checks = new StewardChecks(f.store, prefs, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);
  prefs.patch({ version: 1, enabled: true, projectIds: ['relay'], manageProjectIds: ['relay'] });

  // 修改工作区文件后，默认 git_ref 仍锁起点提交；取 working_tree 须先显式确认差异
  writeFileSync(join(repoDir, 'check.test.mjs'), testCode + '// modified\n');
  assert.throws(() => checks.create({
    projectId: 'relay', name: '工作区未确认', testFiles: ['check.test.mjs'],
    cases: [{ id: 'c1', label: '已答不再问', file: 'check.test.mjs', casePath: ['已答不再问'] }],
    baselineSource: 'working_tree',
  }), { status: 409 });

  const pinned = checks.create({
    projectId: 'relay', name: '重启恢复', testFiles: ['check.test.mjs'],
    cases: [{ id: 'c1', label: '已答不再问', file: 'check.test.mjs', casePath: ['已答不再问'] }],
    baselineSource: 'git_ref',
  });
  assert.equal(pinned.isolationLevel, 'isolated_blackbox');
  assert.equal(checks.list('relay').items.length, 1);

  // 停用再启用，旧检查定义被触发器清理、不会复活
  prefs.patch({ version: 2, enabled: false });
  prefs.patch({ version: 3, enabled: true, projectIds: ['relay'], manageProjectIds: ['relay'] });
  assert.equal(checks.list('relay').items.length, 0);

  // 重新固定后，即使已有证据记录（无外键）且先取消勾选再隐藏项目，定义清零且隐藏不回滚
  const pinned2 = checks.create({
    projectId: 'relay', name: '重启恢复2', testFiles: ['check.test.mjs'],
    cases: [{ id: 'c1', label: '已答不再问', file: 'check.test.mjs', casePath: ['已答不再问'] }],
    baselineSource: 'git_ref',
  });
  const s = f.seed('relay', '测试会话');
  f.db.prepare(`INSERT INTO steward_mandates VALUES('m1','relay',?,?,1,1,1,'tracking','','2026-12-28T00:00:00.000Z')`)
    .run(s.item.id, s.stage.id);
  f.db.prepare(`INSERT INTO steward_evidence
    (id,request_id,mandate_id,project_id,work_item_id,stage_id,access_generation,mandate_revision,mandate_epoch,
     attempt,round_number,artifact_version,workspace_tree,artifact_hashes_json,ignored_notice,check_id,
     check_definition_version,definition_hash,definition_snapshot_json,adapter,isolation_level,state,recorded_verdict,
     summary,cases_json,receipt_json,receipt_sha256,created_at)
    VALUES('e1','r1','m1','relay',?,?,1,1,1,1,1,'v1','t1','{}','',?,1,'h1','{}','node_test','isolated_blackbox',
      'completed','verified','ok','[]','{}','s1','2026-12-28T00:00:00.000Z')`)
    .run(s.item.id, s.stage.id, pinned2.id);
  prefs.patch({ version: 4, projectIds: [], manageProjectIds: [] });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM steward_checks').get().n, 0);
  f.registry.hideProject('relay');
  f.registry.addLocalProject(repoDir);
  prefs.patch({ version: 5, projectIds: ['relay'], manageProjectIds: ['relay'] });
  assert.equal(checks.list('relay').items.length, 0);
});

test('上游 v77 只有自主决策链，无管家表；原库备份与 v93 均保留真实决策', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-upstream-'));
  const path = join(dir, 'v77.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 77)) old.exec(m.sql);
  old.exec('PRAGMA user_version = 77');
  const work = new TaskStore(old).createWorkItem({ projectId: 'relay', template: 'session', title: '上游', goal: '重启' });
  old.prepare(`INSERT INTO session_collaboration_decisions
    (id,chain_id,parent_work_item_id,seq,stage,decision,rationale,created_at)
    VALUES ('d','c',?,1,'assess','保留决定','依据','2026-12-29')`).run(work.id);
  old.close();
  const {db,backupPath} = openDatabase(path);
  const backup = new DatabaseSync(backupPath, {readOnly:true});
  t.after(() => { backup.close(); db.close(); rmSync(dir,{recursive:true,force:true}); });
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version,77);
  assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'steward_*'").get(),undefined);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,LATEST_SCHEMA_VERSION);
  for (const conn of [backup,db]) {
    assert.equal(conn.prepare('SELECT decision FROM session_collaboration_decisions WHERE parent_work_item_id=?').get(work.id).decision,'保留决定');
    assert.equal(conn.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'idx_session_collab_decisions_*'").get().n,2);
    assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(),[]);
  }
  for (const name of ['settings','access','checks','dispatch_access','dispatches'])
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get('steward_'+name));
});

test('上游 v78（v1.3.8 生产库含 Dream 订阅列）无损升级至 v93：自动备份、保留本地 Dream 设置并初始化全部管家表', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-upstream-v78-'));
  const path = join(dir, 'v78.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 78)) {
    m.run?.(old);
    old.exec(m.sql);
  }
  old.exec('PRAGMA user_version = 78');
  const work = new TaskStore(old).createWorkItem({ projectId: 'relay', template: 'session', title: '线上 v1.3.8', goal: '升级验证' });
  old.prepare(`INSERT INTO session_collaboration_decisions
    (id,chain_id,parent_work_item_id,seq,stage,decision,rationale,created_at)
    VALUES ('d78','c78',?,1,'assess','保持本地反思','升级测试','2026-12-30')`).run(work.id);
  old.prepare(`INSERT OR REPLACE INTO collab_brain_settings
    (id, adaptive_routing_enabled, fast_loop_enabled, dream_enabled, dream_use_subscriptions, reflector_account_id, updated_at)
    VALUES (1, 1, 1, 1, 0, 'acc-sub-1', '2026-12-30T00:00:00.000Z')`).run();
  old.close();

  const { db, backupPath } = openDatabase(path);
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  t.after(() => { backup.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.ok(backupPath && existsSync(backupPath));
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 78);
  assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'steward_*'").get(), undefined);
  assert.equal(LATEST_SCHEMA_VERSION, 93);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 93);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  const brainRow = db.prepare('SELECT dream_enabled, dream_use_subscriptions, reflector_account_id FROM collab_brain_settings WHERE id = 1').get();
  assert.equal(brainRow.dream_enabled, 1);
  assert.equal(brainRow.dream_use_subscriptions, 0);
  assert.equal(brainRow.reflector_account_id, 'acc-sub-1');
  assert.equal(db.prepare('SELECT decision FROM session_collaboration_decisions WHERE id = ?').get('d78').decision, '保持本地反思');
  assert.equal(db.prepare('SELECT enabled, display_name, icon_id FROM steward_settings WHERE id = 1').get().enabled, 0);

  for (const name of [
    'settings', 'access', 'mandates', 'messages', 'checks', 'evidence',
    'dispatch_access', 'dispatches', 'settled_answers', 'decision_deliveries',
    'continuation_slots', 'reworks', 'accept_access', 'acceptances',
    'memories', 'memory_tombstones', 'results', 'result_feedback',
    'attention_cursor', 'attention_seen', 'learning_config', 'learning_items',
    'directives', 'directive_targets', 'capacity_policy', 'capacity_queue',
    'charters', 'charter_events', 'companion_grants', 'companion_decisions',
  ]) {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get('steward_' + name), `missing steward_${name}`);
  }
});
