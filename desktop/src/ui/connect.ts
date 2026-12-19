/**
 * 连接画面 (Connect)
 *
 * 支持两种模式：
 * 1. 「管理员令牌」：直连本机核心或已知核心（已保存地址支持留空复连；严格核验 `whoami.kind === 'admin'` 与 `hostId` 防错配）；
 * 2. 「远端 Mac 配对码」：粘贴目标 Mac 的 `armil-pair:v1:...` 配对串或输入地址 + 8 位配对码，独立无 Bearer 兑换 `remote_desktop` 凭证；
 * 同时支持一键切回已保存主机，并对同主机/同地址身份冲突提供显式行内确认。
 */
import { CoreClient, type AuthWhoAmIResponse } from '../api.js';
import { inTauri, loadToken, rememberCoreUrl, savedCoreUrl, saveToken } from '../credentials.js';
import {
  displayHostLabel,
  HostRegistry,
  isLoopbackEndpoint,
  newKeychainAccount,
  normalizeEndpoint,
  parsePairingBundle,
  redeemRemoteDesktopPairing,
  shortenEndpointLabel,
  validateEndpointIdentityBeforeAuth,
  type HostConflictKind,
  type SavedHostProfile,
} from '../hosts.js';
import { AuthError } from '../sse.js';
import { esc } from './dom.js';
import { ARMIL_PLAN_CORE_ICON } from './icons.js';

export interface ConnectViewOptions {
  registry?: HostRegistry;
  onProfileConnected?: (profile: SavedHostProfile, token: string) => void;
  onSelectSavedHost?: (profile: SavedHostProfile) => void;
  initialMode?: 'token' | 'pair';
  sidecarAvailable?: boolean;
  onUseSidecar?: () => void;
}

interface PendingConnectSave {
  baseUrl: string;
  token: string;
  authKind: 'admin' | 'device';
  scope?: 'remote_desktop';
  deviceId?: string;
  deviceName?: string;
  hostId?: string;
  hostName?: string;
  localHostConfirmed?: boolean;
  capabilities?: SavedHostProfile['capabilities'];
  conflict: HostConflictKind;
}

