import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { createCodexReplayParser, parseCodexRollout, parseCodexRolloutRounds } from '../src/task-center/codex-session.ts';
import { agyPromptLine, parseAgySessionRounds } from '../src/task-center/agy-live.ts';
import { createPiRpcReplayParser, piPromptLine } from '../src/task-center/engines/drivers/pi-rpc-driver.ts';
import { extractAgyNativeSubagents } from '../src/task-center/native-subagents.ts';
import { goalCapabilitiesForEngine, parseSessionRounds, roundHasSideEffects } from '../src/task-center/session.ts';
import { diffStreamRound, roundBaseline } from '../src/task-center/session-stream.ts';
import {
  DEFAULT_MAX_STEP_OUTPUT_BYTES, CodexRolloutParseCache, StageChangeCoalescer, estimateAttemptReplayCacheBytes,
} from '../src/task-center/session-replay-cache.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitAsOfSchema, CockpitSchema, CockpitSessionItemSchema } from '../src/task-center/api-contract.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { SseParser } from '../desktop/src/sse.ts';

const at = '2026-12-10T00:00:00.000Z';
const threadId = 'thread-replay-perf';
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const writeJson = (path, obj) => writeFileSync(path, JSON.stringify(obj));
const makeStage = (fields = {}) => ({
  id: 'stage-1', workItemId: 'wi-1', stageKey: 'session', status: 'claimed', agentId: 'codex', attempts: 1, updatedAt: at, ...fields,
});
const startTurn = (turnId, seq = 1) => [
  { id: seq, result: { turn: { id: turnId } } },
  { method: 'turn/started', params: { turn: { id: turnId } } },
];
const message = (delta, turnId = 't1') => ({ method: 'item/agentMessage/delta', params: { turnId, itemId: 'answer', delta } });
const completeTurn = turnId => ({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
const promptLine = (id, text) => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text }] } });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 's1-replay-'));
  const dataDir = join(root, 'data');
  const codexHome = join(root, 'codex');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(workspaceDir);
  const local = new LocalStageExecutor({
    dataDir, worktreeDir: join(root, 'worktrees'),
    env: { HOME: root, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: join(root, 'claude') },
  });
  const cleanup = [];
  t.after(async () => {
    local.dispose();
    for (const close of cleanup.reverse()) await close();
    rmSync(root, { recursive: true, force: true });
  });
  function database() {
    const { db } = openDatabase(join(root, 'core.db'));
    cleanup.push(() => db.close());
    return { db, store: new TaskStore(db) };
  }
  function seed(stage, { engine = 'codex', attempt = stage.attempts, record = {}, rollout, turnId, settled = false } = {}) {
    const dir = join(dataDir, 'control', stage.id + '-a' + attempt);
    const inbox = new AttemptInbox(dir);
    const log = stageLogPath(dataDir, stage.id, attempt);
    mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
    writeJson(join(dir, 'local.json'), {
      engine, controlDir: dir, sessionId: threadId, worktree: workspaceDir, isGitRepo: false, startedAt: at, ...record,
    });
    if (engine === 'codex') writeJson(join(dir, 'codex.json'), { threadId, sessionPath: rollout, settledStartSeq: 0 });
    if (engine === 'agy' || engine === 'pi') {
      writeJson(join(dir, engine === 'agy' ? 'agy.json' : 'pi-rpc.json'), { sessionId: threadId, ready: true });
    }
    const rows = [];
    if (turnId) {
      const text = '验证回放 ' + turnId;
      const seq = inbox.send(id => promptLine(id, text), { kind: 'prompt', method: 'turn/start', text });
      writeJson(join(dir, 'receipts', 'ack.json'), { seq });
      rows.push(...startTurn(turnId, seq), message('第一段', turnId));
      if (settled) rows.push(completeTurn(turnId));
    }
    writeFileSync(log, jsonl(rows));
    return { dir, inbox, log };
  }
  return { local, seed, database, cleanup, codexHome, workspaceDir, root, dataDir };
}

test('已封存回放：跨进程复用与原始字节等价，活动尾部、迟到回执、改写、损坏、清除分别走正确分支', async t => {
  const { local, seed, root, dataDir, cleanup } = fixture(t);
  const stage = makeStage({ attempts: 2, status: 'completed' });
  const first = seed(stage, { attempt: 1, turnId: 't1', settled: true });
  const last = seed(stage, { turnId: 't2', settled: true, record: { resumedFrom: 1 } });
  const dir = join(root, 'derived');
  const make = () => {
    const ex = new LocalStageExecutor({ ...local.options, replayCacheDir: dir });
    cleanup.push(async () => { await ex.replaySegments.drain(); ex.dispose(); });
    return ex;
  };
  const raw = readFileSync(first.log, 'utf8');
  writeFileSync(first.log + '.gz', gzipSync(raw));
  rmSync(first.log);
  const expected = JSON.stringify(local.session(stage));
  const initial = make();
  assert.equal(JSON.stringify(initial.session(stage)), expected);
  await initial.replaySegments.drain();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const name = stage.id + '-a1.replay.gz';
  assert.deepEqual(readdirSync(dir), [name]);
  assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  const cold = make();
  const read = t.mock.method(cold.replaySegments, 'read');
  assert.equal(JSON.stringify(cold.session(stage)), expected);
  assert.equal(read.mock.callCount(), 1);
  assert.ok(read.mock.calls[0].result);
  assert.ok(cold.attemptReplayCache.get(last.dir).codexParser);
  assert.ok(!cold.attemptReplayCache.get(first.dir).codexParser);
  writeJson(join(first.dir, 'receipts', 'ack.json'), { seq: 0 });
  assert.equal(JSON.stringify(cold.session(stage)), JSON.stringify(local.session(stage)));
  assert.equal(read.mock.calls.at(-1).result, undefined);
  await cold.replaySegments.drain();
  writeFileSync(first.log + '.gz', gzipSync(raw.replace('第一段', '已更正')));
  const corrected = make();
  const updated = JSON.stringify(corrected.session(stage));
  assert.match(updated, /已更正/);
  assert.equal(updated, JSON.stringify(local.session(stage)));
  await corrected.replaySegments.drain();
  writeFileSync(join(dir, name), 'corrupt');
  const repaired = make();
  assert.equal(JSON.stringify(repaired.session(stage)), updated);
  await repaired.replaySegments.drain();
  writeFileSync(last.log + '.gz', gzipSync(readFileSync(last.log)));
  rmSync(last.log);
  const sealed = make();
  assert.equal(JSON.stringify(sealed.session(stage)), updated);
  await sealed.replaySegments.drain();
  assert.equal(readdirSync(dir).length, 2);
  const live = make();
  live.session({ ...stage, status: 'claimed' });
  assert.ok(live.attemptReplayCache.get(last.dir).codexParser);
  live.replaySegments.remove(stage.id, 1);
  assert.deepEqual(readdirSync(dir), [stage.id + '-a2.replay.gz']);
  live.replaySegments.remove(stage.id);
  assert.deepEqual(readdirSync(dir), []);
  assert.ok(statSync(join(dataDir, 'logs', stage.id)).isDirectory());
});

test('封存链前台共读：丢弃已删除或已离开的请求，按最新日志重验，只预读缺段且不触碰活动尾部', async t => {
  const { local, seed, root, cleanup } = fixture(t);
  const stage = makeStage({ attempts: 3 });
  const first = seed(stage, { attempt: 1, turnId: 't1', settled: true });
  const middle = seed(stage, { attempt: 2, turnId: 't2', settled: true, record: { resumedFrom: 1 } });
  const last = seed(stage, { turnId: 't3', record: { resumedFrom: 2 } });
  const raw = readFileSync(first.log, 'utf8');
  for (const { log } of [first, middle]) {
    writeFileSync(log + '.gz', gzipSync(readFileSync(log)));
    rmSync(log);
  }
  const replayCacheDir = join(root, 'derived');
  const make = () => {
    const ex = new LocalStageExecutor({ ...local.options, replayCacheDir });
    cleanup.push(async () => { ex.dispose(); await ex.replaySegments.drain(); });
    return ex;
  };
  const cold = make();
  const replay = t.mock.method(cold, 'replayAttempt');
  const cancelled = cold.preloadSession(stage, () => true);
  assert.ok(cancelled);
  cold.replayRetention.remove(stage.id, 1);
  await cancelled;
  await cold.preloadSession(stage, () => false);
  assert.equal(replay.mock.callCount(), 0);
  let firstReader = true;
  const a = cold.preloadSession(stage, () => firstReader);
  const b = cold.preloadSession(stage, () => true);
  firstReader = false;
  await Promise.all([a, b]);
  assert.deepEqual(replay.mock.calls.map(c => c.arguments[0].attempt), [1, 2]);
  assert.equal(cold.attemptReplayCache.has(last.dir), false);
  writeFileSync(first.log + '.gz', gzipSync(raw.replace('第一段', '新日志')));
  assert.equal(JSON.stringify(cold.session(stage)), JSON.stringify(local.session(stage)));
  assert.match(JSON.stringify(cold.session(stage)), /新日志/);
  await cold.replaySegments.drain();
  const indexed = make();
  indexed.replaySegments.remove(stage.id, 1);
  const check = t.mock.method(indexed, 'replayAttempt');
  await indexed.preloadSession(stage, () => true);
  assert.deepEqual(check.mock.calls.map(c => c.arguments[0].attempt), [1]);
  const closing = make();
  const late = t.mock.method(closing, 'replayAttempt');
  closing.replaySegments.remove(stage.id);
  const pending = closing.preloadSession(stage, () => true);
  closing.dispose();
  await pending;
  assert.equal(late.mock.callCount(), 0);
});

