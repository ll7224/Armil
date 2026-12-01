import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  WorktreeFileSchema,
  WorktreeFileWriteConflictSchema,
  WorktreeFileWriteResultSchema,
  WorktreeTreeResponseSchema,
} from '../src/task-center/api-contract.ts';
import { CoreClient } from '../desktop/src/api.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

const jsonl = rows => `${rows.map(r => JSON.stringify(r)).join('\n')}\n`;

function seedGitRepo(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# Workbench\n');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

test('workbench files HTTP API enforces running/archived/accepted/elsewhere/unloaded guards, optimistic lock 409 conflict, large writes, and tree overlay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-workbench-http-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'repo');
  const base = seedGitRepo(workspaceDir);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const ledger = new UsageLedger(db, {});
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });

  const project = { id: 'p1', name: 'Demo', workspaceDir, maxConcurrency: 2 };
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p1'] };
  const item = store.createWorkItem({ projectId: 'p1', template: 'session', title: '文件工作台接口测试', goal: '验证读写与文件树', requestedAgents: { develop: 'codex' } });
  const stage = store.listStageTasks(item.id)[0];
  const claimed = store.claimStage(stage.id, 'owner', 30_000, 'codex');
  assert.ok(claimed);

  const dir = join(dataDir, 'control', `${claimed.id}-a${claimed.attempts}`);
  const logPath = stageLogPath(dataDir, claimed.id, claimed.attempts);
  mkdirSync(join(dataDir, 'logs', claimed.id), { recursive: true });
  const inbox = new AttemptInbox(dir);
  const localRecord = {
    engine: 'codex',
    controlDir: dir,
    sessionId: 'th-wb-1',
    worktree: workspaceDir,
    projectWorkspaceDir: workspaceDir,
    base,
    isGitRepo: true,
    workspaceMode: 'local',
    permissionMode: 'auto',
    startedAt: claimed.updatedAt,
    agentId: 'codex',
  };
  const writeLocalRecord = patch => writeFileSync(join(dir, 'local.json'), JSON.stringify({ ...localRecord, ...patch }));
  writeLocalRecord({});
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId: 'th-wb-1', settledStartSeq: 0 }));
  const seq1 = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId: 'th-wb-1', input: [{ type: 'text', text: '开始修改' }] } }), {
    text: '开始修改', kind: 'prompt', method: 'turn/start',
  });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1 }));
  // Seed as RUNNING turn
  writeFileSync(logPath, jsonl([
    { id: seq1, result: { turn: { id: 'turn-1' } } },
    { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
    { method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'msg-1', delta: '正在执行' } },
  ]));

  const server = createTaskCenterServer({
    store,
    tokens,
    ledger,
    projects: [project],
    cockpit: { projectId: 'p1', projectIds: ['p1'], agents: [agent], executor: local },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = new CoreClient(baseUrl, token);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1. While session is running: GET /files marks readOnlyReason='running' and PUT /files returns 409
  const runningFile = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(runningFile.kind, 'text');
  assert.equal(runningFile.writable, false);
  assert.equal(runningFile.readOnlyReason, 'running');
  assert.ok(runningFile.etag);
  await assert.rejects(
    () => client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'blocked', expectedEtag: runningFile.etag }),
    err => err.status === 409 && /正在运行/.test(err.message),
  );

  // 2. Complete the turn: file becomes writable, PUT /files succeeds, and >64KB save works past default body cap
  writeFileSync(logPath, jsonl([
    { id: seq1, result: { turn: { id: 'turn-1' } } },
    { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
    { method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', text: '好了\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed', durationMs: 120 } } },
  ]));

  const editable = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(editable.writable, true);
  assert.equal(editable.readOnlyReason, undefined);

  const largeContent = `// ${'x'.repeat(90_000)}\nexport const value = 42;\n`;
  const saved = WorktreeFileWriteResultSchema.parse(
    await client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: largeContent, expectedEtag: editable.etag }),
  );
  assert.equal(saved.ok, true);
  assert.equal(readFileSync(join(workspaceDir, 'src', 'app.ts'), 'utf8'), largeContent);

  // 3. Optimistic lock 409 conflict returns structured conflict payload with currentEtag and currentContent
  writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export const value = 99;\n');
  const conflict = WorktreeFileWriteConflictSchema.parse(
    await client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'export const value = 100;\n', expectedEtag: saved.etag }),
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.currentContent, 'export const value = 99;\n');
  assert.equal(readFileSync(join(workspaceDir, 'src', 'app.ts'), 'utf8'), 'export const value = 99;\n');

  // 4. .git write rejected with 403; attempt mismatch rejected with 409
  const gitRes = await fetch(`${baseUrl}/api/v1/stages/${claimed.id}/files?attempt=${claimed.attempts}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path: '.git/config', content: 'bad', expectedEtag: 'x' }),
  });
  assert.equal(gitRes.status, 403);

  const wrongAttempt = await fetch(`${baseUrl}/api/v1/stages/${claimed.id}/files?attempt=99`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'src/app.ts', content: 'bad', expectedEtag: conflict.currentEtag }),
  });
  assert.equal(wrongAttempt.status, 409);

  // 5. GET /files/tree returns entries with gitStatus, supports onlyChanged and query
  writeFileSync(join(workspaceDir, 'new-file.md'), 'hello\n');
  const treeAll = WorktreeTreeResponseSchema.parse(await client.sessionFileTree(claimed.id, claimed.attempts));
  assert.equal(treeAll.changedCount, 2);
  assert.equal(treeAll.entries.find(e => e.path === 'src/app.ts')?.gitStatus, 'M');
  assert.equal(treeAll.entries.find(e => e.path === 'new-file.md')?.gitStatus, '?');

  const treeChanged = WorktreeTreeResponseSchema.parse(await client.sessionFileTree(claimed.id, claimed.attempts, { onlyChanged: true, query: 'app' }));
  assert.deepEqual(treeChanged.entries.map(e => e.path), ['src', 'src/app.ts']);

  // 6. Elsewhere / accepted / archived guards all flip writable=false and reject PUT with 409
  writeLocalRecord({ handedOffAt: new Date().toISOString() });
  const elsewhereFile = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(elsewhereFile.writable, false);
  assert.equal(elsewhereFile.readOnlyReason, 'elsewhere');
  await assert.rejects(
    () => client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'x', expectedEtag: conflict.currentEtag }),
    err => err.status === 409 && /外部终端/.test(err.message),
  );

  writeLocalRecord({ acceptedAt: new Date().toISOString() });
  const acceptedFile = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(acceptedFile.writable, false);
  assert.equal(acceptedFile.readOnlyReason, 'accepted');
  await assert.rejects(
    () => client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'x', expectedEtag: conflict.currentEtag }),
    err => err.status === 409 && /验收/.test(err.message),
  );

  writeLocalRecord({});
  store.archiveSessionWorkItem(item.id, true, 'admin');
  const archivedFile = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(archivedFile.writable, false);
  assert.equal(archivedFile.readOnlyReason, 'archived');
  await assert.rejects(
    () => client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'x', expectedEtag: conflict.currentEtag }),
    err => err.status === 409 && /归档/.test(err.message),
  );
  store.archiveSessionWorkItem(item.id, false, 'admin');

  // 7. Unloaded worktree snapshot serves read-only file + tree (fromArchive=true) and rejects PUT with 409
  git(workspaceDir, 'add', '-A');
  const archiveTree = git(workspaceDir, 'write-tree');
  writeLocalRecord({
    workspaceMode: 'worktree',
    worktree: join(root, 'worktrees', 'p1', item.id), // does not exist on disk -> unloaded
    worktreeState: 'unloaded',
    archiveTree,
  });
  const unloadedFile = WorktreeFileSchema.parse(await client.sessionFile(claimed.id, claimed.attempts, 'src/app.ts'));
  assert.equal(unloadedFile.writable, false);
  assert.equal(unloadedFile.readOnlyReason, 'unloaded');
  assert.match(unloadedFile.etag, /^git-[0-9a-f]{16}$/);
  await assert.rejects(
    () => client.writeSessionFile(claimed.id, claimed.attempts, { path: 'src/app.ts', content: 'x', expectedEtag: unloadedFile.etag }),
    err => err.status === 409 && /已卸载/.test(err.message),
  );
  const unloadedTree = WorktreeTreeResponseSchema.parse(await client.sessionFileTree(claimed.id, claimed.attempts, { onlyChanged: true }));
  assert.equal(unloadedTree.fromArchive, true);
  assert.equal(unloadedTree.entries.find(e => e.path === 'src/app.ts')?.gitStatus, 'M');
  assert.equal(unloadedTree.entries.find(e => e.path === 'new-file.md')?.gitStatus, 'A');
});
