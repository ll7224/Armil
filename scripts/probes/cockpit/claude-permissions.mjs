#!/usr/bin/env node
/**
 * 驾驶舱 P3 / #194：真实 ~/.claude 与 hooks、本地假模型，核实审批往返与运行中模式切换。
 * 不改用户配置；只在临时目录写标记。stdout 只输出核对结果，不输出配置、提示词或凭据。
 * 用法：node scripts/probes/cockpit/claude-permissions.mjs [--output /tmp/p3.json]
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const STATUS_PROMPT = '停下来时最后一行写 `状态：完成` 或 `状态：等你回答`。';
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agent-os-cockpit-p3-')));
const settingsFile = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
const hookSummary = Object.fromEntries(Object.entries(settings.hooks ?? {}).map(([event, entries]) =>
  [event, entries.flatMap(entry => entry.hooks ?? []).map(hook => ({
    type: hook.type,
    source: /pebrel-hook/.test(hook.command ?? '') ? 'Pebrel' : /rtk hook/.test(hook.command ?? '') ? 'RTK'
      : /gstack/.test(hook.command ?? '') ? 'gstack' : 'other',
  }))]));

let current;
let requestCount = 0;
const requests = [];
const controls = new Map();
const observations = [];
let cli;
let exit;
let stderr = '';

function streamMessage(response, body, blocks, reason) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const sse = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  sse('message_start', { message: { id: `msg_p3_${requestCount}`, type: 'message', role: 'assistant',
    model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  blocks.forEach((block, index) => {
    sse('content_block_start', { index, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } });
    sse('content_block_delta', { index, delta: block.type === 'tool_use'
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
    sse('content_block_stop', { index });
  });
  sse('message_delta', { delta: { stop_reason: reason }, usage: { output_tokens: 1 } });
  sse('message_stop', {});
  response.end();
}

const server = http.createServer((request, response) => {
  let raw = '';
  request.on('data', chunk => { raw += chunk; });
  request.on('end', () => {
    try {
      const body = JSON.parse(raw || '{}');
      if (request.url?.includes('/count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"input_tokens":1}');
        return;
      }
      if (!request.url?.startsWith('/v1/messages') || !current) {
        response.writeHead(404); response.end(); return;
      }
      requestCount++;
      const last = body.messages?.at(-1);
      const toolResult = Array.isArray(last?.content) && last.content.find(block => block.type === 'tool_result');
      requests.push({ turn: current.label, statusPromptPresent: JSON.stringify(body.system).includes(STATUS_PROMPT),
        toolResult: toolResult ? { isError: !!toolResult.is_error, denialReachedModel: JSON.stringify(toolResult.content).includes('P3_HOST_DENIED') } : undefined });
      if (toolResult) {
        streamMessage(response, body, [{ type: 'text', text: `Probe ${current.label}.\n状态：完成` }], 'end_turn');
      } else {
        streamMessage(response, body, [{ type: 'tool_use', id: `toolu_p3_${requestCount}`, name: 'Bash',
          input: { command: `printf cockpit-probe > ${current.label}.txt`, description: 'write a disposable P3 marker' } }], 'tool_use');
      }
    } catch (error) {
      response.writeHead(500); response.end();
      current?.reject(error);
    }
  });
});

function send(message) {
  cli.stdin.write(`${JSON.stringify(message)}\n`);
}

function control(request) {
  const request_id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { controls.delete(request_id); reject(new Error(`Control timeout: ${request.subtype}`)); }, 15_000);
    controls.set(request_id, { resolve, reject, timer });
    send({ type: 'control_request', request_id, request });
  });
}

async function mode(value) {
  const response = await control({ subtype: 'set_permission_mode', mode: value });
  assert.equal(response.mode, value);
  console.log(`PASS set_permission_mode → ${value}`);
}

async function turn(label, allow, expectApproval) {
  const marker = join(directory, `${label}.txt`);
  const observation = { label, approvals: 0, markerBeforeHostReply: false };
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Turn timeout: ${label}`)), 30_000);
    current = { label, allow, observation, resolve: event => { clearTimeout(timer); resolve(event); },
      reject: error => { clearTimeout(timer); reject(error); } };
    send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `P3 ${label}: write the disposable marker.` }] },
      parent_tool_use_id: null, session_id: '' });
  });
  assert.equal(result.is_error, false, `${label}: turn failed`);
  assert.equal(observation.approvals, expectApproval ? 1 : 0, `${label}: unexpected approval routing`);
  assert.equal(observation.markerBeforeHostReply, false, `${label}: command ran before host approval`);
  observation.markerExists = existsSync(marker);
  assert.equal(observation.markerExists, allow && expectApproval, `${label}: filesystem disagrees with decision`);
  const sentBack = requests.filter(request => request.turn === label && request.toolResult);
  assert.equal(sentBack.length, 1, `${label}: tool result did not reach fake model exactly once`);
  assert.equal(sentBack[0].toolResult.isError, !observation.markerExists);
  if (expectApproval && !allow) assert.equal(sentBack[0].toolResult.denialReachedModel, true);
  assert.equal(result.result.split('\n').at(-1), '状态：完成');
  assert.ok(requests.filter(request => request.turn === label).every(request => request.statusPromptPresent), 'append-system-prompt missing');
  observations.push(observation);
  current = undefined;
  console.log(`PASS ${label}: host approvals=${observation.approvals}, marker=${observation.markerExists}`);
}

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  // flags settings 的 env 优先于用户 settings.env；显式覆盖代理、鉴权和上游，避免假模型探针碰到真实模型。
  const overrides = { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: 'cockpit-local-probe', ANTHROPIC_AUTH_TOKEN: 'cockpit-local-probe',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  const env = { ...process.env, ...overrides };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  cli = spawn(process.env.CLAUDE_BIN || 'claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', 'claude-sonnet-4-6', '--session-id', randomUUID(), '--permission-mode', 'auto', '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', JSON.stringify({ env: overrides, permissions: { ask: ['Bash'] } }), '--append-system-prompt', STATUS_PROMPT],
  { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] });
  exit = new Promise((resolve, reject) => {
    cli.once('error', reject);
    cli.once('exit', (code, signal) => {
      const error = new Error(`Claude exited: code=${code} signal=${signal}; ${stderr.slice(-1200)}`);
      current?.reject(error);
      for (const pending of controls.values()) { clearTimeout(pending.timer); pending.reject(error); }
      controls.clear();
      resolve({ code, signal });
    });
  });
  cli.stdin.on('error', error => current?.reject(error));
  cli.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  let buffer = '';
  cli.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'control_response') {
        const pending = controls.get(event.response?.request_id);
        if (!pending) continue;
        controls.delete(event.response.request_id); clearTimeout(pending.timer);
        if (event.response.subtype === 'success') pending.resolve(event.response.response);
        else pending.reject(new Error(`Control rejected: ${event.response.error}`));
      } else if (event.type === 'control_request') {
        if (event.request?.subtype !== 'can_use_tool' || !current) {
          current?.reject(new Error(`Unexpected server request: ${event.request?.subtype}`));
          continue;
        }
        current.observation.approvals++;
        current.observation.markerBeforeHostReply ||= existsSync(join(directory, `${current.label}.txt`));
        send({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
          response: current.allow ? { behavior: 'allow', updatedInput: event.request.input }
            : { behavior: 'deny', message: 'P3_HOST_DENIED: this disposable write is denied' } } });
      } else if (event.type === 'result') current?.resolve(event);
    }
  });
  await control({ subtype: 'initialize' });
  await turn('auto-deny', false, true);
  await turn('auto-allow', true, true);
  await mode('default');
  await turn('default-deny', false, true);
  await mode('dontAsk');
  await turn('dontask-deny', false, false);
  await mode('auto');
  await turn('auto-again-allow', true, true);
  cli.stdin.end();
  const closed = await Promise.race([exit, delay(10_000, undefined, { ref: false }).then(() => { throw new Error('Claude did not exit after stdin closed'); })]);
  assert.equal(closed.code, 0);
  const report = { date: new Date().toISOString(), version: execFileSync(process.env.CLAUDE_BIN || 'claude', ['--version'], { encoding: 'utf8' }).trim(),
    directory, settingsFile, hooks: hookSummary, modelRequests: requestCount, statusPromptPresentInEveryRequest: requests.every(request => request.statusPromptPresent),
    observations, limitations: ['审批由临时 ask: [Bash] 规则稳定触发；未覆盖 auto 风险分类器的模型判断。',
      '状态行由假模型输出，只证明注入与协议传输；真实模型遵循度需真实会话验收。'] };
  const outputAt = process.argv.indexOf('--output');
  if (outputAt >= 0) {
    assert.ok(process.argv[outputAt + 1], '--output requires a path');
    writeFileSync(process.argv[outputAt + 1], `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (cli && cli.exitCode === null && cli.signalCode === null) {
    cli.kill('SIGTERM');
    await Promise.race([exit, delay(3000, undefined, { ref: false })]);
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