test('gzip 输出块提示不是读取边界：多成员、跨成员中文与损坏的尾部都由解压器处理', t => {
  const { local, seed } = fixture(t);
  const stage = makeStage({ status: 'completed' });
  const { log } = seed(stage, { turnId: 't1', settled: true });
  const raw = Buffer.concat([readFileSync(log),
    Buffer.from(jsonl([{ method: 'ignored', params: { data: 'x'.repeat(300000) } }]))]);
  writeFileSync(log, raw);
  const expected = local.session(stage).rounds;
  const split = raw.indexOf('第一段') + 1;
  assert.ok(split > 1);
  const parts = Buffer.concat([gzipSync(raw.subarray(0, split)), gzipSync(raw.subarray(split))]);
  writeFileSync(log + '.gz', parts);
  rmSync(log);
  assert.deepEqual(local.session(stage).rounds, expected);
  writeFileSync(log + '.gz', parts.subarray(0, -2));
  assert.throws(() => local.session(stage), { code: 'Z_BUF_ERROR' });
});

test('续租与 HTTP / follow / 运行时 / 侧栏交替 20 次：热底座零重放，投影互不串值', t => {
  const { local, seed, workspaceDir } = fixture(t);
  const old = makeStage();
  const { log } = seed(old, { turnId: 't1' });
  const meta = { mode: 'worktree', baseRef: 'main', pinned: true, initialPrompt: { text: '用户的提示词', at } };
  const full = stage => local.session(stage, 'default', 'model-x', 'high', meta, 'fast');
  const warm = full(old);
  const runtime = local.session(old);
  const base = t.mock.method(local, 'sessionUncached');
  const replay = t.mock.method(local, 'replayAttempt');
  const record = t.mock.method(local, 'record');
  const project = { ...meta, projectWorkspaceDir: workspaceDir, projectBaseRef: 'develop', includeChangeStatus: true };
  let queued = false;
  local.setFollowUpHooks({ snapshot: () => ({ queuedInputs: queued ? [{ id: 'next' }] : [] }) });
  t.mock.method(local, 'cachedWorktreeChangeStatus', (_st, _rec, view) => queued ? { branch: view.projectBaseRef } : undefined);
  for (let n = 1; n <= 20; n++) {
    const stage = { ...old, updatedAt: new Date(Date.parse(at) + 30_000 * n).toISOString() };
    assert.strictEqual(full(stage), warm);
    assert.strictEqual(local.session(stage, 'default', 'model-x', 'high', project, 'fast'), warm);
    assert.strictEqual(local.session(old), runtime);
    assert.strictEqual(local.sessionSnapshotForRuntime(old).rounds, warm.rounds);
    const reads = record.mock.callCount();
    const sidebar = local.sessionSidebarSummary(stage, 'default', 'model-x', 'high', project, 'fast');
    assert.equal(record.mock.callCount(), reads, '热侧栏不得退回 local.json');
    assert.equal(sidebar.summaryOnly, true);
    assert.deepEqual(sidebar.rounds, []);
    assert.deepEqual([sidebar.permissionMode, sidebar.model.requested, sidebar.effort.requested, sidebar.serviceTier.requested],
      ['default', 'model-x', 'high', 'fast']);
    assert.equal(sidebar.workspace.baseRef, 'main');
    assert.equal(sidebar.workspace.pinned, true);
  }
  assert.deepEqual([runtime.permissionMode, runtime.model.requested, runtime.effort.requested, runtime.serviceTier.requested],
    ['auto', 'default', 'default', 'default']);
  queued = true;
  const overlay = local.session(old, 'default', 'model-x', 'high', project, 'fast');
  assert.equal(overlay.workspace.changeStatus.branch, 'develop');
  assert.equal(overlay.queuedInputs[0].id, 'next');
  for (const clean of [warm, runtime, local.sessionSnapshotForRuntime(old)]) {
    assert.equal(clean.queuedInputs, undefined);
    assert.equal(clean.workspace.changeStatus, undefined);
  }
  const hotSidebar = local.sessionSidebarSummary(old);
  assert.equal(hotSidebar.queuedInputs?.[0]?.id, 'next', '热侧栏附带实时排队信息且不做 git 扫描');
  assert.equal(hotSidebar.workspace.changeStatus, undefined);
  queued = false;
  assert.strictEqual(full(old), warm);
  for (let n = 0; n < 8; n++) assert.equal(local.session(old, 'auto', 'model-' + n).model.requested, 'model-' + n);
  assert.equal(local.sessionCache.peek(old).projections.size, 4);
  assert.equal(base.mock.callCount(), 0);
  assert.equal(replay.mock.callCount(), 0);
  for (const fields of [{ attempts: 2 }, { status: 'failed' }, { error: '失败' }, { attentionReason: '确认' },
    { resumedFrom: 1 }, { resumeRequest: {} }, { agentId: 'another' }]) {
    assert.equal(local.sessionCache.peek({ ...old, ...fields }), undefined);
  }
  appendFileSync(log, jsonl([message('第二段')]));
  assert.equal(local.session(old).rounds[0].steps[0].text, '第一段第二段');
  assert.equal(base.mock.callCount(), 1, '真实日志变化应刷新');
  assert.equal(warm.rounds[0].steps[0].text, '第一段');
});

test('首轮启动失败的初始输入、附件、技能和 fault.at 只属于当次投影', t => {
  const { local } = fixture(t);
  const stage = makeStage({ status: 'failed', error: 'network error' });
  const initial = (s, initialPrompt) => local.session(s, 'default', 'requested', 'high', { initialPrompt }, 'fast');
  const prompt = { text: '重试', attachments: [{ name: 'a' }], skills: [{ name: 'one' }] };
  const first = initial(stage, prompt);
  const replay = t.mock.method(local, 'sessionUncached');
  const renewed = { ...stage, updatedAt: '2026-12-10T00:00:30.000Z' };
  const second = initial(renewed, { ...prompt, attachments: [{ name: 'b' }], skills: [{ name: 'two' }] });
  assert.equal(first.rounds[0].inputs[0].at, at);
  assert.equal(first.rounds[0].inputs[0].attachments[0].name, 'a');
  assert.equal(first.fault.at, at);
  assert.equal(second.fault.at, renewed.updatedAt);
  assert.deepEqual(second.rounds[0].inputs[0], {
    seq: 0, text: '重试', delivered: false, attempt: 1, at: renewed.updatedAt, attachments: [{ name: 'b' }], skills: [{ name: 'two' }],
  });
  assert.equal(initial(renewed, { text: '独立输入', at }).rounds[0].inputs[0].at, at);
  assert.equal(local.sessionSnapshotForRuntime(stage).rounds.length, 0);
  assert.equal(local.session(renewed).rounds.length, 0);
  assert.equal(replay.mock.callCount(), 0);
});

function codexParser(text = '检查') {
  const parser = createCodexReplayParser();
  const entries = [{ seq: 1, at, text, kind: 'prompt', method: 'turn/start', line: promptLine(1, text) }];
  const feed = (...rows) => parser.feedLines(rows.map(row => JSON.stringify(row)), entries, 1);
  const round = () => parser.snapshot(entries, 1).rounds[0];
  feed(...startTurn('t1'));
  return { parser, feed, round };
}

const itemEvent = (item, phase = 'completed') => ({ method: 'item/' + phase, params: { turnId: 't1', item } });
const command = { id: 'cmd', type: 'commandExecution', command: 'run tests' };
const outputDelta = delta => ({ method: 'item/commandExecution/outputDelta', params: { turnId: 't1', itemId: 'cmd', delta } });
const KiB = 1024;

