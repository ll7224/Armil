#!/usr/bin/env node
'use strict';
/**
 * Armil 驾驶舱零网络本机 stdio MCP 协作服务（MA-03）。
 *
 * 通过 ACP `session/new.mcpServers` 或 Pi/OMP Host-Tool 自动注入到已开启「⇄ 协作」的父会话中，
 * 底层严格复用控制目录 File-Box 原子文件 IPC（YANSHI_COLLAB_DIR / NONCE / STAGE_ID）：
 * - 零网络端口、零管理员令牌暴露；
 * - 子会话不注入环境变量也不挂载此 MCP，机械保证嵌套深度 = 1；
 * - 零第三方依赖，可直接在任意 Node 环境独立启动。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'collab_agents',
    description: '列出当前会话可委派的本地协作 Agent 能力画像（引擎、默认与可用模型、权限、历史可靠性/命中率/冷却状态及复核偏好），作为主 Agent 自主选人与分工的真实依据。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'collab_delegate',
    description: '将只读审查、独立排查或受控改动任务委派给另一个已启用的本地 Agent；完成后底座自动回传结果并唤醒当前会话。',
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string' }, expected: { type: 'string' }, evidence: { type: 'string' },
        to: { type: 'string', description: '目标 Agent ID 或引擎 ID（如 local-codex / local-claude / local-dsh / local-omp）' },
        title: { type: 'string', description: '一句话任务标题' },
        task: { type: 'string', description: '清晰的任务目标、上下文与核查重点' },
        reason: { type: 'string', description: '触发本次协作的原因说明（可选）' },
        mode: { type: 'string', enum: ['readonly', 'write'], description: '权限模式，默认 readonly' },
        model: { type: 'string', description: '可选指定目标模型' },
        effort: { type: 'string', description: '可选指定推理强度' },
        files: { type: 'array', items: { type: 'string' }, description: '相关文件路径提示' },
        includeContext: { type: 'boolean', description: '是否附带父会话最近上下文摘要' },
        subtaskId: { type: 'string', description: '全流程闭环下关联的已批准方案子任务 ID（可选）' },
      },
      required: ['to', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_continue',
    description: '向已有协作子任务追问或发起复检（复用原协作上下文与子会话）。',
    inputSchema: {
      type: 'object',
      properties: {
        evidence: { type: 'string' },
        delegationId: { type: 'string', description: '此前委派返回的 delegationId' },
        task: { type: 'string', description: '补充要求或复检说明' },
        mode: { type: 'string', enum: ['readonly', 'write'], description: '可选覆盖模式' },
        files: { type: 'array', items: { type: 'string' }, description: '相关文件路径提示' },
      },
      required: ['delegationId', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_status',
    description: '查询当前会话已发起的协作子任务状态（可按 delegationId 过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        delegationId: { type: 'string', description: '可选，只查询指定子任务' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'collab_decide',
    description: '记录主 Agent 的自主决策节点（任务复杂度研判、为何独立直通或拆解协作、为何选择某本地 Agent 及具体依据），立即落盘并实时渲染到右侧协作决策链路图，绝不阻塞执行。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['stage', 'decision', 'rationale'],
      properties: {
        stage: { type: 'string', enum: ['assess', 'plan', 'delegate', 'execute', 'verify', 'deliver', 'skip'], description: '决策阶段' },
        decision: { type: 'string', description: '一句话决策结论' },
        rationale: { type: 'string', description: '做出该决策的具体依据' },
        complexity: { type: 'string', enum: ['simple', 'moderate', 'complex'], description: '主模型判定的任务复杂度（可选）' },
        agentChoices: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['agentId', 'reason'],
            properties: {
              agentId: { type: 'string' },
              agentName: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              role: { type: 'string' },
              reason: { type: 'string' },
              selected: { type: 'boolean' },
            },
          },
        },
        evidence: { type: 'array', items: { type: 'string' }, description: '支撑依据标签' },
        delegationId: { type: 'string', description: '可选关联的子任务 delegationId' },
      },
    },
  },
  {
    name: 'collab_receipt', description: '记录已返回任务的逐项处理依据；从 collab_status 取得最新 revision、runNo、attemptNo。evidence 是每条发现的合并键：改写已有条目时必须与原记录逐字相同（可从 collab_status 的 findings 照抄），否则会新增一条、旧的待处理条目继续卡住交付；返回的 unresolved 列出仍未处理完的条目。',
    inputSchema: { type: 'object', additionalProperties: false,
      required: ['delegationId', 'revision', 'runNo', 'attemptNo', 'findings'],
      properties: { delegationId: { type: 'string' }, revision: { type: 'integer' }, runNo: { type: 'integer' }, attemptNo: { type: 'integer' },
        findings: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
          required: ['decision', 'evidence', 'reason'], properties: { decision: { type: 'string', enum: ['adopted', 'rejected', 'pending'] },
            evidence: { type: 'string', description: '证据位置；改写已有条目须与原记录逐字相同' }, reason: { type: 'string' }, verification: { type: 'string' } } } },
      },
    },
  },
  {
    name: 'collab_plan',
    description: '全流程闭环 Phase 1：提交或修订结构化拆解方案与风险评估。核心会自动校验跨引擎方案质疑并运行风险门控；若返回 awaiting_user_approval，请立即向用户汇报并结束本轮等待批准。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['goalSummary', 'subtasks', 'riskLevel'],
      properties: {
        goalSummary: { type: 'string' },
        architectureSummary: { type: 'string' },
        subtasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              owner: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
              verification: { type: 'string' },
            },
          },
        },
        affectedAreas: { type: 'array', items: { type: 'string' } },
        riskLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
        riskFactors: { type: 'array', items: { type: 'string' } },
        triggeredHighRisks: {
          type: 'array',
          items: { type: 'string', enum: ['db_migration', 'breaking_api', 'auth_security', 'destructive_change', 'wide_refactor'] },
        },
        openQuestions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'question'],
            properties: {
              id: { type: 'string' },
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              recommendation: { type: 'string' },
            },
          },
        },
        challengeDelegationId: { type: 'string' },
        challengeVerdict: { type: 'string', enum: ['approved', 'concerns_resolved', 'blocking_objection'] },
        challengeSummary: { type: 'string' },
      },
    },
  },
  {
    name: 'collab_plan_step',
    description: '全流程闭环 Phase 2：更新已批准方案中指定子任务的执行状态与验证说明；全部子任务 done 后自动进入独立验收阶段。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['subtaskId', 'status'],
      properties: {
        subtaskId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked'] },
        verification: { type: 'string' },
        delegationId: { type: 'string' },
        note: { type: 'string' },
      },
    },
  },
  {
    name: 'collab_deliver',
    description: '全流程闭环 Phase 3：全部子任务、验证测试与必需独立复核完成后，提交结构化交付报告完成本轮闭环（绝不自动 push）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        summary: { type: 'string' },
        testCommands: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['command', 'passed'],
            properties: {
              command: { type: 'string' },
              passed: { type: 'boolean' },
              summary: { type: 'string' },
            },
          },
        },
        verificationWaiverReason: { type: 'string', description: '若无可执行测试命令，必须写明免测试验证依据（如纯文档变更）' },
        branchSlug: { type: 'string' },
        commitMessage: { type: 'string' },
      },
    },
  },
];

function writeAtomic(filePath, payload) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function sendFileBox(dir, nonce, stageId, action, params, timeoutMs) {
  const requestId = `mcp_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  const reqPath = path.join(dir, `${requestId}.req.json`);
  const resPath = path.join(dir, `${requestId}.res.json`);
  writeAtomic(reqPath, {
    version: 1,
    requestId,
    nonce,
    stageId,
    action,
    ...(params ? { params } : {}),
    createdAt: new Date().toISOString(),
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(resPath)) {
      try {
        return JSON.parse(fs.readFileSync(resPath, 'utf8'));
      } catch {
        // retry once if transient
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return {
    ok: false,
    requestId,
    code: 'IPC_TIMEOUT',
    error: `等待驾驶舱核心响应超时（${timeoutMs}ms）`,
  };
}

function visibleToolsForCollabDir(dir) {
  if (!dir) return TOOLS;
  try {
    const policyPath = path.join(dir, 'turn-policy.json');
    if (!fs.existsSync(policyPath)) return TOOLS;
    const raw = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    const tier = raw && typeof raw.tier === 'string' ? raw.tier : undefined;
    const explicitNamedAgent = Boolean(raw && raw.explicitNamedAgent);
    if (!tier || !['L0', 'L1', 'L2', 'L3'].includes(tier)) return TOOLS;
    return TOOLS.filter(tool => {
      if (tier !== 'L3' && ['collab_plan', 'collab_plan_step', 'collab_deliver'].includes(tool.name)) return false;
      if (tier === 'L0' && !explicitNamedAgent && ['collab_delegate', 'collab_continue', 'collab_receipt'].includes(tool.name)) return false;
      return true;
    });
  } catch {
    return TOOLS;
  }
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handleToolCall(name, args) {
  const collabDir = process.env.YANSHI_COLLAB_DIR;
  const nonce = process.env.YANSHI_COLLAB_NONCE;
  const stageId = process.env.YANSHI_COLLAB_STAGE_ID;
  const timeoutMs = Number(process.env.YANSHI_COLLAB_TIMEOUT_MS || 15_000);
  if (!collabDir || !nonce || !stageId) {
    return toolResult({
      ok: false,
      code: 'COLLAB_DISABLED',
      error: '当前会话未启用协作环境（或处于禁止嵌套委派的子会话中）',
    }, true);
  }
  const allowedTools = visibleToolsForCollabDir(collabDir);
  if (name && TOOLS.some(t => t.name === name) && !allowedTools.some(t => t.name === name)) {
    return toolResult({
      ok: false,
      code: 'TOOL_NOT_ALLOWED_FOR_TIER',
      error: `当前轮次协作档位禁止调用 ${name}`,
    }, true);
  }
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  if (name === 'collab_agents') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'agents', undefined, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_status') {
    const delegationId = typeof input.delegationId === 'string' && input.delegationId.trim() ? input.delegationId.trim() : undefined;
    const res = await sendFileBox(collabDir, nonce, stageId, 'status', delegationId ? { delegationId } : undefined, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_decide') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'decide', input, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_receipt') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'receipt', input, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_plan') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'plan', input, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_plan_step') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'plan_step', input, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_deliver') {
    const res = await sendFileBox(collabDir, nonce, stageId, 'deliver', input, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_delegate') {
    const to = typeof input.to === 'string' ? input.to.trim() : '';
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (!to || !task) {
      return toolResult({ ok: false, code: 'INVALID_ARGS', error: 'collab_delegate 必须提供非空的 to 与 task 参数' }, true);
    }
    const params = {
      to,
      task,
      ...(typeof input.intent === 'string' ? { intent: input.intent.trim() } : {}),
      ...(typeof input.expected === 'string' ? { expected: input.expected.trim() } : {}),
      ...(typeof input.evidence === 'string' ? { evidence: input.evidence.trim() } : {}),
      ...(typeof input.title === 'string' && input.title.trim() ? { title: input.title.trim() } : {}),
      ...(typeof input.reason === 'string' && input.reason.trim() ? { reason: input.reason.trim() } : {}),
      ...(input.mode === 'write' || input.mode === 'readonly' ? { mode: input.mode } : {}),
      ...(typeof input.model === 'string' && input.model.trim() ? { model: input.model.trim() } : {}),
      ...(typeof input.effort === 'string' && input.effort.trim() ? { effort: input.effort.trim() } : {}),
      ...(Array.isArray(input.files) ? { files: input.files.map(String).filter(Boolean) } : {}),
      ...(input.includeContext === true ? { includeContext: true } : {}),
      ...(typeof input.subtaskId === 'string' && input.subtaskId.trim() ? { subtaskId: input.subtaskId.trim() } : {}),
    };
    const res = await sendFileBox(collabDir, nonce, stageId, 'delegate', params, timeoutMs);
    return toolResult(res, !res.ok);
  }
  if (name === 'collab_continue') {
    const delegationId = typeof input.delegationId === 'string' ? input.delegationId.trim() : '';
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (!delegationId || !task) {
      return toolResult({ ok: false, code: 'INVALID_ARGS', error: 'collab_continue 必须提供非空的 delegationId 与 task 参数' }, true);
    }
    const params = {
      continueDelegationId: delegationId,
      task,
      ...(typeof input.evidence === 'string' ? { evidence: input.evidence.trim() } : {}),
      ...(input.mode === 'write' || input.mode === 'readonly' ? { mode: input.mode } : {}),
      ...(Array.isArray(input.files) ? { files: input.files.map(String).filter(Boolean) } : {}),
    };
    const res = await sendFileBox(collabDir, nonce, stageId, 'delegate', params, timeoutMs);
    return toolResult(res, !res.ok);
  }
  return toolResult({ ok: false, code: 'UNKNOWN_TOOL', error: `未知协作工具：${name}` }, true);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let lineQueue = Promise.resolve();
rl.on('line', raw => {
  lineQueue = lineQueue.then(async () => {
    const line = raw.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    // Notifications (no id) require no response
    if (msg.id === undefined || msg.id === null) return;

    try {
      if (msg.method === 'initialize') {
        sendRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'armil-collab', version: '1.0.0' },
          },
        });
        return;
      }
      if (msg.method === 'ping') {
        sendRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'tools/list') {
        sendRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: visibleToolsForCollabDir(process.env.YANSHI_COLLAB_DIR) } });
        return;
      }
      if (msg.method === 'tools/call') {
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const result = await handleToolCall(toolName, msg.params?.arguments);
        sendRpc({ jsonrpc: '2.0', id: msg.id, result });
        return;
      }
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
    } catch (err) {
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  });
});
