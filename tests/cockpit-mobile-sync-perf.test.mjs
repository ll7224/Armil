import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

function rawHttpRequest(url, { method = 'GET', headers = {}, body, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms: ${method} ${url}`));
    }, timeoutMs);
    req.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function writeMinimalAttempt(dataDir, stageId, attempt, outputText, extraLocal = {}) {
  const controlDir = join(dataDir, 'control', `${stageId}-a${attempt}`);
  const inboxDir = join(controlDir, 'inbox');
  const receiptsDir = join(controlDir, 'receipts');
  const logDir = join(dataDir, 'logs', stageId);
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(receiptsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const at = '2026-12-16T12:00:00.000Z';
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    controlDir,
    worktree: dataDir,
    workspaceMode: 'local',
    sessionId: `sess-${stageId}`,
    permissionMode: 'auto',
    startedAt: at,
    lastTurnEndedAt: at,
    ...extraLocal,
  }));
  writeFileSync(join(inboxDir, '1.json'), JSON.stringify({ seq: 1, at, kind: 'prompt', actor: 'admin', text: 'hi' }));
  writeFileSync(join(receiptsDir, 'ack.json'), JSON.stringify({ seq: 1 }));
  writeFileSync(join(receiptsDir, 'state.json'), JSON.stringify({ exitedAt: at, exitCode: 0 }));
  writeFileSync(join(logDir, `attempt-${attempt}.log`), [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: `sess-${stageId}` }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: 'hi' } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm0',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'README.md', content: 'ok' } }],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'written' }],
      },
    }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: outputText }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: outputText }),
  ].join('\n') + '\n');
}

test('HTTP gzip handles pre-compressed OpenAPI, async large JSON (>64KB), RFC9110 q=0 negotiation, Vary: Origin merge, noCompress pairing, and SSE replay cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-gzip-'));
  const { db } = openDatabase(join(dir, 'center.sqlite'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const ledger = new UsageLedger(db);
  const server = createTaskCenterServer({
    store,
    tokens,
    ledger,
    projects: [],
    agents: [],
    corsOrigins: ['http://127.0.0.1:4173'],
    maxSseReplayEvents: 5,
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Pre-compressed OpenAPI with CORS Origin preserves both Vary: Origin and Accept-Encoding
    const gzRes = await rawHttpRequest(`${baseUrl}/api/v1/openapi.json`, {
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'Accept-Encoding': 'gzip, deflate',
      },
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.match(String(gzRes.headers['vary'] ?? ''), /Origin/i);
    assert.match(String(gzRes.headers['vary'] ?? ''), /Accept-Encoding/i);
    const unzipped = gunzipSync(gzRes.body);
    assert.ok(gzRes.body.length < unzipped.length * 0.3, `expected >=70% reduction, got ${gzRes.body.length}/${unzipped.length}`);
    assert.ok(JSON.parse(unzipped.toString('utf8')).openapi);

    // 2. Explicit gzip;q=0 MUST win over wildcard *;q=1 (RFC 9110) AND keep Vary: Origin, Accept-Encoding
    for (const acceptEnc of ['gzip;q=0, identity', 'gzip;q=0, *;q=1', '*;q=0.2, gzip;q=0']) {
      const plainRes = await rawHttpRequest(`${baseUrl}/api/v1/openapi.json`, {
        headers: { Origin: 'http://127.0.0.1:4173', 'Accept-Encoding': acceptEnc },
      });
      assert.equal(plainRes.status, 200);
      assert.equal(plainRes.headers['content-encoding'], undefined, `gzip must be disabled for "${acceptEnc}"`);
      assert.equal(plainRes.body.length, unzipped.length);
      assert.match(String(plainRes.headers['vary'] ?? ''), /Origin/i);
      assert.match(String(plainRes.headers['vary'] ?? ''), /Accept-Encoding/i);
    }

    // 3. Large dynamic JSON (> 64 KiB) uses async zlib.gzip path cleanly
    const bigGoal = 'X'.repeat(4000);
    for (let i = 0; i < 24; i++) {
      store.createWorkItem({ projectId: 'p1', title: `large-item-${i}`, goal: bigGoal }, 'admin');
    }
    const largeRes = await rawHttpRequest(`${baseUrl}/api/v1/work-items`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'gzip',
      },
    });
    assert.equal(largeRes.status, 200);
    assert.equal(largeRes.headers['content-encoding'], 'gzip');
    const largeUnzipped = gunzipSync(largeRes.body);
    assert.ok(largeUnzipped.length > 64 * 1024, `expected >64KB payload to exercise async gzip, got ${largeUnzipped.length}`);
    const parsedItems = JSON.parse(largeUnzipped.toString('utf8'));
    assert.equal(parsedItems.workItems.length, 24);

    // 4. Sensitive pairing challenge (> 1KB via endpointHint) MUST NOT be compressed and sets Cache-Control: no-store
    const longEndpointHint = `https://mac.tail1234.ts.net/${'a'.repeat(450)}`;
    const pairChallengeRes = await rawHttpRequest(`${baseUrl}/api/v1/auth/pair/challenge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept-Encoding': 'gzip',
      },
      body: JSON.stringify({ endpointHint: longEndpointHint }),
    });
    assert.equal(pairChallengeRes.status, 201);
    assert.equal(pairChallengeRes.headers['content-encoding'], undefined);
    assert.equal(pairChallengeRes.headers['cache-control'], 'no-store');
    assert.ok(pairChallengeRes.body.length >= 1024);

    // 5. SSE /api/v1/events caps stale replay > maxSseReplayEvents with event: reset (bounded timeout)
    const sseRes = await rawHttpRequest(`${baseUrl}/api/v1/events`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Last-Event-ID': '1',
      },
      timeoutMs: 3000,
    });
    assert.equal(sseRes.status, 200);
    const sseText = sseRes.body.toString('utf8');
    assert.match(sseText, /event: reset/);
    assert.match(sseText, /"reason":"gap"/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/v1/cockpit?view=mobile preserves hibernated needs_attention review/canAccept=true, skips completed/archived log replay, and invalidates hot summary cache on stage status change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-mobile-view-'));
  const { db } = openDatabase(join(dir, 'center.sqlite'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const ledger = new UsageLedger(db);
  const executor = new LocalStageExecutor({ dataDir: dir, worktreeDir: join(dir, 'wt') });
  const project = { id: 'p1', name: 'P1', workspaceDir: dir, baseRef: 'HEAD' };
  const agent = { id: 'local-claude', role: 'Claude', engine: 'claude-code', permissionMode: 'auto' };

  // 1. Active claimed session
  const activeItem = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'Active session',
    goal: 'active goal',
    requestedAgents: { develop: 'local-claude' },
    workspaceMode: 'local',
  }, 'admin');
  const activeStage = store.listStageTasks(activeItem.id)[0];
  db.prepare(`UPDATE stage_tasks SET status = 'claimed', attempts = 1 WHERE id = ?`).run(activeStage.id);
  writeMinimalAttempt(dir, activeStage.id, 1, 'Active assistant output');

  // 2. Hibernated/parked needs_attention session awaiting user review (canAccept=true!) — P1-10 critical case
  const parkedReviewItem = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'Hibernated pending review session',
    goal: 'review goal',
    requestedAgents: { develop: 'local-claude' },
    workspaceMode: 'local',
  }, 'admin');
  const parkedStage = store.listStageTasks(parkedReviewItem.id)[0];
  db.prepare(`UPDATE stage_tasks SET status = 'needs_attention', attempts = 1 WHERE id = ?`).run(parkedStage.id);
  writeMinimalAttempt(dir, parkedStage.id, 1, 'Completed work ready for review\n状态：完成', {
    parkedAt: '2026-12-16T12:05:00.000Z',
    parkedReason: 'idle',
  });

  // 3. Completed historical session
  const completedItem = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'Completed session',
    goal: 'done goal',
    requestedAgents: { develop: 'local-claude' },
    workspaceMode: 'local',
  }, 'admin');
  const completedStage = store.listStageTasks(completedItem.id)[0];
  db.prepare(`UPDATE work_items SET status = 'completed' WHERE id = ?`).run(completedItem.id);
  db.prepare(`UPDATE stage_tasks SET status = 'completed', attempts = 1 WHERE id = ?`).run(completedStage.id);
  writeMinimalAttempt(dir, completedStage.id, 1, 'Completed assistant output');

  // 4. Explicitly archived session
  const archivedItem = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'Archived session',
    goal: 'archived goal',
    requestedAgents: { develop: 'local-claude' },
    workspaceMode: 'local',
  }, 'admin');
  const archivedStage = store.listStageTasks(archivedItem.id)[0];
  db.prepare(`UPDATE work_items SET archived_at = '2026-12-16T12:10:00.000Z' WHERE id = ?`).run(archivedItem.id);
  db.prepare(`UPDATE stage_tasks SET status = 'needs_attention', attempts = 1 WHERE id = ?`).run(archivedStage.id);
  writeMinimalAttempt(dir, archivedStage.id, 1, 'Archived assistant output');

  const fullSessionCalls = [];
  const origSession = executor.session.bind(executor);
  executor.session = (stage, ...rest) => {
    fullSessionCalls.push(stage.id);
    return origSession(stage, ...rest);
  };

  const server = createTaskCenterServer({
    store,
    tokens,
    ledger,
    projects: [project],
    agents: [],
    cockpit: {
      projectId: 'p1',
      projectIds: ['p1'],
      agents: [agent],
      executor,
      dataDir: dir,
    },
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await rawHttpRequest(`${baseUrl}/api/v1/cockpit?view=mobile&history=summary&limit=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'gzip',
      },
    });
    assert.equal(res.status, 200);
    const bodyBuf = res.headers['content-encoding'] === 'gzip' ? gunzipSync(res.body) : res.body;
    const payload = JSON.parse(bodyBuf.toString('utf8'));
    assert.equal(typeof payload.latestEventSeq, 'number');
    assert.equal(payload.items.length, 4);

    const activeRow = payload.items.find(x => x.workItem.id === activeItem.id);
    const parkedRow = payload.items.find(x => x.workItem.id === parkedReviewItem.id);
    const completedRow = payload.items.find(x => x.workItem.id === completedItem.id);
    const archivedRow = payload.items.find(x => x.workItem.id === archivedItem.id);

    // Active & hibernated pending-review sessions MUST stay full (review + canAccept=true preserved!)
    assert.equal(activeRow.session.rounds.length, 1);
    assert.equal(parkedRow.session.state, 'review', 'P1-10: Hibernated needs_attention session must keep state=review');
    assert.equal(parkedRow.session.canAccept, true, 'P1-10: Hibernated needs_attention session must keep canAccept=true');
    assert.equal(parkedRow.session.rounds.length, 1);

    // Completed & archived sessions MUST skip full log replay
    assert.equal(completedRow.session.summaryOnly, true);
    assert.equal(completedRow.session.rounds.length, 0);
    assert.equal(archivedRow.session.summaryOnly, true);
    assert.equal(archivedRow.session.rounds.length, 0);
    assert.deepEqual(new Set(fullSessionCalls), new Set([activeStage.id, parkedStage.id]));

    // P1-10 hot-cache invalidation: transitioning parkedStage (now warm in sessionCache as review)
    // to completed on the SAME attempt MUST NOT return stale `review` from sessionSidebarSummary!
    db.prepare(`UPDATE stage_tasks SET status = 'completed', updated_at = '2026-12-16T12:20:00.000Z' WHERE id = ?`).run(parkedStage.id);
    const updatedParkedStage = store.getStageTask(parkedStage.id);
    const summaryAfterComplete = executor.sessionSidebarSummary(updatedParkedStage);
    assert.equal(summaryAfterComplete.state, 'accepted', 'Hot summary cache must invalidate when stage.status changes on same attempt');
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
