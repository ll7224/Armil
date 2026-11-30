import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLocalCockpitProject, parseTaskCenterConfig, resolveCockpitProjects } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';

/** 本机项目（有 workspaceDir）与自动克隆项目（只有 repository） */
const localProject = id => ({ id, name: id.toUpperCase(), workspaceDir: `/repos/${id}` });
const managedProject = id => ({ id, name: id.toUpperCase(), repository: { owner: 'x', repo: id } });

function localConfig(projects, local = {}) {
  return parseTaskCenterConfig({
    executor: 'local', dataDir: '/data', local, projects,
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default' }],
  }, '/');
}

test('executor: local takes every local project; local.projectId is an optional default', () => {
  const omitted = localConfig([localProject('a'), localProject('b'), localProject('c')]);
  assert.equal(omitted.local.projectId, undefined, 'several local projects no longer require local.projectId');
  assert.deepEqual(resolveCockpitProjects(omitted), { defaultProjectId: 'a', projects: omitted.projects });

  const explicit = localConfig([localProject('a'), localProject('b'), localProject('c')], { projectId: 'b' });
  const resolved = resolveCockpitProjects(explicit);
  assert.equal(resolved.defaultProjectId, 'b');
  assert.deepEqual(resolved.projects.map(project => project.id), ['b', 'a', 'c'], 'default first, the rest in config order');

  const last = resolveCockpitProjects(localConfig([localProject('a'), localProject('b'), localProject('c')], { projectId: 'c' }));
  assert.deepEqual(last.projects.map(project => project.id), ['c', 'a', 'b']);
});

test('managed-source projects stay out of the cockpit without blocking startup', () => {
  const mixed = localConfig([managedProject('m'), localProject('a'), managedProject('n'), localProject('b')]);
  assert.deepEqual(mixed.projects.map(project => [project.id, isLocalCockpitProject(project)]), [['m', false], ['a', true], ['n', false], ['b', true]]);
  const resolved = resolveCockpitProjects(mixed);
  assert.equal(resolved.defaultProjectId, 'a', 'the first local project, not the first configured one');
  assert.deepEqual(resolved.projects.map(project => project.id), ['a', 'b']);
  assert.deepEqual(resolveCockpitProjects(localConfig([managedProject('m'), localProject('a'), localProject('b')], { projectId: 'b' })).projects.map(project => project.id), ['b', 'a']);
});

test('executor: local allows 0 local projects at startup while rejecting a bad explicit default', () => {
  const zero = localConfig([]);
  assert.deepEqual(resolveCockpitProjects(zero), { defaultProjectId: undefined, projects: [] });
  const managedOnly = localConfig([managedProject('m')]);
  assert.deepEqual(resolveCockpitProjects(managedOnly), { defaultProjectId: undefined, projects: [] });
  assert.throws(() => localConfig([localProject('a'), localProject('b')], { projectId: 'nope' }), /local\.projectId: local\.projectId 引用了不存在的项目 nope/);
  assert.throws(() => localConfig([managedProject('m'), localProject('a')], { projectId: 'm' }), /local\.projectId: .*项目 m 没有本机仓库（由核心自动克隆）/);
  // 其他执行器同样在无本机项目时返回空集合
  const docker = parseTaskCenterConfig({ executor: 'docker', dataDir: '/data', projects: [managedProject('m')] }, '/');
  assert.deepEqual(resolveCockpitProjects(docker), { defaultProjectId: undefined, projects: [] });
});

function storeWithInterventions(t) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-multi-project-'));
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const session = (projectId, title) => store.createWorkItem({ projectId, template: 'session', title, goal: title });
  const items = { a1: session('a', 'A 一'), a2: session('a', 'A 二'), b1: session('b', 'B 一'), c1: session('c', 'C 一') };
  store.createWorkItem({ projectId: 'a', template: 'development', title: '不是会话', goal: '开发' });
  let seq = 0;
  const record = (item, category, agentId = 'claude') => store.recordSessionIntervention({
    sourceKey: `test:${++seq}`, projectId: item.projectId, workItemId: item.id, agentId, category, subtype: 'test', actor: 'admin', permissionMode: 'default',
  });
  record(items.a1, 'called'); record(items.a1, 'proactive'); record(items.a2, 'acceptance');
  record(items.b1, 'called', 'codex'); record(items.b1, 'handoff', 'codex');
  record(items.c1, 'escape');
  return { store, items };
}

