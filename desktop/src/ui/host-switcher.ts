/**
 * 桌面端多主机切换器与「添加远端 Mac」弹层（MH-DESK-02）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 90/10 中性灰 + 单一强调色（--accent / --accent-soft）；
 * - Geist / Geist Mono 14/16/18px；4px 整数倍栅格与 1.5x 留白；
 * - 扁平单层结构（无嵌套盒、无冗余分割线、无副标题解释文案）；
 * - 次要操作按钮按意图显现（悬停或键盘聚焦）；
 * - 严禁 window.confirm / alert / prompt，全部危险动作采用行内确认。
 */
import { CoreClient, type AuthWhoAmIResponse, type HealthCapabilitiesResponse } from '../api.js';
import {
  displayHostLabel,
  HostRegistry,
  isLoopbackEndpoint,
  newKeychainAccount,
  normalizeEndpoint,
  parsePairingBundle,
  probeEndpointHealth,
  redeemRemoteDesktopPairing,
  shortenEndpointLabel,
  validateEndpointIdentityBeforeAuth,
  type HostConflictKind,
  type HostProbeResult,
  type SavedHostProfile,
} from '../hosts.js';
import { getSidecarCoreStatus } from '../sidecar-core.js';
import { AuthError } from '../sse.js';
import { esc } from './dom.js';

export interface HostSwitcherOptions {
  container: HTMLElement;
  registry: HostRegistry;
  activeProfileId?: string;
  sidecarAvailable?: boolean;
  onSelectHost: (profile: SavedHostProfile) => void;
  onOpenAddRemote: () => void;
  onUseSidecar?: () => void;
  onProfileRemoved?: (profileId: string, wasActive: boolean) => void;
  onProfileRenamed?: (profile: SavedHostProfile) => void;
}

export class HostSwitcherController {
  private readonly container: HTMLElement;
  private readonly registry: HostRegistry;
  private activeProfileId: string | undefined;
  private readonly sidecarAvailable: boolean;
  private readonly onSelectHost: (profile: SavedHostProfile) => void;
  private readonly onOpenAddRemote: () => void;
  private readonly onUseSidecar?: () => void;
  private readonly onProfileRemoved?: (profileId: string, wasActive: boolean) => void;
  private readonly onProfileRenamed?: (profile: SavedHostProfile) => void;

  private probes = new Map<string, HostProbeResult>();
  private probingIds = new Set<string>();
  private probeSeq = 0;
  private renamingId = '';
  private renameDraft = '';
  private confirmRemoveId = '';
  private busy = false;
  private destroyed = false;