test('Codex 超长运行输出保持 UTF-8 前缀且忽略后续 delta，完成时一次替换为含报错的头尾', () => {
  assert.equal(DEFAULT_MAX_STEP_OUTPUT_BYTES, 128 * KiB);
  const { feed, round } = codexParser();
  const head = 'x'.repeat(96 * KiB - 1);
  const prefix = head + '😀' + 'a'.repeat(32 * KiB - 4);
  assert.equal(Buffer.byteLength(prefix), 128 * KiB - 1);
  feed(itemEvent(command, 'started'), outputDelta(head));
  const before = round();
  const chunk = prefix.slice(head.length) + '🔍' + '输出'.repeat(5000);
  feed(outputDelta(chunk));
  const capped = round();
  const preview = capped.steps[0].output;
  assert.equal(preview.slice(0, prefix.length), prefix);
  assert.match(preview.slice(prefix.length), /^\n…\[输出过长已截断/);
  assert.ok(!preview.includes('�'));
  const overflow = diffStreamRound(roundBaseline(before), capped).patch.steps[0];
  assert.equal(overflow.output, undefined);
  assert.equal(overflow.outputAppend.at, head.length);
  const baseline = roundBaseline(capped);
  for (let i = 0; i < 100; i++) feed(outputDelta('不应重发'.repeat(200)));
  const diff = diffStreamRound(baseline, round());
  assert.equal(diff.changed, false);
  assert.equal(diff.patch.steps[0].keepOutput, true);
  assert.equal(diff.patch.steps[0].output, undefined);
  assert.equal(diff.patch.steps[0].outputAppend, undefined);
  const error = '\n报错：文件不存在 🧪';
  const tail = 't'.repeat(32 * KiB - 1 - Buffer.byteLength(error)) + error;
  const raw = head + chunk + '不应重发'.repeat(20_000) + '🧩' + tail;
  feed(itemEvent({ ...command, exitCode: 1, aggregatedOutput: raw }));
  const final = round().steps[0];
  assert.equal(final.status, 'failed');
  assert.ok(final.output.startsWith(head + '\n…['));
  assert.ok(final.output.endsWith('…\n' + tail));
  assert.ok(final.output.includes('原始 ' + Buffer.byteLength(raw) + ' 字节'));
  assert.ok(!final.output.includes('�'));
  assert.ok(Buffer.byteLength(final.output) < 129 * KiB);
  assert.equal(capped.steps[0].output, preview, '已送出的快照不可变');
  assert.equal(diffStreamRound(baseline, round()).patch.steps[0].output, final.output);
});

test('跨 delta 的代理对按 4 字节计数，恰好 128 KiB 不截断；克隆解析器保留封顶状态', () => {
  const { feed, round, parser } = codexParser();
  const prefix = 'x'.repeat(128 * KiB - 4);
  feed(itemEvent(command, 'started'), outputDelta(prefix), outputDelta('\ud83d'), outputDelta('\ude00'));
  assert.equal(round().steps[0].output, prefix + '😀');
  feed(outputDelta('过长'));
  const preview = round().steps[0].output;
  const copy = parser.clone();
  copy.feedLines([JSON.stringify(outputDelta('之后的片段'))], [], 1);
  assert.equal(copy.snapshot([], 1).rounds[0].steps[0].output, preview);
  copy.feedLines([JSON.stringify(itemEvent({ ...command, exitCode: 1 }))], [], 1);
  assert.ok(copy.snapshot([], 1).rounds[0].steps[0].output.endsWith('😀过长之后的片段'));
  assert.equal(round().steps[0].output, preview);
});

test('跨块 emoji 在封顶处放不下时，不发半个字符，也不回退已发送前缀', () => {
  for (const remaining of [1, 2, 3]) {
    const { feed, round } = codexParser();
    const prefix = 'x'.repeat(DEFAULT_MAX_STEP_OUTPUT_BYTES - remaining);
    feed(itemEvent(command, 'started'), outputDelta(prefix));
    const before = roundBaseline(round());
    feed(outputDelta('\ud83d'));
    assert.equal(diffStreamRound(before, round()).changed, false);
    feed(outputDelta('\ude00'));
    const patch = diffStreamRound(before, round()).patch.steps[0];
    assert.equal(patch.outputAppend.at, prefix.length);
    assert.match(patch.outputAppend.value, /^\n…\[输出过长已截断/);
    assert.equal(patch.output, undefined);
    feed(itemEvent({ ...command, exitCode: 1 }));
    const finished = round().steps[0].output;
    assert.ok(finished.endsWith('😀'));
    assert.ok(finished.includes('原始 ' + (prefix.length + 4) + ' 字节'));
  }
});

test('fileChange 对 output / input.changes 双向限量；路径、元数据、思考、输入和结论保持完整', () => {
  const text = '完整正文😀'.repeat(16_000);
  const { feed, round } = codexParser(text);
  const changes = [
    { path: 'src/中文.ts', kind: { type: 'update', move_path: 'src/新.ts' }, status: 'done', diff: text },
    { path: 'doc.md', kind: 'add', status: 'ok', content: text },
    { path: 'tiny', kind: 'delete', diff: '-x' },
  ];
  feed(itemEvent({ type: 'fileChange', id: 'file', changes }),
    itemEvent({ type: 'reasoning', id: 'r', summary: [text] }),
    itemEvent({ type: 'agentMessage', id: 'body', text }));
  const live = round();
  const file = live.steps[0];
  assert.equal(file.kind, 'edit');
  assert.ok(roundHasSideEffects({ steps: [file] }));
  assert.ok(Buffer.byteLength(file.output) < 129 * KiB);
  assert.ok(Buffer.byteLength(JSON.stringify(file.input)) < 34 * KiB);
  const clean = ({ diff, content, ...meta }) => meta;
  assert.deepEqual(file.input.changes.map(clean), changes.map(clean));
  assert.equal(file.input.changes[2].diff, '-x');
  assert.ok(!file.output.includes('�'));
  assert.equal(live.inputs[0].text, text);
  assert.equal(live.steps.find(step => step.id === 'body').text, text);
  assert.equal(live.steps.find(step => step.kind === 'reasoning').text, text);
  feed(completeTurn('t1'));
  assert.equal(round().conclusion, text);
});

test('imageGeneration 等泛型工具从 step.input 剔除重复大结果并封顶超长字段，元数据保持完整', () => {
  const base64Png = 'iVBORw0KGgo'.repeat(160_000);
  const { feed, round } = codexParser('生成海报');
  feed(itemEvent({
    type: 'imageGeneration',
    id: 'img-1',
    status: 'completed',
    revisedPrompt: '深蓝极简科技海报',
    savedPath: '/tmp/poster.png',
    result: base64Png,
  }));
  const step = round().steps[0];
  assert.equal(step.name, 'imageGeneration');
  assert.equal(step.input.revisedPrompt, '深蓝极简科技海报');
  assert.equal(step.input.savedPath, '/tmp/poster.png');
  assert.equal('result' in step.input, false);
  assert.ok(Buffer.byteLength(JSON.stringify(step.input)) < 4 * KiB);
  assert.ok(Buffer.byteLength(step.output) < 129 * KiB);
  assert.ok(step.output.includes('原始 ' + Buffer.byteLength(base64Png) + ' 字节'));

  const hugeArg = 'A'.repeat(60 * KiB);
  feed(itemEvent({
    type: 'customTool',
    id: 'custom-1',
    status: 'completed',
    arguments: { prompt: '保留短字段', payload: hugeArg },
    output: 'ok',
  }));
  const custom = round().steps[1];
  assert.equal(custom.input.prompt, '保留短字段');
  assert.match(custom.input.payload, /已省略 .* 字节/);
  assert.equal(custom.output, 'ok');
});

test('agy 两种子智能体回执保持 JSON 可解析；普通 ACP、Claude 和 Pi 输出裁剪，纯状态收尾也保留末尾', () => {
  const output = '多字节😀'.repeat(24_000) + '最后的报错';
  const receipt = JSON.stringify({ message: output, conversationId: 'native-1' });
  const created = 'Created the following subagent:\n' + JSON.stringify({ message: output, conversationId: 'native-2' });
  const tool = (toolCallId, title, rawOutput, status = 'completed') => ({
    method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId, title, status, rawInput: { Role: 'review' }, rawOutput } },
  });
  const inputs = [{ seq: 1, at, text: '检查', line: agyPromptLine(1, threadId, '检查'), method: 'session/prompt' }];
  const agy = parseAgySessionRounds(jsonl([
    tool('one', 'default_api:invoke_subagent', receipt),
    tool('two', '委派', created),
    tool('three', 'run_command', output, 'in_progress'),
    { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'three', status: 'failed' } } },
    { id: 1, result: { stopReason: 'end_turn' } },
  ]), inputs, 1);
  assert.equal(agy.rounds[0].steps[0].output, receipt);
  assert.equal(agy.rounds[0].steps[1].output, created);
  const native = extractAgyNativeSubagents({ rounds: agy.rounds, sessionRunning: false, allowedBrainRoots: [] });
  assert.deepEqual(native.subagents.map(s => s.id).sort(), ['native-1', 'native-2']);
  const input = { seq: 1, at, text: '检查', line: claudeUserLine('检查'), kind: 'prompt' };
  const claude = parseSessionRounds(input.line + '\n' + jsonl([
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: output }] } },
    { type: 'result', result: '已检查\n状态：完成', is_error: false },
  ]), [input], 1);
  const pi = createPiRpcReplayParser();
  pi.feedLines([
    { type: 'agent_start' },
    { type: 'tool_execution_start', toolName: 'read', toolCallId: 'read' },
    { type: 'tool_execution_update', toolCallId: 'read', partialResult: { content: [{ type: 'text', text: output }] } },
    { type: 'tool_execution_end', toolCallId: 'read', isError: true },
    { type: 'agent_end' },
  ].map(row => JSON.stringify(row)), [{ seq: 1, at, text: '检查', line: piPromptLine(1, '检查'), method: 'prompt' }], 1);
  for (const step of [agy.rounds[0].steps[2], claude.rounds[0].steps[0], pi.stableRounds[0].steps[0]]) {
    assert.ok(Buffer.byteLength(step.output) < 129 * KiB);
    assert.ok(step.output.endsWith('最后的报错'));
    assert.ok(step.output.includes('原始 ' + Buffer.byteLength(output) + ' 字节'));
    assert.ok(!step.output.includes('�'));
  }
});

test('回放预算按 UTF-8 计入 step.input、parser；复用已落定步骤时不再遍历大输入', () => {
  const text = '😀输入'.repeat(22_000);
  let visits = 0;
  const step = { id: 's', kind: 'edit', name: 'write', input: { get text() { visits++; return text; } } };
  const round = { number: 1, inputs: [], steps: [step], state: 'review' };
  const estimate = (r, opts = {}) => estimateAttemptReplayCacheBytes({ stableRounds: [r], tailRounds: [], ...opts });
  const empty = estimate({ ...round, steps: [{ ...step, input: undefined }] });
  const used = estimate(round);
  assert.equal(used - empty, Buffer.byteLength(JSON.stringify({ text })));
  assert.equal(estimate({ ...round, number: 2 }), used);
  assert.ok(estimate(round, { codexParser: {} }) > used);
  assert.equal(visits, 1);
});

