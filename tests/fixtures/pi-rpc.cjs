#!/usr/bin/env node
/**
 * 隔离测试夹具：模拟真实 Pi / OMP `--mode rpc` JSONL Agent。
 * 支持 get_state / get_available_models / set_model / set_thinking_level / switch_session /
 * prompt / abort / extension_ui_request & extension_ui_response 与真实 Worktree 文件编辑。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const cwd = process.cwd();
const sessionBase = process.env.PI_MOCK_SESSION_DIR || (process.env.HOME && process.env.HOME.includes(os.tmpdir()) ? process.env.HOME : os.tmpdir());
const sessionDir = path.join(sessionBase, '.pi-mock-sessions');
fs.mkdirSync(sessionDir, { recursive: true });

let sessionId = `pi-sess-${process.pid}`;
let sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
fs.writeFileSync(sessionFile, JSON.stringify({ type: 'session_init', sessionId }) + '\n', 'utf8');

const AVAILABLE_MODELS = [
  { id: 'claude-sonnet-4-5', provider: 'anthropic', name: 'Claude Sonnet 4.5', reasoning: true, contextWindow: 200000 },
  { id: 'deepseek-reasoner', provider: 'deepseek', name: 'DeepSeek Reasoner', reasoning: true, contextWindow: 128000 },
  { id: 'gpt-4o-mini', provider: 'openai', name: 'GPT-4o Mini', reasoning: false, contextWindow: 128000 },
];

let currentModel = AVAILABLE_MODELS[0];
let thinkingLevel = 'medium';
let activeTurn = null;
let pendingUi = null;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function finishTurn(text, stopReason = 'stop', errorMessage) {
  if (!activeTurn) return;
  const turn = activeTurn;
  activeTurn = null;
  if (turn.timer) clearTimeout(turn.timer);

  if (text) {
    const mid = Math.max(1, Math.floor(text.length / 2));
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text.slice(0, mid) } });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text.slice(mid) } });
  }
  const assistantMsg = {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    usage: { input: 2400, output: 520, cacheRead: 800, cacheWrite: 0, totalTokens: 3720 },
  };
  fs.appendFileSync(sessionFile, JSON.stringify({ type: 'turn', text, stopReason }) + '\n', 'utf8');
  send({ type: 'message_end', message: assistantMsg });
  send({ type: 'turn_end', message: assistantMsg, toolResults: [] });
  send({ type: 'agent_end', messages: [assistantMsg] });
}

function handlePrompt(cmd) {
  const text = String(cmd.message ?? '');
  if (text.includes('PROMPT_ERROR')) {
    send({ type: 'response', id: cmd.id, command: 'prompt', success: false, error: 'rate limit exceeded (429)' });
    return;
  }

  send({ type: 'response', id: cmd.id, command: 'prompt', success: true });
  activeTurn = { id: cmd.id, text, timer: null };
  send({ type: 'agent_start' });
  send({ type: 'turn_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: `正在使用 ${currentModel.provider}/${currentModel.id}（${thinkingLevel}）分析…` } });

  if (text.includes('WAIT_CANCEL')) {
    send({ type: 'tool_execution_start', toolCallId: `pi-tc-${cmd.id}`, toolName: 'bash', args: { command: 'sleep 30' } });
    activeTurn.timer = setTimeout(() => finishTurn('超时结束。\n状态：完成'), 30000);
    return;
  }

  if (text.includes('ASK_INPUT')) {
    const uiId = `ui-input-${cmd.id}`;
    pendingUi = { uiId, cmdId: cmd.id, text, method: 'input' };
    send({
      type: 'extension_ui_request',
      id: uiId,
      method: 'input',
      title: '请输入部署环境',
      message: '目标环境名称',
    });
    return;
  }

  if (text.includes('REDLINE_ENV')) {
    const uiId = `ui-redline-${cmd.id}`;
    pendingUi = { uiId, cmdId: cmd.id, text };
    send({
      type: 'extension_ui_request',
      id: uiId,
      method: 'confirm',
      title: '读取敏感文件',
      message: 'cat .env',
      toolCall: { name: 'bash', input: { command: 'cat .env' } },
    });
    return;
  }

  if (text.includes('NEED_APPROVAL')) {
    const uiId = `ui-${cmd.id}`;
    pendingUi = { uiId, cmdId: cmd.id, text };
    send({ type: 'tool_execution_start', toolCallId: `pi-tc-${cmd.id}`, toolName: 'bash', args: { command: 'touch pi-approved.txt' } });
    send({
      type: 'extension_ui_request',
      id: uiId,
      method: 'confirm',
      title: '确认执行命令',
      message: '允许运行 touch pi-approved.txt 吗？',
      toolCall: { name: 'bash', input: { command: 'touch pi-approved.txt' } },
    });
    return;
  }

  if (text.includes('EDIT_FILE')) {
    const outPath = path.join(cwd, 'pi-output.txt');
    fs.writeFileSync(outPath, `model=${currentModel.provider}/${currentModel.id}\nthinking=${thinkingLevel}\n`, 'utf8');
    send({ type: 'tool_execution_start', toolCallId: `pi-tc-${cmd.id}`, toolName: 'write', args: { path: 'pi-output.txt' } });
    send({ type: 'tool_execution_update', toolCallId: `pi-tc-${cmd.id}`, toolName: 'write', partialResult: 'writing...' });
    send({ type: 'tool_execution_end', toolCallId: `pi-tc-${cmd.id}`, toolName: 'write', result: { content: [{ type: 'text', text: 'wrote pi-output.txt' }] }, isError: false });
    finishTurn(`已用 ${currentModel.provider}/${currentModel.id}（${thinkingLevel}）写入 pi-output.txt。\n状态：完成`);
    return;
  }

  finishTurn(`Pi(${currentModel.provider}/${currentModel.id}/${thinkingLevel}) 收到：${text.slice(0, 60)}\n状态：完成`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', raw => {
  const line = raw.trim();
  if (!line) return;
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }

  if (cmd.type === 'extension_ui_response' && pendingUi && String(cmd.id) === pendingUi.uiId) {
    const { cmdId, text, method } = pendingUi;
    pendingUi = null;
    if (method === 'input') {
      const value = typeof cmd.value === 'string' ? cmd.value : '';
      finishTurn(cmd.cancelled ? '用户取消了输入。\n状态：等你回答' : `收到用户输入：${value}\n状态：完成`);
      return;
    }
    const ok = cmd.confirmed === true && !cmd.cancelled;
    if (ok && text.includes('EDIT_FILE')) {
      fs.writeFileSync(path.join(cwd, 'pi-approved.txt'), 'ok\n', 'utf8');
    }
    send({
      type: 'tool_execution_end',
      toolCallId: `pi-tc-${cmdId}`,
      toolName: 'bash',
      result: { content: [{ type: 'text', text: ok ? 'approved' : 'denied' }] },
      isError: !ok,
    });
    finishTurn(ok ? 'Pi 审批通过并完成。\n状态：完成' : 'Pi 审批被拒绝。\n状态：等你回答');
    return;
  }

  switch (cmd.type) {
    case 'get_state':
      send({
        type: 'response',
        id: cmd.id,
        command: 'get_state',
        success: true,
        data: {
          agentName: 'mock-omp-rpc',
          sessionId,
          sessionFile,
          model: currentModel,
          thinkingLevel,
          isStreaming: Boolean(activeTurn),
        },
      });
      break;
    case 'get_available_models':
      send({
        type: 'response',
        id: cmd.id,
        command: 'get_available_models',
        success: true,
        data: { models: AVAILABLE_MODELS },
      });
      break;
    case 'set_model': {
      const targetId = String(cmd.modelId ?? '').trim();
      const targetProvider = typeof cmd.provider === 'string' ? cmd.provider.trim() : '';
      const found = AVAILABLE_MODELS.find(
        m => m.id === targetId && (!targetProvider || m.provider === targetProvider),
      );
      if (!found) {
        send({ type: 'response', id: cmd.id, command: 'set_model', success: false, error: `Model not found: ${targetProvider ? `${targetProvider}/` : ''}${targetId}` });
        break;
      }
      currentModel = found;
      send({ type: 'response', id: cmd.id, command: 'set_model', success: true, data: { model: currentModel, provider: currentModel.provider, modelId: currentModel.id, contextWindow: currentModel.contextWindow } });
      break;
    }
    case 'set_thinking_level': {
      const level = String(cmd.level ?? '').trim().toLowerCase();
      if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(level)) {
        send({ type: 'response', id: cmd.id, command: 'set_thinking_level', success: false, error: `Invalid level: ${level}` });
        break;
      }
      thinkingLevel = level;
      send({ type: 'response', id: cmd.id, command: 'set_thinking_level', success: true, data: { thinkingLevel } });
      break;
    }
    case 'switch_session': {
      const targetPath = String(cmd.sessionPath ?? '');
      if (!targetPath || !fs.existsSync(targetPath)) {
        send({ type: 'response', id: cmd.id, command: 'switch_session', success: false, error: `Session file missing: ${targetPath}` });
        break;
      }
      sessionFile = targetPath;
      sessionId = path.basename(targetPath, '.jsonl');
      send({ type: 'response', id: cmd.id, command: 'switch_session', success: true, data: { sessionId, sessionFile } });
      break;
    }
    case 'prompt':
      handlePrompt(cmd);
      break;
    case 'abort':
      send({ type: 'response', id: cmd.id, command: 'abort', success: true });
      if (activeTurn) {
        finishTurn('', 'aborted');
      }
      break;
    default:
      send({ type: 'response', id: cmd.id, command: String(cmd.type ?? ''), success: false, error: `Unknown command: ${cmd.type}` });
      break;
  }
});