  private readonly handleClick = (event: Event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-hs-act]');
    if (!btn || this.busy) return;
    event.stopPropagation();
    const act = btn.dataset.hsAct;
    const id = btn.dataset.hostId ?? '';
    if (act === 'add-remote') {
      this.onOpenAddRemote();
      return;
    }
    if (act === 'use-sidecar') {
      this.onUseSidecar?.();
      return;
    }
    if (act === 'select' && id) {
      if (id === this.activeProfileId || this.renamingId === id || this.confirmRemoveId === id) return;
      const profile = this.registry.get(id);
      if (profile) this.onSelectHost(profile);
      return;
    }
    if (act === 'arm-rename' && id) {
      const profile = this.registry.get(id);
      if (!profile) return;
      this.confirmRemoveId = '';
      this.renamingId = id;
      this.renameDraft = profile.alias ?? profile.hostName ?? '';
      this.render();
      const input = this.container.querySelector<HTMLInputElement>('[data-hs-rename-input]');
      input?.focus();
      input?.select();
      return;
    }
    if (act === 'cancel-rename') {
      this.renamingId = '';
      this.renameDraft = '';
      this.render();
      return;
    }
    if (act === 'arm-remove' && id) {
      this.renamingId = '';
      this.confirmRemoveId = id;
      this.render();
      return;
    }
    if (act === 'cancel-remove') {
      this.confirmRemoveId = '';
      this.render();
      return;
    }
    if (act === 'confirm-remove' && id) {
      void this.removeHost(id);
    }
  };

  private readonly handleSubmit = (event: Event) => {
    const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('[data-hs-rename-form]');
    if (!form) return;
    event.preventDefault();
    event.stopPropagation();
    const id = form.dataset.hostId ?? this.renamingId;
    const input = form.querySelector<HTMLInputElement>('[data-hs-rename-input]');
    if (!id || !input) return;
    const updated = this.registry.renameProfile(id, input.value);
    this.renamingId = '';
    this.renameDraft = '';
    this.render();
    if (updated) this.onProfileRenamed?.(updated);
  };

  private readonly handleKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && (this.renamingId || this.confirmRemoveId)) {
      event.stopPropagation();
      this.renamingId = '';
      this.confirmRemoveId = '';
      this.render();
    }
  };

  constructor(options: HostSwitcherOptions) {
    this.container = options.container;
    this.registry = options.registry;
    this.activeProfileId = options.activeProfileId;
    this.sidecarAvailable = Boolean(options.sidecarAvailable);
    this.onSelectHost = options.onSelectHost;
    this.onOpenAddRemote = options.onOpenAddRemote;
    this.onUseSidecar = options.onUseSidecar;
    this.onProfileRemoved = options.onProfileRemoved;
    this.onProfileRenamed = options.onProfileRenamed;
    this.container.addEventListener('click', this.handleClick);
    this.container.addEventListener('submit', this.handleSubmit);
    this.container.addEventListener('keydown', this.handleKeydown);
    this.render();
  }

  setActiveProfileId(profileId: string | undefined): void {
    this.activeProfileId = profileId;
    this.render();
  }

  refresh(): void {
    this.render();
  }

  /** 浮层展开时触发：并发轻探其他已保存主机（本机 2s / 远端 HTTPS 6s 超时），绝不干扰当前激活主机 */
  onPopoverOpen(): void {
    const seq = ++this.probeSeq;
    const others = this.registry.list().filter(p => p.id !== this.activeProfileId);
    if (others.length === 0) {
      this.probingIds.clear();
      this.render();
      return;
    }
    this.probingIds = new Set(others.filter(p => !p.revoked).map(p => p.id));
    // 重新展开浮层时清除旧的 offline/超时缓存，让界面立即反馈「检测中…」而不是卡在旧状态
    for (const id of this.probingIds) {
      const prev = this.probes.get(id);
      if (prev?.status === 'offline') this.probes.delete(id);
    }
    this.render();
    void this.registry.probeOtherHosts(this.activeProfileId, {
      getSidecarStatus: getSidecarCoreStatus,
    }).then(results => {
      if (this.destroyed || seq !== this.probeSeq) return;
      this.probes = results;
      this.probingIds.clear();
      this.render();
    }).catch(() => {
      if (this.destroyed || seq !== this.probeSeq) return;
      this.probingIds.clear();
      this.render();
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.probeSeq++;
    this.container.removeEventListener('click', this.handleClick);
    this.container.removeEventListener('submit', this.handleSubmit);
    this.container.removeEventListener('keydown', this.handleKeydown);
  }

  private async removeHost(profileId: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    const wasActive = profileId === this.activeProfileId;
    try {
      await this.registry.removeProfile(profileId, { tryRemoteUnpair: true, timeoutMs: 2000 });
      this.confirmRemoveId = '';
      this.probes.delete(profileId);
      if (!this.destroyed) {
        this.busy = false;
        this.render();
        this.onProfileRemoved?.(profileId, wasActive);
      }
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  render(): void {
    if (this.destroyed) return;
    const profiles = this.registry.list();
    const rowsHtml = profiles.map(profile => {
      const isActive = profile.id === this.activeProfileId;
      const probe = this.probes.get(profile.id);
      const isProbingRow = !isActive && this.probingIds.has(profile.id);
      const label = displayHostLabel(profile);
      const shortUrl = shortenEndpointLabel(profile.baseUrl);
      const isRevoked = Boolean(profile.revoked || probe?.status === 'revoked');
      const isOffline = !isActive && !isRevoked && !isProbingRow && probe?.status === 'offline';

      let dotClass = 'hs-dot';
      if (isActive) dotClass += ' is-active';
      else if (isRevoked || isOffline) dotClass += ' is-hollow';
      else if (probe?.status === 'online') dotClass += ' is-online';

      let stateText = '';
      let stateClass = '';
      let stateTitle = '';
      if (isRevoked) {
        stateText = '已吊销';
        stateTitle = probe?.error || '该主机凭据已吊销';
      } else if (isActive) {
        stateText = profile.authKind === 'device' ? '远端' : profile.managedSidecar ? '内置' : '当前';
        stateClass = 'is-active';
      } else if (profile.managedSidecar) {
        stateText = isProbingRow
          ? '内置 · 检测中…'
          : probe?.status === 'online'
            ? '内置'
            : '内置 · 点击启动';
      } else if (isProbingRow && probe?.status !== 'online') {
        stateText = '检测中…';
      } else if (probe?.status === 'online') {
        stateText = probe.latencyMs !== undefined ? `${probe.latencyMs}ms` : '在线';
      } else if (probe?.status === 'offline') {
        if (probe.errorKind === 'timeout') {
          stateText = '超时';
          stateTitle = '连接超时，点击仍可尝试连接';
        } else if (probe.errorKind === 'keychain') {
          stateText = '需授权';
          stateTitle = probe.error || '无法读取钥匙串凭据';
        } else {
          stateText = '离线';
          stateTitle = probe.error || '当前无法连接该主机';
        }
      }

      const rawAttention = probe?.summary?.attentionCount;
      const attentionCount = !isActive && typeof rawAttention === 'number' && Number.isFinite(rawAttention) && rawAttention > 0
        ? Math.floor(rawAttention)
        : 0;
      const attentionHtml = attentionCount > 0
        ? `<span class="hs-badge" data-host-attention aria-label="${attentionCount} 项待处理">${attentionCount}</span>`
        : '';

      if (this.renamingId === profile.id) {
        return `<div class="hs-row is-editing" data-host-row="${esc(profile.id)}">
          <form class="hs-inline-form" data-hs-rename-form data-host-id="${esc(profile.id)}">
            <input class="hs-inline-input" data-hs-rename-input type="text" maxlength="40" value="${esc(this.renameDraft)}" placeholder="${esc(profile.hostName || shortUrl)}" aria-label="主机显示名" />
            <div class="hs-inline-actions">
              <button type="button" class="hs-btn-ghost" data-hs-act="cancel-rename">取消</button>
              <button type="submit" class="hs-btn-accent">保存</button>
            </div>
          </form>
        </div>`;
      }

      if (this.confirmRemoveId === profile.id) {
        const actionLabel = profile.authKind === 'device' ? '确认解绑' : '确认移除';
        return `<div class="hs-row is-confirming" data-host-row="${esc(profile.id)}" role="alert">
          <span class="hs-confirm-text">${esc(label)}</span>
          <div class="hs-inline-actions">
            <button type="button" class="hs-btn-ghost" data-hs-act="cancel-remove"${this.busy ? ' disabled' : ''}>取消</button>
            <button type="button" class="hs-btn-danger" data-hs-act="confirm-remove" data-host-id="${esc(profile.id)}"${this.busy ? ' disabled' : ''}>${actionLabel}</button>
          </div>
        </div>`;
      }

      const removeLabel = profile.authKind === 'device' ? '解绑' : '移除';
      const metaHtml = `<span class="hs-row-meta">
            <span class="hs-row-url" title="${esc(shortUrl)}">${esc(shortUrl)}</span>
            ${stateText ? `<span class="hs-row-sep" aria-hidden="true">·</span><span class="hs-row-state${stateClass ? ` ${stateClass}` : ''}" data-host-state${stateTitle ? ` title="${esc(stateTitle)}"` : ''}>${esc(stateText)}</span>` : ''}
          </span>`;
      return `<div class="hs-row${isActive ? ' is-active' : ''}${isRevoked ? ' is-revoked' : ''}" data-host-row="${esc(profile.id)}">
        <button type="button" class="hs-row-hit" data-hs-act="select" data-host-id="${esc(profile.id)}" aria-current="${isActive ? 'true' : 'false'}"${stateTitle ? ` title="${esc(stateTitle)}"` : ''}>
          <span class="${dotClass}" aria-hidden="true"></span>
          <span class="hs-row-body">
            <span class="hs-row-name" title="${esc(label)}">${esc(label)}</span>
            ${metaHtml}
          </span>
        </button>
        ${attentionHtml}
        <span class="hs-row-reveal">
          <button type="button" class="hs-btn-ghost" data-hs-act="arm-rename" data-host-id="${esc(profile.id)}" aria-label="重命名 ${esc(label)}">重命名</button>
          ${profiles.length > 1 || !isActive ? `<button type="button" class="hs-btn-ghost" data-hs-act="arm-remove" data-host-id="${esc(profile.id)}" aria-label="${removeLabel} ${esc(label)}">${removeLabel}</button>` : ''}
        </span>
      </div>`;
    }).join('');

    const hasSidecarProfile = profiles.some(p => p.managedSidecar);
    const sidecarActionHtml = this.sidecarAvailable && this.onUseSidecar && !hasSidecarProfile
      ? '<button type="button" class="cockpit-menu-row hs-add-btn" data-hs-act="use-sidecar" data-open-use-sidecar>启用内置本机核心</button>'
      : '';
    this.container.innerHTML = `<div class="hs-list" data-host-list role="group" aria-label="已保存的主机">
      ${rowsHtml}
      ${sidecarActionHtml}
      <button type="button" class="cockpit-menu-row hs-add-btn" data-hs-act="add-remote" data-open-add-remote-host>添加远端 Mac…</button>
    </div>`;
  }
}

export interface AddRemoteHostDialogOptions {
  registry: HostRegistry;
  defaultDeviceName?: string;
  initialMode?: 'pair' | 'token';
  initialEndpoint?: string;
  fetchImpl?: typeof fetch;
  onConnected: (profile: SavedHostProfile, token: string) => void;
  onClose?: () => void;
}

interface PendingHostSave {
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

/**
 * 「添加远端 Mac」模态弹层（圆角 24px、内边距 36px，双段切换「配对码接入 | 管理员令牌」，零标语解释文案）。
 */
export function openAddRemoteHostDialog(options: AddRemoteHostDialogOptions): { close(): void; dialog: HTMLDialogElement } {
  const fetchFn = options.fetchImpl ?? fetch;
  const dialog = document.createElement('dialog');
  dialog.className = 'hs-dialog';
  dialog.setAttribute('aria-label', '添加远端 Mac');

  let mode: 'pair' | 'token' = options.initialMode ?? 'pair';
  let busy = false;
  let committing = false;
  let errorText = '';
  let pairBundleRaw = '';
  let pairEndpoint = options.initialEndpoint ?? '';
  let pairCode = '';
  let pairDeviceName = options.defaultDeviceName || 'Mac 桌面端';
  let tokenEndpoint = options.initialEndpoint ?? '';
  let tokenValue = '';
  let tokenLocalConfirmed = false;
  let pendingConflict: PendingHostSave | null = null;

  const close = () => {
    try { dialog.close(); } catch { /* ignore */ }
    dialog.remove();
    options.onClose?.();
  };

  const commitSave = async (
    pending: PendingHostSave,
    resolution: 'create' | 'update-existing' | 'replace-endpoint',
  ) => {
    if (committing) return;
    committing = true;
    busy = true;
    errorText = '';
    render();
    try {
      let profile: SavedHostProfile;
      let oldAccountToCleanup: string | undefined;
      let oldDeviceTokenForUnpair: { baseUrl: string; token: string } | undefined;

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
        if (prev.authKind === 'device' && !prev.revoked) {
          const prevTok = await options.registry.loadProfileCredential(prev.id).catch(() => undefined);
          if (prevTok && prevTok !== pending.token) {
            oldDeviceTokenForUnpair = { baseUrl: prev.baseUrl, token: prevTok };
          }
        }
        if (prev.keychainAccount !== account) {
          oldAccountToCleanup = prev.keychainAccount;
        }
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
        if (prev.keychainAccount !== account) {
          oldAccountToCleanup = prev.keychainAccount;
        }
        profile = options.registry.upsertProfile({
          ...commonFields,
          id: prev.id,
          keychainAccount: account,
          replaceFields: true,
        });
      } else if (resolution !== 'create' || pending.conflict.kind === 'existing') {
        if (pending.conflict.kind === 'existing') {
          const prev = pending.conflict.profile;
          const account = pending.authKind === 'device'
            ? newKeychainAccount('device', pending.baseUrl, pending.deviceId)
            : prev.keychainAccount;
          if (prev.keychainAccount !== account) {
            oldAccountToCleanup = prev.keychainAccount;
          }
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
      } else {
        const account = newKeychainAccount(pending.authKind, pending.baseUrl, pending.deviceId);
        profile = options.registry.upsertProfile({
          ...commonFields,
          keychainAccount: account,
        });
      }

      // 先落盘新钥匙串凭据，成功后再尽力解绑旧地址并清理旧钥匙串槽
      const saved = await options.registry.saveProfileCredential(profile.id, pending.token);
      if (oldDeviceTokenForUnpair) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2000);
        try {
          await fetchFn(`${oldDeviceTokenForUnpair.baseUrl}/api/v1/auth/devices/me`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${oldDeviceTokenForUnpair.token}` },
            redirect: 'error',
            signal: ac.signal,
          });
        } catch { /* 旧地址离线/超时不阻断更新 */ } finally {
          clearTimeout(timer);
        }
      }
      if (oldAccountToCleanup) {
        await options.registry.deleteKeychainAccount(oldAccountToCleanup);
      }
      options.registry.setActiveId(saved.id);
      committing = false;
      close();
      options.onConnected(saved, pending.token);
    } catch (error) {
      errorText = (error as Error).message || '保存主机配置失败';
      committing = false;
      busy = false;
      render();
    }
  };

  const handlePairSubmit = async () => {
    busy = true;
    errorText = '';
    pendingConflict = null;
    render();
    try {
      const redeemed = await redeemRemoteDesktopPairing({
        endpoint: pairEndpoint,
        code: pairCode,
        deviceName: pairDeviceName,
      }, { fetchImpl: fetchFn });
      const endpoint = normalizeEndpoint(pairEndpoint);
      const conflict = options.registry.detectConflict({
        baseUrl: endpoint,
        hostId: redeemed.hostId,
        authKind: 'device',
        deviceId: redeemed.deviceId,
      });
      const pending: PendingHostSave = {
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
      await commitSave(pending, 'create');
    } catch (error) {
      errorText = (error as Error).message || '配对失败';
      busy = false;
      render();
    }
  };

  const handleTokenSubmit = async () => {
    busy = true;
    errorText = '';
    pendingConflict = null;
    render();
    try {
      const endpoint = normalizeEndpoint(tokenEndpoint);
      // P0-01 / P1-01：手动添加外部核心绝不复用内置 Sidecar 的 `sidecar:default` 保留槽位
      const existingSame = options.registry.findExternalByBaseUrl(endpoint, 'admin');
      let token = tokenValue.trim();
      const reusedSavedToken = !token && Boolean(existingSame);
      if (reusedSavedToken && existingSame) {
        token = (await options.registry.loadProfileCredential(existingSame.id)) ?? '';
      }
      if (!token) {
        throw new Error('该地址尚未保存管理员令牌，请先填写令牌');
      }
      const healthProbe = await probeEndpointHealth(endpoint, { fetchImpl: fetchFn });
      if (!healthProbe.ok) {
        throw new Error(`无法连接 ${shortenEndpointLabel(endpoint)}（HTTP ${healthProbe.status}）`);
      }
      // P0-01 Path B：无论复用旧令牌还是手填令牌，均统一执行端口冲突核验（禁止向运行中的内置 Sidecar 端口发送外部令牌）
      const check = validateEndpointIdentityBeforeAuth({
        baseUrl: endpoint,
        ...(reusedSavedToken ? { expectedHostId: existingSame?.hostId } : {}),
        isManagedSidecar: false,
        requireBoundHostId: reusedSavedToken,
        health: healthProbe.health,
      });
      if (!check.ok) throw new Error(check.reason);
      const client = new CoreClient(endpoint, token);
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
        throw new Error('此处仅支持管理员令牌；远端配对请切换至「配对码接入」');
      }
      const loop = isLoopbackEndpoint(endpoint);
      const localConfirmed = loop.loopback ? (loop.isDefaultLocalPort || tokenLocalConfirmed) : false;
      const hostId = who?.hostId || healthProbe.health?.hostId;
      const hostName = who?.hostName;
      const conflict = options.registry.detectConflict({
        baseUrl: endpoint,
        hostId,
        authKind: 'admin',
      });
      const health: HealthCapabilitiesResponse | null = healthProbe.health;
      const pending: PendingHostSave = {
        baseUrl: endpoint,
        token,
        authKind: 'admin',
        hostId,
        hostName,
        localHostConfirmed: localConfirmed,
        ...(health?.capabilities ? {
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
      await commitSave(pending, 'create');
    } catch (error) {
      errorText = error instanceof AuthError
        ? '令牌不正确或已被吊销。请在目标 Mac 检查或重新生成令牌。'
        : ((error as Error).message || '连接失败');
      busy = false;
      render();
    }
  };

  const render = () => {
    const dis = busy ? ' disabled' : '';
    const tokenLoop = (() => {
      try { return isLoopbackEndpoint(normalizeEndpoint(tokenEndpoint)); } catch { return { loopback: false, isDefaultLocalPort: false, port: null }; }
    })();
    const showNonDefaultLoopCheck = mode === 'token' && tokenLoop.loopback && !tokenLoop.isDefaultLocalPort;

    const conflictHtml = pendingConflict
      ? pendingConflict.conflict.kind === 'same_host_different_endpoint'
        ? `<div class="hs-conflict" role="alert">
            <p class="hs-conflict-msg">该主机（${esc(pendingConflict.hostName || pendingConflict.hostId || '')}）已绑定在 <code>${esc(shortenEndpointLabel(pendingConflict.conflict.existing.baseUrl))}</code>。</p>
            <div class="hs-dialog-actions">
              <button type="button" class="${pendingConflict.conflict.existing.authKind === pendingConflict.authKind ? 'hs-btn-subtle' : 'hs-btn-accent'}" data-dlg-act="conflict-create"${dis}>作为独立主机另存</button>
              ${pendingConflict.conflict.existing.authKind === pendingConflict.authKind
                ? `<button type="button" class="hs-btn-accent" data-dlg-act="conflict-update"${dis}>更新原主机地址</button>`
                : ''}
            </div>
          </div>`
        : pendingConflict.conflict.kind === 'same_endpoint_different_host'
          ? `<div class="hs-conflict" role="alert">
              <p class="hs-conflict-msg">地址 <code>${esc(shortenEndpointLabel(pendingConflict.baseUrl))}</code> 返回了新的主机身份，确认替换原有绑定？</p>
              <div class="hs-dialog-actions">
                <button type="button" class="hs-btn-subtle" data-dlg-act="conflict-cancel"${dis}>取消</button>
                <button type="button" class="hs-btn-danger" data-dlg-act="conflict-replace"${dis}>确认替换</button>
              </div>
            </div>`
          : ''
      : '';

    const formBody = mode === 'pair'
      ? `<label class="hs-field">
          <span class="hs-label">远端配对串（可选粘贴自动填充）</span>
          <input class="hs-input hs-mono" name="bundle" type="text" autocomplete="off" spellcheck="false" placeholder="armil-pair:v1:…" value="${esc(pairBundleRaw)}"${dis} />
        </label>
        <label class="hs-field">
          <span class="hs-label">远端地址</span>
          <input class="hs-input hs-mono" name="endpoint" type="url" required autocomplete="url" spellcheck="false" placeholder="https://company-mac.ts.net" value="${esc(pairEndpoint)}"${dis} />
        </label>
        <label class="hs-field">
          <span class="hs-label">8 位配对码</span>
          <input class="hs-input hs-mono" name="code" type="password" required autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX"${dis} />
        </label>
        <label class="hs-field">
          <span class="hs-label">当前 Mac 名称</span>
          <input class="hs-input" name="deviceName" type="text" required maxlength="64" value="${esc(pairDeviceName)}"${dis} />
        </label>`
      : `<label class="hs-field">
          <span class="hs-label">核心地址</span>
          <input class="hs-input hs-mono" name="endpoint" type="url" required autocomplete="url" spellcheck="false" placeholder="https://company-mac.ts.net 或 http://127.0.0.1:7420" value="${esc(tokenEndpoint)}"${dis} />
        </label>
        <label class="hs-field">
          <span class="hs-label">管理员令牌</span>
          <input class="hs-input hs-mono" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="aos_…（已保存时可留空）"${dis} />
        </label>
        ${showNonDefaultLoopCheck ? `<label class="hs-check">
          <input type="checkbox" name="localHostConfirmed"${tokenLocalConfirmed ? ' checked' : ''}${dis} />
          <span>这是本机多实例核心（允许打开 Finder 与本机终端）</span>
        </label>` : ''}`;

    dialog.innerHTML = `<div class="hs-dialog-box">
      <div class="hs-dialog-head">
        <h2 class="hs-dialog-title">添加远端 Mac</h2>
        <button type="button" class="hs-btn-ghost" data-dlg-act="close"${dis}>关闭</button>
      </div>
      <div class="hs-seg" role="tablist" aria-label="接入方式">
        <button type="button" role="tab" class="hs-seg-btn${mode === 'pair' ? ' is-active' : ''}" aria-selected="${mode === 'pair' ? 'true' : 'false'}" data-dlg-mode="pair"${dis}>配对码接入</button>
        <button type="button" role="tab" class="hs-seg-btn${mode === 'token' ? ' is-active' : ''}" aria-selected="${mode === 'token' ? 'true' : 'false'}" data-dlg-mode="token"${dis}>管理员令牌</button>
      </div>
      <form class="hs-dialog-form" data-hs-add-form novalidate>
        ${formBody}
        ${errorText ? `<p class="hs-error" role="alert">${esc(errorText)}</p>` : ''}
        ${conflictHtml}
        ${!pendingConflict ? `<div class="hs-dialog-actions">
          <button type="button" class="hs-btn-subtle" data-dlg-act="close"${dis}>取消</button>
          <button type="submit" class="hs-btn-accent"${dis}>${busy ? '连接中…' : (mode === 'pair' ? '配对并切换' : '连接并切换')}</button>
        </div>` : ''}
      </form>
    </div>`;

    // 秘密草稿仅通过 DOM 属性恢复，绝不写入 HTML value 属性
    if (mode === 'pair' && pairCode) {
      const codeInput = dialog.querySelector<HTMLInputElement>('input[name="code"]');
      if (codeInput) codeInput.value = pairCode;
    } else if (mode === 'token' && tokenValue) {
      const tokInput = dialog.querySelector<HTMLInputElement>('input[name="token"]');
      if (tokInput) tokInput.value = tokenValue;
    }
  };

  dialog.addEventListener('click', event => {
    if (busy) return;
    const target = (event.target as HTMLElement | null);
    if (target === dialog) { close(); return; }
    const modeBtn = target?.closest<HTMLElement>('[data-dlg-mode]');
    if (modeBtn) {
      const next = modeBtn.dataset.dlgMode === 'token' ? 'token' : 'pair';
      if (next !== mode) {
        mode = next;
        errorText = '';
        pendingConflict = null;
        render();
      }
      return;
    }
    const actBtn = target?.closest<HTMLElement>('[data-dlg-act]');
    if (!actBtn) return;
    const act = actBtn.dataset.dlgAct;
    if (act === 'close') { close(); return; }
    if (act === 'conflict-cancel') { pendingConflict = null; render(); return; }
    if (act === 'conflict-create' && pendingConflict) { void commitSave(pendingConflict, 'create'); return; }
    if (act === 'conflict-update' && pendingConflict) { void commitSave(pendingConflict, 'update-existing'); return; }
    if (act === 'conflict-replace' && pendingConflict) { void commitSave(pendingConflict, 'replace-endpoint'); return; }
  });

  dialog.addEventListener('input', event => {
    const el = event.target as HTMLInputElement | null;
    if (!el) return;
    if (mode === 'pair') {
      if (el.name === 'bundle') {
        pairBundleRaw = el.value;
        const parsed = parsePairingBundle(el.value);
        if (parsed) {
          pairEndpoint = parsed.endpoint;
          pairCode = parsed.code;
          errorText = '';
          const epInput = dialog.querySelector<HTMLInputElement>('input[name="endpoint"]');
          const codeInput = dialog.querySelector<HTMLInputElement>('input[name="code"]');
          if (epInput) epInput.value = parsed.endpoint;
          if (codeInput) codeInput.value = parsed.code;
        }
      } else if (el.name === 'endpoint') {
        pairEndpoint = el.value;
      } else if (el.name === 'code') {
        pairCode = el.value;
      } else if (el.name === 'deviceName') {
        pairDeviceName = el.value;
      }
    } else {
      if (el.name === 'endpoint') {
        const hadNonDefault = (() => {
          try { const l = isLoopbackEndpoint(normalizeEndpoint(tokenEndpoint)); return l.loopback && !l.isDefaultLocalPort; } catch { return false; }
        })();
        tokenEndpoint = el.value;
        const hasNonDefault = (() => {
          try { const l = isLoopbackEndpoint(normalizeEndpoint(tokenEndpoint)); return l.loopback && !l.isDefaultLocalPort; } catch { return false; }
        })();
        if (hadNonDefault !== hasNonDefault) {
          render();
          const epInput = dialog.querySelector<HTMLInputElement>('input[name="endpoint"]');
          epInput?.focus();
          if (epInput) epInput.setSelectionRange(epInput.value.length, epInput.value.length);
        }
      } else if (el.name === 'token') {
        tokenValue = el.value;
      }
    }
  });

  dialog.addEventListener('change', event => {
    const el = event.target as HTMLInputElement | null;
    if (el?.name === 'localHostConfirmed') {
      tokenLocalConfirmed = el.checked;
    }
  });

  dialog.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    if (mode === 'pair') void handlePairSubmit();
    else void handleTokenSubmit();
  });

  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!busy) close();
  });

  render();
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  return { close, dialog };
}
