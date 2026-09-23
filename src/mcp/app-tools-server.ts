/**
 * Agent OS 标准 MCP 服务端实现 (App Tools MCP Server)
 *
 * 运行方式：
 * 作为独立子进程通过 stdio 与 Claude Code / OpenAI Codex CLI 通信。
 *
 * 核心特性：
 * 支持基于环境变量 `AGENT_OS_ALLOWED_TOOLS` 的按需工具注册，
 * 避免全量工具 Schema 注入导致的 Context 膨胀与 429 速率限制。
 *
 * 注册的 5 个核心工具：
 * 1. request_clarification: 需求存在歧义时向用户展示单选/多选题交互卡片
 * 2. request_spec_approval: 产品经理交付方案时提交本地 Markdown 或飞书云文档产物
 * 3. dispatch_task: CEO 助理向特定的长期团队成员（产品经理、开发等）派发协作子任务
 * 4. schedule_manage: 调用 Agent OS 内部 HTTP API 进行定时任务管理（CRUD、立即触发、日志）
 * 5. request_approval: 开发者在执行高危操作（如服务重启、配置变更、数据删除）前请求人工审批
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ClarificationRequestSchema } from '../core/clarification.js';
import { ProductSpecRequestSchema } from '../core/product-spec.js';
import { DispatchTaskRequestSchema } from '../core/collaboration.js';
import {
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
  REQUEST_APPROVAL_TOOL_NAME,
  SEND_LARK_MESSAGE_TOOL_NAME,
} from '../cli/app-tools.js';
import 'dotenv/config';
import { ScheduleManageRequestSchema } from '../core/schedule.js';
import { ApprovalRequestSchema } from '../core/approval.js';

/**
 * 读取当前任务允许注入的工具白名单列表（未配置时默认全量注册，保持向后兼容）
 */
const rawAllowedTools = process.env.AGENT_OS_ALLOWED_TOOLS?.trim();
const allowedToolsSet = rawAllowedTools
  ? new Set(rawAllowedTools.split(',').map((t) => t.trim()).filter(Boolean))
  : null;

function isToolAllowed(name: string): boolean {
  return allowedToolsSet === null || allowedToolsSet.has(name);
}

/**
 * 转发飞书主动消息推送请求至 Agent OS 内部 HTTP API 端口
 */
async function callSendLarkMessage(input: {
  text?: string;
  card?: Record<string, unknown>;
  chatId?: string;
  title?: string;
  template?: string;
}): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  const targetChatId = input.chatId || process.env.AGENT_OS_CHAT_ID;
  if (!targetChatId) {
    return {
      content: [{
        type: 'text',
        text: '缺少目标群聊 ID (chatId)，且环境变量 AGENT_OS_CHAT_ID 为空。',
      }],
      isError: true,
    };
  }
  const port = Number(process.env.SCHEDULE_API_PORT ?? 3101);
  const token = process.env.SCHEDULE_API_TOKEN;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/im/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-api-token': token } : {}),
      },
      body: JSON.stringify({
        chatId: targetChatId,
        text: input.text,
        card: input.card,
        title: input.title,
        template: input.template,
      }),
    });
  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: `无法连接 Agent OS 飞书消息推送接口：${(error as Error).message}`,
      }],
      isError: true,
    };
  }
  const payload = (await response.json().catch(() => undefined)) as
    | { ok?: boolean; messageId?: string; error?: string }
    | undefined;
  if (!response.ok) {
    return {
      content: [{
        type: 'text',
        text: `飞书消息推送失败（${response.status}）：${payload?.error ?? '未知错误'}`,
      }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text: `已成功将消息推送到飞书群（messageId: ${payload?.messageId ?? 'unknown'}）。`,
    }],
  };
}

/**
 * 转发定时任务管理请求至 Agent OS 内部 HTTP API 端口
 */