const event = (type, fields = {}, timestamp = at) => ({ timestamp, type: 'event_msg', payload: { type, ...fields } });
function rolloutTurn(turnId, settled, timestamp = at) {
  const call_id = 'tool-' + turnId;
  return [
    event('task_started', { turn_id: turnId }, timestamp),
    event('user_message', { message: '检查 ' + turnId }, timestamp),
    { timestamp, type: 'response_item', payload: { type: 'function_call', call_id, name: 'exec_command', arguments: '{"cmd":"check"}' } },
    { timestamp, type: 'response_item', payload: { type: 'function_call_output', call_id, output: 'only in rollout' } },
    event('token_count', { info: { last_token_usage: { total_tokens: 1234 } } }, timestamp),
    ...(settled ? [event('task_complete', { turn_id: turnId }, timestamp)] : []),
  ];
}

test('rollout 单路径只有一代，跨路径 LRU 同时遵守条数、字节预算；终端补读保留时间窗', () => {
  let reads = 0;
  const log = jsonl([...rolloutTurn('t1', true), ...rolloutTurn('t2', true, '2026-12-10T00:01:00Z')]);
  const load = () => { reads++; return parseCodexRollout(log); };
  const cache = new CodexRolloutParseCache(load, 2);
  const first = cache.get('a', '1');
  assert.equal(first.contextUsage.usedTokens, 1234);
  assert.strictEqual(cache.get('a', '1'), first);
  cache.get('a', '2');
  cache.get('a', '1');
  assert.equal(reads, 3, '覆盖后切回旧版本必须重读');
  cache.get('b', '1');
  cache.get('a', '1');
  cache.get('c', '1');
  cache.get('b', '1');
  assert.equal(reads, 6);
  const budget = new CodexRolloutParseCache(load, 4, 512);
  budget.get('a', '1');
  budget.get('a', '1');
  assert.equal(reads, 8, '超预算单条不可保留');
  const windowed = parseCodexRolloutRounds(log, '2026-12-10T00:00:01Z', '2026-12-10T00:02:00Z');
  assert.deepEqual(windowed.map(r => r.inputs[0].text), ['检查 t2']);
});

test('同线程两次 attempt 只读/解析一次；未出现 task_complete 不锁死，补写后自愈且封存', t => {
  const { local, seed, codexHome } = fixture(t);
  const stage = makeStage({ attempts: 2, status: 'completed' });
  const folder = join(codexHome, 'sessions', '2026', '12', '10');
  mkdirSync(folder, { recursive: true });
  const rollout = join(folder, 'rollout-2026-12-10T00-00-00-' + threadId + '.jsonl');
  writeFileSync(rollout, jsonl([...rolloutTurn('t1', true), ...rolloutTurn('t2', false)]));
  const first = seed(stage, { attempt: 1, turnId: 't1', settled: true, rollout });
  const last = seed(stage, { turnId: 't2', settled: true, rollout, record: { resumedFrom: 1 } });
  const load = t.mock.method(local.rolloutParseCache, 'load');
  const before = local.session(stage);
  const parser = attempt => local.attemptReplayCache.get(attempt.dir).codexParser;
  assert.equal(load.mock.callCount(), 1);
  assert.equal(before.rounds.length, 2);
  assert.equal(before.contextUsage.usedTokens, 1234);
  assert.equal(parser(first).finalReconciled, true);
  assert.equal(parser(last).finalReconciled, false);
  assert.equal(before.rounds[0].steps[0].id, 'tool-t1');
  assert.ok(!before.rounds[1].steps.some(s => s.id === 'tool-t2'));
  local.sessionCache.clear();
  local.session(stage);
  assert.equal(parser(last).finalReconciled, false, '同一未完成版本的再次读取不能锁死');
  appendFileSync(rollout, jsonl([event('task_complete', { turn_id: 't2' })]));
  const after = local.session(stage);
  assert.equal(load.mock.callCount(), 2);
  assert.equal(parser(last).finalReconciled, true);
  assert.equal(after.rounds[1].steps.find(s => s.id === 'tool-t2').output, 'only in rollout');
  assert.ok(!before.rounds[1].steps.some(s => s.id === 'tool-t2'), '修复不修改旧快照');
  appendFileSync(rollout, jsonl(rolloutTurn('t3', true)));
  local.session(stage);
  assert.equal(load.mock.callCount(), 2, '已封存 attempt 不跟随其他 turn 重读');
});

test('53 MiB 实盘 rollout：4 个 attempt 共用一次读取和解码，只保留裁剪结果', t => {
  const { local, seed, codexHome } = fixture(t);
  const stage = makeStage({ attempts: 4, status: 'completed' });
  const folder = join(codexHome, 'sessions', '2026', '12', '10');
  mkdirSync(folder, { recursive: true });
  const rollout = join(folder, 'rollout-2026-12-10T00-00-00-' + threadId + '.jsonl');
  const rows = [];
  for (let n = 1; n <= 4; n++) {
    const turnId = 't' + n;
    seed(stage, { attempt: n, turnId, settled: true, rollout, record: { resumedFrom: n > 1 ? n - 1 : undefined } });
    rows.push(...rolloutTurn(turnId, true));
  }
  // 分段写夹具，避免测试本身构造多份巨型 JSON 字符串。
  rows.find(r => r.payload.type === 'function_call_output').payload.output = 'LARGE_BODY末尾报错';
  const [start, end] = jsonl(rows).split('LARGE_BODY');
  writeFileSync(rollout, start);
  const block = Buffer.alloc(1024 * KiB, 120);
  for (let i = 0; i < 53; i++) appendFileSync(rollout, block);
  appendFileSync(rollout, end);
  const load = t.mock.method(local.rolloutParseCache, 'load');
  const session = local.session(stage);
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(session.rounds.map(r => r.steps[0].id), ['tool-t1', 'tool-t2', 'tool-t3', 'tool-t4']);
  const output = session.rounds[0].steps[0].output;
  assert.ok(output.endsWith('末尾报错'));
  assert.ok(Buffer.byteLength(output) < 129 * KiB);
  assert.ok(local.rolloutParseCache.bytes < 256 * KiB);
  assert.equal(local.getAttemptReplayCacheStats().entries, 4);
});

test('rollout 必须匹配本 attempt 的全部已落定 turn，不能拿其他 attempt 的 turn 充数', () => {
  const { parser, feed } = codexParser();
  assert.equal(parser.reconcileRollout(jsonl(rolloutTurn('other', true))), false);
  feed(message('完成'), completeTurn('t1'));
  const entries = [1, 2].map(seq => ({ seq, at, text: '检查', method: 'turn/start', line: promptLine(seq, '检查') }));
  parser.feedLines([...startTurn('t2', 2), message('完成', 't2'), completeTurn('t2')].map(row => JSON.stringify(row)), entries, 2);
  assert.equal(parser.settledTurnCount(), 2);
  assert.equal(parser.reconcileRollout(jsonl([...rolloutTurn('t1', true), ...rolloutTurn('other', true)])), false);
  assert.equal(parser.reconcileRollout(jsonl([...rolloutTurn('t1', false), ...rolloutTurn('t2', true)])), false);
  assert.equal(parser.reconcileRollout(jsonl([...rolloutTurn('t1', true), ...rolloutTurn('t2', true)])), true);
});

test('退出时最后一个 turn 未闭合，不能阻塞前一个已完成 turn 的延迟对账', t => {
  const { local, codexHome } = fixture(t);
  mkdirSync(codexHome);
  const path = join(codexHome, 'rollout.jsonl');
  const { parser, feed } = codexParser();
  feed(completeTurn('t1'));
  const second = { seq: 2, at, text: '下一个', method: 'turn/start', line: promptLine(2, '下一个') };
  parser.feedLines(startTurn('t2', 2).map(row => JSON.stringify(row)), [second], 2);
  assert.ok(parser.hasRunningTurn());
  writeFileSync(path, jsonl(rolloutTurn('t1', false)));
  local.maybeReconcileCodexRollout(parser, path, true);
  assert.equal(parser.finalReconciled, false);
  appendFileSync(path, jsonl([event('task_complete', { turn_id: 't1' })]));
  local.maybeReconcileCodexRollout(parser, path, true);
  assert.equal(parser.finalReconciled, true);
  assert.ok(parser.snapshot([second], 2).rounds[0].steps.some(step => step.id === 'tool-t1'));
});

for (const engine of ['codex', 'claude-code', 'agy', 'pi']) {
  test(engine + ' sendInput 仅在写 inbox 之前读取一次目标，写后不重放', async t => {
    const { local, seed } = fixture(t);
    const stage = makeStage({ agentId: engine });
    const goal = { objective: '检查', status: 'complete', startedAt: at, updatedAt: at, source: 'user', capabilities: goalCapabilitiesForEngine(engine) };
    const { dir, inbox } = seed(stage, { engine, record: { goal, ...(engine === 'pi' ? { protocol: 'pi-rpc' } : {}) } });
    inbox.markTakenOver('admin');
    const notifications = [];
    local.subscribeAnySession((id, options) => notifications.push([id, options]));
    local.session(stage);
    const read = local.sessionSnapshotForRuntime.bind(local);
    const snapshot = t.mock.method(local, 'sessionSnapshotForRuntime', st => {
      assert.equal(inbox.entries().length, 0, '第一条指令落盘后不得再读目标');
      return read(st);
    });
    const session = t.mock.method(local, 'session');
    const replay = t.mock.method(local, 'sessionUncached');
    const seq = await local.sendInput(stage, '继续检查', 'admin');
    const entries = inbox.entries();
    assert.equal(entries.at(-1).seq, seq);
    assert.equal(entries.at(-1).text, '继续检查');
    if (engine === 'codex') assert.equal(entries[0].method, 'thread/goal/clear');
    assert.equal(snapshot.mock.callCount(), 1);
    assert.equal(session.mock.callCount(), 0);
    assert.equal(replay.mock.callCount(), 0);
    assert.equal(JSON.parse(readFileSync(join(dir, 'local.json'), 'utf8')).goalCleared, true);
    assert.deepEqual(notifications, [[stage.id, { immediate: true }]]);
  });
}

