// Isolate the pre-/post-inbox work for an ordinary follow-up. No external CLI or real project.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// --maintenance <core dir> is a separate contention probe: no simulated shortcuts.
const arg = process.argv.indexOf('--maintenance');
const bundle = arg >= 0 ? resolve(process.argv[arg + 1]) : undefined;
const load = name => import(bundle ? pathToFileURL(join(bundle, 'dist/task-center', name + '.js')).href
  : new URL('../../../src/task-center/' + name + '.ts', import.meta.url));
const { openDatabase } = await load('db');
const { TaskStore } = await load('store');
const { AdminTokenStore } = await load('auth');
const { createTaskCenterServer } = await load('http');
const { LocalStageExecutor } = await load('local-executor');
const { agyPromptLine, acpStateFileForEngine } = await load('agy-live');
const { AttemptInbox } = await load('live-input');
const { stageLogPath } = await load('stage-logs');
const { RetentionService } = await load('retention');

const root = mkdtempSync(join(tmpdir(), 'armil-route-'));
const executor = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt'), env: { HOME: root } });
const { db } = openDatabase(join(root, 'test.db'));
const store = new TaskStore(db);
const tokens = new AdminTokenStore(db);
const headers = { authorization: 'Bearer ' + tokens.issue(), 'content-type': 'application/json' };
const agent = { id: 'local-agy', engine: 'agy', role: 'Antigravity', model: 'default', projects: ['p'], capabilities: ['develop'] };
const worktree = join(root, 'p');
const projects = (bundle ? ['p', 'q', 'r', 's'] : ['p']).map(id =>
  ({ id, name: id, workspaceDir: join(root, id), maxConcurrency: 4 }));
const server = createTaskCenterServer({ store, tokens, liveInput: executor,
  projects,
  cockpit: { executor, agents: [agent], projectId: 'p', projectIds: ['p'] } });
const elapsed = start => Math.round((performance.now() - start) * 10) / 10;
const json = (path, data) => writeFileSync(path, JSON.stringify(data));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const long = process.argv.includes('--long');
const candidate = process.argv.includes('--candidate');
const repeats = Number(process.env.ARMIL_PROBE_REPEATS || 8);
assert.ok(Number.isInteger(repeats) && repeats > 0 && repeats <= 200);
const update = (kind, text) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
  sessionId: 'test', update: { sessionUpdate: kind, content: { type: 'text', text } },
} }) + '\n';

function seed(mode) {
  const enabled = mode !== 'off';
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'fixture', goal: 'offline',
    collaboration: { enabled, version: 3, processEnabled: enabled, strategy: 'auto' }, requestedAgents: { develop: agent.id } });
  const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 600000, agent.id);
  const dir = join(root, 'control', stage.id + '-a1');
  const inbox = new AttemptInbox(dir);
  const log = stageLogPath(root, stage.id, 1);
  mkdirSync(join(root, 'logs', stage.id), { recursive: true });
  json(join(dir, 'local.json'), { engine: 'agy', isGitRepo: true, worktree, controlDir: dir,
    collaborationEnabled: enabled, collabHintInjected: enabled, sessionId: 'test',
    startedAt: new Date().toISOString(), permissionMode: 'default' });
  json(join(dir, acpStateFileForEngine('agy')), { ready: true, sessionId: 'test' });
  if (long) {
    // Same strictly pre-input orphan as core.mjs. Only the artificial transcript is eligible.
    writeFileSync(log, update('agent_message_chunk', 'intro'));
    const filler = update('session_info_update', 'x'.repeat(16200)).repeat(64);
    for (let i = 0; i < 64; i++) appendFileSync(log, filler);
  }
  const offsets = {};
  function settle(seq) {
    offsets[seq] = existsSync(log) ? statSync(log).size : 0;
    json(join(dir, 'receipts', 'ack.json'), { seq, offsets });
    appendFileSync(log, JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok\n状态：完成' } } } }) + '\n'
      + JSON.stringify({ jsonrpc: '2.0', id: seq, result: { stopReason: 'end_turn' } }) + '\n');
    const session = executor.session(stage);
    assert.equal(session.state, 'review');
    assert.equal(session.rounds.length, seq);
    return session.rounds.map(r => ({ state: r.state, inputs: r.inputs.map(input => [input.seq, input.text, input.delivered]),
      steps: r.steps.map(step => [step.kind, step.text]), conclusion: r.conclusion }));
  }
  settle(inbox.send(n => agyPromptLine(n, 'test', 'start'), { text: 'start', method: 'session/prompt' }));
  if (long && (mode === 'intro' || mode === 'both')) {
    const cache = executor.attemptReplayCache.get(dir);
    assert.equal(cache.parsedOffset, statSync(log).size);
    assert.equal(cache.seenEntries.length, 1);
    assert.ok(cache.seenEntries[0].delivered && cache.seenEntries[0].logOffset === offsets[1] && offsets[1] > 66_000_000);
    assert.equal(cache.parser.forceReparse, false);
    assert.equal(cache.parser.ignoredResponseIds.size, 0);
    assert.equal(cache.parser.hadUnmatchedUpdate, true);
    cache.parser.hadUnmatchedUpdate = false;
  }
  return { mode, stage, dir, settle, log };
}