async function callScheduleManage(input: unknown): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  const chatId = process.env.AGENT_OS_CHAT_ID;
  const creatorOpenId = process.env.AGENT_OS_OWNER_OPEN_ID;
  if (!chatId || !creatorOpenId) {
    return {
      content: [{
        type: 'text',
        text: '缺少 AGENT_OS_CHAT_ID / AGENT_OS_OWNER_OPEN_ID，MCP 子进程没有拿到当前会话上下文。',
      }],
      isError: true,
    };
  }
  const port = Number(process.env.SCHEDULE_API_PORT ?? 3101);
  const token = process.env.SCHEDULE_API_TOKEN;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/schedules/manage`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-api-token': token } : {}),
      },
      body: JSON.stringify({ request: input, chatId, creatorOpenId }),
    });
  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: `无法连接 Agent OS 定时任务管理接口：${(error as Error).message}`,
      }],
      isError: true,
    };
  }
  const payload = (await response.json().catch(() => undefined)) as
    | { notice?: string; error?: string; issues?: unknown }
    | undefined;
  if (!response.ok) {
    const detail = payload?.issues
      ? `\n${JSON.stringify(payload.issues, null, 2)}`
      : '';
    return {
      content: [{
        type: 'text',
        text: `定时任务管理失败（${response.status}）：${payload?.error ?? '未知错误'}${detail}`,
      }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text: payload?.notice ?? '定时任务管理完成。',
    }],
  };
}

const server = new McpServer({
  name: 'agent-os',
  version: '1.0.0',
});

// 1. 需求澄清工具 (按需注册)
if (isToolAllowed(CLARIFICATION_TOOL_NAME)) {
  server.registerTool(
    CLARIFICATION_TOOL_NAME,
    {
      title: '向用户提问',
      description: [
        '当产品需求仍有会实质影响方案的歧义时，调用此工具向用户展示飞书问题卡片。',
        '一次最多提交 5 个问题，每题提供 2 到 4 个清晰选项。',
        '提交后不要自行补全用户答案，本轮回复可以简短收束。',
      ].join(''),
      inputSchema: {
        title: z.string().trim().min(1).max(80).optional().default('需求澄清'),
        intro: z.string().trim().max(300).optional().default(''),
        questions: z.array(
          z.object({
            id: z.string().regex(/^[a-z0-9_-]{1,32}$/),
            prompt: z.string().trim().min(1).max(300),
            options: z.array(
              z.object({
                id: z.string().regex(/^[a-z0-9_-]{1,32}$/),
                label: z.string().trim().min(1).max(100),
              }),
            ).min(2).max(4),
            recommendedOptionId: z.string().regex(/^[a-z0-9_-]{1,32}$/).optional(),
          }),
        ).min(1).max(5),
      },
    },
    async (args) => {
      const parsed = ClarificationRequestSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: [{ type: 'text', text: `参数校验失败: ${parsed.error.message}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text',
          text: `已把 ${parsed.data.questions.length} 个问题交给 Agent OS，请等待用户回答。`,
        }],
      };
    },
  );
}

// 2. 产品方案提交工具 (按需注册)
if (isToolAllowed(PRODUCT_SPEC_TOOL_NAME)) {
  server.registerTool(
    PRODUCT_SPEC_TOOL_NAME,
    {
      title: '提交产品文档',
      description: [
        '产品方案已经生成后，调用此工具提交唯一的待确认产物。',
        'deliveryMode=local 时提交 specPath 与 ticketsPath，并确保文件真实存在。',
        'deliveryMode=lark-doc 时只提交 documentUrl，且必须使用 lark-doc 创建或更新成功结果中的 document.url；该文档必须同时包含产品说明与「实现任务（Tickets）」章节。',
        '同一份方案不要同时维护本地 Markdown 和飞书云文档，避免两个来源互相覆盖。',
        'summary 只写便于快速了解方案的摘要，完整内容保留在所选产物中。',
        '提交前必须完成需求澄清，确保这份方案已经可以确认。',
        '调用后停止工作，不要实现代码或委派团队成员。',
      ].join(''),
      inputSchema: {
        title: z.string().trim().min(1).max(80),
        summary: z.string().trim().min(1).max(500),
        deliveryMode: z.enum(['local', 'lark-doc']),
        specPath: z.string().optional(),
        ticketsPath: z.string().optional(),
        documentUrl: z.string().optional(),
      },
    },
    async (args) => {
      const parsed = ProductSpecRequestSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: [{ type: 'text', text: `参数校验失败: ${parsed.error.message}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text',
          text: '唯一的产品方案产物已交给 Agent OS，等待用户查看。',
        }],
      };
    },
  );
}

// 3. CEO 任务派发工具 (按需注册)
if (isToolAllowed(DISPATCH_TASK_TOOL_NAME)) {
  server.registerTool(
    DISPATCH_TASK_TOOL_NAME,
    {
      title: '把任务交给团队成员',
      description: [
        '把任务确定性地交给一名已注册的长期团队成员。',
        '只有 CEO 助理可以在运行时调用；产品经理和开发者调用会被拒绝。',
        'targetBotId 必须是团队名单中的成员 id，不能填写自己。',
        'objective 写协作目标，instruction 写交给对方的完整要求，expectedOutput 写期望产出。',
        '调用后停止工作，等待对方完成并把结果交回。',
      ].join(''),
      inputSchema: DispatchTaskRequestSchema.shape,
    },
    async (args) => {
      const parsed = DispatchTaskRequestSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: [{ type: 'text', text: `参数校验失败: ${parsed.error.message}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text',
          text: '派发请求已交给 Agent OS，等待协作任务送达目标成员。',
        }],
      };
    },
  );
}

