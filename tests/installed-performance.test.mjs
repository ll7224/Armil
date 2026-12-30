import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { generateOpenApi, readOpenApiAsset } from '../src/task-center/openapi-asset.ts';
import { buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { agyPromptLine, agyTranscriptPath, createAgyReplayParser, parseAgySessionRounds, preloadAcpBytes, replayAcpBytes } from '../src/task-center/agy-live.ts';
import { AcpPreloads, replayInputs } from '../src/task-center/acp-preload.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { ReplaySegments, packSegment } from '../src/task-center/session-segments.ts';
import { InteractiveIndex } from '../src/task-center/interactive-index.ts';

const prompt = (seq, logOffset) => ({
  seq, at: '2026-12-30T00:00:00Z', text: 'prompt ' + seq, method: 'session/prompt',
  line: agyPromptLine(seq, 'test', 'prompt ' + seq), logOffset,
});
const update = text => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const result = id => JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });

test('OpenAPI build artifact preserves the public contract and rejects stale or corrupt files', t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-doc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asset = pathToFileURL(join(root, 'doc.gz'));
  const expected = generateOpenApi();
  writeFileSync(asset, expected.compressed);
  assert.deepEqual(readOpenApiAsset(asset), expected);
  assert.equal(expected.json.toString('utf8'), JSON.stringify(buildOpenApiDocument('1.0.0')));
  const other = JSON.parse(expected.json);
  other.info.version = '0.1';
  writeFileSync(asset, gzipSync(JSON.stringify(other)));
  assert.throws(() => readOpenApiAsset(asset), /version mismatch/);
  writeFileSync(asset, 'bad');
  assert.throws(() => readOpenApiAsset(asset));
});

test('ACP: a pre-inbox update is outside the next prompt, even before the relay writes its offset', () => {
  const intro = update('旧内容');
  const lines = [intro, update('原回答\n状态：完成'), result(1)];
  const log = lines.join('\n') + '\n';
  const first = prompt(1, Buffer.byteLength(intro + '\n'));
  const queued = { ...prompt(2), delivered: false };
  const parser = createAgyReplayParser();
  parser.feedLines(lines, [first], 1);
  assert.equal(parser.needsFullReparse([first]), false);
  assert.equal(parser.clone().needsFullReparse([first, queued]), false);
  const cold = parseAgySessionRounds(log, [first, queued], 1);
  assert.deepEqual(cold.rounds.map(r => r.inputs[0].seq), [1]);
  assert.equal(cold.pendingInputs[0].seq, 2);
  assert.doesNotMatch(JSON.stringify(cold.rounds), /旧内容/);
  const delivered = prompt(2, Buffer.byteLength(log));
  assert.equal(parser.needsFullReparse([first, delivered]), false);
  parser.applyEntries([first, delivered], 2);
  assert.deepEqual([...parser.stableRounds, ...parser.tailRounds([first, delivered], 2)], parseAgySessionRounds(log, [first, delivered], 2).rounds);
});

test('ACP: missing input, corrected offsets and late response IDs still require re-attribution', () => {
  const parser = createAgyReplayParser();
  const lines = [update('一'), update('二')];
  parser.feedLines(lines, [], 0);
  const second = Buffer.byteLength(lines[0] + '\n');
  assert.equal(parser.needsFullReparse([prompt(1, second)]), true);
  assert.equal(parser.clone().needsFullReparse([prompt(1, 0)]), true);
  assert.equal(parser.needsFullReparse([prompt(1)]), true);
  assert.equal(parser.needsFullReparse([prompt(1, second + 1)]), false);
  parser.feedLines([result(2)], [], 0);
  assert.equal(parser.needsFullReparse([prompt(2, 10000)]), true);
  assert.equal(parser.needsFullReparse([prompt(3, 10000)]), false);
  const legacy = parseAgySessionRounds(lines.join('\n'), [prompt(1)], 1);
  assert.equal(legacy.rounds[0].steps[0].text, '一二');
});

