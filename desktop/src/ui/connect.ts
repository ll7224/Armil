/**
 * 连接画面：输入核心地址与管理员令牌，校验通过后令牌存入钥匙串。
 * 画面是图纸上的一张表：左边品牌，右边要填的两项。
 */
import { CoreClient } from '../api.js';
import { inTauri, loadToken, rememberCoreUrl, saveToken, savedCoreUrl } from '../credentials.js';
import { AuthError } from '../sse.js';
import { esc } from './dom.js';
import { ARMIL_PLAN_CORE_ICON } from './icons.js';

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * 画出连接画面；连接成功后回调。
 * @param message 上一次失败的原因
 */
export function renderConnect(root: HTMLElement, onConnected: (client: CoreClient) => void, message?: string): void {
  root.innerHTML = `<main class="connect-room">
    <form class="connect" novalidate>
      <div class="connect-call">
        ${ARMIL_PLAN_CORE_ICON}
        <span class="brand-name">Armil</span>
      </div>
      <div class="connect-body">
        <h1 class="connect-title">连接任务中心</h1>
        <p class="connect-text">核心是独立运行的进程（<code>pnpm start:center</code>）。首次连接时输入它启动时打印的管理员令牌，令牌会保存在${inTauri() ? ' macOS 钥匙串' : '内存里（浏览器调试模式，关掉页面就丢失）'}。连接已保存的核心时，令牌可留空。</p>
        <label class="input"><span>核心地址</span><input name="url" required autocomplete="url" value="${esc(savedCoreUrl())}"></label>
        <label class="input"><span>管理员令牌</span><input name="token" type="password" placeholder="aos_…（已保存时可留空）" autocomplete="off"></label>
        <p class="plate-error" role="alert"${message ? '' : ' hidden'}>${esc(message ?? '')}</p>
        <div class="compose-actions"><button class="btn-ink" type="submit">连接</button></div>
      </div>
    </form>
  </main>`;
  const form = root.querySelector<HTMLFormElement>('form')!;
  const error = form.querySelector<HTMLElement>('.plate-error')!;
  form.querySelector<HTMLInputElement>('input[name=token]')!.focus();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(form);
    const url = normalizeUrl(String(data.get('url')));
    let token = String(data.get('token')).trim();
    if (!url) {
      error.textContent = '请填写核心地址。';
      error.hidden = false;
      return;
    }
    const button = form.querySelector<HTMLButtonElement>('button')!;
    button.disabled = true;
    button.textContent = '连接中…';
    try {
      token ||= await loadToken(url) ?? '';
      if (!token) throw new Error('这个核心尚未保存令牌，请填写首次启动时显示的管理员令牌。');
      const client = new CoreClient(url, token);
      if (!(await client.health())) throw new Error(`连不上 ${url}，请确认核心已启动（pnpm start:center）`);
      await client.projects();
      await saveToken(url, token);
      rememberCoreUrl(url);
      onConnected(client);
    } catch (failure) {
      error.textContent = failure instanceof AuthError ? '令牌不正确或已被吊销。用 pnpm center:token rotate 重新生成。' : (failure as Error).message;
      error.hidden = false;
      button.disabled = false;
      button.textContent = '连接';
    }
  });
}