export function renderConnect(
  root: HTMLElement,
  onConnected: (client: CoreClient) => void,
  message?: string,
  options: ConnectViewOptions = {},
): void {
  let mode: 'token' | 'pair' = options.initialMode ?? 'token';
  let urlValue = savedCoreUrl();
  let tokenValue = '';
  let localConfirmed = false;
  let pairBundleValue = '';
  let pairCodeValue = '';
  let pairDeviceName = 'Mac 桌面端';
  let busy = false;
  let committing = false;
  let errorText = message ?? '';
  let pendingConflict: PendingConnectSave | null = null;

  const isNonDefaultLoopback = (raw: string): boolean => {
    try {
      const l = isLoopbackEndpoint(normalizeEndpoint(raw));
      return l.loopback && !l.isDefaultLocalPort;
    } catch {
      return false;
    }
  };

  const commitRegistrySave = async (
    pending: PendingConnectSave,
    resolution: 'create' | 'update-existing' | 'replace-endpoint',
  ) => {
    if (committing || !options.registry || !options.onProfileConnected) return;
    committing = true;
    busy = true;
    errorText = '';
    render();
    try {
      let profile: SavedHostProfile;
      let oldAccountToCleanup: string | undefined;

      const commonFields = {
        baseUrl: pending.baseUrl,
        ...(pending.hostId ? { hostId: pending.hostId } : {}),
        ...(pending.hostName ? { hostName: pending.hostName } : {}),
        authKind: pending.authKind,
        ...(pending.authKind === 'device' && pending.scope ? { scope: pending.scope } : {}),
        ...(pending.authKind === 'device' && pending.deviceId ? { deviceId: pending.deviceId } : {}),
        ...(pending.authKind === 'device' && pending.deviceName ? { deviceName: pending.deviceName } : {}),
        ...(pending.authKind === 'admin' && pending.localHostConfirmed !== undefined ? { localHostConfirmed: pending.localHostConfirmed } : {}),
        ...(pending.capabilities ? { capabilities: pending.capabilities } : {}),
      };

      if (
        resolution === 'update-existing'
        && pending.conflict.kind === 'same_host_different_endpoint'
        && pending.conflict.existing.authKind === pending.authKind
      ) {
        const prev = pending.conflict.existing;
        const account = newKeychainAccount(pending.authKind, pending.baseUrl, pending.deviceId);
        if (prev.keychainAccount !== account) oldAccountToCleanup = prev.keychainAccount;
        profile = options.registry.upsertProfile({
          ...commonFields,
          id: prev.id,
          ...(prev.alias ? { alias: prev.alias } : {}),
          keychainAccount: account,
          replaceFields: true,
        });
      } else if (resolution === 'replace-endpoint' && pending.conflict.kind === 'same_endpoint_different_host') {
        const prev = pending.conflict.existing;
        const account = newKeychainAccount(pending.authKind, pending.baseUrl, pending.deviceId);
        if (prev.keychainAccount !== account) oldAccountToCleanup = prev.keychainAccount;
        profile = options.registry.upsertProfile({
          ...commonFields,
          id: prev.id,
          keychainAccount: account,
          replaceFields: true,
        });
      } else if (pending.conflict.kind === 'existing') {
        const prev = pending.conflict.profile;
        const account = pending.authKind === 'device'
          ? newKeychainAccount('device', pending.baseUrl, pending.deviceId)
          : prev.keychainAccount;
        if (prev.keychainAccount !== account) oldAccountToCleanup = prev.keychainAccount;
        profile = options.registry.upsertProfile({
          ...commonFields,
          id: prev.id,
          hostId: pending.hostId ?? prev.hostId,
          hostName: pending.hostName ?? prev.hostName,
          ...(prev.alias ? { alias: prev.alias } : {}),
          ...(pending.authKind === 'admin' && prev.forceRemote ? { forceRemote: prev.forceRemote } : {}),
          keychainAccount: account,
          replaceFields: true,
        });
      } else {
        const account = newKeychainAccount(pending.authKind, pending.baseUrl, pending.deviceId);
        profile = options.registry.upsertProfile({
          ...commonFields,
          keychainAccount: account,
        });
      }

      const saved = await options.registry.saveProfileCredential(profile.id, pending.token);
      if (oldAccountToCleanup) {
        await options.registry.deleteKeychainAccount(oldAccountToCleanup);
      }
      options.registry.setActiveId(saved.id);
      committing = false;
      options.onProfileConnected(saved, pending.token);
    } catch (failure) {
      errorText = (failure as Error).message || '保存主机配置失败';
      committing = false;
      busy = false;
      render();
    }
  };

  const render = () => {
    const savedHosts = options.registry?.list().filter(p => !p.revoked) ?? [];
    const dis = busy ? ' disabled' : '';
    const nonDefaultLoopback = mode === 'token' && isNonDefaultLoopback(urlValue);

    const savedStripHtml = savedHosts.length && options.onSelectSavedHost
      ? `<div class="connect-saved-hosts" aria-label="已保存的主机">
          ${savedHosts.map(p => `<button type="button" class="btn-line" data-connect-saved-id="${esc(p.id)}"${dis}>${esc(displayHostLabel(p))}</button>`).join('')}
        </div>`
      : '';

    const conflictHtml = pendingConflict
      ? pendingConflict.conflict.kind === 'same_host_different_endpoint'
        ? `<div class="hs-conflict" role="alert">
            <p class="hs-conflict-msg">该主机（${esc(pendingConflict.hostName || pendingConflict.hostId || '')}）已绑定在 <code>${esc(shortenEndpointLabel(pendingConflict.conflict.existing.baseUrl))}</code>。</p>
            <div class="hs-dialog-actions">
              <button type="button" class="${pendingConflict.conflict.existing.authKind === pendingConflict.authKind ? 'hs-btn-subtle' : 'hs-btn-accent'}" data-connect-conflict="create"${dis}>作为独立主机另存</button>
              ${pendingConflict.conflict.existing.authKind === pendingConflict.authKind
                ? `<button type="button" class="hs-btn-accent" data-connect-conflict="update"${dis}>更新原主机地址</button>`
                : ''}
            </div>
          </div>`
        : pendingConflict.conflict.kind === 'same_endpoint_different_host'
          ? `<div class="hs-conflict" role="alert">
              <p class="hs-conflict-msg">地址 <code>${esc(shortenEndpointLabel(pendingConflict.baseUrl))}</code> 返回了新的主机身份，确认替换原有绑定？</p>
              <div class="hs-dialog-actions">
                <button type="button" class="hs-btn-subtle" data-connect-conflict="cancel"${dis}>取消</button>
                <button type="button" class="hs-btn-danger" data-connect-conflict="replace"${dis}>确认替换</button>
              </div>
            </div>`
          : ''
      : '';

    const fieldsHtml = mode === 'token'
      ? `<label class="input"><span>核心地址</span><input name="url" required autocomplete="url" value="${esc(urlValue)}"${dis}></label>
        <label class="input"><span>管理员令牌</span><input name="token" type="password" placeholder="aos_…（已保存时可留空）" autocomplete="off"${dis}></label>
        ${nonDefaultLoopback ? `<label class="hs-check"><input type="checkbox" name="localHostConfirmed"${localConfirmed ? ' checked' : ''}${dis}><span>这是本机多实例核心（允许打开 Finder 与本机终端）</span></label>` : ''}`
      : `<label class="input"><span>远端配对串</span><input name="bundle" type="text" placeholder="armil-pair:v1:…（可选粘贴自动填充）" autocomplete="off" spellcheck="false" value="${esc(pairBundleValue)}"${dis}></label>
        <label class="input"><span>远端地址</span><input name="url" required autocomplete="url" placeholder="https://company-mac.ts.net" value="${esc(urlValue)}"${dis}></label>
        <label class="input"><span>8 位配对码</span><input name="code" type="password" required placeholder="XXXX-XXXX" autocomplete="off"${dis}></label>
        <label class="input"><span>当前 Mac 名称</span><input name="deviceName" type="text" required maxlength="64" value="${esc(pairDeviceName)}"${dis}></label>`;

    root.innerHTML = `<main class="connect-room">
      <form class="connect" novalidate>
        <div class="connect-call">
          ${ARMIL_PLAN_CORE_ICON}
          <span class="brand-name">Armil</span>
        </div>
        <div class="connect-body">
          <h1 class="connect-title">连接任务中心</h1>
          <div class="hs-seg" role="tablist" aria-label="连接方式">
            <button type="button" role="tab" class="hs-seg-btn${mode === 'token' ? ' is-active' : ''}" aria-selected="${mode === 'token' ? 'true' : 'false'}" data-connect-mode="token"${dis}>管理员令牌</button>
            <button type="button" role="tab" class="hs-seg-btn${mode === 'pair' ? ' is-active' : ''}" aria-selected="${mode === 'pair' ? 'true' : 'false'}" data-connect-mode="pair"${dis}>远端 Mac 配对码</button>
          </div>
          ${savedStripHtml}
          ${mode === 'token' ? `<p class="connect-text">核心是独立运行的进程（<code>pnpm start:center</code>）。令牌仅保存在${inTauri() ? ' macOS 钥匙串' : '内存里（浏览器调试模式）'}，已保存时可留空。</p>` : ''}
          ${fieldsHtml}
          <p class="plate-error" role="alert"${errorText ? '' : ' hidden'}>${esc(errorText)}</p>
          ${conflictHtml}
          ${!pendingConflict ? `<div class="compose-actions"><button class="btn-ink" type="submit"${dis}>${busy ? '连接中…' : (mode === 'pair' ? '配对并连接' : '连接')}</button>${options.sidecarAvailable && options.onUseSidecar ? `<button class="btn-line" type="button" data-connect-use-sidecar${dis}>使用内置本机核心</button>` : ''}</div>` : ''}
        </div>
      </form>
    </main>`;

    const form = root.querySelector<HTMLFormElement>('form')!;
    // 秘密草稿仅通过 DOM 属性恢复，绝不写入 HTML value 属性
    if (mode === 'token' && tokenValue) {
      const tokInput = form.querySelector<HTMLInputElement>('input[name="token"]');
      if (tokInput) tokInput.value = tokenValue;
    } else if (mode === 'pair' && pairCodeValue) {
      const codeInput = form.querySelector<HTMLInputElement>('input[name="code"]');
      if (codeInput) codeInput.value = pairCodeValue;
    }

    const focusEl = mode === 'token'
      ? form.querySelector<HTMLInputElement>('input[name=token]')
      : form.querySelector<HTMLInputElement>('input[name=bundle]');
    focusEl?.focus();

    form.addEventListener('click', event => {
      if (busy) return;
      const target = event.target as HTMLElement | null;
      const modeBtn = target?.closest<HTMLElement>('[data-connect-mode]');
      if (modeBtn) {
        const next = modeBtn.dataset.connectMode === 'pair' ? 'pair' : 'token';
        if (next !== mode) {
          mode = next;
          errorText = '';
          pendingConflict = null;
          if (mode === 'pair' && urlValue === 'http://127.0.0.1:7420') urlValue = '';
          if (mode === 'token' && !urlValue) urlValue = savedCoreUrl();
          render();
        }
        return;
      }
      const conflictBtn = target?.closest<HTMLElement>('[data-connect-conflict]');
      if (conflictBtn && pendingConflict) {
        const act = conflictBtn.dataset.connectConflict;
        if (act === 'cancel') { pendingConflict = null; render(); }
        else if (act === 'create') void commitRegistrySave(pendingConflict, 'create');
        else if (act === 'update') void commitRegistrySave(pendingConflict, 'update-existing');
        else if (act === 'replace') void commitRegistrySave(pendingConflict, 'replace-endpoint');
        return;
      }
      const sidecarBtn = target?.closest<HTMLElement>('[data-connect-use-sidecar]');
      if (sidecarBtn && options.onUseSidecar) {
        options.onUseSidecar();
        return;
      }
      const savedBtn = target?.closest<HTMLElement>('[data-connect-saved-id]');
      if (savedBtn && options.onSelectSavedHost && options.registry) {
        const prof = options.registry.get(savedBtn.dataset.connectSavedId ?? '');
        if (prof) options.onSelectSavedHost(prof);
      }
    });

    form.addEventListener('input', event => {
      const el = event.target as HTMLInputElement | null;
      if (!el) return;
      if (el.name === 'url') {
        const hadNonDefault = mode === 'token' && isNonDefaultLoopback(urlValue);
        urlValue = el.value;
        const hasNonDefault = mode === 'token' && isNonDefaultLoopback(urlValue);
        if (hadNonDefault !== hasNonDefault) {
          render();
          const urlInput = root.querySelector<HTMLInputElement>('input[name="url"]');
          urlInput?.focus();
          if (urlInput) urlInput.setSelectionRange(urlInput.value.length, urlInput.value.length);
        }
      } else if (el.name === 'token') tokenValue = el.value;
      else if (el.name === 'code') pairCodeValue = el.value;
      else if (el.name === 'deviceName') pairDeviceName = el.value;
      else if (el.name === 'bundle') {
        pairBundleValue = el.value;
        const parsed = parsePairingBundle(el.value);
        if (parsed) {
          urlValue = parsed.endpoint;
          pairCodeValue = parsed.code;
          const epInput = form.querySelector<HTMLInputElement>('input[name="url"]');
          const codeInput = form.querySelector<HTMLInputElement>('input[name="code"]');
          if (epInput) epInput.value = parsed.endpoint;
          if (codeInput) codeInput.value = parsed.code;
        }
      }
    });

    form.addEventListener('change', event => {
      const el = event.target as HTMLInputElement | null;
      if (el?.name === 'localHostConfirmed') localConfirmed = el.checked;
    });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const data = new FormData(form);
      const rawUrl = String(data.get('url') ?? '').trim();
      if (!rawUrl) {
        errorText = '请填写核心地址。';
        render();
        return;
      }

      if (mode === 'pair') {
        busy = true;
        errorText = '';
        pendingConflict = null;
        render();
        try {
          const code = String(data.get('code') ?? '').trim();
          const deviceName = String(data.get('deviceName') ?? '').trim() || 'Mac 桌面端';
          const redeemed = await redeemRemoteDesktopPairing({ endpoint: rawUrl, code, deviceName });
          const endpoint = normalizeEndpoint(rawUrl);
          if (options.registry && options.onProfileConnected) {
            const conflict = options.registry.detectConflict({
              baseUrl: endpoint,
              hostId: redeemed.hostId,
              authKind: 'device',
              deviceId: redeemed.deviceId,
            });
            const pending: PendingConnectSave = {
              baseUrl: endpoint,
              token: redeemed.token,
              authKind: 'device',
              scope: 'remote_desktop',
              deviceId: redeemed.deviceId,
              deviceName: redeemed.deviceName,
              hostId: redeemed.hostId,
              hostName: redeemed.hostName,
              capabilities: { multiHost: true, remoteDesktopPairing: true, mobilePairing: true, keepAwake: true, pushRelay: true },
              conflict,
            };
            if (conflict.kind === 'same_host_different_endpoint' || conflict.kind === 'same_endpoint_different_host') {
              pendingConflict = pending;
              busy = false;
              render();
              return;
            }
            await commitRegistrySave(pending, 'create');
          } else {
            await saveToken(endpoint, redeemed.token);
            rememberCoreUrl(endpoint);
            onConnected(new CoreClient(endpoint, redeemed.token));
          }
        } catch (failure) {
          errorText = (failure as Error).message || '配对失败';
          busy = false;
          render();
        }
        return;
      }

      // 管理员令牌直连模式
      let url: string;
      try {
        url = normalizeEndpoint(rawUrl);
      } catch (err) {
        errorText = (err as Error).message;
        render();
        return;
      }
      let token = String(data.get('token') ?? '').trim();
      busy = true;
      errorText = '';
      pendingConflict = null;
      render();
      try {
        // P0-01 / P1-01：手动连接绝不读取或复用内置 Sidecar 的 `sidecar:default` 保留槽位
        const existingProfile = options.registry?.findExternalByBaseUrl(url, 'admin');
        const reusedSavedToken = !token;
        if (reusedSavedToken) {
          token = existingProfile
            ? ((await options.registry!.loadProfileCredential(existingProfile.id)) ?? '')
            : ((await loadToken(url)) ?? '');
        }
        if (!token) throw new Error('这个核心尚未保存令牌，请填写首次启动时显示的管理员令牌。');
        const client = new CoreClient(url, token);
        const health = await client.healthInfo();
        if (!health?.ok) throw new Error(`连不上 ${url}，请确认核心已启动（pnpm start:center）`);
        // P0-01 Path B：无论复用旧令牌还是手填令牌，均统一执行端口冲突核验（禁止向运行中的内置 Sidecar 端口发送外部令牌）
        const check = validateEndpointIdentityBeforeAuth({
          baseUrl: url,
          ...(reusedSavedToken ? { expectedHostId: existingProfile?.hostId } : {}),
          isManagedSidecar: false,
          requireBoundHostId: reusedSavedToken,
          health,
        });
        if (!check.ok) throw new Error(check.reason);
        let who: AuthWhoAmIResponse | null = null;
        try {
          who = await client.whoami();
        } catch (err) {
          if ((err as { status?: number }).status === 404) {
            await client.projects();
          } else {
            throw err;
          }
        }
        if (who && who.kind !== 'admin') {
          throw new Error('此处仅支持管理员令牌；远端 Mac 设备请切换至「远端 Mac 配对码」接入。');
        }
        if (options.registry && options.onProfileConnected) {
          const loop = isLoopbackEndpoint(url);
          const hostId = who?.hostId || health.hostId;
          const hostName = who?.hostName;
          const conflict = options.registry.detectConflict({
            baseUrl: url,
            hostId,
            authKind: 'admin',
          });
          const pending: PendingConnectSave = {
            baseUrl: url,
            token,
            authKind: 'admin',
            hostId,
            hostName,
            localHostConfirmed: loop.loopback ? (loop.isDefaultLocalPort || localConfirmed) : false,
            ...(health.capabilities ? {
              capabilities: {
                mobilePairing: health.capabilities.mobilePairing,
                keepAwake: health.capabilities.keepAwake,
                pushRelay: health.capabilities.pushRelay,
                multiHost: health.capabilities.multiHost,
                remoteDesktopPairing: health.capabilities.remoteDesktopPairing,
                coreRestart: health.capabilities.coreRestart,
              },
            } : {}),
            conflict,
          };
          if (conflict.kind === 'same_host_different_endpoint' || conflict.kind === 'same_endpoint_different_host') {
            pendingConflict = pending;
            busy = false;
            render();
            return;
          }
          await commitRegistrySave(pending, 'create');
        } else {
          await saveToken(url, token);
          rememberCoreUrl(url);
          onConnected(client);
        }
      } catch (failure) {
        errorText = failure instanceof AuthError
          ? '令牌不正确或已被吊销。用 pnpm center:token rotate 重新生成。'
          : (failure as Error).message;
        busy = false;
        render();
      }
    });
  };

  render();
}
