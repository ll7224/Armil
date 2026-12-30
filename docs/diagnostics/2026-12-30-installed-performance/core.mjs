// Run with pnpm exec tsx. Self-contained loopback server: no real credentials, CLI, or user data.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../src/task-center/db.ts';
import { TaskStore } from '../../../src/task-center/store.ts';
import { AdminTokenStore } from '../../../src/task-center/auth.ts';
import { createTaskCenterServer } from '../../../src/task-center/http.ts';
import { LocalStageExecutor } from '../../../src/task-center/local-executor.ts';
import { agyPromptLine, acpStateFileForEngine, agyTranscriptPath } from '../../../src/task-center/agy-live.ts';
import { AttemptInbox } from '../../../src/task-center/live-input.ts';
import { stageLogPath } from '../../../src/task-center/stage-logs.ts';
import { applySessionStreamPatch } from '../../../desktop/src/cockpit.ts';
import { SseParser } from '../../../desktop/src/sse.ts';

const root = mkdtempSync(join(tmpdir(), 'armil-diagnosis-'));
const executor = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt'), env: { HOME: root } });
const { db } = openDatabase(join(root, 'test.db'));
const store = new TaskStore(db);
const tokens = new AdminTokenStore(db);
const headers = { authorization: 'Bearer ' + tokens.issue() };
const ids = ['a', 'b', 'c', 'd'];
const projects = ids.map(id => ({ id, name: id, workspaceDir: join(root, id), maxConcurrency: 4 }));
const agent = { id: 'local-agy', engine: 'agy', role: 'Antigravity', model: 'default', projects: ids, capabilities: ['develop'] };
const server = createTaskCenterServer({ store, tokens, projects, liveInput: executor,
  cockpit: { executor, agents: [agent], projectId: ids[0], projectIds: ids } });
const start = () => performance.now();
const elapsed = t => Math.round((performance.now() - t) * 10) / 10;
const json = (p, obj) => writeFileSync(p, JSON.stringify(obj));
const update = (type, text) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
  sessionId: 'test', update: { sessionUpdate: type, content: { type: 'text', text } }
} }) + '\n';
const end = id => JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }) + '\n';
const chunk = text => update('agent_message_chunk', text);
const issue = i => store.createWorkItem({ projectId: ids[i % 4], template: 'session',
  title: 'test-' + i, goal: 'offline', requestedAgents: { develop: agent.id } });