try {
  // Isolate real Git operations (including the product's temporary index) in this disposable repo.
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  mkdirSync(worktree);
  const git = (...args) => execFileSync('git', args, { cwd: worktree, stdio: 'ignore' });
  git('init', '--quiet');
  const files = 705;
  for (let i = 0; i < files; i++) writeFileSync(join(worktree, i + '.txt'), ('test-' + i + '\n').repeat(512));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  let maintenance;
  if (bundle) {
    for (const { workspaceDir } of projects.slice(1)) git('init', '--quiet', workspaceDir);
    for (let i = 0; i < 120; i++) {
      const item = store.createWorkItem({ projectId: projects[i % 4].id, template: 'session', title: 'test-' + i, goal: 'offline' });
      const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 600000, agent.id);
      assert.ok(store.completeStage(stage, 'probe', 'ok'));
      if (i >= 103) store.archiveSessionWorkItem(item.id, true, 'probe');
    }
    maintenance = new RetentionService({ projects, store, retention: { logDays: 30 }, dataDir: root, cockpitWorktrees: { executor } });
  }
  const modes = candidate ? ['candidate'] : bundle ? ['original'] : long ? ['original', 'split', 'intro', 'both'] : ['off', 'original', 'split', 'once'];
  const cases = modes.map(seed);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  await (await fetch(base + '/health')).json();
  const capture = executor.captureWorktreeTree.bind(executor);
  let run;
  if (candidate) {
    const preview = executor.previewRoutingTree.bind(executor);
    executor.previewRoutingTree = async (...args) => {
      const start = performance.now();
      const sampled = await preview(...args);
      if (sampled && run) {
        assert.equal(existsSync(run.nextFile), false);
        run.requests++;
        run.captures.push([0, elapsed(start)]);
        run.trees.add(sampled.tree);
        run.saved.set(false, sampled.tree);
      }
      return sampled;
    };
  }
  const changedFile = join(worktree, '0.txt');
  executor.captureWorktreeTree = (path, ...rest) => {
    assert.equal(path, worktree);
    if (!run) return capture(path, ...rest);
    const after = existsSync(run.nextFile);
    // A deterministic external edit just after the input is visible to the relay.
    if (run.injectEdit && after) {
      writeFileSync(changedFile, 'edited after enqueue');
      run.injectEdit = false;
    }
    const key = run.mode === 'once' ? 'request' : after;
    run.requests++;
    if (['split', 'once', 'both'].includes(run.mode) && run.saved.has(key)) return run.saved.get(key);
    const start = performance.now();
    const tree = capture(path, ...rest);
    assert.ok(tree);
    run.saved.set(key, tree);
    run.captures.push([after ? 1 : 0, elapsed(start)]);
    run.trees.add(tree);
    return tree;
  };
  const data = [], race = {};
  for (let i = 0; i <= repeats; i++) {
    const injectEdit = i === repeats;
    const pairs = {};
    for (const { mode, stage, dir, settle, log } of i % 2 ? [...cases].reverse() : cases) {
      if (injectEdit && mode === 'off') continue;
      if (injectEdit) writeFileSync(changedFile, 'before enqueue');
      if (long) appendFileSync(log, update('session_info_update', 'tick'));
      const clientMessageId = 'probe-' + stage.id + '-' + i;
      run = { mode, saved: new Map(), nextFile: join(dir, 'inbox', (i + 2) + '.json'),
        requests: 0, captures: [], trees: new Set(), injectEdit };
      const start = performance.now();
      const sending = fetch(base + '/stages/' + stage.id + '/input', {
        method: 'POST', headers, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ body: '请处理第 ' + (i + 1) + ' 处文案', clientMessageId }),
      });
      // Schedule both HTTP calls before starting the exact same Git maintenance step as startup.
      // Measure to the parsed responses even if a synchronous scan stalls the JS event loop.
      const health = maintenance && fetch(base + '/health', { signal: AbortSignal.timeout(15000) }).then(async response => {
        assert.equal(response.status, 200);
        await response.json();
        return elapsed(start);
      });
      const report = { prunedSnapshotRefs: 0, prunedHandoffRefs: 0 };
      const sweep = maintenance?.pruneCockpitGitRefs(report).then(() => elapsed(start));
      const response = await sending;
      const { seq } = await response.json();
      const postMs = elapsed(start);
      const contention = maintenance && { healthMs: await health, sweepMs: await sweep };
      assert.equal(report.prunedHandoffRefs + report.prunedSnapshotRefs, 0);
      assert.equal(response.status, 202);
      assert.equal(seq, i + 2);
      const input = read(join(dir, 'inbox', seq + '.json'));
      const marker = read(join(root, 'control', stage.id + '-client-inputs.json')).entries.at(-1);
      const event = db.prepare("SELECT created_at FROM events WHERE type='stage_task.input' AND json_extract(payload,'$.stageId')=? AND json_extract(payload,'$.inputSeq')=?").get(stage.id, seq);
      assert.ok(marker.id === clientMessageId && input.clientMessageId === clientMessageId && marker.seq === seq && event);
      const t = Date.parse(input.at);
      if (!injectEdit) data.push({ mode, postMs, indexMs: Date.parse(marker.at) - t, eventMs: Date.parse(event.created_at) - t,
        requests: run.requests, treeCount: run.trees.size, captures: run.captures, ...contention });
      if (mode !== 'off') {
        const directive = store.getLatestDelegationChain(stage.workItemId)?.directive;
        assert.ok(directive?.initialTree);
        if (candidate) {
          assert.deepEqual(run.captures.map(row => row[0]), [0, 1]);
          if (injectEdit) assert.notEqual(run.saved.get(false), run.saved.get(true));
          assert.equal(directive.initialTree, run.saved.get(true));
          assert.doesNotMatch(JSON.stringify(executor.session(stage).rounds), /intro/);
        }
        pairs[mode] = { line: input.line, directive };
        if (injectEdit) assert.equal(run.injectEdit, false);
      }
      run = undefined;
      const rounds = settle(seq);
      if (mode !== 'off') pairs[mode].rounds = rounds;
    }
    for (const key of Object.keys(pairs).filter(k => !candidate && k !== 'original')) {
      if (injectEdit) race[key] = pairs[key].directive.initialTree === pairs.original.directive.initialTree;
      else assert.deepEqual(pairs[key], pairs.original);
    }
  }
  console.log(JSON.stringify({ files, long, data, ...(bundle ? { projects: 4, sessions: 121, archived: 17 } : {}),
    ...(candidate ? { confirmedPostDeliveryTree: true } : !bundle ? { stablePairs: repeats, initialTreeMatchesOriginalAfterEdit: race } : {}) }));
} finally {
  executor.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(root, { recursive: true, force: true });
}