test('ACP byte replay: UTF-8 offsets, CRLF, late ack, unterminated live bytes and sealed final lines', () => {
  const prefix = update('旧片段📖') + '\r\n';
  const a = prefix + update('中文／📖'.repeat(1000)) + '\r\n' + result(1) + '\n';
  const b = update('后续') + '\n' + result(2);
  const log = a + b;
  const entries = [prompt(1, Buffer.byteLength(prefix)), prompt(2, Buffer.byteLength(a))];
  const input = Buffer.from(log);
  for (const sealed of [false, true]) {
    const { parser, parsedOffset, trailing } = replayAcpBytes('agy', input, sealed, entries, 2);
    assert.equal(trailing, sealed ? '' : result(2));
    assert.equal(parsedOffset, sealed ? 0 : input.lastIndexOf(10) + 1);
    if (trailing) parser.feedLines([trailing], entries, 2);
    assert.deepEqual([...parser.stableRounds, ...parser.tailRounds(entries, 2)], parseAgySessionRounds(log, entries, 2).rounds);
  }
});

test('分片 ACP 首读不提前结束，保留未完成尾行、UTF-8 偏移、截断输出尾部和后续增量', async () => {
  const tool = (type, status, rawOutput) => JSON.stringify({ method: 'session/update', params: { update: {
    sessionUpdate: type, toolCallId: 't', title: '工具', kind: 'execute', status, rawOutput,
  } } });
  const metadata = JSON.stringify({ method: 'session/update', params: { update: {
    sessionUpdate: 'session_info_update', title: '查看'.repeat(4000),
  } } }) + '\n';
  const prefix = update('未投递📚') + '\r\n' + metadata.repeat(100);
  const entries = [prompt(1, Buffer.byteLength(prefix))];
  const bytes = Buffer.from(prefix + tool('tool_call', 'in_progress', '输出'.repeat(50000) + '保留尾部') + '\n'
    + metadata.repeat(100) + update('输出中') + '\n{');
  async function* slices() {
    const buffer = Buffer.allocUnsafe(32767);
    for (let i = 0; i < bytes.length; i += buffer.length) {
      const n = bytes.copy(buffer, 0, i, i + buffer.length);
      yield buffer.subarray(0, n);
    }
  }
  const cooperative = await preloadAcpBytes('agy', slices(), entries, 1);
  const sync = replayAcpBytes('agy', bytes, false, entries, 1);
  assert.equal(cooperative.parsedOffset, bytes.length - 1);
  assert.equal(cooperative.trailing, '{');
  for (const { parser } of [cooperative, sync]) {
    parser.applyEntries(entries, 1);
    parser.feedLines([tool('tool_call_update', 'completed'), update('完成\n状态：完成'), result(1)], entries, 1);
  }
  assert.deepEqual(cooperative.parser.stableRounds, sync.parser.stableRounds);
  assert.match(cooperative.parser.stableRounds[0].steps[0].output, /保留尾部$/);
});

test('短行密集的单块 ACP 在块内让出事件循环，跨界投递偏移和尾行仍正确', async () => {
  const prefix = '{}\n'.repeat(32768);
  const entries = [prompt(1, Buffer.byteLength(prefix))];
  const bytes = Buffer.from(prefix + update('分片之后') + '\n' + result(1) + '\n未闭合');
  let otherRequest = false;
  async function* slices() {
    setImmediate(() => { otherRequest = true; });
    yield bytes;
    assert.ok(otherRequest, '读下一块之前也要允许其他请求执行');
  }
  const resultRead = await preloadAcpBytes('agy', slices(), entries, 1);
  assert.equal(resultRead.parser.stableRounds[0].conclusion, '分片之后');
  assert.equal(resultRead.parsedOffset, bytes.lastIndexOf(10) + 1);
  assert.equal(resultRead.trailing, '未闭合');
});

test('封存 ACP 分片：无换行的最后一条也提交，空文件、CRLF 和结尾空行与整读一致', async () => {
  const entries = [prompt(1, 0)];
  for (const suffix of ['', '\r\n', '\n\n', '\r\n{', 'empty']) {
    const bytes = Buffer.from(suffix === 'empty' ? '' : update('完成📚') + '\r\n' + result(1) + suffix);
    async function* slices() {
      for (let i = 0; i < bytes.length; i += 3) yield bytes.subarray(i, i + 3);
    }
    const read = await preloadAcpBytes('agy', slices(), entries, 1, true);
    const expected = replayAcpBytes('agy', bytes, true, entries, 1);
    assert.equal(read.parsedOffset, 0);
    assert.equal(read.trailing, '');
    assert.equal(read.parser.stableOffset, expected.parser.stableOffset);
    assert.deepEqual(read.parser.stableRounds, expected.parser.stableRounds);
    assert.deepEqual(read.parser.tailRounds(entries, 1), expected.parser.tailRounds(entries, 1));
  }
});