function seed(i, unmatched) {
  const item = issue(i);
  const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 600000, agent.id);
  const dir = join(root, 'control', stage.id + '-a1');
  const inbox = new AttemptInbox(dir);
  const log = stageLogPath(root, stage.id, 1);
  mkdirSync(join(root, 'logs', stage.id), { recursive: true });
  json(join(dir, 'local.json'), { engine: 'agy', worktree: root, controlDir: dir, isGitRepo: false,
    sessionId: 'test', startedAt: new Date().toISOString(), permissionMode: 'default' });
  json(join(dir, acpStateFileForEngine('agy')), { ready: true, sessionId: 'test' });
  const seq = inbox.send(n => agyPromptLine(n, 'test', 'start'), { text: 'start', method: 'session/prompt' });
  // One pre-prompt record differs. Neither is part of the user's visible answer.
  const prelude = update(unmatched ? 'agent_message_chunk' : 'session_info_update', 'intro');
  const filler = update('session_info_update', 'x'.repeat(16200)).repeat(64);
  writeFileSync(log, prelude);
  for (let n = 0; n < 64; n++) appendFileSync(log, filler);
  const offsets = { [seq]: statSync(log).size };
  const ack = n => json(join(dir, 'receipts', 'ack.json'), { seq: n, offsets });
  ack(seq);
  appendFileSync(log, chunk('ready\n状态：完成') + end(seq));
  return { stage, log, dir, offsets, ack, inbox, unmatched };
}
async function* streamFrames(res) {
  const parser = new SseParser(), decoder = new TextDecoder();
  for await (const b of res.body) {
    for (const f of parser.push(decoder.decode(b, { stream: true }))) yield JSON.parse(f.data);
  }
}
// Independent event loop: begin reading /health 25 ms after requesting the selected session.
// The only input is this process's synthetic loopback endpoint and disposable test credentials.
async function overlap(url, detail) {
  const probe = spawn(process.execPath, [fileURLToPath(new URL('./observe.mjs', import.meta.url))],
    { stdio: ['pipe', 'pipe', 'inherit'], env: {} });
  const ended = new Promise((resolve, reject) => probe.on('error', reject).on('close', resolve));
  probe.stdin.end(JSON.stringify({ url, headers, detail }));
  let result = '';
  for await (const chunk of probe.stdout) result += chunk;
  assert.equal(await ended, 0);
  return JSON.parse(result);
}
try {
  for (let i = 2; i < 121; i++) {
    const item = issue(i);
    if (i >= 104) store.archiveSessionWorkItem(item.id, true, 'probe');
  }
  const controls = [seed(0, false), seed(1, true)];
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  async function request(path, body) {
    const t = start();
    const res = await fetch(base + path, { headers: { ...headers, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    const j = await res.json();
    assert.equal(res.status, body ? 202 : 200, path + ': ' + (j.error ?? res.status));
    return { ms: elapsed(t), j };
  }
  const out = { sidebarMs: [], cases: [] };
  for (let i = 0; i < 6; i++) {
    const list = await request('/cockpit?history=summary&limit=10&view=sidebar&archivedLimit=20');
    assert.equal(list.j.items.length, 121);
    assert.ok(list.j.items.every(item => item.session.summaryOnly));
    out.sidebarMs.push(list.ms);
  }
  for (const { workspaceDir } of projects) {
    execFileSync('git', ['init', '--quiet', workspaceDir], { cwd: root, stdio: 'ignore',
      env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1', PATH: process.env.PATH } });
  }
  out.gitSidebarMs = [];
  const sidebar = () => request('/cockpit?history=summary&limit=10&view=sidebar&archivedLimit=20');
  for (let i = 0; i < 5; i++) {
    executor.invalidateProjectGitCache();
    const cold = await sidebar();
    assert.equal(cold.j.projects.filter(p => p.isGitRepo).length, 4);
    out.gitSidebarMs.push({ miss: cold.ms, hit: (await sidebar()).ms });
  }
  for (const { stage, log, dir, offsets, ack, inbox, unmatched } of controls) {
    const path = '/cockpit/sessions/' + stage.id;
    const { ms: coldMs, j } = await request(path + '?history=summary&limit=10');
    assert.equal(j.session.rounds.length, 1);
    assert.equal(j.session.state, 'review');
    if (unmatched && process.argv.includes('--bound-intro')) {
      // A/B only: here the fixture generator proves the sole orphan predates prompt #1.
      // Never do this unconditionally in a live parser; late delivery can change attribution.
      const cache = executor.attemptReplayCache.get(dir);
      assert.equal(cache.parsedOffset, statSync(log).size);
      assert.equal(cache.seenEntries.length, 1);
      assert.ok(cache.seenEntries[0].delivered && cache.seenEntries[0].logOffset === offsets[1] && offsets[1] > 66_000_000);
      assert.equal(cache.parser.forceReparse, false);
      assert.equal(cache.parser.ignoredResponseIds.size, 0);
      assert.equal(cache.parser.hadUnmatchedUpdate, true);
      cache.parser.hadUnmatchedUpdate = false;
      out.controlledSyntheticIntro = true;
    }
    const signal = AbortSignal.timeout(30000);
    const frames = streamFrames(await fetch(base + path + '/stream?limit=10', { headers, signal }));
    let current = (await frames.next()).value.item;
    assert.equal(current.session.state, 'review');
    const samples = [];
    for (let i = 0; i < 6; i++) {
      const previous = executor.attemptReplayCache.get(dir).parser;
      const body = { body: 'follow-' + i, clientMessageId: 'test-' + stage.id + '-' + i };
      appendFileSync(log, update('session_info_update', 'tick'));
      const inputPath = '/stages/' + stage.id + '/input';
      const p = await request(inputPath, body);
      const seq = p.j.seq;
      assert.equal(seq, i + 2);
      offsets[seq] = statSync(log).size;
      ack(seq);
      const t = start();
      appendFileSync(log, chunk('progress-' + i));
      executor.notifySessionChange(stage.id, { immediate: true });
      let premature = 0, wrongText = 0;
      const next = async state => {
        for (;;) {
          const { value, done } = await frames.next();
          assert.equal(done, false);
          current = value.item ?? applySessionStreamPatch(current, value);
          assert.ok(current);
          if (current.session.state !== state) continue;
          if (state === 'running' && current.session.rounds.at(-1).steps.at(-1)?.text !== 'progress-' + i) {
            premature++;
            if (current.session.rounds.at(-1).steps.at(-1)?.text === 'intro') wrongText++;
            continue;
          }
          return current.session;
        }
      };
      const running = await next('running');
      const firstMs = elapsed(t);
      assert.equal(running.rounds.at(-1).steps.at(-1).text, 'progress-' + i);
      assert.equal(running.rounds.at(-1).inputs[0].clientMessageId, body.clientMessageId);
      const replaced = previous !== executor.attemptReplayCache.get(dir).parser;
      appendFileSync(log, chunk('\n状态：完成') + end(seq));
      executor.notifySessionChange(stage.id, { immediate: true });
      await next('review');
      const retry = await request(inputPath, body);
      assert.ok(retry.j.deduplicated && retry.j.seq === seq);
      assert.equal(inbox.entries().length, seq);
      samples.push({ postMs: p.ms, firstMs, replaced, premature, wrongText });
    }
    await frames.return();
    out.cases.push({ unmatched, bytes: statSync(log).size, coldMs, samples });
  }
  if (process.argv.includes('--overlap')) {
    out.overlap = [];
    for (let i = 0; i < 6; i++) {
      for (const { stage, log, unmatched } of i % 2 ? [...controls].reverse() : controls) {
        appendFileSync(log, update('session_info_update', 'tick'));
        const detail = '/cockpit/sessions/' + stage.id + '?history=summary&limit=10';
        out.overlap.push({ unmatched, ...await overlap(base, detail) });
      }
    }
  }
  const file = agyTranscriptPath(root, 'test');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '{"type":"USER_INPUT"}\n');
  const entries = new Set(Array.from({ length: 10 }, () => executor.readAgyTranscriptEntry('test')));
  out.objectsForTenReadsOfUnchangedTranscript = entries.size;
  console.log(JSON.stringify(out));
} finally {
  executor.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(root, { recursive: true, force: true });
}