test('intervention counts accept one project or a list, and the list equals the per-project sum', t => {
  const { store } = storeWithInterventions(t);
  const a = store.cockpitTodayInterventionCounts('a');
  const b = store.cockpitTodayInterventionCounts('b');
  assert.deepEqual(a, { called: 1, proactive: 1, acceptance: 1, handoff: 0, escape: 0 });
  assert.deepEqual(b, { called: 1, proactive: 0, acceptance: 0, handoff: 1, escape: 0 });
  const both = store.cockpitTodayInterventionCounts(['a', 'b']);
  assert.deepEqual(both, Object.fromEntries(Object.keys(a).map(key => [key, a[key] + b[key]])));
  assert.deepEqual(store.cockpitTodayInterventionCounts(['a']), a, 'a one-element list matches the single id');
  assert.deepEqual(store.cockpitTodayInterventionCounts(['a', 'a', 'b']), both, 'duplicate ids are not counted twice');
  assert.deepEqual(store.cockpitTodayInterventionCounts([]), { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 });
});

test('intervention summary covers several projects and tags each session with its project', t => {
  const { store, items } = storeWithInterventions(t);
  const a = store.cockpitInterventionSummary('a');
  const b = store.cockpitInterventionSummary('b');
  assert.equal(a.projectId, 'a', 'single-project summaries carry the project id');
  assert.deepEqual(a.totals, { called: 1, proactive: 1, acceptance: 1, handoff: 0, escape: 0 });
  assert.deepEqual(a.averagePerTask, { called: 0.5, proactive: 0.5, northStarTotal: 1, taskCount: 2 }, 'non-session work items are not counted');
  assert.deepEqual(a.perWorkItem.map(row => [row.workItemId, row.projectId]), [[items.a1.id, 'a'], [items.a2.id, 'a']]);

  const both = store.cockpitInterventionSummary(['a', 'b']);
  assert.equal('projectId' in both, false, 'multi-project summaries have no single project id');
  assert.deepEqual(both.totals, Object.fromEntries(Object.keys(a.totals).map(key => [key, a.totals[key] + b.totals[key]])));
  assert.equal(both.averagePerTask.taskCount, a.averagePerTask.taskCount + b.averagePerTask.taskCount);
  assert.equal(both.averagePerTask.northStarTotal, (2 + 1) / 3);
  assert.deepEqual(both.perWorkItem.map(row => [row.title, row.projectId]).sort(), [['A 一', 'a'], ['A 二', 'a'], ['B 一', 'b']]);
  assert.deepEqual(both.byAgent.map(row => [row.agentId, row.count]).sort(), [['claude', 3], ['codex', 2]]);
  assert.ok(!both.perWorkItem.some(row => row.workItemId === items.c1.id), 'projects outside the list stay out');

  const empty = store.cockpitInterventionSummary([]);
  assert.deepEqual(empty.totals, { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 });
  assert.deepEqual(empty.averagePerTask, { called: 0, proactive: 0, northStarTotal: 0, taskCount: 0 });
  assert.deepEqual([empty.byCategory, empty.bySubtype, empty.byPermissionMode, empty.byAgent, empty.perWorkItem], [[], [], [], [], []]);
});

test('session work items can be listed across several projects', t => {
  const { store, items } = storeWithInterventions(t);
  assert.deepEqual(store.listSessionWorkItems(['b', 'a']).map(item => item.id).sort(), [items.a1.id, items.a2.id, items.b1.id].sort());
  assert.ok(store.listSessionWorkItems(['a']).every(item => item.template === 'session'));
  assert.deepEqual(store.listSessionWorkItems([]), []);
});