test('压缩 ACP 分片：跨成员中文、原子替换、读取中取消与损坏尾部均不发布半份结果', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-zipped-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'attempt-1.log.gz');
  for (const sub of ['inbox', 'receipts']) mkdirSync(join(dir, sub));
  const intro = ('x'.repeat(8191) + '\n').repeat(280);
  const bytes = Buffer.from(intro + update('完成📚') + '\n' + result(1));
  const split = bytes.indexOf('完成') + 1;
  const body = Buffer.concat([gzipSync(bytes.subarray(0, split), { level: 0 }), gzipSync(bytes.subarray(split))]);
  writeFileSync(join(dir, 'inbox', '1.json'), JSON.stringify(prompt(1)));
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1, offsets: { 1: intro.length } }));
  writeFileSync(file, body);
  const { entries, acked } = replayInputs(dir);
  const reads = new AcpPreloads(path => statSync(path, { bigint: true }).ino.toString());
  const prepare = (live = () => true) => reads.prepare(file, 'agy', dir, live);
  const take = () => reads.take(file, 'agy', entries, acked);
  const first = prepare();
  assert.ok(first && first === prepare());
  await first;
  const parsed = take();
  assert.equal(parsed.parser.stableRounds[0].conclusion, '完成📚');
  assert.equal(parsed.trailing, '');
  assert.equal(parsed.parsedOffset, 0);
  await prepare();
  writeFileSync(file + '.new', body);
  renameSync(file + '.new', file);
  assert.equal(take(), undefined);
  let checks = 0;
  await prepare(() => ++checks < 3);
  assert.ok(checks >= 3);
  assert.equal(take(), undefined);
  await new Promise(resolve => setImmediate(resolve));
  writeFileSync(file, body.subarray(0, -2));
  await prepare();
  assert.equal(take(), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.bytes, 0);
});

test('分片首读合并请求，只准消费同一文件版本、引擎与回执，最后一个读者离开则丢弃', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-cooperative-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'attempt-1.log');
  const header = ('x'.repeat(8191) + '\n').repeat(1024);
  for (const sub of ['inbox', 'receipts']) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, 'inbox', '1.json'), JSON.stringify(prompt(1)));
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1, offsets: { 1: header.length } }));
  writeFileSync(log, header + update('回答') + '\n');
  const reads = new AcpPreloads(path => statSync(path, { bigint: true }).ino.toString());
  const { entries, acked } = replayInputs(dir);
  const prepare = () => reads.prepare(log, 'agy', dir, () => true);
  const take = () => reads.take(log, 'agy', entries, acked);
  const a = reads.prepare(log, 'agy', dir, () => false);
  assert.ok(a && a === prepare());
  await a;
  assert.equal(take().parser.tailRounds(entries, acked)[0].steps[0].text, '回答');
  assert.equal(take(), undefined);
  await prepare();
  assert.equal(reads.take(log, 'other', entries, acked), undefined);
  await prepare();
  assert.equal(reads.take(log, 'agy', entries, 0), undefined);
  await prepare();
  assert.equal(reads.take(log, 'agy', [{ ...entries[0], logOffset: 0 }], acked), undefined);
  await prepare();
  writeFileSync(log + '.next', header + update('变化') + '\n');
  renameSync(log + '.next', log);
  assert.equal(take(), undefined);
  await reads.prepare(log, 'agy', dir, () => false);
  assert.equal(take(), undefined);
  const waiting = prepare();
  reads.clear();
  await waiting;
  assert.equal(take(), undefined);
  assert.equal(reads.bytes, 0);
});

test('agy transcript tail reuses only the exact file version, including same-size replacements', t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-tail-'));
  const local = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt'), env: { HOME: root } });
  t.after(() => { local.dispose(); rmSync(root, { recursive: true, force: true }); });
  const file = agyTranscriptPath(root, 'test');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'one');
  const first = local.readAgyTranscriptEntry('test');
  assert.equal(first.text, 'one');
  assert.equal(local.readAgyTranscriptEntry('test'), first);
  writeFileSync(file + '.tmp', 'two');
  renameSync(file + '.tmp', file);
  assert.equal(local.readAgyTranscriptEntry('test').text, 'two');
});

