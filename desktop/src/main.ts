/**
 * 偃师桌面端入口
 *
 * 有保存的令牌就直接进入主界面，否则显示连接画面；令牌失效或用户断开后回到连接画面。
 * 从飞书通知的 agent-os://task/<id> 打开时，主界面就绪后定位到该任务；还没连上核心时，连上后再定位。
 * 关闭窗口只是退出桌面端，核心是独立进程，不受影响。
 */
import { CoreClient } from './api.js';
import { loadToken, savedCoreUrl } from './credentials.js';
import { listenTaskLinks } from './deep-link.js';
import { App } from './ui/app.js';
import { renderConnect } from './ui/connect.js';

const root = document.querySelector<HTMLDivElement>('#app')!;

/** 深链接要打开的工作项：主界面还没就绪时先记下 */
let pendingTask: string | undefined;
let app: App | undefined;

function openApp(client: CoreClient): void {
  app?.stop();
  const mount = document.createElement('div');
  mount.className = 'app-mount';
  root.replaceChildren(mount);
  const current = new App(client, mount, message => {
    if (app !== current) return;
    app = undefined;
    renderConnect(root, openApp, message);
  });
  app = current;
  void current.start().then(() => {
    if (app !== current) return;
    if (pendingTask) {
      app?.focusTask(pendingTask);
      pendingTask = undefined;
    }
  });
}

async function boot(): Promise<void> {
  void listenTaskLinks(id => {
    if (app) app.focusTask(id);
    else pendingTask = id;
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
