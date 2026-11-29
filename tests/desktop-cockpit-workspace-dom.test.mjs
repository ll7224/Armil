import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  countActiveLocalSessions,
  effectiveSessionWorkspaceMode,
  formatWorktreeChangeStatus,
  isWorktreePinned,
  resolveDefaultWorkspaceMode,
  suggestWorktreeBranchName,
} from '../desktop/src/cockpit.ts';

test('cockpit workspace pure helpers: effective mode, active local count, and default resolution', () => {
  const baseStage = { id: 's1', workItemId: 'w1', seq: 0, stageKey: 'session', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: '2026-11-28T00:00:00Z' };
  const baseSession = { stageId: 's1', attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [] };

  // session.workspace 优先，其次 workItem.workspaceMode，旧数据缺省回退 worktree
  assert.equal(effectiveSessionWorkspaceMode({ workItem: { id: 'w1', projectId: 'p1' }, session: baseSession }), 'worktree');
  assert.equal(effectiveSessionWorkspaceMode({ workItem: { id: 'w1', projectId: 'p1', workspaceMode: 'local' }, session: baseSession }), 'local');
  assert.equal(effectiveSessionWorkspaceMode({ workItem: { id: 'w1', projectId: 'p1', workspaceMode: 'worktree' }, session: { ...baseSession, workspace: { mode: 'local', isGitRepo: true } } }), 'local');

  // 并发 Local 计数仅计未归档且活跃认领/就绪的 Local 会话
  const items = [
    { workItem: { id: 'w1', projectId: 'p1', workspaceMode: 'local' }, stage: baseStage, session: { ...baseSession, workspace: { mode: 'local', isGitRepo: true } } },
    { workItem: { id: 'w2', projectId: 'p1', workspaceMode: 'local', archivedAt: '2026-11-28T01:00:00Z' }, stage: baseStage, session: { ...baseSession, workspace: { mode: 'local', isGitRepo: true } } },
    { workItem: { id: 'w3', projectId: 'p1', workspaceMode: 'worktree' }, stage: baseStage, session: { ...baseSession, workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' } } },
    { workItem: { id: 'w4', projectId: 'p2', workspaceMode: 'local' }, stage: baseStage, session: { ...baseSession, workspace: { mode: 'local', isGitRepo: true } } },
  ];
  assert.equal(countActiveLocalSessions(items, 'p1'), 1);
  assert.equal(countActiveLocalSessions(items, 'p2'), 1);

  // 默认模式：非 Git 锁定 local；Git 默认 local，记住了 worktree 则回显 worktree
  assert.equal(resolveDefaultWorkspaceMode({ id: 'p1', name: 'P1', isGitRepo: true }, undefined), 'local');
  assert.equal(resolveDefaultWorkspaceMode({ id: 'p1', name: 'P1', isGitRepo: true }, 'worktree'), 'worktree');
  assert.equal(resolveDefaultWorkspaceMode({ id: 'p1', name: 'P1', isGitRepo: false }, 'worktree'), 'local');
});

test('cockpit DOM (WT-01): default Local mode, per-project memory, baseRef select, concurrency banner, non-Git lock, and Detached HEAD header', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt01.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-28T00:00:00.000Z';
  const requests = [];
  const snapshot = {
    available: true,
    project: {
      id: 'proj-git',
      name: '偃师',
      isGitRepo: true,
      currentBranch: 'main',
      headSha: 'abcdef1234567890',
      branches: ['main', 'feat/alpha'],
      activeLocalCount: 1,
      worktreeCount: 1,
    },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-existing-local', projectId: 'proj-git', template: 'session', title: '已有本地会话', goal: 'g', status: 'running', workspaceMode: 'local', createdAt: at, updatedAt: at },
        stage: { id: 's-local', workItemId: 'w-existing-local', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-local', attempt: 1, state: 'running', worktree: '/tmp/repo', branch: 'main',
          workspace: { mode: 'local', isGitRepo: true, branch: 'main' },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'w-detached', projectId: 'proj-git', template: 'session', title: '分离头Worktree', goal: 'g2', status: 'running', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-wt', workItemId: 'w-detached', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-wt', attempt: 1, state: 'review', worktree: '/tmp/worktrees/proj-git/w-detached',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' },
          permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  let activeSnapshot = snapshot;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(activeSnapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/work-items') {
      const input = JSON.parse(options.body);
      requests.push(input);
      const id = `w-new-${requests.length}`;
      const workItem = { ...input, requestedAgents: input.agents, id, status: 'running', createdAt: at, updatedAt: at };
      snapshot.items.push({
        workItem,
        stage: { id: `s-new-${requests.length}`, workItemId: id, seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: `s-new-${requests.length}`, attempt: 1, state: 'running',
          worktree: input.workspaceMode === 'worktree' ? `/tmp/worktrees/proj-git/${id}` : '/tmp/repo',
          workspace: { mode: input.workspaceMode, isGitRepo: true, ...(input.workspaceMode === 'worktree' ? { state: 'mounted' } : {}) },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      });
      return Response.json({ ...workItem, stages: [snapshot.items.at(-1).stage] }, { status: 201 });
    }
    if (path.endsWith('/diffs')) {
      return Response.json({ rounds: [], current: { attempt: 1, round: 0, base: 'a', head: 'b', tree: 'c', scope: 'total', stat: '', patch: '+hi', files: [{ status: 'M', path: 'README.md', additions: 1, deletions: 0 }], selectedFile: 'README.md', recordedAt: at } });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const mount = (snap = snapshot) => new CockpitApp(
    new CoreClient('http://cockpit-wt01.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snap,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  const app = mount();
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => {
    const btn = document.querySelector('[data-new-workspace-mode="local"]');
    return Boolean(btn && !btn.disabled);
  });

  // 1. 默认选中「本地」，因为项目有 1 个运行中 Local 会话，展示并发软提醒，且不隐藏表单提交
  assert.equal(document.querySelector('[data-new-workspace-mode="local"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('[data-new-base-ref]'), null, 'baseRef select hidden in Local mode');
  const banner = document.querySelector('[data-local-concurrency-notice]');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /1 个运行中的本地会话/);

  // 左侧导航仍在同一 Project 下区分 Local 和 Worktree，无独立工作区导航
  assert.ok(document.querySelector('[data-session="w-detached"] .cockpit-session-ws.is-worktree'));
  assert.equal(document.querySelector('[data-session="w-existing-local"] .cockpit-session-ws'), null);

  // 点「改用 Worktree」→ 切到 Worktree 模式、并发提醒收起、显示基准分支选择器，并按项目记住偏好
  document.querySelector('[data-switch-new-worktree]').click();
  assert.equal(document.querySelector('[data-new-workspace-mode="worktree"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('[data-local-concurrency-notice]').hidden, true);
  const refSelect = document.querySelector('[data-new-base-ref]');
  assert.ok(refSelect);
  assert.match(refSelect.options[0].textContent, /当前 HEAD \(main\)/);
  refSelect.value = 'feat/alpha';
  refSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

  // 提交 Worktree 会话：带上 workspaceMode: 'worktree' 与 workspaceBaseRef: 'feat/alpha'
  const goalInput = document.querySelector('[name="goal"]');
  goalInput.value = '并行重构';
  goalInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.length === 1 && document.querySelector('[data-session="w-new-1"].is-selected') && !document.querySelector('[data-session-diff-open]')?.disabled);
  assert.equal(requests[0].workspaceMode, 'worktree');
  assert.equal(requests[0].workspaceBaseRef, 'feat/alpha');

  // 2. 点击已有的 Detached HEAD Worktree 会话：头部显示「Worktree」与「分离 HEAD」，不再卡在「正在创建 worktree…」
  document.querySelector('[data-session="w-detached"]').click();
  await until(() => document.querySelector('.session-ws-badge.is-worktree'));
  assert.match(document.querySelector('.session-meta').textContent, /Worktree/);
  assert.match(document.querySelector('.session-meta').textContent, /分离 HEAD/);
  assert.doesNotMatch(document.querySelector('.session-meta').textContent, /正在创建 worktree/);

  // 3. 点击 Local 会话并打开 Diff 抽屉：头部显示「本地」，Diff 显示本地快照基线说明
  document.querySelector('[data-session="w-existing-local"]').click();
  await until(() => document.querySelector('.session-ws-badge.is-local') && !document.querySelector('[data-session-diff-open]')?.disabled);
  document.querySelector('[data-session-diff-open]').click();
  await until(() => !document.querySelector('[data-session-diff]').hidden);
  assert.match(document.querySelector('[data-session-diff]').textContent, /本地模式基于启动快照/);

  // 4. 重建实例验证按项目记住上次模式（proj-git 记住了 worktree）
  app.stop();
  const app2 = mount(snapshot);
  t.after(() => app2.stop());
  await app2.start();
  await until(() => document.querySelector('[data-new-workspace-mode="worktree"]'));
  assert.equal(document.querySelector('[data-new-workspace-mode="worktree"]').getAttribute('aria-pressed'), 'true', 'remembered worktree preference per project');

  // 5. 非 Git 项目：即便历史记住过 worktree，也强制锁定为 Local，Worktree 按钮禁用
  app2.stop();
  const plainSnapshot = {
    available: true,
    project: { id: 'proj-git', name: '纯目录', isGitRepo: false, branches: [], activeLocalCount: 0, worktreeCount: 0 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-plain', projectId: 'proj-git', template: 'session', title: '非Git会话', goal: 'g', status: 'running', workspaceMode: 'local', createdAt: at, updatedAt: at },
        stage: { id: 's-plain', workItemId: 'w-plain', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-plain', attempt: 1, state: 'review', worktree: '/tmp/plain',
          workspace: { mode: 'local', isGitRepo: false },
          permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };
  activeSnapshot = plainSnapshot;
  const app3 = mount(plainSnapshot);
  t.after(() => app3.stop());
  await app3.start();
  await until(() => document.querySelector('[data-new-workspace-mode="local"]'));
  assert.equal(document.querySelector('[data-new-workspace-mode="local"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('[data-new-workspace-mode="worktree"]').disabled, true);
  assert.equal(document.querySelector('[data-new-base-ref]'), null);

  // 打开非 Git 会话：显示「非 Git 目录」且禁用改动按钮
  document.querySelector('[data-session="w-plain"]').click();
  await until(() => document.querySelector('.session-meta')?.textContent?.includes('非 Git 目录'));
  assert.equal(document.querySelector('[data-session-diff-open]').disabled, true);
});

test('cockpit DOM (WT-02): unloaded banner & rehydrate, context menu unload/rehydrate, archive diff note, and delete archivedSnapshot warning', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt02.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-28T04:00:00.000Z';
  const calls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 0, worktreeCount: 1 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-mounted', projectId: 'p', template: 'session', title: '挂载中Worktree', goal: 'g', status: 'running', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-mounted', workItemId: 'w-mounted', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-mounted', attempt: 1, state: 'review', worktree: '/tmp/wt/p/w-mounted',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' },
          permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'w-unloaded', projectId: 'p', template: 'session', title: '已卸载Worktree', goal: 'g2', status: 'needs_attention', workspaceMode: 'worktree', archivedAt: at, createdAt: at, updatedAt: at },
        stage: { id: 's-unloaded', workItemId: 'w-unloaded', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-unloaded', attempt: 1, state: 'interrupted', worktree: '/tmp/wt/p/w-unloaded',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'unloaded', unloadedAt: at, unloadReason: 'archive', hasArchivedSnapshot: true, archiveDirty: true, archiveUnmergedCommits: 1 },
          resume: { available: true },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/cockpit/sessions/w-mounted/worktree/unload') {
      calls.push('unload:w-mounted');
      snapshot.items[0].session.workspace.state = 'unloaded';
      snapshot.items[0].session.workspace.hasArchivedSnapshot = true;
      return Response.json({ unloaded: true, snapshotSaved: true, branchRemoved: false });
    }
    if (path === '/api/v1/cockpit/sessions/w-unloaded/worktree/rehydrate') {
      calls.push('rehydrate:w-unloaded');
      snapshot.items[1].session.workspace.state = 'mounted';
      snapshot.items[1].session.workspace.hasArchivedSnapshot = false;
      return Response.json({ rehydrated: true, worktree: '/tmp/wt/p/w-unloaded', restoredDirty: true });
    }
    if (path.endsWith('/diffs')) {
      return Response.json({
        rounds: [],
        current: { attempt: 1, round: 0, base: 'a', head: 'b', tree: 'c', scope: 'total', fromArchive: true, stat: '', patch: '+saved', files: [{ status: 'M', path: 'app.ts', additions: 1, deletions: 0 }], selectedFile: 'app.ts', recordedAt: at },
      });
    }
    if (path === '/api/v1/cockpit/sessions/w-unloaded/delete-preview') {
      return Response.json({
        workItemId: 'w-unloaded', title: '已卸载Worktree', workspaceMode: 'worktree',
        running: false, liveProcess: false, elsewhere: false, externalProcess: false, childHandoffs: 0,
        archivedSnapshot: { ref: 'refs/agent-os/archived/w-unloaded', dirty: true, dirtyFiles: 2, unmergedCommits: 1, hasChanges: true },
      });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-wt02.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="w-mounted"]'));

  // 1. 活跃挂载 Worktree 右键菜单提供「立即卸载释放磁盘」
  const mountedNav = document.querySelector('[data-session="w-mounted"]');
  mountedNav.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  await until(() => document.querySelector('[data-context-action="unload-worktree"]'));
  document.querySelector('[data-context-action="unload-worktree"]').click();
  await until(() => calls.includes('unload:w-mounted'));

  // 2. 选中已卸载会话：显示「已释放磁盘」状态与轻横幅、支持打开归档快照 Diff、删除弹窗标红警告未合入归档快照
  const archivedGroup = document.querySelector('details.cockpit-archived-group, details[data-archived-group]');
  if (archivedGroup) archivedGroup.open = true;
  document.querySelector('[data-session="w-unloaded"]').click();
  await until(() => document.querySelector('[data-worktree-unloaded-banner]') && !document.querySelector('[data-session-diff-open]')?.disabled);
  assert.match(document.querySelector('.session-meta').textContent, /已释放磁盘/);
  assert.match(document.querySelector('[data-worktree-unloaded-banner]').textContent, /工作区目录已释放/);

  // 打开 Diff 抽屉显示归档快照标记
  document.querySelector('[data-session-diff-open]').click();
  await until(() => !document.querySelector('[data-session-diff]').hidden);
  assert.match(document.querySelector('[data-session-diff]').textContent, /来自已释放工作区的归档快照/);
  document.querySelector('[data-session-diff-close]').click();

  // 打开删除弹窗：标红展示未合入归档快照警告
  const unloadedNav = document.querySelector('[data-session="w-unloaded"]');
  unloadedNav.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
  await until(() => document.querySelector('[data-context-action="delete"]'));
  document.querySelector('[data-context-action="delete"]').click();
  await until(() => document.querySelector('[data-confirm-archived-snapshot-warn]'));
  const warnText = document.querySelector('[data-confirm-archived-snapshot-warn]').textContent;
  assert.match(warnText, /2 个未提交改动/);
  assert.match(warnText, /1 个未合并提交/);
  document.querySelector('[data-confirm-cancel]').click();

  // 点击横幅「恢复工作区」触发 rehydrate 并移除横幅
  document.querySelector('[data-session-rehydrate]').click();
  await until(() => calls.includes('rehydrate:w-unloaded') && !document.querySelector('[data-worktree-unloaded-banner]'));
});

test('cockpit DOM (WT-04): Worktree pin toggle in header and context menu, sidebar lock icon, and Local exclusion', async t => {
  const baseSession = { stageId: 's1', attempt: 1, state: 'waiting', permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [] };
  assert.equal(isWorktreePinned({ workItem: { id: 'w1', projectId: 'p', workspaceMode: 'worktree', worktreePinned: true }, session: baseSession }), true);
  assert.equal(isWorktreePinned({ workItem: { id: 'w2', projectId: 'p', workspaceMode: 'local', worktreePinned: true }, session: { ...baseSession, workspace: { mode: 'local', isGitRepo: true } } }), false);

  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt04.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-28T06:00:00.000Z';
  const pinCalls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 1, worktreeCount: 1 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-wt', projectId: 'p', template: 'session', title: '可锁定Worktree', goal: 'g', status: 'needs_attention', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-wt', workItemId: 'w-wt', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-wt', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/w-wt',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', pinned: false },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'w-local', projectId: 'p', template: 'session', title: '本地会话', goal: 'g2', status: 'running', workspaceMode: 'local', createdAt: at, updatedAt: at },
        stage: { id: 's-local', workItemId: 'w-local', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-local', attempt: 1, state: 'running', worktree: '/tmp/repo',
          workspace: { mode: 'local', isGitRepo: true, branch: 'main' },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/cockpit/sessions/w-wt/worktree/pin') {
      const { pinned } = JSON.parse(options.body);
      pinCalls.push(pinned);
      snapshot.items[0].workItem.worktreePinned = pinned;
      snapshot.items[0].session.workspace.pinned = pinned;
      return Response.json({ workItem: snapshot.items[0].workItem, pinned, changed: true });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const mount = () => new CockpitApp(
    new CoreClient('http://cockpit-wt04.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  const app = mount();
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="w-wt"]'));

  // 1. 初始未锁定：无侧栏锁图标，选中后头部显示「锁定」切换按钮
  assert.equal(document.querySelector('[data-session="w-wt"] [data-session-pinned-icon]'), null);
  document.querySelector('[data-session="w-wt"]').click();
  await until(() => document.querySelector('[data-session-pin-toggle]') && !document.querySelector('[data-session-pin-toggle]').disabled);
  assert.equal(document.querySelector('[data-session-pin-toggle]').getAttribute('aria-pressed'), 'false');
  assert.match(document.querySelector('[data-session-pin-toggle]').textContent, /锁定/);

  // 2. 点击头部按钮锁定：调用 /worktree/pin，头部变「已锁定」，侧栏出现锁图标
  document.querySelector('[data-session-pin-toggle]').click();
  await until(() => pinCalls.length === 1 && document.querySelector('[data-session="w-wt"] [data-session-pinned-icon]') && document.querySelector('[data-session-pin-toggle]')?.getAttribute('aria-pressed') === 'true');
  assert.equal(pinCalls[0], true);
  assert.match(document.querySelector('[data-session-pin-toggle]').textContent, /已锁定/);

  // 3. 模拟页面刷新（重建 CockpitApp）：锁定图标与状态保持
  app.stop();
  const app2 = mount();
  t.after(() => app2.stop());
  await app2.start();
  await until(() => document.querySelector('[data-session="w-wt"] [data-session-pinned-icon]'));
  document.querySelector('[data-session="w-wt"]').click();
  await until(() => document.querySelector('[data-session-pin-toggle]')?.getAttribute('aria-pressed') === 'true');

  // 4. 右键菜单显示「取消锁定」，点击取消锁定后锁图标消失
  document.querySelector('[data-session="w-wt"]').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  await until(() => document.querySelector('[data-context-action="toggle-pin"]'));
  assert.match(document.querySelector('[data-context-action="toggle-pin"]').textContent, /取消锁定/);
  document.querySelector('[data-context-action="toggle-pin"]').click();
  await until(() => pinCalls.length === 2 && !document.querySelector('[data-session="w-wt"] [data-session-pinned-icon]'));
  assert.equal(pinCalls[1], false);

  // 5. Local 会话头部与右键菜单不显示锁定开关
  document.querySelector('[data-session="w-local"]').click();
  await until(() => document.querySelector('.session-ws-badge.is-local'));
  assert.equal(document.querySelector('[data-session-pin-toggle]'), null);
  document.querySelector('[data-session="w-local"]').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
  await until(() => document.querySelector('[data-context-action="delete"]'));
  assert.equal(document.querySelector('[data-context-action="toggle-pin"]'), null);
});

test('cockpit DOM (WT-03): change status badges, Apply conflict modal -> Create Branch flow, unloaded Apply & Discard Snapshot', async t => {
  assert.equal(formatWorktreeChangeStatus({ kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 })?.label, '零改动');
  assert.equal(formatWorktreeChangeStatus({ kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 })?.label, '已合入');
  assert.equal(formatWorktreeChangeStatus({ kind: 'merged', dirtyFiles: 1, unmergedCommits: 0, applied: true })?.label, '已应用');
  assert.equal(formatWorktreeChangeStatus({ kind: 'dirty', dirtyFiles: 3, unmergedCommits: 1 })?.label, '有未提交改动 (3)');
  assert.equal(formatWorktreeChangeStatus({ kind: 'unmerged', dirtyFiles: 0, unmergedCommits: 2 })?.label, '有 2 个未合并提交');
  assert.equal(suggestWorktreeBranchName('Fix Auth Flow!', 'abcdef123456'), 'agent-os/fix-auth-flow-abcdef');
  assert.equal(suggestWorktreeBranchName('重构认证模块', 'abcdef123456'), 'agent-os/abcdef');

  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt03.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-29T00:00:00.000Z';
  const calls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 0, worktreeCount: 1 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'abcdef123456', projectId: 'p', template: 'session', title: 'Fix Auth Flow', goal: 'g', status: 'needs_attention', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-mounted', workItemId: 'abcdef123456', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-mounted', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/abcdef123456',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', changeStatus: { kind: 'dirty', dirtyFiles: 2, unmergedCommits: 0 } },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'fedcba654321', projectId: 'p', template: 'session', title: '已卸载收口', goal: 'g2', status: 'needs_attention', workspaceMode: 'worktree', archivedAt: at, createdAt: at, updatedAt: at },
        stage: { id: 's-unloaded', workItemId: 'fedcba654321', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-unloaded', attempt: 1, state: 'interrupted', worktree: '/tmp/wt/p/fedcba654321',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'unloaded', hasArchivedSnapshot: true, archiveDirty: true, changeStatus: { kind: 'dirty', dirtyFiles: 1, unmergedCommits: 0 } },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'local-1', projectId: 'p', template: 'session', title: '本地会话', goal: 'g3', status: 'running', workspaceMode: 'local', createdAt: at, updatedAt: at },
        stage: { id: 's-local', workItemId: 'local-1', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-local', attempt: 1, state: 'waiting', worktree: '/tmp/repo',
          workspace: { mode: 'local', isGitRepo: true, branch: 'main' },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/cockpit/sessions/abcdef123456/worktree/apply') {
      calls.push('apply:conflict');
      return Response.json({ applied: false, conflict: true, files: ['src/auth.ts', 'README.md'], message: '与主仓库当前改动存在冲突，未改动主仓库；建议先「创建分支」后在终端合并' }, { status: 409 });
    }
    if (path === '/api/v1/cockpit/sessions/abcdef123456/worktree/branch') {
      const { name } = JSON.parse(options.body);
      calls.push(`branch:${name}`);
      snapshot.items[0].session.branch = name;
      snapshot.items[0].session.workspace.branch = name;
      snapshot.items[0].session.workspace.userBranch = name;
      return Response.json({ created: true, branch: name, commit: '1111111', wipCommitCreated: false });
    }
    if (path === '/api/v1/cockpit/sessions/fedcba654321/worktree/apply') {
      calls.push('apply:unloaded-ok');
      snapshot.items[1].session.workspace.appliedAt = at;
      snapshot.items[1].session.workspace.changeStatus = { kind: 'merged', dirtyFiles: 1, unmergedCommits: 0, applied: true };
      return Response.json({ applied: true, files: ['src/feature.ts'], appliedAt: at, appliedToHead: '2222222' });
    }
    if (path === '/api/v1/cockpit/sessions/fedcba654321/worktree/discard-snapshot') {
      calls.push('discard:fedcba654321');
      snapshot.items[1].session.workspace.hasArchivedSnapshot = false;
      snapshot.items[1].session.workspace.archiveDirty = false;
      snapshot.items[1].session.workspace.changeStatus = { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 };
      return Response.json({ discarded: true, ref: 'refs/agent-os/archived/fedcba654321' });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-wt03.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="abcdef123456"]'));

  // 1. 挂载中脏 Worktree：展示改动徽标 + 应用回本地 + 创建分支；点应用遇 409 弹出冲突文件列表 → 一键转创建分支
  document.querySelector('[data-session="abcdef123456"]').click();
  await until(() => document.querySelector('[data-worktree-change-status="dirty"]') && !document.querySelector('[data-session-worktree-apply]')?.disabled);
  assert.match(document.querySelector('[data-worktree-change-status="dirty"]').textContent, /有未提交改动 \(2\)/);

  document.querySelector('[data-session-worktree-apply]').click();
  await until(() => document.querySelector('[data-apply-conflict-dialog]'));
  const conflictText = document.querySelector('[data-apply-conflict-files]').textContent;
  assert.match(conflictText, /src\/auth\.ts/);
  assert.match(conflictText, /README\.md/);

  // 一键转点「创建分支去终端合并」→ 预填可读分支名，支持编辑并提交
  document.querySelector('[data-apply-conflict-branch]').click();
  await until(() => document.querySelector('[data-branch-name-input]'));
  const branchInput = document.querySelector('[data-branch-name-input]');
  assert.equal(branchInput.value, 'agent-os/fix-auth-flow-abcdef');
  branchInput.value = 'feat/custom-auth';
  branchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-create-branch-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.includes('branch:feat/custom-auth') && document.querySelector('[data-worktree-notice]'));
  assert.match(document.querySelector('[data-worktree-notice]').textContent, /feat\/custom-auth/);
  assert.match(document.querySelector('.session-meta').textContent, /feat\/custom-auth/);

  // 2. 已卸载且归档的 Worktree：直接应用回本地成功（状态变「已应用」），并支持二次确认丢弃归档快照
  const archivedDrawer = document.querySelector('[data-ended-drawer]');
  if (archivedDrawer) archivedDrawer.open = true;
  document.querySelector('[data-session="fedcba654321"]').click();
  await until(() => document.querySelector('[data-worktree-unloaded-banner]') && !document.querySelector('[data-session-worktree-apply]')?.disabled);
  document.querySelector('[data-session-worktree-apply]').click();
  await until(() => calls.includes('apply:unloaded-ok') && document.querySelector('[data-worktree-change-status="merged"]'));
  assert.match(document.querySelector('[data-worktree-change-status="merged"]').textContent, /已应用/);

  // 丢弃归档快照二次确认
  document.querySelector('[data-session-discard-snapshot]').click();
  await until(() => document.querySelector('[data-discard-snapshot-dialog]'));
  document.querySelector('[data-confirm-discard-snapshot]').click();
  await until(() => calls.includes('discard:fedcba654321') && !document.querySelector('[data-session-discard-snapshot]'));

  // 3. Local 会话不显示改动状态徽标、应用回本地与创建分支按钮
  document.querySelector('[data-session="local-1"]').click();
  await until(() => document.querySelector('.session-ws-badge.is-local'));
  assert.equal(document.querySelector('[data-worktree-change-status]'), null);
  assert.equal(document.querySelector('[data-session-worktree-apply]'), null);
  assert.equal(document.querySelector('[data-session-worktree-branch]'), null);
});

test('cockpit & setup DOM (WT-05): session header renders hookError banner and project setup form exposes setupCommand/cleanupCommand', async t => {
  const { setupSheet } = await import('../desktop/src/ui/setup.ts');
  const setupHtml = setupSheet('project', {
    revision: 'rev-1',
    restartRequired: false,
    connections: [],
    agents: [],
    pricing: [],
    projects: [{
      id: 'proj-a',
      name: 'Project A',
      workspaceDir: '/tmp/proj-a',
      repository: null,
      issuesEnabled: false,
      worktree: { setupCommand: 'cp "$AGENT_OS_PROJECT_DIR/.env" .env', cleanupCommand: './scripts/clean.sh' },
    }],
  }, 'proj-a');
  assert.match(setupHtml, /name="worktreeSetupCommand"/);
  assert.match(setupHtml, /name="worktreeCleanupCommand"/);
  assert.match(setupHtml, /AGENT_OS_PROJECT_DIR/);
  assert.match(setupHtml, /\.\/scripts\/clean\.sh/);

  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt05.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-29T00:00:00.000Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 0, worktreeCount: 1 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-hook-err', projectId: 'p', template: 'session', title: 'Hook Failed Session', goal: 'g', status: 'needs_attention', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-hook-err', workItemId: 'w-hook-err', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-hook-err', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/w-hook-err',
          workspace: {
            mode: 'worktree',
            isGitRepo: true,
            state: 'mounted',
            hookError: 'Worktree setupCommand 执行失败（退出码 1）：missing .env',
          },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-wt05.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="w-hook-err"]'));
  document.querySelector('[data-session="w-hook-err"]').click();
  await until(() => document.querySelector('[data-worktree-hook-error]'));
  const banner = document.querySelector('[data-worktree-hook-error]');
  assert.match(banner.textContent, /Worktree 钩子执行失败/);
  assert.match(banner.textContent, /missing \.env/);
});

test('cockpit & settings DOM (WT-06): no standalone Workspaces nav, Project ... cleanup modal, and Factory Settings -> Worktrees tab', async t => {
  // 1. 验证工厂设置页分页包含 Worktrees，且 worktreesSettingsHtml 渲染策略、盘点表与脏项二次确认
  const { SETTINGS_TABS } = await import('../desktop/src/ui/lobby.ts');
  assert.ok(SETTINGS_TABS.some(([key, label]) => key === 'worktrees' && label === 'Worktrees'), 'SETTINGS_TABS includes Worktrees');

  const { worktreesSettingsHtml } = await import('../desktop/src/ui/worktrees-settings.ts');
  const inventoryData = {
    settings: { autoCleanup: true, maxRetained: 15, worktreeDir: '/Users/dev/.agent-os/worktrees', mountedCount: 3 },
    items: [
      {
        id: 'legacy_flat:p:/tmp/wt/flat-1',
        kind: 'legacy_flat',
        projectId: 'p',
        projectName: '偃师',
        path: '/tmp/wt/flat-1',
        changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 },
        sizeBytes: 2048,
        safeDefault: true,
      },
      {
        id: 'orphan:p:/tmp/wt/p/orphan-dirty',
        kind: 'orphan',
        projectId: 'p',
        projectName: '偃师',
        path: '/tmp/wt/p/orphan-dirty',
        changeStatus: { kind: 'dirty', dirtyFiles: 2, unmergedCommits: 0 },
        sizeBytes: 4096,
        safeDefault: false,
        reason: '含 2 个未提交改动',
      },
      {
        id: 'legacy_branch:p:agent-os/11111111-1111-4111-8111-111111111111',
        kind: 'legacy_branch',
        projectId: 'p',
        projectName: '偃师',
        branch: 'agent-os/11111111-1111-4111-8111-111111111111',
        changeStatus: { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 },
        safeDefault: true,
      },
      {
        id: 'active:p:/tmp/wt/p/live-1',
        kind: 'active',
        projectId: 'p',
        projectName: '偃师',
        workItemId: 'live-1',
        title: '运行中会话',
        path: '/tmp/wt/p/live-1',
        changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 },
        sizeBytes: 1024,
        liveProcess: true,
        safeDefault: false,
        reason: '会话正在运行中，不可清理',
      },
    ],
  };

  const settingsView = worktreesSettingsHtml({
    data: inventoryData,
    selectedIds: new Set(['legacy_flat:p:/tmp/wt/flat-1', 'legacy_branch:p:agent-os/11111111-1111-4111-8111-111111111111']),
    forceConfirm: false,
    canRevealInFinder: true,
  });
  assert.match(settingsView, /\/Users\/dev\/\.agent-os\/worktrees/);
  assert.match(settingsView, /当前活跃 3 \/ 上限 15/);
  assert.match(settingsView, /在 Finder 中显示/);
  assert.match(settingsView, /历史平铺/);
  assert.match(settingsView, /孤儿目录/);
  assert.match(settingsView, /遗留分支/);
  assert.match(settingsView, /清理全部零改动 \/ 已合入项（2）/);
  assert.doesNotMatch(settingsView, /data-wt-dirty-confirm/);

  // 勾选脏项后：呈现红色二次确认框且未勾选确认前禁用「清理已勾选」按钮
  const dirtySelectedView = worktreesSettingsHtml({
    data: inventoryData,
    selectedIds: new Set(['orphan:p:/tmp/wt/p/orphan-dirty']),
    forceConfirm: false,
  });
  assert.match(dirtySelectedView, /data-wt-dirty-confirm/);
  assert.match(dirtySelectedView, /data-wt-clean-selected disabled/);

  // 2. 验证驾驶舱无独立「工作区」一级侧栏入口，且 Project 行 ... 菜单 → 紧凑清理弹窗完整可用
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt06.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-29T00:00:00.000Z';
  const cleanupPayloads = [];
  let currentItems = [...inventoryData.items];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 0, worktreeCount: 1, legacyCleanupCount: 2 },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'live-1', projectId: 'p', template: 'session', title: '运行中会话', goal: 'g', status: 'running', workspaceMode: 'worktree', createdAt: at, updatedAt: at },
        stage: { id: 's-1', workItemId: 'live-1', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-1', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/live-1',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/cockpit/worktrees') {
      assert.equal(parsedUrl.searchParams.get('projectId'), 'p');
      return Response.json({ settings: inventoryData.settings, items: currentItems });
    }
    if (path === '/api/v1/cockpit/worktrees/cleanup') {
      const body = JSON.parse(options.body);
      cleanupPayloads.push(body);
      const removedPaths = new Set(body.targets.map(target => target.path).filter(Boolean));
      const removedBranches = new Set(body.targets.map(target => target.branch).filter(Boolean));
      currentItems = currentItems.filter(item => !(item.path && removedPaths.has(item.path)) && !(item.branch && removedBranches.has(item.branch)));
      snapshot.project.legacyCleanupCount = 0;
      return Response.json({
        cleaned: body.targets.map(target => ({ ...target, freedBytes: 1024 })),
        skipped: [],
        freedBytes: body.targets.length * 1024,
      });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-wt06.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-project-menu-toggle="p"]'));

  // 严格核验：左侧图标栏与主导航没有独立的「工作区」导航入口
  const railText = document.querySelector('.cockpit-rail')?.textContent ?? '';
  const navText = document.querySelector('[data-cockpit-nav]')?.textContent ?? '';
  assert.doesNotMatch(railText, /工作区/);
  assert.doesNotMatch(navText, /工作区/);
  assert.equal(document.querySelector('[data-project-legacy-count="2"]')?.textContent, '2');

  // 点击 Project 行 ... 按钮打开项目菜单 → 点「清理本项目 Worktree 与遗留分支…」
  document.querySelector('[data-project-menu-toggle="p"]').click();
  await until(() => document.querySelector('[data-project-menu-action="cleanup-worktrees"]'));
  assert.ok(document.querySelector('[data-project-menu-action="new-session"]'));
  document.querySelector('[data-project-menu-action="cleanup-worktrees"]').click();
  await until(() => document.querySelector('[data-project-cleanup-list]'));

  // 默认勾选 2 个 safeDefault 项（flat-1 与 merged legacy branch）；脏孤儿项未勾选；运行中项禁用
  const flatBox = document.querySelector('[data-project-cleanup-select="legacy_flat:p:/tmp/wt/flat-1"]');
  const dirtyBox = document.querySelector('[data-project-cleanup-select="orphan:p:/tmp/wt/p/orphan-dirty"]');
  const liveBox = document.querySelector('[data-project-cleanup-select="active:p:/tmp/wt/p/live-1"]');
  assert.equal(flatBox.checked, true);
  assert.equal(dirtyBox.checked, false);
  assert.equal(liveBox.disabled, true);

  // 点击清理所选项 → 发送 forceDirty: false 仅清理 2 个安全项，显示结果提示
  document.querySelector('[data-project-cleanup-run]').click();
  await until(() => cleanupPayloads.length === 1 && document.querySelector('[data-project-cleanup-result]'));
  assert.equal(cleanupPayloads[0].forceDirty, false);
  assert.equal(cleanupPayloads[0].targets.length, 2);
  assert.match(document.querySelector('[data-project-cleanup-result]').textContent, /已清理 2 项/);

  // 显式勾选脏孤儿项 → 弹出红色确认框，未勾选确认前清理按钮禁用，勾选确认后提交 forceDirty: true
  const dirtyBox2 = document.querySelector('[data-project-cleanup-select="orphan:p:/tmp/wt/p/orphan-dirty"]');
  dirtyBox2.checked = true;
  dirtyBox2.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-project-cleanup-dirty-warn]'));
  assert.equal(document.querySelector('[data-project-cleanup-run]').disabled, true);
  const confirmBox = document.querySelector('[data-project-cleanup-force-confirm]');
  confirmBox.checked = true;
  confirmBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => !document.querySelector('[data-project-cleanup-run]').disabled);
  document.querySelector('[data-project-cleanup-run]').click();
  await until(() => cleanupPayloads.length === 2);
  assert.equal(cleanupPayloads[1].forceDirty, true);
  assert.equal(cleanupPayloads[1].targets.length, 1);
});

test('cockpit DOM (WT-07): Local Git session quick handoff to Worktree modal (same-Agent default, includeLocalDirty, note, non-Git hidden)', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-wt07.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-11-29T00:00:00.000Z';
  const handoffCalls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 1, worktreeCount: 0 },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'local-git-1', projectId: 'p', template: 'session', title: '本地讨论方案', goal: '讨论', status: 'needs_attention', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
        stage: { id: 's-lg', workItemId: 'local-git-1', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-lg', attempt: 1, state: 'review', worktree: '/tmp/repo',
          workspace: { mode: 'local', isGitRepo: true, branch: 'main' },
          permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '讨论方案', at, delivered: true }], steps: [], state: 'review', conclusion: '方案已定' }],
          handoffReady: { available: true, round: 1 },
        },
      },
      {
        workItem: { id: 'local-nongit-1', projectId: 'p', template: 'session', title: '非 Git 本地', goal: 'g', status: 'needs_attention', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
        stage: { id: 's-lng', workItemId: 'local-nongit-1', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-lng', attempt: 1, state: 'review', worktree: '/tmp/plain',
          workspace: { mode: 'local', isGitRepo: false },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: 'hello', at, delivered: true }], steps: [], state: 'review', conclusion: 'ok' }],
          handoffReady: { available: false, reason: '非 Git 目录暂不支持带快照转交' },
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/stages/s-lg/handoff') {
      const body = JSON.parse(options.body);
      handoffCalls.push(body);
      const createdItem = {
        workItem: {
          id: 'wt-from-local', projectId: 'p', template: 'session', title: 'Worktree 接自 #LOCAL- · 本地讨论方案',
          goal: 'handoff', status: 'running', workspaceMode: 'worktree', requestedAgents: { develop: body.agentId },
          sessionSource: { requestId: body.requestId, workItemId: 'local-git-1', stageId: 's-lg', attempt: 1, round: 1, controlVersion: 1, agentId: 'claude', tree: 't', commit: 'c', instruction: body.note ?? '' },
          createdAt: at, updatedAt: at,
        },
        stage: { id: 's-new-wt', workItemId: 'wt-from-local', seq: 0, stageKey: 'session', capability: 'develop', agentId: body.agentId, status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-new-wt', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/wt-from-local',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      };
      snapshot.items.push(createdItem);
      return Response.json({ created: true, workItem: { id: 'wt-from-local', workItem: createdItem.workItem } }, { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-wt07.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="local-git-1"]'));

  // 1. 非 Git Local 会话不显示「转到独立 Worktree…」按钮
  document.querySelector('[data-session="local-nongit-1"]').click();
  await until(() => document.querySelector('.session-ws-badge.is-local'));
  assert.equal(document.querySelector('[data-session-local-to-worktree]'), null);

  // 2. Git Local 会话：头部与右键菜单均提供「转到独立 Worktree…」入口
  document.querySelector('[data-session="local-git-1"]').click();
  await until(() => document.querySelector('[data-session-local-to-worktree]') && !document.querySelector('[data-session-local-to-worktree]').disabled);
  document.querySelector('[data-session="local-git-1"]').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  await until(() => document.querySelector('[data-context-action="local-to-worktree"]'));
  document.querySelector('[data-context-action="local-to-worktree"]').click();
  await until(() => document.querySelector('[data-local-to-worktree-dialog]'));

  // 默认选中当前 Agent (claude)，includeLocalDirty 默认不勾选
  const agentSelect = document.querySelector('[data-l2w-agent]');
  const dirtyCheck = document.querySelector('[data-l2w-include-dirty]');
  const noteInput = document.querySelector('[data-l2w-note]');
  assert.equal(agentSelect.value, 'claude');
  assert.match(agentSelect.selectedOptions[0].textContent, /保持当前 Agent/);
  assert.equal(dirtyCheck.checked, false);

  // 勾选带入主仓库未提交改动并填补充说明后提交 → 切到新 Worktree 会话并可回跳原 Local 会话
  dirtyCheck.checked = true;
  dirtyCheck.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  noteInput.value = '在隔离目录里写代码';
  document.querySelector('[data-local-to-worktree-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => handoffCalls.length === 1 && document.querySelector('[data-session-source="local-git-1"]'));
  assert.equal(handoffCalls[0].agentId, 'claude');
  assert.equal(handoffCalls[0].workspaceMode, 'worktree');
  assert.equal(handoffCalls[0].includeLocalDirty, true);
  assert.equal(handoffCalls[0].allowSameAgent, true);
  assert.equal(handoffCalls[0].note, '在隔离目录里写代码');
});

test('cockpit DOM regressions (P0 #7/#8, P1 #14, P2): modal drafts survive polling, modal cleanup error, Escape/IME/projectMenu/palette/backdrop, and skippedReason notices', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-regressions.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  const at = '2026-11-29T02:00:00.000Z';
  let pollCount = 0;
  let cleanupFail = true;
  let handoffFail = true;
  let slowPinResolve;
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'main', branches: ['main'], activeLocalCount: 1, worktreeCount: 1, legacyCleanupCount: 1 },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-wt', projectId: 'p', template: 'session', title: 'Worktree 会话', goal: 'g', status: 'needs_attention', workspaceMode: 'worktree', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
        stage: { id: 's-wt', workItemId: 'w-wt', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-wt', attempt: 1, state: 'waiting', worktree: '/tmp/wt/p/w-wt',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', changeStatus: { kind: 'dirty', dirtyFiles: 1, unmergedCommits: 0 } },
          permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      },
      {
        workItem: { id: 'w-local', projectId: 'p', template: 'session', title: '本地会话', goal: 'g2', status: 'needs_attention', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
        stage: { id: 's-local', workItemId: 'w-local', seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-local', attempt: 1, state: 'review', worktree: '/tmp/repo',
          workspace: { mode: 'local', isGitRepo: true, branch: 'main' },
          permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '讨论', at, delivered: true }], steps: [], state: 'review', conclusion: 'ok' }],
          handoffReady: { available: true, round: 1 },
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') { pollCount++; return Response.json(snapshot); }
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/cockpit/skills') {
      return Response.json({
        projects: [{ id: 'p', name: '偃师' }],
        selectedProjectId: 'p',
        engines: {
          'claude-code': { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
          codex: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
          agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
        },
        skills: [],
        diagnostics: [],
      });
    }
    if (path === '/api/v1/cockpit/worktrees') {
      return Response.json({
        settings: { autoCleanup: true, maxRetained: 15, worktreeDir: '/tmp/wt', mountedCount: 1 },
        items: [{
          id: 'legacy_flat:p:/tmp/wt/flat-1',
          kind: 'legacy_flat',
          projectId: 'p',
          projectName: '偃师',
          path: '/tmp/wt/flat-1',
          changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 },
          sizeBytes: 1024,
          safeDefault: true,
        }],
      });
    }
    if (path === '/api/v1/cockpit/worktrees/cleanup') {
      if (cleanupFail) return Response.json({ error: '磁盘正被占用' }, { status: 500 });
      return Response.json({ cleaned: [], skipped: [], freedBytes: 0 });
    }
    if (path === '/api/v1/stages/s-local/handoff') {
      if (handoffFail) return Response.json({ error: '测试交接失败' }, { status: 400 });
      return Response.json({ created: true, workItem: { id: 'w-wt' } }, { status: 201 });
    }
    if (path.endsWith('/diffs')) {
      return Response.json({
        rounds: [],
        current: { attempt: 1, round: 0, base: 'a', head: 'b', tree: 'c', scope: 'total', stat: '', patch: '+ok', files: [{ status: 'M', path: 'a.ts', additions: 1, deletions: 0 }], selectedFile: 'a.ts', recordedAt: at },
      });
    }
    if (path === '/api/v1/cockpit/sessions/w-wt/worktree/pin') {
      await new Promise(resolve => { slowPinResolve = resolve; });
      return Response.json({ workItem: snapshot.items[0].workItem, pinned: true, changed: true });
    }
    if (path === '/api/v1/cockpit/sessions/w-wt/worktree/unload') {
      return Response.json({ unloaded: false, snapshotSaved: false, branchRemoved: false, skippedReason: '检测到外部终端进程仍在运行' });
    }
    if (path === '/api/v1/cockpit/sessions/w-wt/archive') {
      snapshot.items[0].workItem.archivedAt = at;
      return Response.json({ workItem: snapshot.items[0].workItem, changed: true, worktreeUnloaded: false, worktreeSkippedReason: '工作区已锁定，跳过自动卸载' });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-regressions.invalid', 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 50, minRetryMs: 50, maxRetryMs: 100 },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session="w-wt"]'));

  // 1. P0 #7: create-branch 输入框在 1.5s（此处 50ms）轮询后保持同一 DOM 节点、内容与焦点
  document.querySelector('[data-session="w-wt"]').click();
  await until(() => document.querySelector('[data-session-worktree-branch]') && !document.querySelector('[data-session-worktree-branch]').disabled);
  document.querySelector('[data-session-worktree-branch]').click();
  await until(() => document.querySelector('[data-branch-name-input]'));
  const branchInput = document.querySelector('[data-branch-name-input]');
  branchInput.focus();
  branchInput.value = 'feat/survives-poll';
  branchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const pollsBeforeBranch = pollCount;
  await until(() => pollCount >= pollsBeforeBranch + 2);
  assert.strictEqual(document.querySelector('[data-branch-name-input]'), branchInput, 'branch input DOM node must not be replaced by polling');
  assert.equal(branchInput.value, 'feat/survives-poll');
  assert.strictEqual(document.activeElement, branchInput);

  // P2: 弹窗内拖选释放到背景不关闭；点背景或触发原生 cancel 关闭弹窗
  const confirmDialog = document.querySelector('[data-session-confirm]');
  branchInput.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
  confirmDialog.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.ok(document.querySelector('[data-branch-name-input]'), 'drag-selecting text out to backdrop must NOT close confirm dialog');
  confirmDialog.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
  confirmDialog.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.querySelector('[data-branch-name-input]'), null, 'true backdrop click closes confirm dialog');

  // 原生 cancel 事件清空 confirmDialog
  document.querySelector('[data-session-worktree-branch]').click();
  await until(() => document.querySelector('[data-branch-name-input]'));
  confirmDialog.dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
  assert.equal(document.querySelector('[data-branch-name-input]'), null, 'native cancel event cleanly closes confirm dialog');

  // 2. P1 #14: Escape 忽略 CJK IME 组合输入，且关闭 confirmDialog 后立即 return 不误关底下的 Diff 抽屉
  document.querySelector('[data-session-diff-open]').click();
  await until(() => !document.querySelector('[data-session-diff]').hidden);
  document.querySelector('[data-session-worktree-branch]').click();
  await until(() => document.querySelector('[data-branch-name-input]'));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  assert.ok(document.querySelector('[data-branch-name-input]'), 'Escape during IME composition must not close confirm dialog');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: false, bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-branch-name-input]'), null, 'Escape closes confirm dialog');
  assert.equal(document.querySelector('[data-session-diff]').hidden, false, 'Escape must return after closeConfirmDialog without closing diff drawer');
  document.querySelector('[data-session-diff-close]').click();

  // 3. P0 #8: local-to-worktree 弹窗在轮询、checkbox/select 切换以及校验/提交失败时完整保留 note/agentId/includeLocalDirty
  document.querySelector('[data-session="w-local"]').click();
  await until(() => document.querySelector('[data-session-local-to-worktree]') && !document.querySelector('[data-session-local-to-worktree]').disabled);
  document.querySelector('[data-session-local-to-worktree]').click();
  await until(() => document.querySelector('[data-l2w-note]'));
  const noteInput = document.querySelector('[data-l2w-note]');
  const agentSelect = document.querySelector('[data-l2w-agent]');
  const dirtyBox = document.querySelector('[data-l2w-include-dirty]');
  noteInput.focus();
  noteInput.value = '保留这段补充说明';
  noteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dirtyBox.checked = true;
  dirtyBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  agentSelect.value = 'codex';
  agentSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const pollsBeforeL2w = pollCount;
  await until(() => pollCount >= pollsBeforeL2w + 2);
  assert.strictEqual(document.querySelector('[data-l2w-note]'), noteInput, 'l2w textarea DOM node must survive poll and checkbox/select changes');
  assert.equal(noteInput.value, '保留这段补充说明');
  assert.equal(dirtyBox.checked, true);
  assert.equal(agentSelect.value, 'codex');

  // 提交失败时错误显示在弹窗内且草稿字段全部保留
  document.querySelector('[data-local-to-worktree-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => {
    const err = document.querySelector('[data-l2w-error]');
    return err && !err.hidden && err.textContent.includes('测试交接失败');
  });
  assert.equal(document.querySelector('[data-l2w-note]').value, '保留这段补充说明');
  assert.equal(document.querySelector('[data-l2w-agent]').value, 'codex');
  assert.equal(document.querySelector('[data-l2w-include-dirty]').checked, true);
  document.querySelector('[data-confirm-cancel]').click();

  // 4. P1 #14: projectCleanup 弹窗加宽 .is-wide，且 runProjectCleanupDialog 失败错误渲染在弹窗内
  document.querySelector('[data-project-menu-toggle="p"]').click();
  await until(() => document.querySelector('[data-project-menu-action="cleanup-worktrees"]'));
  document.querySelector('[data-project-menu-action="cleanup-worktrees"]').click();
  await until(() => document.querySelector('[data-project-cleanup-list]'));
  assert.equal(confirmDialog.classList.contains('is-wide'), true, 'cleanup dialog gets wide class to avoid overflow');
  document.querySelector('[data-project-cleanup-run]').click();
  await until(() => {
    const err = document.querySelector('[data-project-cleanup-error]');
    return err && !err.hidden && err.textContent.includes('磁盘正被占用');
  });
  assert.ok(document.querySelector('[data-project-cleanup-list]'), 'cleanup list remains visible after error inside modal');
  document.querySelector('[data-confirm-cancel]').click();
  assert.equal(confirmDialog.classList.contains('is-wide'), false);

  // 5. P1 #14: projectMenu 在 Escape (忽略 IME)、scroll、resize、contextmenu、select() 与 openSkillsView() 下正确关闭
  const openProjectMenu = async () => {
    document.querySelector('[data-project-menu-toggle="p"]').click();
    await until(() => !document.querySelector('[data-project-menu]').hidden);
  };
  await openProjectMenu();
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-project-menu]').hidden, false, 'IME Escape keeps projectMenu open');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: false, bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'Escape closes projectMenu');

  await openProjectMenu();
  document.querySelector('.cockpit-nav-active').dispatchEvent(new dom.window.Event('scroll', { bubbles: false }));
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'scroll closes projectMenu');

  await openProjectMenu();
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'resize closes projectMenu');

  await openProjectMenu();
  document.querySelector('#app').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'contextmenu closes projectMenu');

  await openProjectMenu();
  document.querySelector('[data-session="w-wt"]').click();
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'select() closes projectMenu');

  await openProjectMenu();
  document.querySelector('[data-rail-skills]').click();
  assert.equal(document.querySelector('[data-project-menu]').hidden, true, 'openSkillsView() closes projectMenu');
  document.querySelector('[data-rail-toggle-nav]').click();
  await until(() => !document.querySelector('[data-cockpit-body]').classList.contains('is-skills-view'));

  // 6. P1 #14: data-jump-session 关闭 [data-session-palette] 而非第一个 <dialog> ([data-session-confirm])
  const paletteDialog = document.querySelector('[data-session-palette]');
  let confirmCloses = 0;
  let paletteCloses = 0;
  confirmDialog.close = () => { confirmCloses++; confirmDialog.removeAttribute('open'); };
  paletteDialog.showModal = () => { paletteDialog.setAttribute('open', ''); };
  paletteDialog.close = () => { paletteCloses++; paletteDialog.removeAttribute('open'); };
  document.querySelector('[data-jump]').click();
  await until(() => document.querySelector('[data-jump-session="w-wt"]'));
  document.querySelector('[data-jump-session="w-wt"]').click();
  assert.equal(paletteCloses, 1, 'palette dialog closed by data-jump-session');
  assert.equal(confirmCloses, 0, 'confirm dialog must NOT be closed by data-jump-session');

  // 7. P1 #14: Cmd+N / Cmd+K 在 busy 期间被拦截
  await until(() => document.querySelector('[data-session-pin-toggle]') && !document.querySelector('[data-session-pin-toggle]').disabled);
  document.querySelector('[data-session-pin-toggle]').click();
  await until(() => typeof slowPinResolve === 'function');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
  assert.equal(document.querySelector('[data-cockpit-content]').dataset.session, 'w-wt', 'Cmd+N blocked while busy');
  assert.equal(paletteDialog.hasAttribute('open'), false, 'Cmd+K blocked while busy');
  slowPinResolve();
  await until(() => !document.querySelector('[data-session-pin-toggle]')?.disabled);

  // 8. P2: unloadWorktree skippedReason 与 archiveSession worktreeSkippedReason 均展示可见提示
  document.querySelector('[data-session="w-wt"]').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  await until(() => document.querySelector('[data-context-action="unload-worktree"]'));
  document.querySelector('[data-context-action="unload-worktree"]').click();
  await until(() => document.querySelector('[data-worktree-notice]')?.textContent?.includes('检测到外部终端进程仍在运行'));
  assert.match(document.querySelector('[data-worktree-notice]').textContent, /未卸载 Worktree：检测到外部终端进程仍在运行/);

  document.querySelector('[data-session="w-wt"]').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  await until(() => document.querySelector('[data-context-action="archive"]'));
  document.querySelector('[data-context-action="archive"]').click();
  await until(() => document.querySelector('[data-worktree-notice]')?.textContent?.includes('工作区已锁定，跳过自动卸载'));
  assert.match(document.querySelector('[data-worktree-notice]').textContent, /会话已归档，但未卸载 Worktree：工作区已锁定，跳过自动卸载/);
});