// 4. 定时任务管理工具 (按需注册)
if (isToolAllowed(SCHEDULE_MANAGE_TOOL_NAME)) {
  server.registerTool(
    SCHEDULE_MANAGE_TOOL_NAME,
    {
      title: '管理定时任务',
      description: [
        '统一管理定时任务，action 支持：',
        'list 列出全部计划；add 创建一个；addMany 批量创建；update 编辑一个；remove 删除一个；removeMany 按 ids 批量删除；removeAll 删除全部（必须 confirm=true）；run 立即执行；pause 暂停；resume 恢复；logs 查看运行记录。',
        'targetBotId 选择团队中负责执行的成员，prompt 保留完整任务要求，rule 使用一次性、固定间隔或 Cron 规则。',
        '批量删除和删除全部属于高影响操作，先 list 确认 id 再执行。',
      ].join(''),
      inputSchema: ScheduleManageRequestSchema,
    },
    async (input) => callScheduleManage(input),
  );
}

// 5. 高危操作审批工具 (按需注册)
if (isToolAllowed(REQUEST_APPROVAL_TOOL_NAME)) {
  server.registerTool(
    REQUEST_APPROVAL_TOOL_NAME,
    {
      title: '请求高危操作审批',
      description: [
        '执行可能影响服务可用性或数据安全的操作前调用，例如重启服务、删除文件、修改生产配置、执行数据库写操作。',
        '提交操作名称、具体详情、影响范围和回滚方式；Agent OS 会展示审批卡，等待用户拍板。',
        '字段长度：operation 1–120 字符，detail 1–2000 字符，impact 和 rollback 各 1–500 字符；timeoutSeconds 为 60–3600 的整数，默认 300。',
        'rollback 只写回滚摘要；必要的长脚本放在 detail 中，并遵守其长度上限。',
        '若返回参数校验错误，按错误提示修正后重新调用，不要执行待审批操作；只有提交成功后才停止工作等待用户审批，通过后才能继续执行。',
      ].join(''),
      inputSchema: ApprovalRequestSchema,
    },
    async () => ({
      content: [{
        type: 'text',
        text: '审批请求已交给 Agent OS，等待用户拍板。',
      }],
    }),
  );
}

// 6. 飞书主动消息推送工具 (按需注册)
if (isToolAllowed(SEND_LARK_MESSAGE_TOOL_NAME)) {
  server.registerTool(
    SEND_LARK_MESSAGE_TOOL_NAME,
    {
      title: '向飞书群推送消息',
      description: [
        '向当前会话或指定的飞书群推送巡检结论、分析报告或重要通知。',
        '可以传入 text 纯文本或 Markdown 内容。如果未指定 chatId，默认使用当前环境变量中的群聊 ID。',
      ].join(''),
      inputSchema: {
        text: z.string().min(1).describe('要推送的 Markdown 或纯文本内容'),
        chatId: z.string().optional().describe('可选的目标飞书群 ID (形如 oc_xxx)，默认推送到当前任务绑定的群'),
        title: z.string().optional().describe('可选的卡片标题（例如「每日网络流量与分流分析报告」）'),
        template: z.enum(['blue', 'turquoise', 'green', 'orange', 'red', 'grey', 'violet', 'carmine', 'wathet']).optional().describe('可选的卡片主题颜色'),
      },
    },
    async (input) => callSendLarkMessage(input),
  );
}

await server.connect(new StdioServerTransport());
