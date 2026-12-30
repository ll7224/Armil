/**
 * 驾驶舱零网络本机 stdio MCP 协作服务封装与 ACP/Pi 挂载配置（MA-03）。
 *
 * 与 `yanshi-collab` CLI 共享同一控制目录 File-Box IPC（`sendFileBoxRequest` + 随机 `nonce`）：
 * - ACP Agent 通过 `session/new.mcpServers` 零配置自动挂载；
 * - Pi / OMP 同时具备 `yanshi-collab` CLI 与 `YANSHI_COLLAB_MCP_SCRIPT` 环境变量；
 * - 子会话严禁挂载 MCP Server 与环境变量，机械保证嵌套深度 = 1。
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterCollabToolsForTier, type CollabTier } from './collab-router.js';
import type { DeliverIpcParams, PlanStepIpcParams, PlanSubmitIpcParams } from './collaboration-v4.js';
import {
  sendFileBoxRequest,
  type DecisionIpcParams,
  type DelegationIpcDelegateParams,
  type DelegationReceipt,
  type FileBoxClientOptions,
} from './delegation-ipc.js';
import type { AcpMcpStdioServerSpec } from './engines/drivers/acp-driver.js';

export const COLLAB_MCP_SERVER_NAME = 'armil-collab';

export interface CollabMcpToolDefinition {
  name: 'collab_agents' | 'collab_delegate' | 'collab_continue' | 'collab_status' | 'collab_decide' | 'collab_receipt' | 'collab_plan' | 'collab_plan_step' | 'collab_deliver';
  description: string;
  inputSchema: Record<string, unknown>;
}

export const COLLAB_MCP_TOOLS: readonly CollabMcpToolDefinition[] = [
  {
    name: 'collab_agents',
    description: '列出当前会话可委派的本地协作 Agent 能力画像（引擎、默认与可用模型、权限、历史可靠性/命中率/冷却状态及复核偏好），作为主 Agent 自主选人与分工的真实依据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'collab_delegate',
    description: '将只读审查、独立排查或受控改动任务委派给另一个已启用的本地 Agent；完成后底座自动回传结果并唤醒当前会话。',
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string' }, expected: { type: 'string' }, evidence: { type: 'string' },
        to: { type: 'string' },
        title: { type: 'string' },
        task: { type: 'string' },
        reason: { type: 'string' },
        mode: { type: 'string', enum: ['readonly', 'write'] },
        model: { type: 'string' },
        effort: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        includeContext: { type: 'boolean' },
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
        delegationId: { type: 'string' },
        task: { type: 'string' },
        mode: { type: 'string', enum: ['readonly', 'write'] },
        files: { type: 'array', items: { type: 'string' } },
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
      properties: { delegationId: { type: 'string' } },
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
        stage: { type: 'string', enum: ['assess', 'plan', 'delegate', 'execute', 'verify', 'deliver', 'skip'], description: '决策阶段：assess 研判 / plan 方案 / delegate 选人委派 / execute 执行调整 / verify 验证决策 / deliver 闭环收口 / skip 独立直通' },
        decision: { type: 'string', description: '一句话决策结论' },
        rationale: { type: 'string', description: '做出该决策的具体依据（任务难易、改动风险、本地 Agent 能力与历史表现等）' },
        complexity: { type: 'string', enum: ['simple', 'moderate', 'complex'], description: '主模型自主判定的任务复杂度（可选）' },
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
        evidence: { type: 'array', items: { type: 'string' }, description: '支撑依据标签（如涉及文件、测试命令、Agent 统计指标等）' },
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

/** 原子同步 `<dataDir>/local-bin/yanshi-collab-mcp.cjs` 可执行脚本并返回绝对路径 */
export function ensureCollabMcpScript(dataDir: string): string {
  const binDir = join(dataDir, 'local-bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const suffix = `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

  const pkgTarget = join(binDir, 'package.json');
  const pkgContent = '{"type":"commonjs"}\n';
  let needPkg = true;
  try {
    if (readFileSync(pkgTarget, 'utf8') === pkgContent) needPkg = false;
  } catch { /* missing */ }
  if (needPkg) {
    const pkgTmp = join(binDir, `package.json${suffix}`);
    writeFileSync(pkgTmp, pkgContent, { mode: 0o644 });
    renameSync(pkgTmp, pkgTarget);
  }

  const target = join(binDir, 'yanshi-collab-mcp.cjs');
  const source = fileURLToPath(new URL('../../scripts/cockpit/yanshi-collab-mcp.cjs', import.meta.url));
  const tmp = join(binDir, `yanshi-collab-mcp${suffix}.cjs`);
  copyFileSync(source, tmp);
  chmodSync(tmp, 0o755);
  renameSync(tmp, target);
  return target;
}

/** 构造 ACP `session/new` / `session/load` 所需的零网络本机 stdio MCP 挂载项 */
export function buildAcpCollabMcpServerSpec(
  dataDir: string,
  attachment: { collabDir: string; nonce: string; stageId: string },
  nodeBinary = process.execPath,
): AcpMcpStdioServerSpec {
  const scriptPath = ensureCollabMcpScript(dataDir);
  return {
    name: COLLAB_MCP_SERVER_NAME,
    command: nodeBinary,
    args: [scriptPath],
    env: [
      { name: 'YANSHI_COLLAB_DIR', value: attachment.collabDir },
      { name: 'YANSHI_COLLAB_NONCE', value: attachment.nonce },
      { name: 'YANSHI_COLLAB_STAGE_ID', value: attachment.stageId },
    ],
  };
}

/** 根据控制目录下当前轮的 `turn-policy.json` 动态裁剪暴露的 MCP 工具（无文件时全量兼容） */
export function visibleToolsForCollabDir(collabDir?: string): readonly CollabMcpToolDefinition[] {
  if (!collabDir) return COLLAB_MCP_TOOLS;
  try {
    const policyPath = join(collabDir, 'turn-policy.json');
    if (!existsSync(policyPath)) return COLLAB_MCP_TOOLS;
    const raw = JSON.parse(readFileSync(policyPath, 'utf8')) as { tier?: string; explicitNamedAgent?: boolean };
    if (raw.tier === 'L0' || raw.tier === 'L1' || raw.tier === 'L2' || raw.tier === 'L3') {
      return filterCollabToolsForTier(COLLAB_MCP_TOOLS, raw.tier as CollabTier, {
        explicitNamedAgent: Boolean(raw.explicitNamedAgent),
      });
    }
  } catch { /* ignore malformed turn-policy */ }
  return COLLAB_MCP_TOOLS;
}

/** 进程内处理单条 MCP JSON-RPC 请求（供单测及轻量宿主桥接复用） */
export async function handleCollabMcpRpcRequest(
  message: { id?: string | number; method?: string; params?: Record<string, unknown> },
  client?: FileBoxClientOptions,
): Promise<Record<string, unknown> | undefined> {
  if (message.id === undefined || message.id === null) return undefined;
  const { id, method, params } = message;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: COLLAB_MCP_SERVER_NAME, version: '1.0.0' },
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    const tools = client ? visibleToolsForCollabDir(client.dir) : COLLAB_MCP_TOOLS;
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments as Record<string, unknown>
      : {};
    if (!client) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'COLLAB_DISABLED', error: '当前会话未启用协作环境' }) }],
          isError: true,
        },
      };
    }
    const allowedTools = visibleToolsForCollabDir(client.dir);
    if (toolName && COLLAB_MCP_TOOLS.some(t => t.name === toolName) && !allowedTools.some(t => t.name === toolName)) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'TOOL_NOT_ALLOWED_FOR_TIER', error: `当前轮次协作档位禁止调用 ${toolName}` }) }],
          isError: true,
        },
      };
    }
    let ipcRes;
    if (toolName === 'collab_agents') {
      ipcRes = await sendFileBoxRequest(client, 'agents');
    } else if (toolName === 'collab_status') {
      const delegationId = typeof args.delegationId === 'string' && args.delegationId.trim() ? args.delegationId.trim() : undefined;
      ipcRes = await sendFileBoxRequest(client, 'status', delegationId ? { delegationId } : undefined);
    } else if (toolName === 'collab_decide') {
      ipcRes = await sendFileBoxRequest(client, 'decide', args as DecisionIpcParams);
    } else if (toolName === 'collab_receipt') {
      ipcRes = await sendFileBoxRequest(client, 'receipt', args as DelegationReceipt);
    } else if (toolName === 'collab_plan') {
      ipcRes = await sendFileBoxRequest(client, 'plan', args as PlanSubmitIpcParams);
    } else if (toolName === 'collab_plan_step') {
      ipcRes = await sendFileBoxRequest(client, 'plan_step', args as PlanStepIpcParams);
    } else if (toolName === 'collab_deliver') {
      ipcRes = await sendFileBoxRequest(client, 'deliver', args as DeliverIpcParams);
    } else if (toolName === 'collab_delegate') {
      const to = typeof args.to === 'string' ? args.to.trim() : '';
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!to || !task) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'INVALID_ARGS', error: '缺少必填参数 to 或 task' }) }],
            isError: true,
          },
        };
      }
      const reqParams: DelegationIpcDelegateParams = {
        to,
        task,
        ...(typeof args.intent === 'string' ? { intent: args.intent.trim() } : {}),
        ...(typeof args.expected === 'string' ? { expected: args.expected.trim() } : {}),
        ...(typeof args.evidence === 'string' ? { evidence: args.evidence.trim() } : {}),
        ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
        ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
        ...(args.mode === 'write' || args.mode === 'readonly' ? { mode: args.mode } : {}),
        ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
        ...(typeof args.effort === 'string' && args.effort.trim() ? { effort: args.effort.trim() } : {}),
        ...(Array.isArray(args.files) ? { files: args.files.map(String).filter(Boolean) } : {}),
        ...(args.includeContext === true ? { includeContext: true } : {}),
        ...(typeof args.subtaskId === 'string' && args.subtaskId.trim() ? { subtaskId: args.subtaskId.trim() } : {}),
      };
      ipcRes = await sendFileBoxRequest(client, 'delegate', reqParams);
    } else if (toolName === 'collab_continue') {
      const delegationId = typeof args.delegationId === 'string' ? args.delegationId.trim() : '';
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!delegationId || !task) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'INVALID_ARGS', error: '缺少必填参数 delegationId 或 task' }) }],
            isError: true,
          },
        };
      }
      ipcRes = await sendFileBoxRequest(client, 'delegate', {
        continueDelegationId: delegationId,
        task,
        ...(typeof args.evidence === 'string' ? { evidence: args.evidence.trim() } : {}),
        ...(args.mode === 'write' || args.mode === 'readonly' ? { mode: args.mode } : {}),
        ...(Array.isArray(args.files) ? { files: args.files.map(String).filter(Boolean) } : {}),
      });
    } else {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'UNKNOWN_TOOL', error: `未知协作工具：${toolName}` }) }],
          isError: true,
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(ipcRes, null, 2) }],
        ...(!ipcRes.ok ? { isError: true } : {}),
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