test('factory settings Worktrees regressions (P1 #12, P1 #13, P2): orphan group sorts last, empty maxRetained rejected, draft survives toggle & SSE, refresh error preserves inventory, and Tauri Finder string error handled', async t => {
  const { worktreesSettingsHtml } = await import('../desktop/src/ui/worktrees-settings.ts');

  // 1. P2: 未归属孤儿组排在最后，即便输入列表中出现在最前面；maxRetained 带 required 属性
  const sortedHtml = worktreesSettingsHtml({
    data: {
      settings: { autoCleanup: true, maxRetained: 10, worktreeDir: '/Users/dev/.agent-os/worktrees', mountedCount: 1 },
      items: [
        { id: 'orphan:unassigned:/tmp/wt/x', kind: 'orphan', path: '/tmp/wt/x', changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }, safeDefault: true },
        { id: 'active:p1:/tmp/wt/p1/a', kind: 'active', projectId: 'p1', projectName: 'Alpha', workItemId: 'a', title: 'A', path: '/tmp/wt/p1/a', changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }, safeDefault: true },
        { id: 'legacy:p2:/tmp/wt/p2/b', kind: 'legacy_flat', projectId: 'p2', projectName: 'Beta', path: '/tmp/wt/p2/b', changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }, safeDefault: true },
      ],
    },
    selectedIds: new Set(),
    forceConfirm: false,
  });
  const groupIds = [...sortedHtml.matchAll(/data-wt-project-group="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(groupIds, ['p1', 'p2', '__unassigned__'], 'unassigned orphan group must sort last');
  assert.match(sortedHtml, /<input type="number" name="maxRetained"[^>]*\brequired\b/, 'maxRetained input has required attribute');

  // 2. App 设置 → Worktrees 交互与 SSE 保护
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://factory-wt.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'matchMedia'].map(key => [key, globalThis[key]]));
  let invokeRejection = '目录尚未创建或不存在于本机（首次创建 Worktree 会话后会自动生成；若连接的是远程核心，则无法直接打开本机 Finder）';
  dom.window.__TAURI_INTERNALS__ = {
    invoke: async () => { throw invokeRejection; },
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
    matchMedia: () => ({ matches: false }),
  });

  let settingsPatchCalls = 0;
  let worktreesFetchCount = 0;
  let failWorktreesFetch = false;
  let deferredFirst;
  let overlapMode = false;
  let overlapCalls = 0;
  const baseInventory = {
    settings: { autoCleanup: true, maxRetained: 15, worktreeDir: '/Users/dev/.agent-os/worktrees', mountedCount: 2 },
    items: [
      { id: 'orphan:unassigned:/tmp/wt/u', kind: 'orphan', path: '/tmp/wt/u', changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }, safeDefault: true },
      { id: 'legacy:p1:/tmp/wt/p1/flat', kind: 'legacy_flat', projectId: 'p1', projectName: 'Alpha', path: '/tmp/wt/p1/flat', changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }, safeDefault: true },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 1, workItems: [] });
    if (path === '/api/v1/projects') return Response.json({ projects: [{ id: 'p1', name: 'Alpha', issues: false }] });
    if (path === '/api/v1/usage') return Response.json({ totalUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, unknownCostCalls: 0, byProject: {} });
    if (path === '/api/v1/progress') return Response.json({ items: [], relations: [] });
    if (path === '/api/v1/coordination/main') return Response.json({ id: 'c-main', title: '总管', agentId: 'coord', projectIds: ['p1'], workItemIds: [], createdAt: '2026-11-29T00:00:00Z' });
    if (path === '/api/v1/coordination/status') return Response.json({ queued: { messages: 0, followups: 0 }, failed: { messages: [], followups: [] } });
    if (path === '/api/v1/coordination/conversations/c-main/messages') return Response.json({ conversation: { id: 'c-main' }, messages: [], hasMore: false });
    if (path === '/api/v1/coordination/conversations/c-main/followups') return Response.json({ followups: [] });
    if (path === '/api/v1/coordination/advice') return Response.json({ advice: [] });
    if (path === '/api/v1/policies') return Response.json({ rules: [], projectRules: {}, actions: [] });
    if (path === '/api/v1/gates' || path === '/api/v1/clarifications' || path === '/api/v1/escalations' || path === '/api/v1/candidates' || path === '/api/v1/instructions' || path === '/api/v1/work-item-relations') {
      return Response.json({ gates: [], clarifications: [], escalations: [], candidates: [], instructions: [], relations: [] });
    }
    if (path === '/api/v1/project-reviews') return Response.json({ plans: [], suggestions: [] });
    if (path === '/api/v1/setup') return Response.json({ revision: 'r1', restartRequired: false, connections: [], agents: [], pricing: [], projects: [] });
    if (path === '/api/v1/cockpit/worktrees') {
      worktreesFetchCount++;
      if (failWorktreesFetch) return Response.json({ error: '扫描超时' }, { status: 500 });
      if (overlapMode) {
        const callNo = ++overlapCalls;
        if (callNo === 1) {
          await new Promise(resolve => { deferredFirst = resolve; });
          return Response.json({
            ...baseInventory,
            settings: { ...baseInventory.settings, mountedCount: 99 },
          });
        }
        return Response.json({
          ...baseInventory,
          settings: { ...baseInventory.settings, mountedCount: 7 },
        });
      }
      return Response.json(baseInventory);
    }
    if (path === '/api/v1/cockpit/worktrees/settings') {
      settingsPatchCalls++;
      return Response.json({ ...baseInventory.settings, ...JSON.parse(options.body) });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { App } = await import('../desktop/src/ui/app.ts');
  const app = new App(new CoreClient('http://factory-wt.invalid', 'test-token'), document.querySelector('#app'), () => {});
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-view="settings"]'));
  document.querySelector('[data-view="settings"]').click();
  await until(() => document.querySelector('[data-settings-tab="worktrees"]'));
  document.querySelector('[data-settings-tab="worktrees"]').click();
  await until(() => document.querySelector('[data-wt-settings-form]'));

  // P1 #13: 空 maxRetained 被拒绝，不会静默强转为 0
  const maxInput = document.querySelector('[data-wt-settings-form] input[name="maxRetained"]');
  maxInput.value = '';
  maxInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-wt-settings-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-wt-notice]')?.textContent?.includes('保留上限'));
  assert.equal(settingsPatchCalls, 0, 'empty maxRetained must NOT send PATCH request');

  // P1 #13: 策略表单未保存草稿在勾选盘点项和无关 SSE 回调（onBoard / refreshDecisions / refreshPolicies）后保持不变
  const maxInput2 = document.querySelector('[data-wt-settings-form] input[name="maxRetained"]');
  const autoBox = document.querySelector('[data-wt-settings-form] input[name="autoCleanup"]');
  maxInput2.value = '42';
  maxInput2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  autoBox.checked = false;
  autoBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

  const firstItemBox = document.querySelector('[data-wt-select="legacy:p1:/tmp/wt/p1/flat"]');
  firstItemBox.checked = false;
  firstItemBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.strictEqual(document.querySelector('[data-wt-settings-form] input[name="maxRetained"]'), maxInput2, 'inventory checkbox toggle must not wipe policy form DOM');
  assert.equal(maxInput2.value, '42');
  assert.equal(autoBox.checked, false);

  app.onBoard({ seq: 2, items: new Map() });
  await app.refreshDecisions();
  await app.refreshPolicies();
  assert.strictEqual(document.querySelector('[data-wt-settings-form] input[name="maxRetained"]'), maxInput2, 'unrelated SSE callbacks must not re-render worktrees settings desk');
  assert.equal(maxInput2.value, '42');
  assert.equal(autoBox.checked, false);

  // P2: 刷新盘点失败时保留已加载列表并展示错误提示
  failWorktreesFetch = true;
  document.querySelector('[data-wt-refresh]').click();
  await until(() => document.querySelector('[data-wt-error]')?.textContent?.includes('扫描超时'));
  assert.ok(document.querySelector('[data-wt-item-row="legacy:p1:/tmp/wt/p1/flat"]'), 'existing inventory preserved on refresh error');
  assert.equal(document.querySelector('[data-wt-settings-form] input[name="maxRetained"]').value, '42', 'draft preserved across refresh error');

  // P2: 并发 loadWorktrees 乱序返回时丢弃过期响应（worktreesLoadSeq）
  failWorktreesFetch = false;
  overlapMode = true;
  overlapCalls = 0;
  const pSlow = app.loadWorktrees(true);
  const pFast = app.loadWorktrees(true);
  await pFast;
  assert.match(document.querySelector('[data-wt-mounted-meter]').textContent, /当前活跃 7/);
  deferredFirst();
  await pSlow;
  assert.match(document.querySelector('[data-wt-mounted-meter]').textContent, /当前活跃 7/, 'stale earlier loadWorktrees response must be ignored');
  overlapMode = false;

  // P2: SSE 重连 (onConnection live) 在 worktrees 分页自动刷新盘点，且保留未保存草稿
  const countBeforeReconnect = worktreesFetchCount;
  app.onConnection({ kind: 'live' });
  await until(() => worktreesFetchCount > countBeforeReconnect);
  assert.equal(document.querySelector('[data-wt-settings-form] input[name="maxRetained"]').value, '42', 'policy draft survives SSE reconnect refresh');

  // P1 #12: Finder 打开失败收到 Tauri 纯字符串 reject 时正确展示友好中文提示，绝不出现 undefined
  document.querySelector('[data-wt-reveal-root]').click();
  await until(() => document.querySelector('[data-wt-notice]')?.textContent?.includes('托管根目录尚未在本机创建'));
  assert.doesNotMatch(document.querySelector('[data-wt-notice]').textContent, /undefined/);
  assert.match(document.querySelector('[data-wt-notice]').textContent, /\/Users\/dev\/\.agent-os\/worktrees/);

  invokeRejection = '权限不足';
  document.querySelector('[data-wt-reveal-root]').click();
  await until(() => document.querySelector('[data-wt-notice]')?.textContent?.includes('无法在 Finder 中打开：权限不足'));
  assert.doesNotMatch(document.querySelector('[data-wt-notice]').textContent, /undefined/);
});

test('setupSheet (P2): worktree hook inputs enforce maxlength=2000 and escape values defensively', async () => {
  const { setupSheet } = await import('../desktop/src/ui/setup.ts');
  const html = setupSheet('project', {
    revision: 'rev-1',
    restartRequired: false,
    connections: [],
    agents: [],
    pricing: [],
    projects: [{
      id: 'proj-esc',
      name: 'Escaped Project',
      workspaceDir: '/tmp/proj',
      repository: null,
      issuesEnabled: false,
      worktree: {
        setupCommand: 'echo "hi" <tag> & \'x\'',
        cleanupCommand: './stop.sh "arg"',
      },
    }],
  }, 'proj-esc');
  assert.match(html, /name="worktreeSetupCommand"[^>]*maxlength="2000"/);
  assert.match(html, /name="worktreeCleanupCommand"[^>]*maxlength="2000"/);
  assert.match(html, /echo &quot;hi&quot; &lt;tag&gt; &amp; &#39;x&#39;/);
  assert.match(html, /\.\/stop\.sh &quot;arg&quot;/);
});
