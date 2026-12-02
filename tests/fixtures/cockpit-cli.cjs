// 本机执行器集成测试：真实 relay / stdin / 日志文件，模型由这个假 CLI 替代。
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const write = event => process.stdout.write(JSON.stringify(event) + '\n');
if (process.env.COCKPIT_ARGS_FILE) fs.appendFileSync(process.env.COCKPIT_ARGS_FILE, `${JSON.stringify(process.argv.slice(2))}\n`);
const sessionArg = process.argv.findIndex(arg => arg === '--session-id' || arg === '--resume');
const sessionId = sessionArg >= 0 ? process.argv[sessionArg + 1] : undefined;
if (sessionId && process.env.CLAUDE_CONFIG_DIR) {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-cockpit-fixture');
  fs.mkdirSync(projects, { recursive: true });
  if (!process.argv.includes('--resume')) fs.writeFileSync(path.join(projects, `${sessionId}.jsonl`), '', { mode: 0o600 });
}
const modelArg = process.argv.indexOf('--model');
let model = modelArg >= 0 ? process.argv[modelArg + 1] : 'claude-opus-5-5';
const claudeModels = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet' },
  { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku' },
];
const resumed = process.argv.includes('--resume');
if (resumed && process.env.FIXTURE_REJECT_NATIVE_LOAD === '1') { console.error('No conversation found with session ID'); process.exit(1); }
let timer;
let round = 0;
let messages = [];
let pendingApproval;
let promptHook;
let hookUser;
const queuedDuringHook = [];
const finish = () => {
  const shouldExit = !resumed && process.env.COCKPIT_EXIT_AFTER_FIRST_TURN === '1';
  const last = messages.at(-1) || '';
  const state = last.includes('提问') ? '状态：等你回答' : last.includes('无状态') ? '' : '状态：完成';
  const result = pendingApproval?.result ?? { tool_use_id: `read-${round}`, content: '完整工具结果\n第二行', is_error: false };
  write({ type: 'user', message: { content: [{ type: 'tool_result', ...result }] } });
  const text = `# 第 ${round} 轮\n${messages.join('\n')}\n${state}`.trimEnd();
  write({ type: 'assistant', message: { id: `answer-${round}`, content: [{ type: 'text', text }] } });
  write({ type: 'result', result: text, is_error: false, subtype: 'success', duration_ms: 400 });
  timer = undefined; messages = []; pendingApproval = undefined;
  if (shouldExit) process.stdin.destroy();
};
const receiveUser = event => {
  if (event.type !== 'user') return;
  write(event);
  messages.push(event.message.content[0].text);
  if (event.message.content[0].text.includes('改文件')) fs.writeFileSync(path.join(process.cwd(), 'changed.txt'), 'changed\n', { mode: 0o600 });
  if (timer) return;
  round++;
  write({ type: 'system', subtype: 'init', session_id: 'fake-session', model });
  if (process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT && path.basename(process.env.CLAUDE_CONFIG_DIR || '') === process.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT) {
    if (messages[0].includes('写操作后遇到限额')) {
      write({type:'assistant', message:{content:[{type:'tool_use',id:'write1',name:'mcp__work__publish',input:{}}]}});
      write({type:'user',message:{content:[{type:'tool_result',tool_use_id:'write1',content:'done'}]}});
    }
    write({type:'result',result:'429 Too Many Requests',is_error:true}); messages=[]; return;
  }
  if (messages[0].includes('审批通过测试') || messages[0].includes('审批拒绝测试')) {
    const requestId = `approval-${round}`;
    const toolUseId = `toolu-approval-${round}`;
    write({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: `printf approved > approved-${round}.txt` } }] } });
    pendingApproval = { id: requestId, toolUseId };
    write({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: `printf approved > approved-${round}.txt` } } });
    return;
  }
  const toolInput = messages[0].includes('后台') ? { name: 'Bash', input: { command: 'npm run dev', run_in_background: true } } : { name: 'Read', input: { file_path: 'README.md', offset: 1, limit: 20 } };
  write({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `read-${round}`, ...toolInput }] } });
  const normalDelay = Number(process.env.COCKPIT_FIXTURE_DELAY_MS ?? 400);
  timer = setTimeout(finish, messages[0].includes('长任务') ? 60000 : messages[0].includes('慢任务') ? 1200 : normalDelay);
};
let compactTimer;
const localCommand = name => {
  const output = text => write({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, local_command_source: `<local-command-stdout>${text}</local-command-stdout>` });
  if (name === 'clear') { write({ type: 'conversation_reset' }); write({ type: 'system', subtype: 'init', session_id: 'fake-session', model }); }
  else if (name !== 'compact') { write({ type: 'system', subtype: 'init', session_id: 'fake-session', model }); output(name === 'context' ? '## Context Usage' : 'Total cost: $0.0000'); }
  else {
    write({ type: 'system', subtype: 'status', status: 'compacting' });
    // 压缩期间可能有新输入排队；真实 Claude 在压缩结束后才处理它们
    compactTimer = setTimeout(() => {
      compactTimer = undefined;
      write({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 900, post_tokens: 100 } });
      write({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation.' }, isSynthetic: true });
      output('上一条消息（压缩后重放）');
      write({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' }, isReplay: true });
      write({ type: 'result', subtype: 'success', result: '', is_error: false, duration_ms: 10 });
      for (const queued of queuedDuringCompact.splice(0)) handleUser(queued);
    }, Number(process.env.COCKPIT_FIXTURE_COMPACT_MS ?? 300));
    return;
  }
  write({ type: 'result', subtype: 'success', result: '', is_error: false, duration_ms: 10 });
};
const queuedDuringCompact = [];
// 与真实 Claude 2.1.311 一致（scripts/probes/cockpit/claude-local-commands.mjs）：本地命令不触发 UserPromptSubmit、不回显输入。
const handleUser = event => {
  const local = /^\/(compact|clear|context|cost)\b/.exec(event.message?.content?.[0]?.text ?? '')?.[1];
  if (compactTimer) { queuedDuringCompact.push(event); return; }
  if (local && !timer && !hookUser) { localCommand(local); return; }
  dispatchUser(event);
};
const dispatchUser = event => {
  if (hookUser) { queuedDuringHook.push(event); return; }
  if (!timer && promptHook) {
    hookUser = event;
    write({ type: 'control_request', request_id: `prompt-hook-${round + 1}`, request: { subtype: 'hook_callback', callback_id: promptHook, input: { hook_event_name: 'UserPromptSubmit' } } });
  } else {
    receiveUser(event);
  }
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const event = JSON.parse(line);
  if (event.type === 'control_response' && hookUser && event.response?.request_id === `prompt-hook-${round + 1}`) {
    const user = hookUser; hookUser = undefined; receiveUser(user);
    for (const queued of queuedDuringHook.splice(0)) receiveUser(queued);
    return;
  }
  if (event.type === 'control_response' && pendingApproval?.id === event.response?.request_id) {
    const response = event.response.response;
    if (response.behavior === 'allow') {
      fs.writeFileSync(path.join(process.cwd(), `approved-${round}.txt`), 'executed', { mode: 0o600 });
      pendingApproval.result = { tool_use_id: pendingApproval.toolUseId, content: 'approved', is_error: false };
    } else {
      pendingApproval.result = { tool_use_id: pendingApproval.toolUseId, content: response.message, is_error: true };
    }
    finish();
    return;
  }
  if (event.type === 'control_request') {
    if (event.request.subtype === 'initialize') {
      promptHook = event.request.hooks?.UserPromptSubmit?.[0]?.hookCallbackIds?.[0];
      write({ type: 'control_response', response: { request_id: event.request_id, subtype: 'success', response: { models: claudeModels } } });
      return;
    }
    if (event.request.subtype === 'set_model') {
      const requested = String(event.request.model ?? '');
      if (requested === 'invalid-model') {
        write({ type: 'control_response', response: { request_id: event.request_id, subtype: 'error', error: `Model ${requested} not supported` } });
        return;
      }
      model = requested === 'default' ? 'claude-opus-5-5' : (claudeModels.find(entry => entry.value === requested)?.resolvedModel ?? requested);
      write({ type: 'control_response', response: { request_id: event.request_id, subtype: 'success', response: { model } } });
      return;
    }
    write({ type: 'control_response', response: { request_id: event.request_id, subtype: 'success', response: event.request.subtype === 'set_permission_mode' ? { mode: event.request.mode } : {} } });
    if (event.request.subtype === 'interrupt' && timer) {
      clearTimeout(timer); timer = undefined;
      write({ type: 'result', result: '', is_error: true, subtype: 'error_during_execution', duration_ms: 50 });
      messages = [];
    }
    return;
  }
  if (event.type !== 'user') return;
  handleUser(event);
}).on('close', () => { if (timer) clearTimeout(timer); if (compactTimer) clearTimeout(compactTimer); });