test('StageChangeCoalescer：独立尾触发、maxWait、即时落定、防崩和停机清理', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], errors = [];
  const c = new StageChangeCoalescer(id => {
    calls.push(id);
    if (id === 'throw') throw new Error('sync');
    if (id === 'reject') return Promise.reject(new Error('async'));
  }, { onError(error, id) { errors.push([id, error.message]); throw new Error('logger'); } });
  const tick = ms => t.mock.timers.tick(ms);
  c.notify('busy');
  c.notify('other');
  tick(150);
  c.notify('busy');
  tick(50);
  assert.deepEqual(calls, ['other']);
  tick(100);
  c.notify('busy');
  tick(150);
  c.notify('busy');
  tick(50);
  assert.deepEqual(calls, ['other', 'busy'], '连续输出也应在 500ms 内推送');
  c.notify('settled');
  c.notify('settled', { immediate: true });
  assert.equal(calls.at(-1), 'settled');
  c.notify('throw');
  tick(200);
  c.notify('reject', { immediate: true });
  await Promise.resolve();
  assert.deepEqual(errors, [['throw', 'sync'], ['reject', 'async']]);
  c.notify('after-error', { immediate: true });
  c.notify('dispose');
  c.dispose();
  c.notify('disposed', { immediate: true });
  tick(1000);
  assert.deepEqual(calls, ['other', 'busy', 'settled', 'throw', 'reject', 'after-error']);
  assert.equal(c.pending.size, 0);
});

test('follow 读真实批次：文本可合并，审批、原生目标、轮次落定、退出立即刷新', async t => {
  const { local, seed } = fixture(t);
  const session = t.mock.method(local, 'session');
  const runtime = t.mock.method(local, 'sessionSnapshotForRuntime');
  const notifications = [];
  local.subscribeAnySession((id, options) => notifications.push([id, Boolean(options?.immediate)]));
  const batches = [
    ['delta', { type: 'assistant', message: { content: [{ type: 'text', text: '进展' }] } }, false],
    ['approval', { type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } }, true],
    ['goal', { type: 'system', subtype: 'notification', message: 'Goal paused: usage limit' }, true],
    ['settled', { type: 'result', result: '完成\n状态：完成', is_error: false }, true],
  ];
  for (const [id, row, immediate] of batches) {
    const stage = makeStage({ id, agentId: 'claude' });
    const { log, dir } = seed(stage, { engine: 'claude-code', record: { startedAt: new Date().toISOString() } });
    writeFileSync(log, jsonl([row]));
    writeJson(join(dir, 'receipts', 'state.json'), { exitedAt: new Date().toISOString(), exitCode: 1 });
    await local.follow({ stage, signal: new AbortController().signal });
    assert.deepEqual(notifications.splice(0), [[id, immediate], [id, true]]);
  }
  assert.ok(runtime.mock.callCount() >= batches.length);
  assert.equal(session.mock.callCount(), 0, '内部热调用不应再走公开视图及其队列、Git 覆盖层');
});

test('子会话初始化期间同步相同权限：审批实际变化才立即刷新', async t => {
  const { local, seed } = fixture(t);
  const stage = makeStage({ agentId: 'claude' });
  const { inbox } = seed(stage, {
    engine: 'claude-code', record: { sessionId: undefined, isDelegationChild: true, permissionMode: 'bypassPermissions' },
  });
  const notifications = [];
  local.subscribeAnySession((id, options) => notifications.push([id, options]));
  inbox.recordRequest({ id: 'read', tool: 'Read', input: { file_path: 'readme.md' } });
  await local.syncChildPermissionMode(stage, 'bypassPermissions', 'core');
  assert.equal(inbox.approvals()[0].status, 'allowed');
  await local.syncChildPermissionMode(stage, 'bypassPermissions', 'core');
  assert.deepEqual(notifications, [[stage.id, { immediate: true }]]);
});

test('子进程切档回执滞后时，实时审批和恢复都跟主权限；手动收紧及主会话降档立即生效', async t => {
  const { local, seed } = fixture(t);
  const stage = makeStage({ agentId: 'claude' });
  const { inbox, dir } = seed(stage, { engine: 'claude-code', record: {
    isDelegationChild: true, managedDelegation: true, delegationMode: 'readonly', permissionMode: 'auto',
  } });
  let permission = 'bypassPermissions';
  local.setDelegationHooks({ childAuthority: () => ({ permission, active: true, takenOver: false }),
    onChildApprovalChanged() {} });
  const record = () => JSON.parse(readFileSync(join(dir, 'local.json'), 'utf8'));
  const ctx = () => local.approvalContext(stage, record());
  const pending = () => local.resolvePending(stage, record(), 'core');
  const add = id => inbox.recordRequest({ id, tool: 'Bash', input: { command: 'pnpm test' } });
  add('upgrade');
  assert.equal(ctx().permission, permission);
  assert.equal(pending(), true);
  await local.syncChildPermissionMode(stage, permission, 'core');
  await local.setPermissionMode(stage, 'default', 'admin');
  add('manual');
  assert.equal(ctx().permission, 'default');
  assert.equal(pending(), false);
  await local.syncChildPermissionMode(stage, permission, 'core');
  assert.equal(inbox.approvals().at(-1).status, 'pending', '不可把主动收紧当成滞后档位');
  await local.setPermissionMode(stage, permission, 'admin');
  assert.equal(inbox.approvals().at(-1).status, 'allowed');
  permission = 'auto';
  add('downgrade');
  assert.equal(ctx().permission, 'auto');
  assert.equal(pending(), false);
  await assert.rejects(local.setPermissionMode(stage, 'bypassPermissions', 'admin'), /不能高于主会话/);
});

test('子会话恢复先追平跨块撤回与停轮，再按最新档位答复有效请求并更新进程镜像', async t => {
  const { local, seed } = fixture(t);
  const stage = makeStage();
  const { dir, log, inbox } = seed(stage, { record: {
    isDelegationChild: true, managedDelegation: true, delegationMode: 'readonly', permissionMode: 'default',
    startedAt: new Date().toISOString(),
  } });
  local.setDelegationHooks({
    childAuthority: () => ({ permission: 'bypassPermissions', active: true, takenOver: false }),
    onChildApprovalChanged() {}, onChildRoundSettled() {},
  });
  const request = (id, turnId, command = 'pnpm test') => ({
    method: 'item/commandExecution/requestApproval', id, params: { turnId, command },
  });
  writeFileSync(log, jsonl([
    request(1, 'closed'), request(2, 'open'), { text: 'x'.repeat(270_000) },
    completeTurn('closed'), { method: 'serverRequest/resolved', params: { requestId: 2 } },
    request(3, 'open', '/bin/zsh -lc "node /tmp/check/verify.mjs"'), request(4, 'open', 'rm -rf src'),
  ]));
  t.mock.method(local, 'maybeParkIdle', async () => ({ result: { output: '' }, lastActivityAt: Date.now() }));
  await local.follow({ stage, signal: new AbortController().signal });
  assert.deepEqual(inbox.entries().filter(e => e.requestId).map(e => [e.requestId, e.allow]), [['3', true]]);
  assert.deepEqual(inbox.approvals().map(a => [a.id, a.status]), [['4', 'pending']]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'local.json'), 'utf8')).permissionMode, 'bypassPermissions');
});

async function* frames(response) {
  const decoder = new TextDecoder();
  const parser = new SseParser();
  for await (const chunk of response.body) {
    for (const frame of parser.push(decoder.decode(chunk, { stream: true }))) {
      yield { event: frame.event, ...JSON.parse(frame.data) };
    }
  }
}

async function serveCockpit({ local, cleanup, workspaceDir }, { db, store }, options = {}) {
  const tokens = new AdminTokenStore(db);
  const headers = { authorization: 'Bearer ' + tokens.issue() };
  const server = createTaskCenterServer({
    store, tokens,
    projects: [{ id: 'p', name: 'Demo', workspaceDir, maxConcurrency: 2 }],
    cockpit: {
      projectId: 'p', executor: local,
      agents: [{ id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] }],
      ...options,
    },
    sessionStreamThrottleMs: 10,
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/cockpit';
  return async suffix => {
    const response = await fetch(base + suffix, { headers, signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    return response;
  };
}

test('HTTP cockpit / 单会话和 SSE snapshot / patch 共用 epoch 严格递增，旧契约和 summaryOnly 仍兼容', async t => {
  const f = fixture(t);
  const { local, seed, cleanup } = f;
  const { db, store } = f.database();
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '回放版本', goal: '检查版本', requestedAgents: { develop: 'codex' } });
  const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'owner', 30_000, 'codex');
  const { log } = seed(stage, { turnId: 't1' });
  const get = await serveCockpit(f, { db, store });
  const path = '/sessions/' + stage.id;
  let previous;
  const check = value => {
    const version = CockpitAsOfSchema.parse(value.asOf);
    assert.ok(version.epoch.length);
    if (previous) {
      assert.equal(version.epoch, previous.epoch);
      assert.ok(version.seq > previous.seq, '不同采样应当严格递增');
    }
    previous = version;
  };
  const list = CockpitSchema.parse(await (await get('')).json());
  check(list);
  assert.deepEqual(list.items[0].asOf, list.asOf);
  const { asOf: _version, items, ...legacy } = list;
  const { asOf: _itemVersion, ...legacyItem } = items[0];
  assert.ok(CockpitSchema.safeParse({ ...legacy, items: [legacyItem] }).success);
  for (const seq of [-1, 0.5]) assert.ok(!CockpitAsOfSchema.safeParse({ epoch: 'e', seq }).success);
  const sidebar = CockpitSchema.parse(await (await get('?view=sidebar')).json());
  check(sidebar);
  assert.equal(sidebar.items[0].session.summaryOnly, true);
  assert.equal(sidebar.items[0].asOf, undefined);
  const selected = CockpitSchema.parse(await (await get('?view=sidebar&history=summary&selectedWorkItemId=' + item.id)).json());
  check(selected);
  assert.deepEqual(selected.items[0].asOf, selected.asOf);
  const single = CockpitSessionItemSchema.parse(await (await get(path)).json());
  check(single);
  const stream = frames(await get(path + '/stream'));
  cleanup.push(() => stream.return());
  const snap = (await stream.next()).value;
  assert.equal(snap.event, 'session.snapshot');
  check(snap);
  assert.deepEqual(snap.item.asOf, snap.asOf);
  check(await (await get(path + '?history=summary')).json());
  appendFileSync(log, jsonl([message('第二段')]));
  local.notifySessionChange(stage.id);
  const patch = (await stream.next()).value;
  assert.equal(patch.event, 'session.patch');
  assert.equal(patch.round.steps[0].textAppend.value, '第二段');
  assert.equal(patch.revision, snap.revision + 1);
  check(patch);
  appendFileSync(log, jsonl([completeTurn('t1')]));
  local.notifySessionChange(stage.id, { immediate: true });
  const settled = (await stream.next()).value;
  assert.equal(settled.event, 'session.snapshot');
  check(settled);
  assert.deepEqual(settled.item.asOf, settled.asOf);
  check(await (await get('')).json());
});

