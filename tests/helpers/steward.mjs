// Real SQLite/session parser with synthetic local Codex receipts. No CLI or user database.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/task-center/db.ts';
import { TaskStore } from '../../src/task-center/store.ts';
import { ProjectRegistry } from '../../src/task-center/project-registry.ts';
import { AdminTokenStore } from '../../src/task-center/auth.ts';
import { LocalStageExecutor } from '../../src/task-center/local-executor.ts';
import { stageLogPath } from '../../src/task-center/stage-logs.ts';
import { AttemptInbox } from '../../src/task-center/live-input.ts';
import { createTaskCenterServer } from '../../src/task-center/http.ts';

export function stewardFixture(t, { controls } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'armil-steward-'));
  const dataDir = join(root, 'data');
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees'),
    env: { HOME: root, CODEX_HOME: join(root, 'codex') } });
  const projects = ['Armil', 'Relay', 'Desk'].map(name => {
    const workspaceDir = join(root, name);
    mkdirSync(workspaceDir);
    return { id: name.toLowerCase(), name, workspaceDir, maxConcurrency: 2 };
  });
  const registry = new ProjectRegistry({ db, store, staticProjects: projects, defaultConcurrency: 2 });
  const ids = projects.map(p => p.id);
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ids };
  const server = createTaskCenterServer({ store, tokens, projects, controls, liveInput: local, projectRegistry: registry,
    cockpit: { projectId: ids[0], projectIds: ids, agents: [agent], executor: local } });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    local.dispose(); db.close(); rmSync(root, { recursive: true, force: true });
  });
  async function listen() {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  async function request(path, patch, token = admin, method = patch ? 'PATCH' : 'GET') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path,
      { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: patch && JSON.stringify(patch) });
    return { status: res.status, body: await res.json() };
  }
  function seed(projectId, title, answer, parentWorkItemId) {
    const item = store.createWorkItem({ projectId, template: 'session', title, goal: title, workspaceMode: 'local',
      requestedAgents: { develop: agent.id }, parentWorkItemId });
    const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'fixture', 600000, agent.id);
    const dir = join(dataDir, 'control', stage.id + '-a1');
    const log = stageLogPath(dataDir, stage.id, 1);
    mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
    const inbox = new AttemptInbox(dir);
    const threadId = 'fixture-' + stage.id;
    writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'codex', controlDir: dir, sessionId: threadId,
      worktree: registry.getById(projectId).workspaceDir, workspaceMode: 'local', isGitRepo: false, startedAt: stage.updatedAt }));
    writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId, settledStartSeq: 0 }));
    const seq = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: title }] } }),
      { kind: 'prompt', method: 'turn/start', text: title });
    writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
    const turn = { id: 't1' };
    const append = rows => appendFileSync(log, rows.map(row => JSON.stringify(row) + '\n').join(''));
    append([{ id: seq, result: { turn } }, { method: 'turn/started', params: { turn } },
      { method: 'item/agentMessage/delta', params: { turnId: turn.id, itemId: 'answer', delta: '正在检查' } }]);
    function finish(text) {
      append([{ method: 'item/completed', params: { turnId: turn.id, item: { id: 'answer', type: 'agentMessage', text } } },
        { method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } }]);
      local.notifySessionChange(stage.id, { immediate: true });
    }
    if (answer) finish(answer);
    function goal(status = 'active') {
      append([{ method: 'thread/goal/updated', params: { threadId, turnId: turn.id,
        goal: { objective: '核对现有快捷键', status, tokenBudget: 10000, tokensUsed: 10,
          createdAt: stage.updatedAt, updatedAt: stage.updatedAt } } }]);
      local.notifySessionChange(stage.id, { immediate: true });
    }
    return { item, stage, finish, dir, goal };
  }
  function trio() {
    return [seed('armil', '整理快捷键说明'), seed('relay', '重启后审批重复', '保留几天的审批记录？\n状态：等你回答'),
      seed('desk', '会话列表间距', '已调整列表间距。\n状态：完成')];
  }
  const post = (path, body, token) => request(path, body, token, 'POST');
  return { post, root, db, store, tokens, admin, local, projects, ids, registry, server, listen, request, seed, trio };
}
