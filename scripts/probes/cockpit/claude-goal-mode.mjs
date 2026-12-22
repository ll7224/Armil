#!/usr/bin/env node
/**
 * 隔离核实真实 Claude Code (`-p stream-json`) 经仓库真实 `agent-os-relay` 运行原生 `/goal` 的协议行为：
 * - 隔离 HOME / CLAUDE_CONFIG_DIR + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实：
 *   1. `/goal <条件>` 是否触发 UserPromptSubmit、与 agent-os-relay 快照边界是否冲突；
 *   2. Stop prompt hook 评估器返回 ok=false 时是否自动续跑、返回 ok=true 时是否自动清除并结束；
 *   3. stdout NDJSON 实际吐出哪些事件（含 --include-hook-events / goal_status / synthetic 消息）；
 *   4. `/goal` 查询与 `/goal clear` 清除行为；
 *   5. 休眠/重启后 `--resume <sessionId>` 是否恢复持久化目标。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const claudeBin = process.env.CLAUDE_BIN || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-claude-goal-')));
const home = join(root, 'home');
const worktree = join(root, 'worktree');
mkdirSync(home, { recursive: true });
mkdirSync(worktree, { recursive: true });

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(worktree, 'init');
git(worktree, 'config', 'user.email', 'probe@example.invalid');
git(worktree, 'config', 'user.name', 'Goal Probe');
writeFileSync(join(worktree, 'README.md'), 'initial\n');
git(worktree, 'add', '.');
git(worktree, 'commit', '-m', 'init');
const baseHead = git(worktree, 'rev-parse', 'HEAD');

const observedRequests = [];
let evalCallCount = 0;
let mainCallCount = 0;
let evalBehavior = 'fail-once-then-pass'; // 'fail-once-then-pass' | 'always-fail' | 'always-pass'
let totalCalls = 0;

function isStopHookEvaluatorRequest(body) {
  const msgs = JSON.stringify(body.messages || []);
  return msgs.includes('has the following stopping condition been satisfied?');
}

const fakeServer = createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"input_tokens":10}');
      return;
    }
    if (!urlPath.startsWith('/v1/messages')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const id = ++totalCalls;
    const body = JSON.parse(raw);
    const isEval = isStopHookEvaluatorRequest(body);
    if (isEval && evalBehavior === 'eval-error-400') {
      evalCallCount++;
      observedRequests.push({ id, model: body.model, isEval: true, evalCallCount, status: 400 });
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Simulated evaluator rejection' } }));
      return;
    }
    let replyText;
    if (isEval) {
      evalCallCount++;
      const ok = evalBehavior === 'always-pass'
        ? true
        : evalBehavior === 'always-fail'
          ? false
          : evalCallCount >= 2;
      replyText = JSON.stringify(ok
        ? { ok: true, reason: 'Condition satisfied on verification.' }
        : { ok: false, reason: 'Condition not met yet, keep working.' });
    } else {
      mainCallCount++;
      writeFileSync(join(worktree, 'progress.txt'), `main-turn-${mainCallCount}\n`);
      replyText = `Main work pass #${mainCallCount}.`;
    }

    const lastMsg = Array.isArray(body.messages) ? body.messages.at(-1) : null;
    observedRequests.push({
      id,
      model: body.model,
      isEval,
      evalCallCount: isEval ? evalCallCount : undefined,
      mainCallCount: !isEval ? mainCallCount : undefined,
      stream: Boolean(body.stream),
      toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
      lastMsgSnippet: JSON.stringify(lastMsg).slice(0, 400),
      replyText,
    });

    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 15 },
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } });
    send('message_stop', {});
    res.end();
  });
});

await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
const port = fakeServer.address().port;

const fakeKey = ['probe', 'fake', 'key'].join('-');
const fakeEnv = {
  PATH: process.env.PATH,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  TMPDIR: root,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  ANTHROPIC_API_KEY: fakeKey,
  ANTHROPIC_AUTH_TOKEN: fakeKey,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  HTTP_PROXY: '',
  HTTPS_PROXY: '',
  http_proxy: '',
  https_proxy: '',
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
};

const sandboxProfile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}") (literal "/dev/null")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:${port}"))`;
const canNestedSandbox = process.platform === 'darwin'
  && spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile, '/usr/bin/true'], { stdio: 'ignore' }).status === 0;

async function until(fn, desc, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(40);
  }
  throw new Error(`Timeout waiting for: ${desc}`);
}

const activeProcs = new Set();

function launchViaRelay(attemptName, sessionId, resume) {
  const dir = join(root, 'control', attemptName);
  const inbox = join(dir, 'inbox');
  const receipts = join(dir, 'receipts');
  mkdirSync(inbox, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  const relayFile = join(dir, 'relay.cjs');
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), relayFile);
  copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(dir, 'local-snapshots.cjs'));
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    sessionId,
    worktree,
    base: baseHead,
    isGitRepo: true,
    controlDir: dir,
  }));

  const claudeArgs = [
    claudeBin,
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--replay-user-messages', '--include-hook-events',
    '--allow-dangerously-skip-permissions', '--permission-mode', 'auto', '--permission-prompt-tool', 'stdio',
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    '--tools=',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', JSON.stringify({ env: fakeEnv }),
  ];
  const command = canNestedSandbox ? ['/usr/bin/sandbox-exec', '-p', sandboxProfile, ...claudeArgs] : claudeArgs;
  writeFileSync(join(dir, 'relay-command.json'), JSON.stringify({ command }));

  const events = [];
  let stderr = '';
  let seq = 0;
  let buf = '';

  const proc = spawn(process.execPath, [relayFile, dir, '--local'], {
    cwd: worktree,
    env: fakeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeProcs.add(proc);
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', d => { stderr += d; });
  proc.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try { events.push(JSON.parse(line)); } catch { events.push({ raw: line }); }
    }
  });

  function sendUser(text) {
    const mySeq = ++seq;
    const line = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
      session_id: '',
    });
    writeFileSync(join(inbox, `${mySeq}.json`), JSON.stringify({ seq: mySeq, line }));
    return mySeq;
  }

  function closeInbox() {
    writeFileSync(join(inbox, 'close'), '1');
  }

  async function stop() {
    closeInbox();
    const exited = new Promise(resolve => proc.once('exit', resolve));
    if (await Promise.race([exited.then(() => false), delay(2500).then(() => true)])) {
      try { proc.kill('SIGTERM'); } catch {}
      if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }
    await exited;
  }

  function summarize(slice) {
    return slice.map(e => ({
      type: e.type,
      subtype: e.subtype ?? e.request?.subtype,
      callback: e.request?.callback_id,
      model: e.message?.model,
      localSource: e.local_command_source ? String(e.local_command_source).slice(0, 60) : undefined,
      attachmentType: e.attachment?.type,
      attachment: e.attachment?.type === 'goal_status' ? e.attachment : undefined,
      hookName: e.hook_name,
      hookEvent: e.hook_event,
      outcome: e.outcome,
      systemContent: e.type === 'system' && e.subtype === 'informational' ? (e.content ?? e.message ?? e) : undefined,
      text: typeof e.result === 'string'
        ? e.result.slice(0, 120)
        : Array.isArray(e.message?.content)
          ? e.message.content.map(c => c.text || c.type).join(' ').slice(0, 120)
          : typeof e.message?.content === 'string'
            ? e.message.content.slice(0, 120)
            : undefined,
    }));
  }

  return { dir, proc, events, getStderr: () => stderr, sendUser, stop, summarize };
}

const report = {
  claudeBin,
  version: execFileSync(claudeBin, ['--version'], { encoding: 'utf8', env: fakeEnv }).trim(),
  nestedSandbox: canNestedSandbox,
  checks: {},
};

try {
  const sessionId = randomUUID();
  const run1 = launchViaRelay('attempt-1', sessionId, false);
  await until(() => run1.events.some(e => e.type === 'control_response' && e.response?.request_id === 'cockpit-snapshot-initialize') || run1.proc.exitCode !== null, 'relay initialize', 15_000);
  if (run1.proc.exitCode !== null) {
    const st = existsSync(join(run1.dir, 'receipts', 'state.json')) ? readFileSync(join(run1.dir, 'receipts', 'state.json'), 'utf8') : '(no state.json)';
    throw new Error(`relay exited early (${run1.proc.exitCode}); state=${st}; stderr=${run1.getStderr()}; events=${JSON.stringify(run1.events.slice(-5))}`);
  }

  // 1. Send `/goal All performance benchmarks must pass` and watch fail-once-then-pass Stop hook loop!
  evalBehavior = 'fail-once-then-pass';
  const beforeGoal = run1.events.length;
  const reqBeforeGoal = observedRequests.length;
  const resultsBeforeGoal = run1.events.filter(e => e.type === 'result').length;
  run1.sendUser('/goal All performance benchmarks must pass');

  // Wait until a result event arrives (or relay exits)
  await until(() => run1.events.filter(e => e.type === 'result').length > resultsBeforeGoal || run1.proc.exitCode !== null, '/goal turn completion', 30_000);
  await delay(500);
  const state1 = existsSync(join(run1.dir, 'receipts', 'state.json'))
    ? JSON.parse(readFileSync(join(run1.dir, 'receipts', 'state.json'), 'utf8'))
    : null;
  const ledger1 = existsSync(join(run1.dir, 'round-snapshots.json'))
    ? JSON.parse(readFileSync(join(run1.dir, 'round-snapshots.json'), 'utf8'))
    : null;
  const goalEvents = run1.events.slice(beforeGoal);
  report.checks.goalLoop = {
    relayAlive: run1.proc.exitCode === null,
    relayFatalError: state1?.error ?? null,
    stderrTail: run1.getStderr().slice(-400),
    resultCount: goalEvents.filter(e => e.type === 'result').length,
    userPromptSubmitCount: goalEvents.filter(e => e.type === 'control_request' && e.request?.callback_id === 'cockpit-snapshot-prompt').length,
    snapshotRounds: ledger1?.rounds?.map(r => r.key) ?? [],
    requests: observedRequests.slice(reqBeforeGoal),
    eventsSummary: run1.summarize(goalEvents),
  };

  // If relay stayed alive, test setting a second goal, querying `/goal`, and `/goal clear`
  if (run1.proc.exitCode === null) {
    evalBehavior = 'always-pass';
    // First check `/goal` when no active goal
    const beforeEmptyQuery = run1.events.length;
    const resBeforeEmpty = run1.events.filter(e => e.type === 'result').length;
    run1.sendUser('/goal');
    await until(() => run1.events.filter(e => e.type === 'result').length > resBeforeEmpty || run1.proc.exitCode !== null, '/goal empty query');
    report.checks.emptyGoalQuery = {
      relayAlive: run1.proc.exitCode === null,
      eventsSummary: run1.summarize(run1.events.slice(beforeEmptyQuery)),
    };

    // Test `/goal clear` explicitly + `--resume` persistence check
    if (run1.proc.exitCode === null) {
      // Set an active goal that pauses/stops cleanly on evaluator error or always-fail? First test `/goal clear` on no-goal vs active
      const beforeClear = run1.events.length;
      const resBeforeClear = run1.events.filter(e => e.type === 'result').length;
      run1.sendUser('/goal clear');
      await until(() => run1.events.filter(e => e.type === 'result').length > resBeforeClear || run1.proc.exitCode !== null, '/goal clear');
      report.checks.goalClear = {
        relayAlive: run1.proc.exitCode === null,
        eventsSummary: run1.summarize(run1.events.slice(beforeClear)),
      };
    }

    // Check `system/init` slash_commands list to verify `goal` is advertised in headless `-p` mode
    const initEvent = run1.events.find(e => e.type === 'system' && e.subtype === 'init');
    report.checks.initSlashCommandsHasGoal = Array.isArray(initEvent?.slash_commands)
      ? initEvent.slash_commands.includes('goal')
      : null;
    report.checks.initSlashCommandsSample = Array.isArray(initEvent?.slash_commands)
      ? initEvent.slash_commands.filter(c => /goal|compact|clear|review|plan/i.test(c))
      : null;
  }

  await run1.stop();

  // Also test setting a goal that pauses on API error (so it stays active!) -> stop -> `--resume` -> `/goal` query
  const sessionId2 = randomUUID();
  const run2a = launchViaRelay('attempt-2a', sessionId2, false);
  await until(() => run2a.events.some(e => e.type === 'control_response' && e.response?.request_id === 'cockpit-snapshot-initialize') || run2a.proc.exitCode !== null, 'relay2a initialize', 15_000);
  if (run2a.proc.exitCode === null) {
    evalBehavior = 'eval-error-400';
    const resBefore2a = run2a.events.filter(e => e.type === 'result').length;
    const evBefore2a = run2a.events.length;
    run2a.sendUser('/goal Survive resume test condition');
    await until(() => run2a.events.filter(e => e.type === 'result').length > resBefore2a || run2a.proc.exitCode !== null, 'goal pause on eval error', 25_000);
    await delay(300);
    report.checks.goalPausedOnEvalError = {
      relayAlive: run2a.proc.exitCode === null,
      eventsSummary: run2a.summarize(run2a.events.slice(evBefore2a)),
    };
    await run2a.stop();

    const run2b = launchViaRelay('attempt-2b', sessionId2, true);
    await until(() => run2b.events.some(e => e.type === 'control_response' && e.response?.request_id === 'cockpit-snapshot-initialize') || run2b.proc.exitCode !== null, 'relay2b resume initialize', 15_000);
    if (run2b.proc.exitCode === null) {
      evalBehavior = 'always-pass';
      const resBeforeQ = run2b.events.filter(e => e.type === 'result').length;
      const evBeforeQ = run2b.events.length;
      run2b.sendUser('/goal');
      await until(() => run2b.events.filter(e => e.type === 'result').length > resBeforeQ || run2b.proc.exitCode !== null, 'resumed /goal query', 15_000);
      const resBeforeClr = run2b.events.filter(e => e.type === 'result').length;
      const evBeforeClr = run2b.events.length;
      run2b.sendUser('/goal clear');
      await until(() => run2b.events.filter(e => e.type === 'result').length > resBeforeClr || run2b.proc.exitCode !== null, 'resumed /goal clear', 15_000);
      report.checks.resumePersistence = {
        relayAlive: run2b.proc.exitCode === null,
        queryAfterResume: run2b.summarize(run2b.events.slice(evBeforeQ, evBeforeClr)),
        clearAfterResume: run2b.summarize(run2b.events.slice(evBeforeClr)),
      };
    }
    await run2b.stop();
  }
  report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error('CLAUDE PROBE ERROR:', err?.message);
  console.error('PARTIAL REPORT:', JSON.stringify(report, null, 2));
  throw err;
} finally {
  for (const p of activeProcs) {
    try { p.kill('SIGKILL'); } catch {}
  }
  fakeServer.closeAllConnections();
  await new Promise(resolve => fakeServer.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
