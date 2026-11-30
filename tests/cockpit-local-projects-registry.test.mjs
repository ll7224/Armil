import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTaskCenterConfig, resolveCockpitProjects } from '../src/task-center/config.ts';
import { LATEST_SCHEMA_VERSION, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { ProjectRegistry, ProjectRegistryError, generateProjectId } from '../src/task-center/project-registry.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import { RetentionService } from '../src/task-center/retention.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema } from '../src/task-center/api-contract.ts';

function makeTempRoot(t, prefix = 'cockpit-lp01-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return root;
}

function makeDir(root, ...parts) {
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('SQLite v57 migration creates local_projects and config allows 0-project local startup', t => {
  const root = makeTempRoot(t);
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());

  assert.equal(LATEST_SCHEMA_VERSION, 57);
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_projects'").get();
  assert.equal(table?.name, 'local_projects');

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    concurrency: { global: 4 },
    projects: [],
    agents: [
      { id: 'local-claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', maxConcurrency: 4 },
    ],
  }, root);
  assert.deepEqual(config.projects, []);
  assert.deepEqual(resolveCockpitProjects(config), { defaultProjectId: undefined, projects: [] });
});

test('ProjectRegistry supports hot add, slug collisions, Chinese folders, symlink dedup, rename, hooks, relink, reorder, hide, and restore across restarts', t => {
  const root = makeTempRoot(t);
  const dbPath = join(root, 'core.db');
  const { db } = openDatabase(dbPath);
  const store = new TaskStore(db);
  t.after(() => db.close());

  const staticDir = makeDir(root, 'static-app');
  const managedStatic = {
    id: 'factory-cloud',
    name: 'Factory Cloud',
    workspaceDir: join(root, 'managed.git'),
    managedSource: true,
    maxConcurrency: 2,
    models: {},
    baseRef: 'HEAD',
    egress: { allow: [] },
    delivery: {},
    ci: { pollIntervalMs: 15_000, timeoutMs: 60_000, noChecksGraceMs: 0 },
    limits: { silentTimeoutMs: 60_000, maxDurationMs: 120_000 },
  };
  const staticLocal = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    concurrency: { global: 5 },
    projects: [{
      id: 'agent-os',
      name: '偃师',
      workspaceDir: staticDir,
      worktree: { setupCommand: 'echo static-setup' },
    }],
  }, root).projects[0];

  const events = [];
  const registry = new ProjectRegistry({
    db,
    staticProjects: [staticLocal, managedStatic],
    defaultConcurrency: 5,
    preferredProjectId: 'agent-os',
    store,
  });
  registry.subscribe(event => events.push(event));

  // 初始视图：静态本机项目进驾驶舱，自动克隆项目留在 allProjects 但不进驾驶舱
  assert.deepEqual(registry.activeCockpitProjects().map(p => p.id), ['agent-os']);
  assert.deepEqual(registry.allProjects().map(p => p.id), ['agent-os', 'factory-cloud']);
  assert.equal(registry.defaultCockpitProjectId(), 'agent-os');

  // 热添加 3 个目录：普通英文目录、同名不同路径目录、纯中文目录
  const webWork = makeDir(root, 'work', 'web');
  const webPersonal = makeDir(root, 'personal', 'web');
  const zhDir = makeDir(root, '我的笔记');

  const r1 = registry.addLocalProject(webWork);
  assert.equal(r1.status, 'added');
  assert.equal(r1.project.id, 'web');
  assert.equal(r1.project.name, 'web');
  assert.equal(r1.project.origin, 'cockpit');
  assert.equal(r1.project.maxConcurrency, 5, 'hot-added project inherits concurrency.global');

  const r2 = registry.addLocalProject(webPersonal);
  assert.equal(r2.status, 'added');
  assert.match(r2.project.id, /^web-[0-9a-f]{6}$/);
  assert.notEqual(r2.project.id, r1.project.id);

  const r3 = registry.addLocalProject(zhDir);
  assert.equal(r3.status, 'added');
  assert.match(r3.project.id, /^project-[0-9a-f]{6}$/);
  assert.equal(r3.project.name, '我的笔记');

  // 新加项目默认置顶
  assert.deepEqual(registry.activeCockpitProjects().map(p => p.id), [r3.project.id, r2.project.id, r1.project.id, 'agent-os']);

  // 软链接指向同一物理目录：自动去重，不发重复事件
  const webLink = join(root, 'web-symlink');
  symlinkSync(webWork, webLink);
  const eventsBeforeDup = events.length;
  const dup = registry.addLocalProject(webLink);
  assert.equal(dup.status, 'existing');
  assert.equal(dup.project.id, r1.project.id);
  assert.equal(events.length, eventsBeforeDup);

  // 热更新：重命名、设置与清空 Worktree 钩子（含覆盖静态项目钩子）
  const renamed = registry.updateProject(r1.project.id, {
    name: '公司前端',
    worktree: { setupCommand: 'cp .env.example .env', cleanupCommand: 'echo clean' },
  });
  assert.equal(renamed.name, '公司前端');
  assert.equal(renamed.customName, true);
  assert.deepEqual(renamed.worktree, { setupCommand: 'cp .env.example .env', cleanupCommand: 'echo clean' });

  // 清空名称恢复目录默认名
  const resetName = registry.updateProject(r1.project.id, { name: null });
  assert.equal(resetName.name, 'web');
  assert.equal(resetName.customName, false);

  // 覆盖并清除静态项目原有 setupCommand
  const clearedStaticHook = registry.updateProject('agent-os', { worktree: { setupCommand: null } });
  assert.equal(clearedStaticHook.worktree, undefined);

  // 重定位目录：保留原 projectId；撞上其他项目 canonicalDir 报 409
  const movedDir = makeDir(root, 'work', 'web-v2');
  const relinked = registry.updateProject(r1.project.id, { workspaceDir: movedDir });
  assert.equal(relinked.id, r1.project.id);
  assert.equal(relinked.workspaceDir, resolve(movedDir));
  assert.equal(relinked.name, 'web-v2', 'non-custom name tracks relinked folder basename');
  assert.throws(
    () => registry.updateProject(r1.project.id, { workspaceDir: webPersonal }),
    error => error instanceof ProjectRegistryError && error.status === 409,
  );

  // 拖拽重排并持久保留
  const reordered = registry.reorderProjects(['agent-os', r1.project.id, r3.project.id, r2.project.id]);
  assert.deepEqual(reordered.map(p => p.id), ['agent-os', r1.project.id, r3.project.id, r2.project.id]);

  // 软移除动态项目与静态项目：从活跃视图消失，保留在 IncludingHidden 只读映射
  registry.hideProject(r1.project.id);
  registry.hideProject('agent-os');
  assert.deepEqual(registry.activeCockpitProjects().map(p => p.id), [r3.project.id, r2.project.id]);
  assert.equal(registry.getById(r1.project.id), undefined);
  assert.equal(registry.getById('agent-os'), undefined);
  assert.equal(registry.getByIdIncludingHidden(r1.project.id)?.id, r1.project.id);
  assert.equal(registry.getByIdIncludingHidden('agent-os')?.id, 'agent-os');

  // 同路径重新加回：自动恢复原 projectId 并置顶
  const restored = registry.addLocalProject(movedDir);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.project.id, r1.project.id);
  assert.equal(registry.activeCockpitProjects()[0].id, r1.project.id);

  // 模拟核心重启（静态配置里甚至不再包含 agent-os）：重新打开同一 DB 核对持久化与静态转动态恢复
  const reopened = new ProjectRegistry({
    db,
    staticProjects: [managedStatic],
    defaultConcurrency: 5,
    store,
  });
  assert.deepEqual(reopened.activeCockpitProjects().map(p => p.id), [r1.project.id, r3.project.id, r2.project.id]);
  assert.equal(reopened.getById(r1.project.id)?.workspaceDir, resolve(movedDir));
  assert.deepEqual(reopened.getById(r1.project.id)?.worktree, { setupCommand: 'cp .env.example .env', cleanupCommand: 'echo clean' });

  // 原先隐藏的静态项目在静态配置删掉后，若用户再次选择原目录，无损恢复原 projectId 且转为 cockpit 来源
  const restoredStatic = reopened.addLocalProject(staticDir);
  assert.equal(restoredStatic.status, 'restored');
  assert.equal(restoredStatic.project.id, 'agent-os');
  assert.equal(reopened.getById('agent-os')?.id, 'agent-os');

  // SSE 事件均已持久化进 events 表
  const recorded = store.listEventsAfter(0).filter(event => event.type === 'cockpit.projects.updated');
  assert.ok(recorded.length >= 6);
  assert.ok(recorded.some(event => event.payload.action === 'added'));
  assert.ok(recorded.some(event => event.payload.action === 'updated'));
  assert.ok(recorded.some(event => event.payload.action === 'reordered'));
  assert.ok(recorded.some(event => event.payload.action === 'removed'));
  assert.ok(recorded.some(event => event.payload.action === 'restored'));
});

