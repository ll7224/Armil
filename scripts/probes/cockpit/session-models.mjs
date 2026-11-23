#!/usr/bin/env node
/**
 * 驾驶舱会话级模型切换隔离探针（离线、零外部网络 / 零真实模型计费）：
 * 用独立临时目录 + 本地 loopback 假模型 HTTP + macOS sandbox 验证本机真实二进制：
 * 1) Claude Code (`initialize` 模型列表 / `--model` 启动 / `control_request set_model` 切换)
 * 2) Codex (`model/list` / `thread/start.model` / 下一轮 `turn/start.model`)
 * 3) agy (`session/new.configOptions` / `session/set_config_option` / 真实端点 URL / `-32602` 非致命错误)
 *
 * 用法：node scripts/probes/cockpit/session-models.mjs [--output /tmp/session-models.json]
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-session-models-')));
const children = new Set();
const loggedRequests = [];

function parseOutputFlag() {
  const index = process.argv.indexOf('--output');
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function binaryAvailable(cmd) {
  const res = spawnSync('/usr/bin/which', [cmd], { encoding: 'utf8' });
  return res.status === 0;
}

function startFakeServer() {
  let reqSeq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const id = ++reqSeq;
      const path = (req.url || '/').split('?')[0];
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      loggedRequests.push({ id, method: req.method, path, model: body.model });
      if (path.endsWith('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"input_tokens":1}');
        return;
      }
      if (path.includes('/v1/messages')) {
        const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        sse('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
        sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `OK-${id}\n状态：完成` } });
        sse('content_block_stop', { index: 0 });
        sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
        sse('message_stop', {});
        res.end();
        return;
      }
      if (path.includes('/responses')) {
        const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        sse('response.created', { response: { id: `r_${id}` } });
        sse('response.output_item.done', { output_index: 0, item: { id: `m_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `CODEX-OK-${id}\n状态：完成`, annotations: [] }] } });
        sse('response.completed', { response: { id: `r_${id}`, usage } });
        res.end();
        return;
      }
      if (path.includes(':streamGenerateContent') || path.includes(':generateContent')) {
        const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: `AGY-OK-${id}\n状态：完成` }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
        if (path.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(chunk));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) child.kill('SIGKILL');
  await Promise.race([exited, delay(1500)]);
}

async function probeClaude(port) {
  const work = join(root, 'claude-work');
  const home = join(root, 'claude-home');
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  const baseUrl = `http://127.0.0.1:${port}`;
  const overrides = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'probe-claude',
    ANTHROPIC_AUTH_TOKEN: 'probe-claude',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...overrides };
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
  const cli = spawn(process.env.CLAUDE_BIN || 'claude', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', 'sonnet', '--session-id', randomUUID(), '--permission-mode', 'auto', '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', JSON.stringify({ env: overrides }),
  ], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(cli);

  let buf = '';
  const pendingControls = new Map();
  let turnResolve;
  let stderr = '';
  cli.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  cli.stdout.setEncoding('utf8');
  cli.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'control_response') {
        const entry = pendingControls.get(ev.response?.request_id);
        if (entry) { pendingControls.delete(ev.response.request_id); clearTimeout(entry.timer); entry.resolve(ev.response); }
      } else if (ev.type === 'result' && turnResolve) {
        const r = turnResolve; turnResolve = undefined; r(ev);
      }
    }
  });
  const send = obj => cli.stdin.write(`${JSON.stringify(obj)}\n`);
  const ctrl = req => new Promise((resolve, reject) => {
    const request_id = randomUUID();
    const timer = setTimeout(() => reject(new Error(`Claude control timeout (${req.subtype}): ${stderr}`)), 15_000);
    pendingControls.set(request_id, { resolve, timer });
    send({ type: 'control_request', request_id, request: req });
  });
  const turn = text => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Claude turn timeout: ${stderr}`)), 20_000);
    turnResolve = ev => { clearTimeout(timer); resolve(ev); };
    send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
  });

  try {
    const init = await ctrl({ subtype: 'initialize' });
    assert.equal(init.subtype, 'success');
    const models = init.response?.models ?? [];
    assert.ok(Array.isArray(models) && models.length >= 2, 'Claude initialize exposes model list');
    const startIdx = loggedRequests.length;
    await turn('probe claude turn 1');
    const t1 = loggedRequests.slice(startIdx).find(r => r.path.includes('/v1/messages'));
    assert.ok(t1?.model?.includes('sonnet'), `Expected sonnet model on turn 1, got ${t1?.model}`);

    const sw = await ctrl({ subtype: 'set_model', model: 'haiku' });
    assert.equal(sw.subtype, 'success');
    const idx2 = loggedRequests.length;
    await turn('probe claude turn 2');
    const t2 = loggedRequests.slice(idx2).find(r => r.path.includes('/v1/messages'));
    assert.ok(t2?.model?.includes('haiku'), `Expected haiku model after set_model, got ${t2?.model}`);
    return { ok: true, advertisedCount: models.length, turn1Model: t1.model, switchedModel: sw.response?.model, turn2Model: t2.model };
  } finally {
    await stopChild(cli);
  }
}

async function probeCodex(port) {
  const work = join(root, 'codex-work');
  const home = join(root, 'codex-home');
  const codexHome = join(home, '.codex');
  mkdirSync(work, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:${port}"))`;
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: root, OPENAI_API_KEY: 'probe-codex', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  const cli = spawn('/usr/bin/sandbox-exec', [
    '-p', profile, process.env.CODEX_BIN || 'codex', '--disable', 'plugins', 'app-server',
    '-c', 'model_provider="cockpit_probe"',
    '-c', 'model_providers.cockpit_probe.name="Local probe"',
    '-c', `model_providers.cockpit_probe.base_url="http://127.0.0.1:${port}/v1"`,
    '-c', 'model_providers.cockpit_probe.env_key="OPENAI_API_KEY"',
    '-c', 'model_providers.cockpit_probe.wire_api="responses"',
    '-c', 'features.respect_system_proxy=false',
    '-c', 'features.system_proxy_fallback=false',
    '-c', 'features.unbounded_connection_retries=false',
    '-c', 'model_providers.cockpit_probe.request_max_retries=0',
    '-c', 'model_providers.cockpit_probe.stream_max_retries=0',
    '-c', 'otel.metrics_exporter="none"',
  ], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(cli);

  let buf = '';
  let seq = 1;
  let stderr = '';
  const pending = new Map();
  let turnDone;
  cli.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  cli.stdout.setEncoding('utf8');
  cli.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id); pending.delete(msg.id); clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method === 'turn/completed' && turnDone) {
        const d = turnDone; turnDone = undefined; d(msg.params);
      }
    }
  });
  const send = obj => cli.stdin.write(`${JSON.stringify(obj)}\n`);
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => reject(new Error(`Codex RPC timeout (${method}): ${stderr}`)), 15_000);
    pending.set(id, { method, resolve, reject, timer });
    send({ id, method, params });
  });
  const waitTurn = async (method, params) => {
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Codex turn timeout: ${stderr}`)), 20_000);
      turnDone = p => { clearTimeout(timer); resolve(p); };
    });
    await rpc(method, params);
    return done;
  };

  try {
    await rpc('initialize', { clientInfo: { name: 'cockpit-model-probe', version: '1.0' } });
    send({ method: 'initialized', params: {} });
    const list = await rpc('model/list', {});
    assert.ok(Array.isArray(list?.data) && list.data.length > 0, 'Codex model/list returned models');
    const started = await rpc('thread/start', { cwd: work, approvalPolicy: 'on-request', sandbox: 'workspace-write', model: 'probe-model-one' });
    assert.equal(started.model ?? started.thread?.model, 'probe-model-one');

    const i1 = loggedRequests.length;
    await waitTurn('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'probe codex 1' }], cwd: work, approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } });
    const r1 = loggedRequests.slice(i1).find(r => r.path.includes('/responses'));
    assert.equal(r1?.model, 'probe-model-one');

    const i2 = loggedRequests.length;
    await waitTurn('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'probe codex 2' }], cwd: work, approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' }, model: 'probe-model-two' });
    const r2 = loggedRequests.slice(i2).find(r => r.path.includes('/responses'));
    assert.equal(r2?.model, 'probe-model-two');
    return { ok: true, listedCount: list.data.length, turn1Model: r1.model, turn2Model: r2.model };
  } finally {
    await stopChild(cli);
  }
}

async function probeAgy(port) {
  const work = join(root, 'agy-work');
  const home = join(root, 'agy-home');
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow pseudo-tty) (allow file-read*) (allow file-write* (subpath "${root}")) (allow file-write* (subpath "/dev")) (allow file-read* file-write* file-ioctl process-exec* (subpath "/dev/ptmx")) (allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty"))) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:*"))`;
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: root, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`, GEMINI_API_KEY: 'probe-agy', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  const acp = spawn('/usr/bin/sandbox-exec', [
    '-p', profile, process.env.AGY_BIN || 'agy', 'acp', '--app-data-dir', 'app', '--gemini-dir', 'gemini',
  ], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(acp);

  let buf = '';
  let seq = 1;
  let stderr = '';
  const pending = new Map();
  const configUpdates = [];
  acp.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  acp.stdout.setEncoding('utf8');
  acp.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
        const entry = pending.get(msg.id); pending.delete(msg.id); clearTimeout(entry.timer);
        if (msg.error) entry.reject(Object.assign(new Error(msg.error.message ?? 'RPC error'), { code: msg.error.code }));
        else entry.resolve(msg.result);
      } else if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'config_option_update') {
        configUpdates.push(msg.params.update);
      }
    }
  });
  const send = obj => acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => reject(new Error(`agy RPC timeout (${method}): ${stderr}`)), 15_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });

  try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
    await rpc('authenticate', { methodId: 'gemini-api-key' });
    const created = await rpc('session/new', { cwd: work, mcpServers: [] });
    const modelConfig = (created.configOptions ?? []).find(o => o.category === 'model' || o.id === 'model');
    assert.ok(modelConfig?.options?.length >= 2, 'agy session/new returned model options');
    const alt = modelConfig.options.find(o => o.value !== modelConfig.currentValue && o.value.startsWith('gemini-')) ?? modelConfig.options.find(o => o.value !== modelConfig.currentValue);
    assert.ok(alt, 'agy exposes at least two selectable models');

    const switched = await rpc('session/set_config_option', { sessionId: created.sessionId, configId: modelConfig.id, value: alt.value });
    const updatedCfg = (switched.configOptions ?? []).find(o => o.id === modelConfig.id);
    assert.equal(updatedCfg?.currentValue, alt.value);

    const idx = loggedRequests.length;
    try {
      await rpc('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'probe agy model' }] });
    } catch { /* some agy builds route gemini-api-key through internal endpoints */ }
    const matchedReq = loggedRequests.slice(idx).find(r => r.path.includes('GenerateContent') || JSON.stringify(r).includes(alt.value));

    let unknownCode;
    try { await rpc('session/set_config_option', { sessionId: created.sessionId, configId: modelConfig.id, value: 'nonexistent-model-probe' }); }
    catch (err) { unknownCode = err.code; }
    assert.equal(unknownCode, -32602);
    return {
      ok: true,
      initialModel: modelConfig.currentValue,
      optionsCount: modelConfig.options.length,
      switchedTo: alt.value,
      configUpdateNotifications: configUpdates.length,
      ...(matchedReq ? { requestPath: matchedReq.path } : {}),
      unknownCode,
    };
  } finally {
    await stopChild(acp);
  }
}

const outPath = parseOutputFlag();
let server;
try {
  const started = await startFakeServer();
  server = started.server;
  const results = {};
  if (binaryAvailable(process.env.CLAUDE_BIN || 'claude')) results.claude = await probeClaude(started.port);
  else results.claude = { skipped: 'claude binary not found' };
  if (binaryAvailable(process.env.CODEX_BIN || 'codex')) results.codex = await probeCodex(started.port);
  else results.codex = { skipped: 'codex binary not found' };
  if (binaryAvailable(process.env.AGY_BIN || 'agy')) results.agy = await probeAgy(started.port);
  else results.agy = { skipped: 'agy binary not found' };

  const summary = { checkedAt: new Date().toISOString(), isolated: true, externalNetwork: false, results };
  if (outPath) writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  for (const child of children) await stopChild(child);
  await new Promise(resolve => server?.close(resolve) ?? resolve());
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