test('cockpit 用量缓存忽略无关事件，20 秒过期，活跃数和账号集合变更立即刷新', async t => {
  const f = fixture(t);
  const { db, store } = f.database();
  const engineAccounts = new EngineAccountRegistry({ db, dataDir: f.local.dataDir });
  const account = engineAccounts.createAccount({ engine: 'claude-code', kind: 'oauth', label: '测试', status: 'ready' });
  engineAccounts.activateAccount('claude-code', account.id);
  const { log, inbox } = f.seed(makeStage(), { engine: 'claude-code', record: { accountId: account.id } });
  inbox.send(claudeUserLine('检查'), { kind: 'prompt', text: '检查' });
  const writeUsage = () => appendFileSync(log, jsonl([{ type: 'result', timestamp: at, usage: { input_tokens: 10, output_tokens: 2 } }]));
  writeUsage();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let active = 1;
  t.mock.method(f.local, 'countActiveSessionsByAccount', () => new Map([[account.id, active]]));
  const get = await serveCockpit(f, { db, store }, {
    engineAccounts, cliScanner: { getCached: () => undefined },
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }],
  });
  const usage = async () => (await (await get('')).json()).engines[0].usageSummary;
  assert.equal((await usage()).total.tokens, 12);
  writeUsage();
  const seq = store.latestEventSeq();
  store.createWorkItem({ projectId: 'p', template: 'session', title: '无关会话', goal: '检查', requestedAgents: { develop: 'claude' } });
  assert.ok(store.latestEventSeq() > seq);
  now += 19_999;
  assert.equal((await usage()).total.tokens, 12);
  now++;
  assert.equal((await usage()).total.tokens, 24);
  writeUsage();
  active = 2;
  const refreshed = await usage();
  assert.equal(refreshed.total.tokens, 36);
  assert.equal(refreshed.activeSessions, 2);
  writeUsage();
  engineAccounts.createAccount({ engine: 'claude-code', kind: 'oauth', label: '另一账号', status: 'ready' });
  assert.equal((await usage()).total.tokens, 48);
});

test('子任务纯用量变化持久化并通知父会话，不发 work_item.updated；首次、模型、强度变更照常发', t => {
  const { database, local } = fixture(t);
  const { store } = database();
  const parent = store.createWorkItem({
    projectId: 'p', template: 'session', title: '协作', goal: '检查',
    requestedAgents: { develop: 'agy' }, collaboration: { enabled: true, version: 3, processEnabled: true, confirmation: 'never' },
  });
  const parentStage = store.listStageTasks(parent.id)[0];
  const { delegation: child } = store.createDelegationAtomic({
    id: 'd_check', parentWorkItemId: parent.id, parentStageId: parentStage.id, parentAttempt: 1, parentRoundNumber: 1,
    chainId: 'chain_check', maxLimit: 2, maxParallelReadonly: 2, targetAgentId: 'codex', targetEngine: 'codex',
    effectivePermissionMode: 'auto', mode: 'readonly', title: '核查日志', instruction: '核查', clientRequestId: 'one',
    actor: 'agent:agy', childGoalPrompt: '检查',
    task: {
      revision: 1, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'auto',
      intent: '检查', expected: '报告', locks: {}, minProtection: 1, startedCount: 0,
      route: { id: 'r', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'default', accountLabel: 'account', routeLabel: 'route', channel: 'local' },
    },
  });
  const stage = store.claimStage(child.childStageId, 'owner', 30_000, 'codex');
  const notified = [];
  const coordinator = new DelegationCoordinator(store, {
    notifyParentChanged: (...args) => notified.push(args),
  }, local.dataDir);
  const report = (fields, emits) => {
    const seq = store.latestEventSeq();
    const count = notified.length;
    coordinator.onChildExecution(stage.id, { stageAttempt: stage.attempts, inputSeq: 1, ...fields });
    assert.deepEqual(store.listEventsAfter(seq).map(e => e.type), emits ? ['work_item.updated'] : []);
    assert.equal(notified.length, count + 1);
    assert.deepEqual(notified.at(-1), [parent.id, parentStage.id]);
    return store.getDelegation(child.id);
  };
  assert.equal(report({ requestedModel: 'default' }, true).task.startedCount, 1);
  assert.equal(report({ inputTokens: 40 }, false).execution.inputTokens, 40);
  assert.equal(report({ reportedModel: 'model-a' }, true).execution.reportedModel, 'model-a');
  assert.equal(report({ outputTokens: 120, durationMs: 500 }, false).execution.outputTokens, 120);
  assert.equal(report({ reportedEffort: 'high' }, true).execution.reportedEffort, 'high');
  assert.equal(report({ reportedModel: 'model-b' }, true).execution.reportedModel, 'model-b');
  const latest = report({ durationMs: 900 }, false);
  assert.equal(latest.execution.durationMs, 900);
  assert.equal(latest.task.startedCount, 1);
});