test('local CLI agents become globally eligible for hot-added projects while factory whitelists remain strict', t => {
  const root = makeTempRoot(t);
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());

  const staticDir = makeDir(root, 'yanshi');
  const hotDir = makeDir(root, 'new-service');

  // 模拟历史单项目配置：本机 Agent 写了 "projects": ["agent-os"]
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    concurrency: { global: 6 },
    projects: [{ id: 'agent-os', name: '偃师', workspaceDir: staticDir }],
    agents: [
      { id: 'local-claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['agent-os'], maxConcurrency: 6 },
      { id: 'local-codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['agent-os'], maxConcurrency: 6 },
      { id: 'local-agy', role: 'Antigravity', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['agent-os'], maxConcurrency: 6 },
      { id: 'classifier', role: '分类', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'claude-haiku', connectionId: 'c1', projects: ['agent-os'] },
    ],
    connections: [{ id: 'c1', provider: 'anthropic', apiKeyEnv: 'ANTHROPIC_KEY' }],
  }, root);

  const registry = new ProjectRegistry({
    db,
    staticProjects: config.projects,
    defaultConcurrency: config.concurrency.global,
  });
  const localAgents = new AgentRegistry(config.agents, () => registry.allProjects(), config.connections, { ANTHROPIC_KEY: 'test-key' }, true);

  const { project: hotProject } = registry.addLocalProject(hotDir);
  assert.deepEqual(
    localAgents.eligible('develop', hotProject.id).map(agent => agent.id),
    ['local-claude', 'local-codex', 'local-agy'],
    'all local CLI engines immediately work on hot-added local project despite legacy projects whitelist',
  );
  // 非驾驶舱引擎（direct）仍受 projects 白名单约束
  assert.deepEqual(localAgents.eligible('classify', hotProject.id), []);

  // 工厂模式（nativeCliAuth = false）下严格保持 projects 白名单限制
  const factoryAgents = new AgentRegistry(config.agents, () => registry.allProjects(), config.connections, { ANTHROPIC_KEY: 'test-key' }, false);
  assert.deepEqual(factoryAgents.eligible('develop', hotProject.id), []);
});

