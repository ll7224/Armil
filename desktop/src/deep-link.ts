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

/**
 * 解析 agent-os://task/<id> 与 armil://task/<id> | armil://session/<id>；
 * 不是合法任务/会话链接或 id 不合法时返回 undefined。
 * @param link 外部传入的链接原文
 */
export function parseTaskLink(link: string): string | undefined {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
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
  return WORK_ITEM_ID.test(id) ? id : undefined;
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
  listenNotificationActions(onTask: (workItemId: string, delegationId?: string) => void): Promise<unknown>;
  getCurrentWindow(): { show(): Promise<unknown>; setFocus(): Promise<unknown> };
}

const defaultTaskLinkRuntime: TaskLinkRuntime = {
  available: inTauri,
  onOpenUrl,
  getCurrent,
  listenNotificationActions: listenCockpitNotificationActions,
  getCurrentWindow,
};

export async function listenTaskLinks(onTask: (workItemId: string, delegationId?: string) => void, runtime: TaskLinkRuntime = defaultTaskLinkRuntime): Promise<void> {
  if (!runtime.available()) return;
  const handle = (urls: string[] | null) => {
    // 一次带来多个链接时只定位最后一个
    const id = (urls ?? []).map(parseTaskLink).filter(Boolean).at(-1);
    if (id) onTask(id);
  };
  await runtime.onOpenUrl(handle);
  try {
    await runtime.listenNotificationActions((id, delegationId) => {
      const window = runtime.getCurrentWindow();
      void window.show().then(() => window.setFocus()).catch(() => undefined);
      onTask(id, delegationId);
    });
  } catch {
    // Notification clicks are an enhancement; a failed listener must not lose a cold-start deep link.
  }
  handle(await runtime.getCurrent());
}
