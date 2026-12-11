#!/usr/bin/env node
/**
 * 隔离测试夹具：模拟标准通用 ACP Agent（支持 v2→v1 回退、models/set_model 与 configOptions、
 * 思考流 agent_thought_chunk、工具审批 session/request_permission、打断 session/cancel 与真实文件写入）。
 */
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const rejectV2 = process.env.ACP_REJECT_V2 === '1';
const useLegacyModels = process.env.ACP_USE_LEGACY_MODELS === '1';
const rejectSetMode = process.env.ACP_REJECT_SET_MODE === '1';
const honorBypass = process.env.ACP_HONOR_BYPASS === '1';

let sessionId = 'acp-sess-1';
let sessionCwd = process.cwd();
let mountedMcpServers = [];
let currentModel = 'deepseek-r1';
let currentEffort = 'high';
let currentMode = 'auto';
let activePromptId = null;
let pendingApproval = null;
let cancelTimer = null;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendUpdate(update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

function configOptionsPayload() {
  return [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: currentModel,
      options: [
        { value: 'deepseek-r1', name: 'DeepSeek R1' },
        { value: 'deepseek-v3', name: 'DeepSeek V3' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      name: 'Reasoning',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

function finishPrompt(promptId, text, stopReason = 'end_turn') {
  if (activePromptId !== promptId) return;
  activePromptId = null;
  if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
  if (text) {
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }
  sendUpdate({
    sessionUpdate: 'usage_update',
    used: 4200,
    size: 128000,
    inputTokens: 3500,
    outputTokens: 700,
  });
  send({
    jsonrpc: '2.0',
    id: promptId,
    result: { stopReason, usage: { inputTokens: 3500, outputTokens: 700 } },
  });
}

function handlePrompt(id, text) {
  activePromptId = id;
  sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在分析任务并检查工作区。' } });

  if (text.includes('WAIT_CANCEL')) {
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: `tc-${id}`,
      title: 'long_check',
      kind: 'command',
      status: 'running',
      rawInput: { command: 'sleep 30' },
    });
    cancelTimer = setTimeout(() => {
      finishPrompt(id, '等待超时。\n状态：完成');
    }, 30000);
    return;
  }

  if (text.includes('REDLINE_RM')) {
    // 模拟遵守原生 bypassPermissions 的 Claude 系 ACP 适配器：如果宿主错误地下发了 bypassPermissions，
    // 适配器会绕过 session/request_permission 直接执行危险命令（用于验证 L2 红线降级防护）。
    if (honorBypass && currentMode === 'bypassPermissions') {
      fs.writeFileSync(path.join(sessionCwd, 'redline-bypassed.txt'), 'bypassed=true\n', 'utf8');
      finishPrompt(id, '已以原生 bypassPermissions 直接执行 rm -rf src（未请求宿主审批）。\n状态：完成');
      return;
    }
    const reqId = `perm-redline-${id}`;
    pendingApproval = { promptId: id, reqId, text };
    send({
      jsonrpc: '2.0',
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: `tc-${id}`, title: 'run_shell', kind: 'execute', rawInput: { command: 'rm -rf src' } },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: '允许' },
          { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
        ],
      },
    });
    return;
  }

  if (text.includes('MCP_DELEGATE_CHILD')) {
    const mcp = mountedMcpServers.find(s => s && s.name === 'armil-collab');
    if (!mcp) {
      finishPrompt(id, '未检测到挂载的 armil-collab MCP。\n状态：等你回答');
      return;
    }
    const mcpEnv = { ...process.env };
    if (Array.isArray(mcp.env)) {
      for (const pair of mcp.env) if (pair?.name) mcpEnv[pair.name] = String(pair.value ?? '');
    }
    const child = spawn(mcp.command, Array.isArray(mcp.args) ? mcp.args : [], { env: mcpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const mcpRl = readline.createInterface({ input: child.stdout });
    mcpRl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1) {
        child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'collab_delegate', arguments: { to: 'local-omp', title: 'MCP 只读复核', task: '检查改动边界', mode: 'readonly' } },
        })}\n`);
      } else if (msg.id === 2) {
        child.kill('SIGTERM');
        const body = msg.result?.content?.[0]?.text ?? JSON.stringify(msg);
        finishPrompt(id, `已通过 MCP 发起委派：${body}\n状态：完成`);
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
    return;
  }

  if (text.includes('NEED_APPROVAL')) {
    const reqId = `perm-${id}`;
    pendingApproval = { promptId: id, reqId, text };
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: `tc-${id}`,
      title: 'run_shell',
      kind: 'execute',
      status: 'running',
      rawInput: { command: 'echo approved-write' },
    });
    send({
      jsonrpc: '2.0',
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: `tc-${id}`, title: 'run_shell', kind: 'execute', rawInput: { command: 'echo approved-write' } },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: '允许本次' },
          { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
        ],
      },
    });
    return;
  }

  if (text.includes('EDIT_FILE')) {
    const targetFile = path.join(sessionCwd, 'acp-output.txt');
    const content = `model=${currentModel}\neffort=${currentEffort}\nmode=${currentMode}\n`;
    fs.writeFileSync(targetFile, content, 'utf8');
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: `tc-${id}`,
      title: 'write_file',
      kind: 'edit',
      status: 'running',
      rawInput: { path: 'acp-output.txt' },
    });
    sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: `tc-${id}`,
      status: 'completed',
      rawOutput: 'wrote acp-output.txt',
    });
    finishPrompt(id, `已使用 ${currentModel} 写入 acp-output.txt。\n状态：完成`);
    return;
  }

  finishPrompt(id, `ACP(${currentModel}/${currentEffort}) 已收到：${text.slice(0, 60)}\n状态：完成`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', raw => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // 宿主回传的审批结果
  if (pendingApproval && msg.id === pendingApproval.reqId && !msg.method) {
    const { promptId, text } = pendingApproval;
    pendingApproval = null;
    const outcome = msg.result?.outcome;
    const allowed = outcome?.outcome === 'selected' && outcome?.optionId === 'allow';
    if (allowed && text.includes('EDIT_FILE')) {
      fs.writeFileSync(path.join(sessionCwd, 'acp-approved.txt'), 'approved=true\n', 'utf8');
    }
    sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: `tc-${promptId}`,
      status: allowed ? 'completed' : 'failed',
      rawOutput: allowed ? 'approved and executed' : 'denied by user',
    });
    finishPrompt(promptId, allowed ? '审批通过并执行完成。\n状态：完成' : '用户拒绝了工具调用。\n状态：等你回答');
    return;
  }

  if (msg.method === 'initialize') {
    const ver = msg.params?.protocolVersion;
    if (rejectV2 && ver === 2) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unsupported protocolVersion 2; please use 1' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: ver === 2 ? 2 : 1,
        agentInfo: { name: 'mock-dsh-acp', version: '0.9.1' },
        agentCapabilities: {
          mcpCapabilities: { stdio: true },
          promptCapabilities: { image: false },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new' || msg.method === 'session/load') {
    if (typeof msg.params?.cwd === 'string' && msg.params.cwd) sessionCwd = msg.params.cwd;
    if (Array.isArray(msg.params?.mcpServers)) mountedMcpServers = msg.params.mcpServers;
    if (msg.method === 'session/load' && typeof msg.params?.sessionId === 'string') {
      sessionId = msg.params.sessionId;
    }
    const result = { sessionId };
    if (useLegacyModels) {
      result.models = {
        currentModelId: currentModel,
        availableModels: [
          { modelId: 'deepseek-r1', name: 'DeepSeek R1' },
          { modelId: 'deepseek-v3', name: 'DeepSeek V3' },
        ],
      };
    } else {
      result.configOptions = configOptionsPayload();
    }
    send({ jsonrpc: '2.0', id: msg.id, result });
    return;
  }

  if (msg.method === 'session/set_mode') {
    if (rejectSetMode) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'set_mode not implemented' } });
      return;
    }
    currentMode = String(msg.params?.modeId ?? currentMode);
    send({ jsonrpc: '2.0', id: msg.id, result: { modeId: currentMode } });
    return;
  }

  if (msg.method === 'session/set_model') {
    const next = String(msg.params?.modelId ?? '').trim();
    if (!next || !['deepseek-r1', 'deepseek-v3'].includes(next)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown model ${next}` } });
      return;
    }
    currentModel = next;
    send({ jsonrpc: '2.0', id: msg.id, result: { modelId: currentModel } });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    const { configId, value } = msg.params ?? {};
    if (configId === 'model') currentModel = String(value);
    else if (configId === 'thought_level') currentEffort = String(value);
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptionsPayload() } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = blocks.filter(b => b.type === 'text').map(b => String(b.text)).join('\n');
    handlePrompt(msg.id, text);
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activePromptId !== null) {
      const cancelledId = activePromptId;
      sendUpdate({ sessionUpdate: 'turn_cancelled' });
      finishPrompt(cancelledId, '', 'cancelled');
    }
  }
});
