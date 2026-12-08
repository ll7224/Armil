/**
 * Armil 桌面端入口
 *
 * 有保存的令牌就进入驾驶舱（旧核心保留大厅），否则显示连接画面；令牌失效或用户断开后回到连接画面。
 * 从通知的 armil://session/<id> 或 agent-os://task/<id> 打开时，主界面就绪后定位到该任务；还没连上核心时，连上后再定位。
 * 关闭窗口只是退出桌面端，核心是独立进程，不受影响。
 */
import { CoreClient } from './api.js';
import { loadToken, savedCoreUrl } from './credentials.js';
import { listenTaskLinks } from './deep-link.js';
import { DesktopActivityHeartbeat } from './desktop-activity.js';
import type { App } from './ui/app.js';
import { CockpitApp } from './ui/cockpit.js';
import { renderConnect } from './ui/connect.js';
import { CockpitNotificationTracker } from './notifications.js';
import { installExternalLinks } from './native-open.js';
import './cockpit.css';

const root = document.querySelector<HTMLDivElement>('#app')!;
// 工厂页、设置页等处的网页链接交给系统浏览器，不在 WebView 里导航走
installExternalLinks(document);

/** 深链接要打开的工作项：主界面还没就绪时先记下 */
let pendingTask: { id: string; delegationId?: string } | undefined;
let app: App | CockpitApp | undefined;
let activityHeartbeat: DesktopActivityHeartbeat | undefined;
let openGeneration = 0;

function openApp(client: CoreClient): void {
  const generation = ++openGeneration;
  const notificationTracker = new CockpitNotificationTracker(client.baseUrl);
  activityHeartbeat?.stop();
  activityHeartbeat = undefined;
  void client.healthInfo().then(info => {
    if (openGeneration !== generation) return;
    if (info?.capabilities?.pushRelay) {
      activityHeartbeat = new DesktopActivityHeartbeat({ client });
      activityHeartbeat.start();
    }
  }).catch(() => undefined);
  app?.stop();
  app = undefined;
  const mount = document.createElement('div');
  mount.className = 'app-mount';
  root.replaceChildren(mount);
  let navigation = 0;
  let hasCockpit = true;
  const signOut = (message?: string) => {
    if (openGeneration !== generation) return;
    activityHeartbeat?.stop();
    activityHeartbeat = undefined;
    app?.stop();
    app = undefined;
    openGeneration++;
    renderConnect(root, openApp, message);
  };
  const ready = (current: App | CockpitApp, id?: string, delegationId?: string) => {
    if (app !== current) return;
    const focusId = id ?? pendingTask?.id;
    const focusDlg = id ? delegationId : pendingTask?.delegationId;
    pendingTask = undefined;
    if (focusId) current.focusTask(focusId, focusDlg);
  };
  /** 打开工厂（按需动态加载，避免首屏打包加载工厂页全部依赖）；驾驶舱的「管理项目」带 settingsTab，直接进设置里的项目分页 */
  const factory = (id?: string, settingsTab?: 'project') => {
    const nav = ++navigation;
    app?.stop();
    app = undefined;
    mount.innerHTML = '<main class="connect-room"><p role="status">正在加载工厂大厅…</p></main>';
    void import('./ui/app.js').then(({ App: FactoryApp }) => {
      if (generation !== openGeneration || nav !== navigation) return;
      mount.replaceChildren();
      const current = new FactoryApp(client, mount, signOut, hasCockpit ? () => { void cockpit(); } : undefined);
      app = current;
      void current.start().then(() => {
        if (settingsTab && app === current) current.openSettings(settingsTab);
        ready(current, id);
      });
    }).catch(error => {
      if (generation !== openGeneration || nav !== navigation) return;
      signOut(`无法加载工厂大厅：${(error as Error).message}`);
    });
  };
  const cockpit = async () => {
    const nav = ++navigation;
    app?.stop(); app = undefined;
    mount.innerHTML = '<main class="connect-room"><p role="status">正在读取驾驶舱…</p></main>';
    try {
      const data = await client.cockpit(undefined, { history: 'summary', limit: 10, view: 'sidebar', archivedLimit: 20 });
      if (generation !== openGeneration || nav !== navigation) return;
      hasCockpit = true;
      const current = new CockpitApp(client, mount, signOut, factory, data, undefined, notificationTracker);
      app = current; await current.start(); ready(current);
    } catch (error) {
      if (generation !== openGeneration || nav !== navigation) return;
      // 旧核心没有驾驶舱接口时保留原大厅入口；网络或鉴权错误直接呈现。
      if ((error as { status?: number }).status === 404) { hasCockpit = false; factory(); }
      else signOut(`无法读取驾驶舱：${(error as Error).message}`);
    }
  };
  void cockpit();
}

async function boot(): Promise<void> {
  void listenTaskLinks((id, delegationId) => {
    if (app) app.focusTask(id, delegationId);
    else pendingTask = { id, ...(delegationId ? { delegationId } : {}) };
  }).catch(() => undefined);
  const url = savedCoreUrl();
  root.innerHTML = '<main class="connect-room"><div class="empty" role="status"><p class="empty-title">正在读取已保存的连接…</p><p class="empty-text">若 macOS 请求钥匙串访问，请在系统弹窗中确认。</p><button class="btn-ghost" data-manual-connect>改为手动连接</button></div></main>';
  let manual = false;
  root.querySelector('[data-manual-connect]')!.addEventListener('click', () => { manual = true; renderConnect(root, openApp); });
  let token: string | undefined;
  try { token = await loadToken(url); }
  catch { if (!manual) renderConnect(root, openApp, '无法读取钥匙串，请在 macOS 中确认访问权限后重新打开，或手动连接。'); return; }
  if (manual) return;
  if (token) openApp(new CoreClient(url, token));
  else renderConnect(root, openApp);
}

void boot();