test('TaskScheduler, LocalSkillCatalog, RetentionService, and HTTP /cockpit react live from 0 projects to hot-added parallel projects without restart', async t => {
  const root = makeTempRoot(t);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    concurrency: { global: 4 },
    projects: [],
    agents: [
      { id: 'local-claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', maxConcurrency: 4 },
    ],
  }, root);

  const registry = new ProjectRegistry({
    db,
    staticProjects: config.projects,
    defaultConcurrency: config.concurrency.global,
    store,
  });
  const agents = new AgentRegistry(config.agents, () => registry.allProjects(), [], {}, true);

  // 轻量异步假执行器：验证同热加项目可并行占用 >=2 个并发槽位
  const started = [];
  const releases = [];
  const executor = {
    async run(ctx) {
      started.push({ workItemId: ctx.workItem.id, projectId: ctx.project.id });
      await new Promise(resolveRun => releases.push(resolveRun));
      return { output: 'ok' };
    },
    async inspectInterrupted() { return { kind: 'restart' }; },
  };
  const scheduler = new TaskScheduler(store, executor, () => registry.allProjects(), {
    owner: 'lp01-core',
    agents,
    leaseMs: 30_000,
    pollIntervalMs: 20,
    globalConcurrency: config.concurrency.global,
  });

  // 0 项目下 scheduler.tick() 安全无报错
  await scheduler.tick();
  assert.equal(scheduler.running.length, 0);

  const homeDir = makeDir(root, 'home');
  const skillCatalog = new LocalSkillCatalog(config.dataDir, {
    env: { HOME: homeDir },
    watchIntervalMs: 0,
    probeCodex: async () => ({ skills: [], errors: [] }),
    probeClaude: async () => ({ commands: [] }),
  });
  skillCatalog.startMonitoring(['claude-code'], registry.activeCockpitProjects());
  registry.subscribe(() => {
    skillCatalog.updateMonitoredProjects(registry.activeCockpitProjects());
  });

  const localExec = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { HOME: homeDir, CLAUDE_CONFIG_DIR: makeDir(root, 'claude-home') },
  });

  // RetentionService 接收动态项目读取器，0 项目与热加项目下 sweep 均正常
  const retention = new RetentionService({
    store,
    workspaces: { worktreeDir: () => join(root, 'unused-wt'), worktreesSize: async () => 0, removeWorkItemWorktrees: async () => false },
    codeHost: 'unavailable',
    projects: () => registry.allProjectsIncludingHidden(),
    retention: config.retention,
    dataDir: config.dataDir,
    cockpitWorktrees: { executor: localExec },
  });

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    projectRegistry: registry,
    ledger: new UsageLedger(db),
    controls: scheduler,
    cockpit: {
      executor: localExec,
      projectId: registry.defaultCockpitProjectId(),
      agents: config.agents,
      resolveAgentProjectIds: agentId =>
        registry.activeCockpitProjects().map(p => p.id).filter(projectId => agents.eligible('develop', projectId).some(c => c.id === agentId)),
      skillCatalog,
    },
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    for (const release of releases) release();
    await scheduler.stop();
    await retention.stop();
    skillCatalog.stop();
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
    db.close();
  });

  const req = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. 0 项目启动：GET /cockpit 可用且合法，Agent 仍在但 projectIds 为空
  const zeroView = await req('/cockpit');
  assert.equal(zeroView.status, 200);
  CockpitSchema.parse(zeroView.body);
  assert.equal(zeroView.body.available, true);
  assert.equal(zeroView.body.defaultProjectId, undefined);
  assert.equal(zeroView.body.project, undefined);
  assert.deepEqual(zeroView.body.projects, []);
  assert.deepEqual(zeroView.body.agents.map(a => [a.id, a.projectIds]), [['local-claude', []]]);

  // 2. 运行中热添加一个带项目级技能的目录（免重启核心）
  const appDir = makeDir(root, 'live-app');
  const skillDir = makeDir(appDir, '.claude', 'skills', 'live-skill');
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: live-skill\ndescription: 热添加项目技能\n---\nbody\n');
  const { project: liveProject } = registry.addLocalProject(appDir);

  const liveView = await req('/cockpit');
  assert.equal(liveView.status, 200);
  CockpitSchema.parse(liveView.body);
  assert.equal(liveView.body.defaultProjectId, liveProject.id);
  assert.deepEqual(liveView.body.projects.map(p => p.id), [liveProject.id]);
  assert.deepEqual(liveView.body.agents.map(a => [a.id, a.projectIds]), [['local-claude', [liveProject.id]]]);

  // 技能目录热发现新加项目的技能
  const skillsRes = await req(`/cockpit/skills?projectId=${encodeURIComponent(liveProject.id)}`);
  assert.equal(skillsRes.status, 200);
  assert.ok(skillsRes.body.skills.some(skill => skill.name === 'live-skill'), 'hot-added project skill is immediately discovered');

  // 3. 在同一热加项目里创建 2 个会话：并发默认跟随 global (4)，两项同时被调度器认领（不被旧默认 1 卡住）
  const w1 = await req('/work-items', { projectId: liveProject.id, template: 'session', title: '并发一', goal: '任务一', agents: { develop: 'local-claude' } });
  const w2 = await req('/work-items', { projectId: liveProject.id, template: 'session', title: '并发二', goal: '任务二', agents: { develop: 'local-claude' } });
  assert.equal(w1.status, 201, JSON.stringify(w1.body));
  assert.equal(w2.status, 201, JSON.stringify(w2.body));

  await scheduler.tick();
  assert.equal(started.length, 2, 'two concurrent sessions in the same hot-added project run in parallel');
  for (const release of releases.splice(0)) release();
  await scheduler.runUntilIdle();

  // RetentionService sweep 动态读取项目无报错
  const report = await retention.sweep();
  assert.deepEqual(report.failed, []);
});

test('generateProjectId produces URL/path-safe unique ids for edge folder names', () => {
  const used = new Set(['app']);
  assert.equal(generateProjectId('My App 2026', '/tmp/my-app', used), 'my-app-2026');
  const dup = generateProjectId('app', '/tmp/other/app', used);
  assert.match(dup, /^app-[0-9a-f]{6}$/);
  assert.notEqual(dup, 'app');
  const zh = generateProjectId('中文目录', '/tmp/中文目录', used);
  assert.match(zh, /^project-[0-9a-f]{6}$/);
  assert.equal(realpathSync(tmpdir()).length > 0, true);
});