test('Stage 3 回归（Claude #1/#5）：投影即时感知模型目录与账号改名，侧栏热命中携带实时排队信息', t => {
  const { database, cleanup } = fixture(t);
  const { db } = database();
  const root = mkdtempSync(join(tmpdir(), 's3-proj-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(workspaceDir);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir });
  const acct = engineAccounts.createAccount({ engine: 'codex', kind: 'oauth', label: '旧账号名', status: 'ready' });
  let catalogOptions = [];
  let queued = [];
  let pausedReason;
  const local = new LocalStageExecutor({
    dataDir, worktreeDir: join(root, 'worktrees'),
    env: { HOME: root, CODEX_HOME: join(root, 'codex') },
    engineAccounts,
    modelCatalog: {
      catalogForAgent: () => ({ options: catalogOptions, source: 'cli' }),
    },
  });
  cleanup.push(() => local.dispose());
  local.setFollowUpHooks({
    snapshot: () => ({ queuedInputs: queued, queuePausedReason: pausedReason }),
    onRoundSettled: () => {},
  });
  const stage = makeStage({ id: 'stage-proj', status: 'needs_attention', error: 'rate limit', attentionReason: 'rate limit' });
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  const inbox = new AttemptInbox(dir);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeJson(join(dir, 'local.json'), {
    engine: 'codex', controlDir: dir, sessionId: threadId, worktree: workspaceDir, isGitRepo: false,
    startedAt: at, exitAt: at, accountId: acct.id, requestedModel: 'model-pro',
  });
  writeJson(join(dir, 'codex.json'), { threadId, settledStartSeq: 0 });
  const seq = inbox.send(id => promptLine(id, '查'), { kind: 'prompt', method: 'turn/start', text: '查' });
  writeJson(join(dir, 'receipts', 'ack.json'), { seq });
  writeFileSync(stageLogPath(dataDir, stage.id, 1), jsonl([...startTurn('t1', seq), message('ok', 't1'), completeTurn('t1')]));

  // 目录未探测前首次投影
  const before = local.session(stage, 'auto', 'model-pro', 'default');
  assert.equal(before.effort.supported, undefined);
  assert.equal(before.fault?.accountLabel, '旧账号名');

  // 后续探测补齐模型目录 + 修改账号名 + 增加排队消息
  const replaySpy = t.mock.method(local, 'replayAttempt');
  catalogOptions = [{ value: 'model-pro', label: 'Model Pro', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' }];
  engineAccounts.updateAccount(acct.id, { label: '新账号名' });
  queued = [{ id: 'q1', sortOrder: 1, text: '排队中的下一句', at, status: 'queued', dispatchMode: 'queue' }];
  pausedReason = 'manual';

  const after = local.session(stage, 'auto', 'model-pro', 'default');
  assert.deepEqual(after.effort.supported, ['low', 'high']);
  assert.equal(after.fault?.accountLabel, '新账号名');
  assert.equal(replaySpy.mock.callCount(), 0, '目录与账号刷新不得触发磁盘重放');

  const sidebar = local.sessionSidebarSummary(stage, 'auto', 'model-pro', 'default');
  assert.equal(sidebar.summaryOnly, true);
  assert.deepEqual(sidebar.queuedInputs?.map(q => q.id), ['q1']);
  assert.equal(sidebar.queuePausedReason, 'manual');
  assert.equal(replaySpy.mock.callCount(), 0);
});

test('Stage 3 回归（Claude #2/#4）：无用户事件续轮可正常封存，0 已落定 turn 且 rollout 未落定时不提前封存', t => {
  const { local, seed, codexHome } = fixture(t);
  const rolloutDir = join(codexHome, 'sessions', '2026', '12', '10');
  mkdirSync(rolloutDir, { recursive: true });
  const rollout = join(rolloutDir, `rollout-2026-12-10T00-00-00-${threadId}.jsonl`);
  const stage1 = makeStage({ id: 'stage-seal', attempts: 1 });
  // Attempt 1 has 1 settled turn 't-goal' whose rollout record only has task_started + task_complete (no UserMessage event)
  const firstAttempt = seed(stage1, { attempt: 1, rollout, turnId: 't-goal', settled: true });
  writeFileSync(rollout, jsonl([
    event('task_started', { turn_id: 't-goal' }),
    event('task_complete', { turn_id: 't-goal', status: 'completed' }),
  ]));
  const stage2 = makeStage({ id: 'stage-seal', attempts: 2 });
  seed(stage2, { attempt: 2, rollout, turnId: 't-next', settled: false, record: { resumedFrom: 1 } });

  const loadSpy = t.mock.method(local['rolloutParseCache'], 'load');
  local.session(stage2);
  const initialCalls = loadSpy.mock.callCount();
  assert.equal(initialCalls, 1);
  assert.equal(local['attemptReplayCache'].get(firstAttempt.dir)?.codexParser?.finalReconciled, true, '无用户事件的续轮在 task_complete 后必须封存');
  // 后续 attempt 不断写同一 rollout 文件，attempt 1 必须已封存，不再反复重读
  for (let i = 0; i < 4; i++) {
    appendFileSync(rollout, jsonl([event('agent_message', { message: `tick-${i}` })]));
    local.sessionCache.clear();
    local.session(stage2);
  }
  assert.equal(loadSpy.mock.callCount(), initialCalls, '已封存的 attempt 1 不应因后续 rollout 写入而重读');

  // Claude #4：0 settledTurnIds 且 rollout 中该 turn 尚无 task_complete 时不可提前封存
  const parser = createCodexReplayParser();
  const entries = [{ seq: 1, at, text: '被中断轮', kind: 'prompt', method: 'turn/start', line: promptLine(1, '被中断轮') }];
  parser.feedLines(startTurn('t-unsettled', 1).map(r => JSON.stringify(r)), entries, 1);
  const partialRollout = jsonl([
    event('task_started', { turn_id: 't-unsettled' }),
    event('item_completed', { item: { type: 'UserMessage', content: '被中断轮' } }),
  ]);
  assert.equal(parser.reconcileRollout(partialRollout, 'v1'), false, 'rollout 未落定不得返回 allSettledMatched=true');
  const completeRollout = partialRollout + jsonl([
    event('task_complete', { turn_id: 't-unsettled', status: 'completed' }),
  ]);
  assert.equal(parser.reconcileRollout(completeRollout, 'v2'), true, '补齐 task_complete 后可正常封存');
});

test('Stage 3 回归（Claude #3 + Codex P2-08）：运行输出封顶后无 item/completed 收尾仍保留精确字节数、真实末尾报错与 outputTruncated', () => {
  const { feed, round } = codexParser('长命令');
  feed(itemEvent(command, 'started'));
  const firstChunk = 'x'.repeat(128 * KiB + 1); // 131,073 bytes
  feed(outputDelta(firstChunk));
  const capped = round();
  assert.equal(capped.steps[0].outputTruncated, true);
  const base = roundBaseline(capped);

  const extra = 'm'.repeat(256 * KiB) + '\nFINAL ERROR 🚀';
  feed(outputDelta(extra));
  // 封顶后增量不得触发 SSE 重发
  const midDiff = diffStreamRound(base, round());
  assert.equal(midDiff.changed, false);

  // turn 以 interrupted 结束且无 item/completed 携带 aggregatedOutput
  feed({ method: 'turn/completed', params: { turn: { id: 't1', status: 'interrupted' } } });
  const finished = round().steps[0];
  const expectedTotal = Buffer.byteLength(firstChunk) + Buffer.byteLength(extra);
  assert.equal(finished.outputTruncated, true);
  assert.ok(finished.output.includes(`原始 ${expectedTotal} 字节`), `应记录精确原始字节数 ${expectedTotal}`);
  assert.ok(finished.output.endsWith('FINAL ERROR 🚀'), '应保留封顶后追加的真实尾部报错');
  assert.ok(!finished.output.includes('\uFFFD'));
});

test('Stage 3 回归（Codex P2-06/P2-07）：深层大对象封顶、arguments:null 正确回退、长命令与子代理描述保留头部预览', () => {
  const { feed, round } = codexParser('深度与元数据');
  // 1. 深层嵌套（10层 + 18层）中的 1 MiB 字符串必须受控封顶
  let deep = { blob: 'Z'.repeat(1024 * KiB) };
  for (let i = 0; i < 18; i++) deep = { nested: deep };
  feed(itemEvent({
    type: 'customTool',
    id: 'deep-1',
    status: 'completed',
    arguments: deep,
    output: 'ok',
  }));
  const deepStep = round().steps[0];
  assert.ok(Buffer.byteLength(JSON.stringify(deepStep.input)) < 140 * KiB, '深层嵌套大对象不得绕过封顶');

  // 2. arguments: null 时必须保持原 ?? 语义回退到整条 item
  feed(itemEvent({
    type: 'spawn_agent',
    id: 'null-arg-1',
    status: 'completed',
    arguments: null,
    receiverThreadIds: ['child-thread-1'],
    revisedPrompt: '保留此提示',
    result: 'B'.repeat(200 * KiB),
  }));
  const nullArgStep = round().steps[1];
  assert.deepEqual(nullArgStep.input.receiverThreadIds, ['child-thread-1']);
  assert.equal(nullArgStep.input.revisedPrompt, '保留此提示');
  assert.equal('result' in nullArgStep.input, false);

  // 3. rollout 中超长 shell_command.command 与 spawn_agent.message 保留头部预览（路径与标题不丢）
  const longCmd = `cat src/large.ts && echo ${'a'.repeat(40 * KiB)}`;
  const longMsg = `检查认证竞态并输出报告\n${'详情'.repeat(20 * KiB)}`;
  const rollout = jsonl([
    event('task_started', { turn_id: 'tr1' }),
    event('item_completed', { item: { type: 'UserMessage', content: '执行' } }),
    {
      timestamp: at, type: 'response_item', payload: {
        type: 'function_call', call_id: 'c1', name: 'shell_command',
        arguments: JSON.stringify({ command: longCmd }),
      },
    },
    {
      timestamp: at, type: 'response_item', payload: {
        type: 'function_call', call_id: 'c2', name: 'spawn_agent',
        arguments: JSON.stringify({ message: longMsg }),
      },
    },
    event('task_complete', { turn_id: 'tr1', status: 'completed' }),
  ]);
  const parsed = parseCodexRollout(rollout);
  const steps = parsed.rounds[0].steps;
  assert.ok(steps[0].input.command.includes('src/large.ts'), '长命令必须保留头部路径');
  assert.ok(steps[0].input.command.includes('已省略'), '长命令仍需受控截断');
  assert.ok(steps[1].input.message.startsWith('检查认证竞态并输出报告'), '长子代理消息必须保留标题首行');
});

test('Stage 3 复检回归（P2-R4/P2-R5）：严格 128 KiB 整树序列化预算、16 层硬深控、语义优先级保路径/子代理身份、合并后重约束', () => {
  // 1. P2-R4 四种对抗性载荷（1000中文串 / 50000数字 / 20000短串 / 150KB键名 / 500层嵌套）全部严格 <= 128 KiB 且不膨胀
  const cases = [
    { name: '1000-cjk', args: { items: Array.from({ length: 1000 }, () => '汉'.repeat(100)) } },
    { name: '50000-nums', args: { nums: Array.from({ length: 50_000 }, (_, i) => i) } },
    { name: '20000-short', args: { arr: Array.from({ length: 20_000 }, (_, i) => String(i).padStart(10, 'x')) } },
    { name: '150k-key', args: { ['k'.repeat(150_000)]: 'v' } },
  ];
  for (const c of cases) {
    const rollout = jsonl([
      event('task_started', { turn_id: 't-' + c.name }),
      event('item_completed', { item: { type: 'UserMessage', content: c.name } }),
      {
        timestamp: at, type: 'response_item', payload: {
          type: 'function_call', call_id: 'call-' + c.name, name: 'customTool',
          arguments: JSON.stringify(c.args),
        },
      },
      event('task_complete', { turn_id: 't-' + c.name, status: 'completed' }),
    ]);
    const parsed = parseCodexRollout(rollout);
    const size = Buffer.byteLength(JSON.stringify(parsed.rounds[0].steps[0].input));
    assert.ok(size <= DEFAULT_MAX_STEP_OUTPUT_BYTES, `${c.name} 序列化后 ${size} B 必须 <= 128 KiB`);
  }

  // 500 层小对象嵌套不得穿透 16 层深控
  let deep500 = { leaf: 1 };
  for (let i = 0; i < 500; i++) deep500 = { a: deep500 };
  const { feed, round } = codexParser('深层与语义');
  feed(itemEvent({ type: 'customTool', id: 'd500', status: 'completed', arguments: deep500, output: 'ok' }));
  let depth = 0;
  let cur = round().steps[0].input;
  while (cur && typeof cur === 'object' && 'a' in cur) { depth++; cur = cur.a; }
  assert.ok(depth <= 16, `500 层嵌套必须截断在 16 层以内（实际 ${depth}）`);

  // 2. P2-R5 四个 32 KiB 垃圾字段在前，path / message / receiverThreadIds 在后，绝不把路径或子代理 ID 改写成省略标记
  feed(itemEvent({
    type: 'spawn_agent',
    id: 'prio-1',
    status: 'completed',
    arguments: {
      junk1: 'J'.repeat(32 * KiB),
      junk2: 'K'.repeat(32 * KiB),
      junk3: 'L'.repeat(32 * KiB),
      junk4: 'M'.repeat(32 * KiB),
      path: 'src/main.ts',
      message: '写测试',
      receiverThreadIds: ['child-42'],
    },
    output: 'ok',
  }));
  const prioInput = round().steps[1].input;
  assert.equal(prioInput.path, 'src/main.ts');
  assert.equal(prioInput.message, '写测试');
  assert.deepEqual(prioInput.receiverThreadIds, ['child-42']);
  assert.ok(Buffer.byteLength(JSON.stringify(prioInput)) <= DEFAULT_MAX_STEP_OUTPUT_BYTES);

  // 3. P2-R5 live commandExecution 超长命令 + rollout 合并后仍严格受控
  feed(itemEvent({
    type: 'commandExecution',
    id: 'huge-cmd',
    command: `cat src/entry.ts && echo ${'Q'.repeat(300 * KiB)}`,
    cwd: '/repo',
    status: 'completed',
  }));
  const cmdStep = round().steps[2];
  assert.equal(cmdStep.input.cwd, '/repo');
  assert.ok(cmdStep.input.command.includes('src/entry.ts'));
  assert.ok(Buffer.byteLength(JSON.stringify(cmdStep.input)) <= DEFAULT_MAX_STEP_OUTPUT_BYTES);
});

test('Stage 3 复检回归（P2-R6/P2-R7/P2-R8 + P3）：UTF-8 滚动尾部预算、initial cap 代理对、0-settled 防提前封存、原子 outputTruncated 合并、档位文案签名与 settledTurnIds 预算', t => {
  // 1. P2-R6a: CJK 3 字节字符滚动尾部严格受 32 KiB UTF-8 约束（而非 131 KiB）
  const { feed, round } = codexParser('滚动尾部');
  feed(itemEvent(command, 'started'));
  feed(outputDelta('a'.repeat(128 * KiB + 1)));
  feed(outputDelta('汉'.repeat(32 * KiB)));
  const runningSnap = round();
  const est = estimateAttemptReplayCacheBytes({ stableRounds: [], tailRounds: [runningSnap] });
  const baseEst = estimateAttemptReplayCacheBytes({
    stableRounds: [],
    tailRounds: [{ ...runningSnap, steps: [{ ...runningSnap.steps[0] }] }],
  });
  // runningOutputs WeakMap 只挂在原 step 引用上，差值即滚动尾部字节
  assert.ok(est - baseEst <= 36 * KiB, `CJK 滚动尾部字节 ${est - baseEst} 必须 <= 36 KiB`);

  // 2. P2-R6b: item/started.aggregatedOutput 首次超限且末尾为高代理位，下条 delta 为低代理位 + " err"，随后 interrupted
  const p2 = codexParser('初始代理对');
  const rocket = '🚀';
  p2.feed(itemEvent({ ...command, id: 'cmd-sur', aggregatedOutput: 'a'.repeat(128 * KiB + 1) + rocket[0] }, 'started'));
  p2.feed({ method: 'item/commandExecution/outputDelta', params: { turnId: 't1', itemId: 'cmd-sur', delta: rocket[1] + ' err' } });
  p2.feed({ method: 'turn/completed', params: { turn: { id: 't1', status: 'interrupted' } } });
  const surOut = p2.round().steps[0].output;
  assert.ok(!surOut.includes('\uFFFD'), '不得出现损坏替代符');
  assert.ok(surOut.endsWith('🚀 err'), '末尾代理对应完整恢复');
  assert.ok(surOut.includes(`原始 ${128 * KiB + 1 + 4 + 4} 字节`), '精确总字节应为 131081');

  // 3. P2-R7: 空 parser 不提前封存；task_complete(other) 不得误结 t1
  const emptyParser = createCodexReplayParser();
  const incompleteRollout = jsonl([event('task_started', { turn_id: 'tx' })]);
  assert.equal(emptyParser.reconcileRollout(incompleteRollout, 'v1'), false, '空 parser 面对未落定 rollout 不得返回 allSettledMatched=true');

  const mismatchRollout = jsonl([
    event('task_started', { turn_id: 't1' }),
    event('item_completed', { item: { type: 'UserMessage', content: '执行 t1' } }),
    event('task_complete', { turn_id: 'other-turn', status: 'completed' }),
  ]);
  const parsedMismatch = parseCodexRollout(mismatchRollout);
  assert.equal(parsedMismatch.rounds[0].settled, false, '显式携带其他 turn_id 的 task_complete 不得误结 t1');
  assert.equal(parsedMismatch.settledTurnIds.has('t1'), false);

  // 4. P2-R8: live/rollout 合并原子同步 output 与 outputTruncated（两个方向都必须一致）
  const longCjk = '汉'.repeat(60_000); // 180,000 B UTF-8 -> 裁剪后 ~43k UTF-16
  const pA = createCodexReplayParser();
  const entriesA = [{ seq: 1, at, text: '合并测试', kind: 'prompt', method: 'turn/start', line: promptLine(1, '合并测试') }];
  pA.feedLines([
    ...startTurn('tm1', 1),
    itemEvent({ type: 'commandExecution', id: 'c-rollout-long', command: 'echo 1', status: 'completed', aggregatedOutput: 'ok' }),
    itemEvent({ type: 'commandExecution', id: 'c-live-long', command: 'echo 2', status: 'completed', aggregatedOutput: longCjk }),
    completeTurn('tm1'),
  ].map(r => JSON.stringify(r)), entriesA, 1);
  const rolloutMerge = jsonl([
    event('task_started', { turn_id: 'tm1' }),
    event('item_completed', { item: { type: 'UserMessage', content: '合并测试' } }),
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', call_id: 'c-rollout-long', name: 'exec_command', arguments: '{}' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-rollout-long', output: longCjk } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', call_id: 'c-live-long', name: 'exec_command', arguments: '{}' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-live-long', output: 'ok' } },
    event('task_complete', { turn_id: 'tm1', status: 'completed' }),
  ]);
  pA.reconcileRollout(rolloutMerge, 'vm1');
  const mergedSteps = pA.snapshot(entriesA, 1).rounds[0].steps;
  assert.equal(mergedSteps.find(s => s.id === 'c-rollout-long').outputTruncated, true, '采用 rollout 裁剪输出时必须带上 outputTruncated=true');
  assert.equal(mergedSteps.find(s => s.id === 'c-live-long').output, 'ok');
  assert.equal(mergedSteps.find(s => s.id === 'c-live-long').outputTruncated, undefined, '采用 rollout 短输出 ok 时必须清除旧 outputTruncated');

  // 5. P3: settledTurnIds 计入 CodexRolloutParseCache 预算；modelCatalog 速度档位文案变化触发投影刷新
  let parseLoads = 0;
  const manyIds = new Set(Array.from({ length: 1000 }, (_, i) => `turn-${i}`));
  const smallBudgetCache = new CodexRolloutParseCache(() => {
    parseLoads++;
    return { rounds: [], settledTurnIds: manyIds };
  }, 4, 1024);
  smallBudgetCache.get('many', 'v1');
  smallBudgetCache.get('many', 'v1');
  assert.equal(parseLoads, 2, '1000 个 settledTurnIds 超出 1024 B 预算时不可缓存');

  const { cleanup } = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 's3-tier-copy-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(workspaceDir);
  let tierDesc = '2x speed';
  const local = new LocalStageExecutor({
    dataDir, worktreeDir: join(root, 'worktrees'),
    env: { HOME: root, CODEX_HOME: join(root, 'codex') },
    modelCatalog: {
      catalogForAgent: () => ({
        options: [{ value: 'model-pro', label: 'Model Pro', source: 'cli', serviceTiers: [{ id: 'fast', name: 'Fast', description: tierDesc }] }],
        source: 'cli',
      }),
    },
  });
  cleanup.push(() => local.dispose());
  const st = makeStage({ id: 'stage-tier' });
  const dir = join(dataDir, 'control', `${st.id}-a1`);
  const inbox = new AttemptInbox(dir);
  mkdirSync(join(dataDir, 'logs', st.id), { recursive: true });
  writeJson(join(dir, 'local.json'), { engine: 'codex', controlDir: dir, sessionId: threadId, worktree: workspaceDir, isGitRepo: false, startedAt: at, requestedModel: 'model-pro' });
  writeJson(join(dir, 'codex.json'), { threadId, settledStartSeq: 0 });
  const seq = inbox.send(id => promptLine(id, '查'), { kind: 'prompt', method: 'turn/start', text: '查' });
  writeJson(join(dir, 'receipts', 'ack.json'), { seq });
  writeFileSync(stageLogPath(dataDir, st.id, 1), jsonl([...startTurn('t1', seq), message('ok', 't1'), completeTurn('t1')]));
  assert.equal(local.session(st, 'auto', 'model-pro', 'default').serviceTier.supported[0].description, '2x speed');
  tierDesc = '3x speed, increased usage';
  assert.equal(local.session(st, 'auto', 'model-pro', 'default').serviceTier.supported[0].description, '3x speed, increased usage');
});
