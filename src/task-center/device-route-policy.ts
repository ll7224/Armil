/**
 * 设备令牌路由白名单、对象级守卫与全局 SSE 设备事件投影（MH-CORE-02）
 *
 * 架构不变量：
 * - 正向显式枚举、未命中一律默认拒绝（fail-closed）；
 * - `mobile_cockpit` 越权一律返回 `403 DESKTOP_ONLY`（严格保持 M-CORE 既有契约）；
 * - `remote_desktop` 越权一律返回 `403 HOST_ADMIN_ONLY`；
 * - 全局 SSE `GET /api/v1/events` 对所有 `device` 主体强制实施正向事件投影，绝不推送工厂门禁/候选/越界/协调实体或未知事件。
 */
import type { AuthIdentity, DeviceScope } from './auth.js';
import type { TaskEvent, WorkItem } from './store.js';

export type DeviceForbiddenCode = 'DESKTOP_ONLY' | 'HOST_ADMIN_ONLY';

export function forbiddenCodeForScope(scope: DeviceScope): DeviceForbiddenCode {
  return scope === 'remote_desktop' ? 'HOST_ADMIN_ONLY' : 'DESKTOP_ONLY';
}

export function forbiddenMessageForScope(scope: DeviceScope, customMessage?: string): string {
  if (customMessage) return customMessage;
  return scope === 'remote_desktop'
    ? '该管理操作仅限目标 Mac 本机管理员执行'
    : '该接口仅限 Mac 桌面端管理员操作';
}

export function forbiddenDetailsForAuth(
  auth: AuthIdentity,
  mobileMessage?: string,
  remoteDesktopMessage?: string,
): { code: DeviceForbiddenCode; message: string } {
  const scope: DeviceScope = auth.kind === 'device' ? auth.scope : 'mobile_cockpit';
  const code = forbiddenCodeForScope(scope);
  const message = scope === 'remote_desktop'
    ? forbiddenMessageForScope(scope, remoteDesktopMessage)
    : forbiddenMessageForScope(scope, mobileMessage);
  return { code, message };
}

/**
 * 移动端伴侣（`scope = 'mobile_cockpit'`）允许访问的接口白名单。
 * 严格保持 M-CORE 既有契约，仅增量放行只读 `/api/v1/host/identity` 与 `/api/v1/host/summary`。
 */
export function isMobileCockpitAllowedRoute(method: string, path: string): boolean {
  if (path === '/api/v1/auth/whoami' && method === 'GET') return true;
  if (path === '/api/v1/auth/devices/me' && method === 'DELETE') return true;
  if (path === '/api/v1/host/identity' && method === 'GET') return true;
  if (path === '/api/v1/host/summary' && method === 'GET') return true;
  if (path === '/api/v1/host/keep-awake' && (method === 'GET' || method === 'PATCH')) return true;
  if (path === '/api/v1/notifications/push' && (method === 'GET' || method === 'PATCH')) return true;
  if (path === '/api/v1/notifications/push/test' && method === 'POST') return true;
  if (path === '/api/v1/events' && method === 'GET') return true;
  if (path === '/api/v1/attachments' && method === 'POST') return true;
  if (/^\/api\/v1\/attachments\/[^/]+$/.test(path) && method === 'GET') return true;
  if (path === '/api/v1/cockpit' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/engines' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/collaboration-presets' && method === 'GET') return true;
  if (path === '/api/v1/collaboration/routes' && method === 'GET') return true;
  if (path === '/api/v1/collaboration/brain' && method === 'GET') return true;
  if (path === '/api/v1/collaboration/defaults' && (method === 'GET' || method === 'PUT')) return true;
  if (path === '/api/v1/intake/queue' && (method === 'GET' || method === 'POST')) return true;
  if (/^\/api\/v1\/intake\/queue\/[^/]+\/(cancel|route|retry)$/.test(path) && method === 'POST') return true;
  if (path === '/api/v1/intake/settings' && (method === 'GET' || method === 'PATCH')) return true;
  if (path === '/api/v1/intake/routes' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/skills' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/slash-catalog' && method === 'GET') return true;
  if (/^\/api\/v1\/cockpit\/sessions\/[^/]+$/.test(path) && method === 'GET') return true;
  if (/^\/api\/v1\/cockpit\/sessions\/[^/]+\/stream$/.test(path) && method === 'GET') return true;
  if (/^\/api\/v1\/cockpit\/sessions\/[^/]+\/(worktree\/apply|archive|switch-account|confirm-rotation)$/.test(path) && method === 'POST') return true;
  if (path === '/api/v1/work-items' && method === 'POST') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/(diffs|session-history|activity|files(?:\/(raw|tree))?|delegations|handoff-preflight)$/.test(path) && method === 'GET') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/(input|command|interrupt|model|effort|service-tier|switch|fork-summary|permission-mode|accept|goal(?:\/(pause|resume))?|collaboration\/(pause|extend-limit|dismiss|plan-decision)|delegations\/dispatch|queue\/resume|queue\/[^/]+\/steer)$/.test(path) && method === 'POST') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/(switch|goal|queue\/[^/]+)$/.test(path) && method === 'DELETE') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/(collaboration|queue\/[^/]+)$/.test(path) && method === 'PATCH') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/approvals\/[^/]+$/.test(path) && method === 'POST') return true;
  if (/^\/api\/v1\/delegations\/[^/]+(?:\/diff)?$/.test(path) && method === 'GET') return true;
  if (/^\/api\/v1\/delegations\/[^/]+\/(cancel|reassign|start-approval|control)$/.test(path) && method === 'POST') return true;
  // ST-17：受限跨端成果视图（绝不放行 /api/v1/steward/*；处理器内部按设备显式对象级授权与项目范围二次校验）
  if (path === '/api/v1/companion/results' && method === 'GET') return true;
  if (/^\/api\/v1\/companion\/results\/[^/]+$/.test(path) && method === 'GET') return true;
  if (/^\/api\/v1\/companion\/results\/[^/]+\/decide$/.test(path) && method === 'POST') return true;
  return false;
}