test('回放缓存限额、临时目录隔离、取消在途压缩，禁用加速后仍可清理', async t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = join(root, 'segments');
  const segment = { stableRounds: [], tailRounds: [] };
  const key = n => ({ name: 'one-a' + n + '.replay.gz', version: 'test' });
  const bytes = packSegment(key(1), segment);
  const cache = new ReplaySegments(files, bytes.length * 2);
  cache.install('../one-a1.replay.gz', bytes);
  assert.equal(existsSync(join(root, key(1).name)), false);
  for (const n of [1, 2, 3]) cache.install(key(n).name, bytes);
  assert.equal(cache.read(key(1)), undefined);
  assert.deepEqual(cache.read(key(2)), segment);
  assert.equal(cache.read({ ...key(2), version: 'v2' }), undefined);
  assert.equal(readdirSync(files).length, 2);
  cache.install(key(4).name, Buffer.alloc(bytes.length * 2 + 1));
  assert.equal(cache.missing(key(4).name), true);
  cache.save(key(4), segment);
  const completion = cache.drain();
  cache.remove('one', 4);
  await completion;
  assert.equal(cache.missing(key(4).name), true);
  const link = join(root, 'link');
  symlinkSync(files, link);
  const unsafe = new ReplaySegments(link);
  assert.equal(unsafe.read(key(2)), undefined);
  unsafe.install(key(4).name, bytes);
  unsafe.remove('one');
  assert.deepEqual(readdirSync(files).sort(), [key(2).name, key(3).name]);
  const original = process.env.ARMIL_PERF_DISABLE;
  try {
    process.env.ARMIL_PERF_DISABLE = 'replay';
    const local = new LocalStageExecutor({ dataDir: root, worktreeDir: root, replayCacheDir: files, env: { HOME: root } });
    try {
      assert.equal(local.replaySegments, undefined);
      local.replayRetention.remove('one');
      assert.deepEqual(readdirSync(files), []);
    } finally { local.dispose(); }
  } finally {
    if (original === undefined) delete process.env.ARMIL_PERF_DISABLE;
    else process.env.ARMIL_PERF_DISABLE = original;
  }
});

test('延迟写入封存段：冻结调用时快照，同名删除后排队的新一代不被覆盖', async t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = new ReplaySegments(join(root, 'derived'));
  const key = { name: 'test-a1.replay.gz', version: 'one' };
  const segment = { stableRounds: [{ number: 1, state: 'review', inputs: [],
    steps: [{ id: 'a', kind: 'text', text: '发布时正文' }] }], tailRounds: [] };
  cache.save(key, segment);
  cache.remove('test');
  const next = { ...key, version: 'two' };
  cache.save(next, segment);
  segment.stableRounds[0].steps[0].text = '调用方随后修改';
  await cache.drain();
  assert.equal(cache.read(key), undefined);
  assert.equal(cache.read(next).stableRounds[0].steps[0].text, '发布时正文');
  assert.equal(cache.queuedBytes, 0);
});

test('后台回放发布：不覆盖前台结果，不复活已清理的历史，保留最近 32 段', async t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-prewarm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = { id: 'demo', attempts: 64, status: 'claimed' };
  const cache = new ReplaySegments(join(root, 'cache'));
  const index = new InteractiveIndex(root, cache);
  t.after(() => index.stop());
  const log = join(root, 'logs', stage.id, 'attempt-1.log.gz');
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, gzipSync('sample'));
  const at = statSync(log).mtimeMs;
  const key = { name: 'demo-a1.replay.gz', version: 'new' };
  const segment = { stableRounds: [], tailRounds: [] };
  const done = () => index.complete({ type: 'replay', bytes: packSegment({ ...key, version: 'old' }, segment) });
  index.consider(stage, 1, at);
  index.active = index.history.shift();
  cache.install(key.name, packSegment(key, segment));
  done();
  assert.deepEqual(cache.read(key), segment);
  cache.remove('demo');
  index.consider(stage, 1, at);
  index.active = index.history.shift();
  rmSync(log);
  done();
  assert.equal(cache.missing(key.name), true);
  for (let n = 1; n <= 64; n++) index.consider(stage, n, at + n);
  assert.equal(index.history.length, 32);
  assert.equal(index.history[0].attempt, 63);
  assert.equal(index.history.at(-1).attempt, 32);
  await index.stop();
  assert.equal(index.available, false);
});
