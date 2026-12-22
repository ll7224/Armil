/**
 * Armil 通用异步任务入队与值守队列查询 CLI (`pnpm center:enqueue`)。
 *
 * 凭证来源（绝不硬编码或回显明文令牌）：
 * - 环境变量 `ARMIL_ADMIN_TOKEN`（推荐），或读取 `ARMIL_TOKEN_FILE` 指定的 0600 令牌文件；
 * - 核心地址默认 `http://127.0.0.1:7420`，可用 `ARMIL_CORE_URL` 或 `--url` 覆盖。
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface ParsedCli {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseCliArgs(argv: readonly string[]): ParsedCli {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function resolveToken(flags: Record<string, string | boolean>): string {
  const envToken = process.env.ARMIL_ADMIN_TOKEN?.trim();
  if (envToken) return envToken;
  const tokenFile = (typeof flags['token-file'] === 'string' ? flags['token-file'] : process.env.ARMIL_TOKEN_FILE)?.trim();
  if (tokenFile) {
    const raw = readFileSync(resolve(tokenFile), 'utf8').trim();
    if (raw) return raw;
  }
  throw new Error('缺少认证令牌：请设置环境变量 ARMIL_ADMIN_TOKEN 或指定 --token-file <0600令牌文件>');
}

const HTTP_TIMEOUT_MS = 15_000;

async function parseJsonResponse(res: Response): Promise<unknown> {
  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    const snippet = raw.replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`核心返回非 JSON 响应（HTTP ${res.status}）${snippet ? `：${snippet}` : ''}`);
  }
  if (!res.ok) {
    const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
      ? (parsed as { error: string }).error
      : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed;
}

function usage(): void {
  console.log([
    '用法：pnpm center:enqueue [选项]',
    '',
    '常用操作：',
    '  --project <id|名称|仓库>   目标本机项目（或省略改用路由规则匹配）',
    '  --title <标题>             任务标题（必填，除非 --status / --cancel / --pause / --resume）',
    '  --goal <需求说明>          任务详细目标（或 --goal-file <路径>）',
    '  --priority <urgent|high|normal|low>',
    '  --permission-mode <模式>   可选权限模式（如 auto / default）',
    '  --lifecycle <full_cycle|standard>',
    '  --delivery <commit_branch|ready_for_review>',
    '  --approval <auto_unless_high_risk|always_ask>',
    '  --idempotency-key <键>     外部事件幂等去重键（如飞书 message_id / GitLab issue IID）',
    '  --source-channel <通道>    如 feishu / gitlab / github / cron',
    '  --source-group <群ID>      外部群聊 ID（用于路由规则锚定项目）',
    '  --source-repo <仓库路径>   外部仓库 owner/repo（用于锚定项目）',
    '  --source-id <外部ID>       外部工单/消息 ID',
    '  --source-url <链接>        来源链接',
    '  --source-requester <发起人>',
    '  --allow-pending-route      未命中项目时入队为待路由（needs_routing）而非报错',
    '',
    '队列控制：',
    '  --status                   查看当前队列状态与计数',
    '  --pause / --resume         暂停或恢复自动出队',
    '  --cancel <queueItemId>     取消指定队列项',
    '  --url <核心地址>           覆盖 ARMIL_CORE_URL（默认 http://127.0.0.1:7420）',
  ].join('\n'));
}

async function main(): Promise<void> {
  const { flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || flags.h) {
    usage();
    return;
  }
  const baseUrl = (typeof flags.url === 'string' ? flags.url : process.env.ARMIL_CORE_URL || 'http://127.0.0.1:7420').replace(/\/+$/, '');
  const token = resolveToken(flags);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  if (flags.status) {
    const res = await fetch(`${baseUrl}/api/v1/intake/queue`, {
      headers,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = await parseJsonResponse(res);
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  if (flags.pause || flags.resume) {
    const res = await fetch(`${baseUrl}/api/v1/intake/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ paused: Boolean(flags.pause) }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = await parseJsonResponse(res);
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  if (typeof flags.cancel === 'string') {
    const res = await fetch(`${baseUrl}/api/v1/intake/queue/${encodeURIComponent(flags.cancel)}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: typeof flags.reason === 'string' ? flags.reason : 'CLI 取消' }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = await parseJsonResponse(res);
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  const title = typeof flags.title === 'string' ? flags.title.trim() : '';
  let goal = typeof flags.goal === 'string' ? flags.goal.trim() : '';
  if (!goal && typeof flags['goal-file'] === 'string') {
    goal = readFileSync(resolve(flags['goal-file']), 'utf8').trim();
  }
  if (!title || !goal) {
    throw new Error('入队必须提供 --title 与 --goal（或 --goal-file）；查看帮助请加 --help');
  }

  const source: Record<string, unknown> = {};
  if (typeof flags['source-channel'] === 'string') source.channel = flags['source-channel'].trim();
  if (typeof flags['source-group'] === 'string') source.groupId = flags['source-group'].trim();
  if (typeof flags['source-repo'] === 'string') source.repo = flags['source-repo'].trim();
  if (typeof flags['source-id'] === 'string') source.externalId = flags['source-id'].trim();
  if (typeof flags['source-url'] === 'string') source.url = flags['source-url'].trim();
  if (typeof flags['source-requester'] === 'string') source.requester = flags['source-requester'].trim();
  if (typeof flags['source-thread'] === 'string') source.threadId = flags['source-thread'].trim();

  const payload: Record<string, unknown> = {
    title,
    goal,
    ...(typeof flags.project === 'string' ? { projectMatch: flags.project.trim() } : {}),
    ...(typeof flags['project-id'] === 'string' ? { projectId: flags['project-id'].trim() } : {}),
    ...(typeof flags.priority === 'string' ? { priority: flags.priority.trim() } : {}),
    ...(typeof flags.agent === 'string' ? { agentId: flags.agent.trim() } : {}),
    ...(typeof flags['permission-mode'] === 'string' ? { permissionMode: flags['permission-mode'].trim() } : {}),
    ...(typeof flags.workspace === 'string' ? { workspaceMode: flags.workspace.trim() } : {}),
    ...(typeof flags.lifecycle === 'string' ? { lifecycleMode: flags.lifecycle.trim() } : {}),
    ...(typeof flags.delivery === 'string' ? { deliveryAction: flags.delivery.trim() } : {}),
    ...(typeof flags.approval === 'string' ? { planApprovalPolicy: flags.approval.trim() } : {}),
    ...(typeof flags['idempotency-key'] === 'string' ? { idempotencyKey: flags['idempotency-key'].trim() } : {}),
    ...(flags['allow-pending-route'] ? { allowPendingRoute: true } : {}),
    ...(Object.keys(source).length > 0 ? { source } : {}),
  };

  const res = await fetch(`${baseUrl}/api/v1/intake/queue`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const body = await parseJsonResponse(res);
  console.log(JSON.stringify(body, null, 2));
}

main().catch(error => {
  console.error(`[center:enqueue] ${(error as Error).message}`);
  process.exit(1);
});
