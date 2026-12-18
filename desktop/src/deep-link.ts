/**
 * 桌面深链接 (Deep Link)
 *
 * 飞书通知里的「在偃师中打开」按钮指向 agent-os://task/<工作项 id>。应用由 macOS 按 Info.plist 注册该协议，
 * 冷启动时的链接用 getCurrent 取，运行中收到的用 onOpenUrl 取；这里只解析出工作项 id，定位由界面完成。
 * 链接来自外部，只接受 task 一种形式，id 只允许字母、数字与连字符，其余一律忽略。
 */
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { inTauri } from './credentials.js';
import { listenCockpitNotificationActions } from './notifications.js';

/** 工作项 id 的合法字符（核心生成的是 UUID） */
const WORK_ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;
/** 主机 id 与子任务 id 的合法字符 */
const SCOPED_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface TaskLinkTarget {
  kind: 'session' | 'host';
  workItemId?: string;
  hostId?: string;
  delegationId?: string;
}

/**
 * 解析带多主机路由参数的深链接：
 * - `armil://session/<id>?host=<hostId>[&delegation=<delegationId>]`
 * - `armil://task/<id>[?host=<hostId>]` / `agent-os://task/<id>[?host=<hostId>]`
 * - `armil://host?host=<hostId>` / `armil://host/<hostId>`
 *
 * 若携带了非法 `host` 或 `delegation` 参数则直接拒绝（返回 undefined），避免静默落入错误主机。
 */
export function parseTaskLinkTarget(link: string): TaskLinkTarget | undefined {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
  }
  const rawHostParam = url.searchParams.get('host');
  let hostId: string | undefined;
  if (rawHostParam !== null) {
    const trimmed = rawHostParam.trim();
    if (!SCOPED_ID.test(trimmed)) return undefined;
    hostId = trimmed;
  }
  const rawDelegationParam = url.searchParams.get('delegation');
  let delegationId: string | undefined;
  if (rawDelegationParam !== null) {
    const trimmed = rawDelegationParam.trim();
    if (!SCOPED_ID.test(trimmed)) return undefined;
    delegationId = trimmed;
  }

  if (url.protocol === 'armil:' && url.hostname === 'host') {
    let pathHost: string | undefined;
    const rawPath = url.pathname.replace(/^\/+|\/+$/g, '');
    if (rawPath) {
      try {
        pathHost = decodeURIComponent(rawPath);
      } catch {
        return undefined;
      }
      if (!SCOPED_ID.test(pathHost)) return undefined;
    }
    const targetHost = hostId ?? pathHost;
    return targetHost ? { kind: 'host', hostId: targetHost } : undefined;
  }

  const validAgentOs = url.protocol === 'agent-os:' && url.hostname === 'task';
  const validArmil = url.protocol === 'armil:' && (url.hostname === 'task' || url.hostname === 'session');
  if (!validAgentOs && !validArmil) return undefined;
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, ''));
  } catch {
    return undefined;
  }
  if (!WORK_ITEM_ID.test(id)) return undefined;
  return {
    kind: 'session',
    workItemId: id,
    ...(hostId ? { hostId } : {}),
    ...(delegationId ? { delegationId } : {}),
  };
}

/**
 * 解析 agent-os://task/<id> 与 armil://task/<id> | armil://session/<id>；
 * 不是合法任务/会话链接或 id 不合法时返回 undefined。
 * @param link 外部传入的链接原文
 */
export function parseTaskLink(link: string): string | undefined {
  return parseTaskLinkTarget(link)?.workItemId;
}

/**
 * 订阅打开任务的深链接：先交出冷启动时带来的链接，之后每收到一个就回调一次。
 * 不在 Tauri 里（浏览器调试）时什么也不做。
 * @param onTask 收到合法任务链接时的回调，参数为工作项 id
 */
export interface TaskLinkRuntime {
  available(): boolean;
  onOpenUrl(handler: (urls: string[]) => void): Promise<unknown>;
  getCurrent(): Promise<string[] | null>;
  listenNotificationActions(onTask: (workItemId: string, delegationId?: string, hostId?: string) => void): Promise<unknown>;
  getCurrentWindow(): { show(): Promise<unknown>; setFocus(): Promise<unknown> };
}

const defaultTaskLinkRuntime: TaskLinkRuntime = {
  available: inTauri,
  onOpenUrl,
  getCurrent,
  listenNotificationActions: listenCockpitNotificationActions,
  getCurrentWindow,
};

/** 订阅带多主机路由的深链接与原生通知点击（支持 `armil://session/<id>?host=`、`armil://host?host=`） */
export async function listenTaskLinkTargets(
  onTarget: (target: TaskLinkTarget) => void,
  runtime: TaskLinkRuntime = defaultTaskLinkRuntime,
): Promise<void> {
  if (!runtime.available()) return;
  const handle = (urls: string[] | null) => {
    const target = (urls ?? []).map(parseTaskLinkTarget).filter((item): item is TaskLinkTarget => Boolean(item)).at(-1);
    if (target) onTarget(target);
  };
  await runtime.onOpenUrl(handle);
  try {
    await runtime.listenNotificationActions((id, delegationId, hostId) => {
      const window = runtime.getCurrentWindow();
      void window.show().then(() => window.setFocus()).catch(() => undefined);
      onTarget({
        kind: 'session',
        workItemId: id,
        ...(delegationId ? { delegationId } : {}),
        ...(hostId ? { hostId } : {}),
      });
    });
  } catch {
    // Notification clicks are an enhancement; a failed listener must not lose a cold-start deep link.
  }
  handle(await runtime.getCurrent());
}

export async function listenTaskLinks(
  onTask: (workItemId: string, delegationId?: string, hostId?: string) => void,
  runtime: TaskLinkRuntime = defaultTaskLinkRuntime,
): Promise<void> {
  await listenTaskLinkTargets(target => {
    if (target.kind === 'session' && target.workItemId) {
      onTask(target.workItemId, target.delegationId, target.hostId);
    }
  }, runtime);
}