/**
 * 远端 Mac 桌面端（`scope = 'remote_desktop'`）正向白名单。
 *
 * 严格排除：
 * - 信任根治理：`/auth/pair/challenge*`、`/auth/devices`（除 `/me`）、`/auth/rotate`、`PATCH /host/identity`、`/host/remote-policy`；
 * - 凭据/自定义命令/CLI 安装：`/setup*`、`/cockpit/engines/*` 写/排序/刷新/安装/账号/登录、`/cockpit/collaboration-presets` 写；
 * - 工厂数据与门禁：`/snapshot`、`/projects`、`/gates*`、`/escalations*`、`/candidates*`、`/clarifications*`、`/machines*`、`/coordination*`、`/policies*`；
 * - 宿主机终端交出：`POST /stages/:id/escape`。
 *
 * 注：涉及具体对象的路由（如 `PATCH /cockpit/projects/:id`、`POST /work-items/:id/(retry|stop|resume)`、`PATCH /notifications/push`、`POST /cockpit/interventions/:id/correct`）
 * 仍在路由处理器内部实施二次字段级/对象级/根目录策略守卫。
 */
export function isRemoteDesktopAllowedRoute(method: string, path: string): boolean {
  if (isMobileCockpitAllowedRoute(method, path)) return true;

  // 桌面活跃心跳与托管核心平滑重启
  if (path === '/api/v1/desktop/activity' && method === 'POST') return true;
  if (path === '/api/v1/core/restart' && method === 'POST') return true;

  // 远端桌面扩展只读视图
  if (path === '/api/v1/cockpit/archived' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/catalog' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/skills/content' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/interventions' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/worktrees' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/worktrees/settings' && method === 'GET') return true;
  if (path === '/api/v1/cockpit/processes' && method === 'GET') return true;
  if (/^\/api\/v1\/cockpit\/sessions\/[^/]+\/delete-preview$/.test(path) && method === 'GET') return true;

  // 远端桌面专属研发写操作（全部仅限驾驶舱会话）
  if (/^\/api\/v1\/stages\/[^/]+\/files$/.test(path) && method === 'PUT') return true;
  if (/^\/api\/v1\/stages\/[^/]+\/(handoff|retry-input)$/.test(path) && method === 'POST') return true;
  if (/^\/api\/v1\/work-items\/[^/]+\/(retry|stop|resume)$/.test(path) && method === 'POST') return true;
  if (/^\/api\/v1\/cockpit\/sessions\/[^/]+\/(delete|park|worktree\/unload|worktree\/rehydrate|worktree\/pin|worktree\/branch|worktree\/discard-snapshot)$/.test(path) && method === 'POST') return true;
  if (path === '/api/v1/cockpit/worktrees/cleanup' && method === 'POST') return true;
  if (path === '/api/v1/cockpit/worktrees/settings' && method === 'PATCH') return true;
  if (path === '/api/v1/cockpit/processes/settings' && method === 'PATCH') return true;
  if (path === '/api/v1/cockpit/processes/park-idle' && method === 'POST') return true;
  if (path === '/api/v1/cockpit/skills/refresh' && method === 'POST') return true;
  if (path === '/api/v1/cockpit/skills/toggle' && method === 'POST') return true;
  if (/^\/api\/v1\/cockpit\/interventions\/\d+\/correct$/.test(path) && method === 'POST') return true;

  // 远程项目管理（处理器内部强校验 allowedProjectRoots、无 Hook 重定位与禁止改 worktree/accountPolicies）
  if (path === '/api/v1/cockpit/projects' && method === 'POST') return true;
  if (path === '/api/v1/cockpit/projects/inspect' && method === 'POST') return true;
  if (path === '/api/v1/cockpit/projects/order' && method === 'PUT') return true;
  if (/^\/api\/v1\/cockpit\/projects\/[^/]+$/.test(path) && method === 'PATCH') return true;
  if (/^\/api\/v1\/cockpit\/projects\/[^/]+\/remove$/.test(path) && method === 'POST') return true;

  return false;
}

export function isDeviceAllowedRoute(
  method: string,
  path: string,
  scope: DeviceScope = 'mobile_cockpit',
): boolean {
  return scope === 'remote_desktop'
    ? isRemoteDesktopAllowedRoute(method, path)
    : isMobileCockpitAllowedRoute(method, path);
}

export type DeviceRouteCheckResult =
  | { allowed: true }
  | { allowed: false; status: 403; code: DeviceForbiddenCode; message: string };

export function checkDeviceRouteAccess(
  auth: AuthIdentity,
  method: string,
  path: string,
): DeviceRouteCheckResult {
  if (auth.kind === 'admin') return { allowed: true };
  if (isDeviceAllowedRoute(method, path, auth.scope)) return { allowed: true };
  const details = forbiddenDetailsForAuth(auth);
  return { allowed: false, status: 403, ...details };
}

export interface DeviceEventProjectionDeps {
  getWorkItem: (workItemId: string, options?: { includeDeleted?: boolean }) => Pick<WorkItem, 'id' | 'projectId' | 'template'> | undefined;
  isCockpitProject: (projectId: string) => boolean;
  isCompanionProjectAllowed?: (projectId: string) => boolean;
}

function isAllowedSessionWorkItem(
  workItem: Pick<WorkItem, 'id' | 'projectId' | 'template'> | undefined,
  isCockpitProject: (projectId: string) => boolean,
): boolean {
  return Boolean(workItem && workItem.template === 'session' && isCockpitProject(workItem.projectId));
}

/**
 * 面向所有 `device` 主体（`mobile_cockpit` & `remote_desktop`）的全局 SSE 正向事件投影。
 * 任何工厂专属事件（门禁/越界/候选/澄清/讨论/协调/机器/规则/计费）与未知事件一律返回 `undefined`（fail-closed）。
 */
export function projectTaskEventForDevice(
  event: TaskEvent,
  deps: DeviceEventProjectionDeps,
): TaskEvent | undefined {
  switch (event.type) {
    case 'work_item.created':
      return isAllowedSessionWorkItem(event.payload.workItem, deps.isCockpitProject) ? event : undefined;

    case 'work_item.updated':
      return isAllowedSessionWorkItem(event.payload.workItem, deps.isCockpitProject) ? event : undefined;

    case 'stage_task.updated': {
      const wi = deps.getWorkItem(event.payload.stageTask.workItemId, { includeDeleted: true });
      return isAllowedSessionWorkItem(wi, deps.isCockpitProject) ? event : undefined;
    }

    case 'work_item.controlled':
    case 'work_item.archived':
    case 'work_item.deleted':
    case 'stage_task.input':
    case 'stage_task.takeover':
    case 'stage_task.approval':
    case 'stage_task.permission_mode':
    case 'stage_task.model':
    case 'stage_task.effort':
    case 'stage_task.service_tier':
    case 'stage_task.stale_result': {
      const wi = deps.getWorkItem(event.payload.workItemId, { includeDeleted: true });
      return isAllowedSessionWorkItem(wi, deps.isCockpitProject) ? event : undefined;
    }

    case 'intervention.recorded': {
      const wi = deps.getWorkItem(event.payload.intervention.workItemId, { includeDeleted: true });
      return isAllowedSessionWorkItem(wi, deps.isCockpitProject) ? event : undefined;
    }

    case 'cockpit.projects.updated':
    case 'cockpit.engines.updated':
    case 'cockpit.accounts.updated':
      return event;

    case 'collaboration_defaults.updated':
      if (event.payload.scope === 'global') return event;
      return event.payload.projectId && deps.isCockpitProject(event.payload.projectId) ? event : undefined;

    case 'companion.result.updated':
      return deps.isCompanionProjectAllowed?.(event.payload.projectId) ? event : undefined;

    default:
      return undefined;
  }
}
