#!/usr/bin/env node
/**
 * 驾驶舱会话附件隔离探针（离线、零外部网络 / 零真实模型计费）：
 * 用独立临时目录 + 本地 loopback 假模型 HTTP + macOS sandbox 验证本机三个真实 CLI：
 * 1) Claude Code：`stream-json` base64 `image` 块进入 `/v1/messages`，`--add-dir` 放行工作区外附件读取且不触发 `can_use_tool`
 * 2) Codex (`app-server`)：`turn/start` `localImage` 路径转换为 `/responses` 图片输入项
 * 3) agy (`acp`)：`initialize` 的 `promptCapabilities.image` 及 `session/prompt` `image` 块进入 `streamGenerateContent`
 *
 * 用法：node scripts/probes/cockpit/attachments.mjs [--output /tmp/cockpit-attachments-probe.json]
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const DOC_MARKER = 'ATTACH_PROBE_DOC_MARKER_42';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-attachments-probe-')));
const children = new Set();
const loggedRequests = [];
let claudeReadTarget = '';
let claudeToolTurn = false;

function parseOutputFlag() {
  const index = process.argv.indexOf('--output');
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function binaryAvailable(cmd) {
  return spawnSync('/usr/bin/which', [cmd], { encoding: 'utf8' }).status === 0;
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
      loggedRequests.push({ id, method: req.method, path, body });
      if (path.endsWith('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"input_tokens":1}');
        return;
      }
      if (path.includes('/v1/messages')) {
        const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const hasToolResult = JSON.stringify(body.messages ?? []).includes(DOC_MARKER);
        sse('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
        if (claudeToolTurn && !hasToolResult && claudeReadTarget && Array.isArray(body.tools) && body.tools.length > 0) {
          claudeToolTurn = false;
          sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: 'Read', input: {} } });
          sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: claudeReadTarget }) } });
          sse('content_block_stop', { index: 0 });
          sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } });
        } else {
          sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
          sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `OK-${id}\n状态：完成` } });
          sse('content_block_stop', { index: 0 });
          sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
        }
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
  const attachDir = join(root, 'claude-attachments');
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(attachDir, { recursive: true });
  claudeReadTarget = join(attachDir, 'note.txt');
  writeFileSync(claudeReadTarget, `${DOC_MARKER}\n`);
  claudeToolTurn = true;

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
    '--session-id', randomUUID(), '--permission-mode', 'auto', '--permission-prompt-tool', 'stdio',
    '--add-dir', attachDir,
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', JSON.stringify({ env: overrides }),
  ], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(cli);

  let buf = '';
  let stderr = '';
  const permissionRequests = [];
  let turnResolve;
  cli.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  cli.stdout.setEncoding('utf8');
  cli.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'control_request' && ev.request?.subtype === 'can_use_tool') {
        permissionRequests.push(ev.request.tool_name);
        cli.stdin.write(`${JSON.stringify({ type: 'control_response', response: { request_id: ev.request_id, subtype: 'success', response: { behavior: 'deny', message: 'unexpected prompt' } } })}\n`);
      } else if (ev.type === 'result' && turnResolve) {
        const r = turnResolve; turnResolve = undefined; r(ev);
      }
    }
  });

  try {
    const startIdx = loggedRequests.length;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Claude attachment probe timeout: ${stderr}`)), 25_000);
      turnResolve = ev => { clearTimeout(timer); resolve(ev); };
      cli.stdin.write(`${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [
          { type: 'text', text: `请读取附件 ${claudeReadTarget} 并看截图` },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } },
        ] },
        parent_tool_use_id: null, session_id: '',
      })}\n`);
    });
    assert.equal(result.is_error, false, `Claude turn failed: ${JSON.stringify(result)}`);
    const calls = loggedRequests.slice(startIdx).filter(r => r.path.includes('/v1/messages'));
    const serialized = JSON.stringify(calls);
    const hasImageBlock = calls.some(c => JSON.stringify(c.body.messages ?? []).includes('"type":"image"') && JSON.stringify(c.body.messages ?? []).includes(PNG_BASE64));
    const readDocWithoutPrompt = serialized.includes(DOC_MARKER) && permissionRequests.length === 0;
    assert.ok(hasImageBlock, 'Claude /v1/messages request contains base64 image block');
    assert.ok(readDocWithoutPrompt, `Expected Read via --add-dir without can_use_tool (prompts=${JSON.stringify(permissionRequests)}, msgs=${JSON.stringify(calls.map(c => c.body.messages)).slice(-1500)})`);
    return { ok: true, messageCalls: calls.length, hasImageBlock, readDocWithoutPrompt, permissionRequests };
  } finally {
    await stopChild(cli);
  }
}

async function probeCodex(port) {
  const work = join(root, 'codex-work');
  const home = join(root, 'codex-home');
  const codexHome = join(home, '.codex');
  const attachDir = join(root, 'codex-attachments');
  mkdirSync(work, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(attachDir, { recursive: true });
  const imgPath = join(attachDir, 'shot.png');
  writeFileSync(imgPath, PNG_BYTES);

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

  let buf = ''; let seq = 1; let stderr = '';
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

  try {
    await rpc('initialize', { clientInfo: { name: 'cockpit-attach-probe', version: '1.0' } });
    send({ method: 'initialized', params: {} });
    const started = await rpc('thread/start', { cwd: work, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    const idx = loggedRequests.length;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Codex turn timeout: ${stderr}`)), 20_000);
      turnDone = p => { clearTimeout(timer); resolve(p); };
    });
    await rpc('turn/start', {
      threadId: started.thread.id,
      input: [{ type: 'text', text: 'probe codex localImage' }, { type: 'localImage', path: imgPath }],
      cwd: work, approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' },
    });
    const completed = await done;
    assert.equal(completed.turn?.status, 'completed');
    const calls = loggedRequests.slice(idx).filter(r => r.path.includes('/responses'));
    const serialized = JSON.stringify(calls);
    const hasInputImage = serialized.includes('input_image') && serialized.includes(PNG_BASE64);
    assert.ok(hasInputImage, 'Codex /responses request contains input_image with base64 PNG');
    return { ok: true, responseCalls: calls.length, hasInputImage };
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

  let buf = ''; let seq = 1; let stderr = '';
  const pending = new Map();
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
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
    const promptCapabilities = init?.agentCapabilities?.promptCapabilities ?? init?.promptCapabilities ?? {};
    const promptImageCapable = Boolean(promptCapabilities?.image);
    await rpc('authenticate', { methodId: 'gemini-api-key' });
    const created = await rpc('session/new', { cwd: work, mcpServers: [] });
    const idx = loggedRequests.length;
    const res = await rpc('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'probe agy image' }, { type: 'image', mimeType: 'image/png', data: PNG_BASE64 }],
    });
    const calls = loggedRequests.slice(idx).filter(r => r.path.includes('GenerateContent'));
    const hasInlineImage = calls.some(c => JSON.stringify(c.body).includes(PNG_BASE64));
    assert.ok(promptImageCapable, `Expected promptCapabilities.image = true, got init=${JSON.stringify(init)}`);
    assert.ok(hasInlineImage, `agy GenerateContent request contains inline base64 PNG (calls=${calls.length})`);
    return { ok: true, promptImageCapable, stopReason: res?.stopReason, generateCalls: calls.length, hasInlineImage };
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
  results.claude = binaryAvailable(process.env.CLAUDE_BIN || 'claude') ? await probeClaude(started.port) : { skipped: 'claude binary not found' };
  results.codex = binaryAvailable(process.env.CODEX_BIN || 'codex') ? await probeCodex(started.port) : { skipped: 'codex binary not found' };
  results.agy = binaryAvailable(process.env.AGY_BIN || 'agy') ? await probeAgy(started.port) : { skipped: 'agy binary not found' };

  const summary = { checkedAt: new Date().toISOString(), isolated: true, externalNetwork: false, results };
  if (outPath) writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  for (const child of children) await stopChild(child);
  await new Promise(resolve => server?.close(resolve) ?? resolve());
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
