// 本机驾驶舱的假 ACP 服务：只使用 stdio JSON-RPC，不访问网络或真实模型。
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');

let sessionId = 'agy-fixture-session';
let mode = 'default';
let model = 'gemini-acp-fixture';
const modelOptions = [
  { value: 'gemini-acp-fixture', name: 'Gemini ACP Fixture' },
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { value: 'broken-acp-model', name: 'Broken ACP Model' },
];
const modelConfigOptions = () => [{ id: 'model', category: 'model', currentValue: model, options: modelOptions }];
let round = 0;
let active;
let permission;
const wakeupTimers = [];
const queuedPrompts = [];

function write(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
function update(sessionUpdate, extra = {}) { write({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...extra } } }); }
function finish(requestId, text, stopReason = 'end_turn') {
  update('agent_message_chunk', { content: { type: 'text', text } });
  write({ id: requestId, result: { stopReason } });
  active = undefined;
  const queued = queuedPrompts.shift();
  if (queued) runPrompt(queued.id, queued.text);
}
function runPrompt(id, text) {
  round += 1;
  const current = { id, text, round, timer: undefined };
  active = current;
  update('user_message_chunk', { content: { type: 'text', text } });
  if (process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT && path.basename(process.env.HOME) === process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT) {
    write({id,error:{code:-32000,message:'Individual quota reached'}}); active=undefined;return;
  }
  if (text.includes('长任务')) {
    current.timer = setTimeout(() => finish(id, `agy 第 ${round} 轮完成\n状态：完成`), 5000);
    return;
  }
  if (text.includes('普通追加')) {
    model = 'gemini-acp-updated-fixture';
    update('config_option_update', { configId: 'model', value: model });
  }
  if (text.includes('审批')) {
    const file = path.join(process.cwd(), `approved-${round}.txt`);
    const toolCallId = `agy-tool-${round}`;
    permission = { id: `agy-permission-${round}`, requestId: id, file, toolCallId };
    update('tool_call', { toolCallId, title: '写入文件', kind: 'write_file', rawInput: { Path: file, Content: 'executed' }, status: 'in_progress' });
    write({ id: permission.id, method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId, title: '写入文件', kind: 'write_file', rawInput: { Path: file, Content: 'executed' } },
      options: [{ optionId: 'allow', kind: 'allow_once', name: '允许这一次' }, { optionId: 'reject', kind: 'reject_once', name: '拒绝这一次' }],
    } });
    return;
  }
  if (text.includes('后台唤醒')) {
    const toolCallId = `agy-bg-${round}`;
    update('tool_call', { toolCallId, title: 'pnpm test', kind: 'execute', rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 500 }, status: 'in_progress' });
    current.timer = setTimeout(() => {
      finish(id, '正在等待后台测试完成。\n状态：完成');
      wakeupTimers.push(setTimeout(() => {
        update('agent_message_chunk', { content: { type: 'text', text: '\n⚠ API error (attempt 1): Error 503, Message: No capacity available, Status: UNAVAILABLE\n' } });
        update('tool_call_update', { toolCallId, status: 'completed', rawOutput: { output: 'tests 914 pass 913', exit_code: 0 } });
        update('agent_message_chunk', { content: { type: 'text', text: '\n\n后台测试已完成，全部通过。\n状态：完成' } });
      }, 60));
    }, 30);
    return;
  }
  setTimeout(() => finish(id, `agy 第 ${round} 轮完成\n状态：完成`), 30);
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const method = message.method;
  if (permission && message.id === permission.id && !method) {
    const selected = message.result?.outcome?.optionId;
    if (selected === 'allow') {
      fs.writeFileSync(permission.file, 'executed', { mode: 0o600 });
      update('tool_call_update', { toolCallId: permission.toolCallId, status: 'completed', rawOutput: { output: 'executed' } });
      const requestId = permission.requestId;
      permission = undefined;
      finish(requestId, `agy 第 ${round} 轮完成\n状态：完成`);
    } else {
      update('tool_call_update', { toolCallId: permission.toolCallId, status: 'failed', rawOutput: { output: 'denied' } });
      const requestId = permission.requestId;
      permission = undefined;
      finish(requestId, `agy 第 ${round} 轮拒绝了工具\n状态：完成`);
    }
  } else if (method === 'initialize') {
    write({ id: message.id, result: { protocolVersion: 1, authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }] } });
  } else if (method === 'authenticate') {
    write({ id: message.id, result: {} });
  } else if (method === 'session/new') {
    write({ id: message.id, result: { sessionId, configOptions: modelConfigOptions() } });
  } else if (method === 'session/load') {
    if (process.env.FIXTURE_REJECT_NATIVE_LOAD === '1') return write({id: message.id, error:{ code:-32600,message:'trajectory not found' }});
    sessionId = String(message.params?.sessionId ?? sessionId);
    write({ id: message.id, result: { sessionId, configOptions: modelConfigOptions() } });
  } else if (method === 'session/set_mode') {
    mode = String(message.params?.modeId ?? mode);
    update('current_mode_update', { currentModeId: mode });
    write({ id: message.id, result: { modeId: mode } });
  } else if (method === 'session/set_config_option') {
    if (message.params?.configId !== 'model') {
      write({ id: message.id, error: { code: -32602, message: `Unknown config option: ${message.params?.configId}` } });
      return;
    }
    const next = String(message.params?.value ?? '');
    if (next === 'invalid-model' || next === 'broken-acp-model') {
      write({ id: message.id, error: { code: -32602, message: `Unknown model ID: ${next}` } });
      return;
    }
    model = next;
    update('config_option_update', { configOptions: modelConfigOptions() });
    write({ id: message.id, result: { configOptions: modelConfigOptions() } });
  } else if (method === 'session/cancel') {
    if (active) {
      clearTimeout(active.timer);
      const id = active.id;
      active = undefined;
      finish(id, '这一轮被打断', 'cancelled');
    }
  } else if (method === 'session/prompt') {
    const text = String(message.params?.prompt?.[0]?.text ?? '');
    if (active) queuedPrompts.push({ id: message.id, text });
    else runPrompt(message.id, text);
  } else if (message.id !== undefined) {
    write({ id: message.id, error: { code: -32601, message: `unsupported ${method}` } });
  }
}).on('close', () => { if (active?.timer) clearTimeout(active.timer); for (const t of wakeupTimers) clearTimeout(t); });
