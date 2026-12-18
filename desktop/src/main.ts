/**
 * Armil 桌面端入口（多主机原子切换 + 单主机恢复 + 深链/通知 hostId 路由，MH-DESK-04）
 *
 * - 启动时自动将旧版单主机 `agent-os.coreUrl` 零迁移为首条 `SavedHostProfile`；
 * - 切机走原子化 `switchHost(profile)`：停旧流/旧心跳 → 切偏好作用域 → 读专属钥匙串 → 先核验 `/health.hostId` 再校验 `/whoami` → 挂新 `CockpitApp`；
 * - 单台远端主机被吊销（401 `DEVICE_TOKEN_REVOKED`/`INVALID_TOKEN`）或离线时仅展示该主机恢复卡，绝不影响其他已保存主机；
 *   代理/网关 401 或 `/health` 未触达旧 Core 时绝不误删已保存钥匙串令牌；
 * - 深链接 `armil://session/<id>?host=<hostId>`、`armil://host?host=<hostId>` 与原生通知点击按 `hostId` 精准路由，未命中时温和提示绝不静默打开当前主机。
 */
import { CoreClient, type AuthWhoAmIResponse, type HealthCapabilitiesResponse } from './api.js';
import { setActiveHostPreferenceScope } from './credentials.js';
import { listenTaskLinkTargets, type TaskLinkTarget } from './deep-link.js';
import { DesktopActivityHeartbeat } from './desktop-activity.js';
import {
  displayHostLabel,
  HostRegistry,
  hostPreferenceScopeKey,
  isLocalHostContext,
  newKeychainAccount,
  normalizeEndpoint,
  shortenEndpointLabel,
  shouldRevokeCredentialFor401,
  type SavedHostProfile,
} from './hosts.js';
import { installExternalLinks } from './native-open.js';
import { CockpitNotificationTracker } from './notifications.js';
import { AuthError } from './sse.js';
import type { App } from './ui/app.js';
import { CockpitApp } from './ui/cockpit.js';
import { renderConnect } from './ui/connect.js';
import { esc } from './ui/dom.js';
import { openAddRemoteHostDialog } from './ui/host-switcher.js';
import './cockpit.css';

const root = document.querySelector<HTMLDivElement>('#app')!;
// 工厂页、设置页等处的网页链接交给系统浏览器，不在 WebView 里导航走
installExternalLinks(document);

const hostRegistry = new HostRegistry();

/** 深链接或通知点击的目标：主界面还没就绪时先暂存 */
let pendingTarget: TaskLinkTarget | undefined;
/** 正在连接途中收到未命中 hostId 的温和提示，待当前驾驶舱挂载后展示而不打断启动 */
let pendingHostNotice: string | undefined;
let app: App | CockpitApp | undefined;
let activeProfile: SavedHostProfile | undefined;
let activeAuthKind: 'admin' | 'device' = 'admin';
let activeCapabilities: HealthCapabilitiesResponse['capabilities'] | undefined;
let activeHealthReachedLegacyCore = false;
let activityHeartbeat: DesktopActivityHeartbeat | undefined;
let openGeneration = 0;

function stopActiveSession(): void {
  activityHeartbeat?.stop();
  activityHeartbeat = undefined;
  app?.stop();
  app = undefined;
}

function openAddRemoteModal(options: { initialMode?: 'pair' | 'token'; initialEndpoint?: string } = {}): void {
  openAddRemoteHostDialog({
    registry: hostRegistry,
    initialMode: options.initialMode,
    initialEndpoint: options.initialEndpoint,
    onConnected: (profile, token) => {
      void switchHost(profile, { prefetchedToken: token });
    },
  });
}

function showConnectScreen(message?: string): void {
  openGeneration++;
  stopActiveSession();
  activeProfile = undefined;
  activeAuthKind = 'admin';
  activeCapabilities = undefined;
  activeHealthReachedLegacyCore = false;
  renderConnect(
    root,
    client => {
      void connectManualClient(client);
    },
    message,
    {
      registry: hostRegistry,
      onProfileConnected: (profile, token) => {
        void switchHost(profile, { prefetchedToken: token });
      },
      onSelectSavedHost: profile => {
        void switchHost(profile);
      },
    },
  );
}

async function connectManualClient(client: CoreClient): Promise<void> {
  let baseUrl = client.baseUrl.trim().replace(/\/+$/, '');
  try {
    baseUrl = normalizeEndpoint(baseUrl);
  } catch { /* 保留传入地址 */ }
  const existing = hostRegistry.findByBaseUrl(baseUrl, 'admin');
  const profile = hostRegistry.upsertProfile({
    ...(existing ? { id: existing.id } : {}),
    baseUrl,
    authKind: 'admin',
    keychainAccount: existing?.keychainAccount ?? newKeychainAccount('admin', baseUrl),
  });
  const saved = await hostRegistry.saveProfileCredential(profile.id, client.token);
  void switchHost(saved, { prefetchedToken: client.token });
}

function switchToNextOrConnect(message?: string): void {
  const remaining = hostRegistry.list();
  const next = remaining.find(p => !p.revoked) ?? remaining[0];
  if (next) {
    void switchHost(next);
  } else {
    showConnectScreen(message);
  }
}

type RecoveryKind = 'revoked' | 'proxy_auth' | 'offline' | 'missing_token' | 'host_mismatch' | 'error';

function renderHostRecovery(
  profile: SavedHostProfile,
  kind: RecoveryKind,
  detail: string,
): void {
  stopActiveSession();
  const label = displayHostLabel(profile);
  const endpoint = shortenEndpointLabel(profile.baseUrl);
  const others = hostRegistry.list().filter(p => p.id !== profile.id);
  const title = kind === 'revoked'
    ? '该主机访问权限已失效'
    : kind === 'proxy_auth'
      ? '代理或网关鉴权未通过'
      : kind === 'offline'
        ? '无法连接到主机'
        : kind === 'host_mismatch'
          ? '检测到主机身份变更'
          : kind === 'missing_token'
            ? '需要验证访问凭据'
            : '连接未能完成';

  const othersHtml = others.length
    ? `<div class="host-recovery-others">
        <span class="host-recovery-others-title">切换到其他已保存主机</span>
        <div class="host-recovery-other-list">
          ${others.map(other => `<button type="button" class="btn-line" data-recovery-switch="${esc(other.id)}">${esc(displayHostLabel(other))}</button>`).join('')}
        </div>
      </div>`
    : '';

  root.innerHTML = `<main class="connect-room">
    <section class="host-recovery-card" data-host-recovery="${esc(kind)}" role="status">
      <div class="host-recovery-head">
        <h2>${esc(title)}</h2>
        <p class="host-recovery-target"><strong>${esc(label)}</strong> · <code>${esc(endpoint)}</code></p>
      </div>
      <p class="host-recovery-detail">${esc(detail)}</p>
      <div class="host-recovery-actions">
        ${kind === 'offline' || kind === 'proxy_auth' || kind === 'error'
          ? '<button type="button" class="btn-ink" data-recovery-retry>重试连接</button>'
          : ''}
        <button type="button" class="${kind === 'offline' || kind === 'proxy_auth' || kind === 'error' ? 'btn-line' : 'btn-ink'}" data-recovery-repair>${profile.authKind === 'device' ? '重新配对' : '重新认证'}</button>
        <button type="button" class="btn-ghost" data-recovery-connect>打开连接页</button>
      </div>
      ${othersHtml}
    </section>
  </main>`;

  root.querySelector('[data-recovery-retry]')?.addEventListener('click', () => {
    void switchHost(profile);
  });
  root.querySelector('[data-recovery-repair]')?.addEventListener('click', () => {
    openAddRemoteModal({
      initialMode: profile.authKind === 'device' ? 'pair' : 'token',
      initialEndpoint: profile.baseUrl,
    });
  });
  root.querySelector('[data-recovery-connect]')?.addEventListener('click', () => {
    showConnectScreen();
  });
  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-recovery-switch]')) {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.recoverySwitch;
      const target = targetId ? hostRegistry.get(targetId) : undefined;
      if (target) void switchHost(target);
    });
  }
}

function handleActiveAuthRevoked(
  generation: number,
  profile: SavedHostProfile,
  code: string | undefined,
  reason: string,
  healthReachedLegacyCore: boolean = activeHealthReachedLegacyCore,
): void {
  if (openGeneration !== generation) return;
  const revokedGen = ++openGeneration;
  stopActiveSession();
  if (shouldRevokeCredentialFor401(code, activeCapabilities, profile, healthReachedLegacyCore)) {
    void hostRegistry.revokeProfileCredential(profile.id, profile.credentialRevision).finally(() => {
      if (openGeneration !== revokedGen) return;
      const latest = hostRegistry.get(profile.id) ?? profile;
      const msg = code === 'DEVICE_TOKEN_REVOKED'
        ? '这台 Mac 的配对权限已被目标机撤销，请重新配对或切换到其他主机。'
        : reason || '令牌已失效，请重新配对或重新输入管理员令牌。';
      renderHostRecovery(latest, 'revoked', msg);
    });
    return;
  }
  // 代理/网关 401（非 Core 明确令牌失效）：绝不删除已保存钥匙串凭据
  renderHostRecovery(
    profile,
    'proxy_auth',
    reason || '中间代理返回 401，已保留本机保存的凭据。请检查 Tailscale / 反向代理状态后重试。',
  );
}

async function switchHost(
  initialProfile: SavedHostProfile,
  options: { prefetchedToken?: string; focusTarget?: TaskLinkTarget } = {},
): Promise<void> {
  const generation = ++openGeneration;
  stopActiveSession();

  let profile = hostRegistry.get(initialProfile.id) ?? initialProfile;
  activeProfile = profile;
  activeAuthKind = profile.authKind;
  activeCapabilities = profile.capabilities;
  activeHealthReachedLegacyCore = false;
  hostRegistry.setActiveId(profile.id);
  setActiveHostPreferenceScope(hostPreferenceScopeKey(profile));

  if (options.focusTarget) {
    pendingTarget = options.focusTarget;
  } else if (pendingTarget && !pendingTarget.hostId) {
    // 手动切往其他主机时，清理未指定 hostId 的历史暂存目标以免串机消费
    pendingTarget = undefined;
  }

  const label = displayHostLabel(profile);
  const others = hostRegistry.list().filter(p => p.id !== profile.id);
  root.innerHTML = `<main class="connect-room">
    <div class="empty" role="status">
      <p class="empty-title">正在连接 ${esc(label)}…</p>
      <p class="empty-text">${esc(shortenEndpointLabel(profile.baseUrl))}</p>
      ${others.length
        ? `<div class="host-recovery-other-list">${others.map(o => `<button type="button" class="btn-ghost" data-loading-switch="${esc(o.id)}">切到 ${esc(displayHostLabel(o))}</button>`).join('')}</div>`
        : '<button type="button" class="btn-ghost" data-loading-connect>手动连接</button>'}
    </div>
  </main>`;
  root.querySelector('[data-loading-connect]')?.addEventListener('click', () => {
    showConnectScreen();
  });
  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-loading-switch]')) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.loadingSwitch ? hostRegistry.get(btn.dataset.loadingSwitch) : undefined;
      if (target) void switchHost(target);
    });
  }

  let token = options.prefetchedToken;
  if (!token) {
    try {
      token = await hostRegistry.loadProfileCredential(profile.id);
    } catch {
      if (openGeneration !== generation) return;
      renderHostRecovery(profile, 'missing_token', '无法读取钥匙串，请在 macOS 系统弹窗中确认权限后重试，或重新认证。');
      return;
    }
  }
  if (openGeneration !== generation) return;
  if (!token) {
    // 首次安装尚未保存任何令牌时直接展示干净连接页，而非故障恢复卡
    if (profile.id === 'legacy-primary' && !profile.lastConnectedAt && !profile.revoked && hostRegistry.list().length === 1) {
      showConnectScreen();
      return;
    }
    renderHostRecovery(
      profile,
      profile.revoked ? 'revoked' : 'missing_token',
      profile.revoked
        ? '该主机原有凭据已失效，请重新配对或切换其他主机。'
        : '钥匙串中未找到该主机的访问令牌，请重新配对或输入管理员令牌。',
    );
    return;
  }

  const client = new CoreClient(profile.baseUrl, token);

  // 先探测无鉴权 /health（若已知 profile.hostId，在发出任何 Bearer 请求前先核对 /health.hostId 防换机泄露令牌）
  const health = await client.healthInfo().catch(() => null);
  if (openGeneration !== generation) return;
  activeCapabilities = health?.capabilities ?? profile.capabilities;
  activeHealthReachedLegacyCore = Boolean(health?.ok && health.capabilities?.multiHost !== true);

  if (profile.hostId && health?.hostId && health.hostId !== profile.hostId) {
    renderHostRecovery(
      profile,
      'host_mismatch',
      `地址 ${shortenEndpointLabel(profile.baseUrl)} 返回了新的主机身份（原 ${profile.hostId.slice(0, 8)} → 现 ${health.hostId.slice(0, 8)}）。已阻止发送旧凭据，请重新配对以确认目标机身份。`,
    );
    return;
  }

  const whoamiOutcome = await client.whoami().then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );
  if (openGeneration !== generation) return;

  let whoami: AuthWhoAmIResponse | undefined;
  if (whoamiOutcome.ok) {
    whoami = whoamiOutcome.value;
    const synced = hostRegistry.syncMetadataFromServer(profile.id, whoami, health);
    if (synced.hostIdMismatch) {
      renderHostRecovery(
        profile,
        'host_mismatch',
        `地址 ${shortenEndpointLabel(profile.baseUrl)} 返回了新的主机身份（原 ${synced.hostIdMismatch.expectedHostId.slice(0, 8)} → 现 ${synced.hostIdMismatch.actualHostId.slice(0, 8)}）。为防凭据错配，请重新配对以确认目标机身份。`,
      );
      return;
    }
    profile = synced.profile;
    activeProfile = profile;
    activeAuthKind = whoami.kind;
    activeCapabilities = health?.capabilities ?? profile.capabilities;
    // 存量升级首次回填 hostId 后立刻同步偏好作用域（syncMetadataFromServer 已自动迁移旧桶数据）
    setActiveHostPreferenceScope(hostPreferenceScopeKey(profile));
  } else {
    const err = whoamiOutcome.error as Error & { status?: number; code?: string };
    if (err instanceof AuthError || err.status === 401) {
      handleActiveAuthRevoked(generation, profile, err.code, err.message, activeHealthReachedLegacyCore);
      return;
    }
    // 仅旧版 Core 无 /auth/whoami（404）才放行继续拉 /cockpit；网络/5xx 错误直接进离线恢复卡（保留令牌）
    if (err.status !== 404) {
      renderHostRecovery(profile, 'offline', err.message || '目标核心当前不可达，请确认核心已启动且 Tailscale 在线。');
      return;
    }
    activeAuthKind = profile.authKind;
  }

  // 确认身份后再启动本主机桌面活跃心跳（若核心支持 Push Relay）
  if (activeCapabilities?.pushRelay) {
    activityHeartbeat = new DesktopActivityHeartbeat({ client });
    activityHeartbeat.start();
  }

  const notificationTracker = new CockpitNotificationTracker(client.baseUrl, undefined, profile.hostId);
  const mount = document.createElement('div');
  mount.className = 'app-mount';
  root.replaceChildren(mount);

  let navigation = 0;
  let hasCockpit = true;

  const signOut = (message?: string) => {
    if (openGeneration !== generation) return;
    showConnectScreen(message);
  };

  const applyPendingTarget = (current: App | CockpitApp, explicitId?: string, explicitDelegationId?: string) => {
    if (app !== current) return;
    if (pendingHostNotice && current instanceof CockpitApp) {
      const note = pendingHostNotice;
      pendingHostNotice = undefined;
      current.showHostNotice(note);
    }
    if (explicitId) {
      current.focusTask(explicitId, explicitDelegationId);
      return;
    }
    const target = pendingTarget;
    if (!target) return;
    if (target.hostId) {
      if (target.hostId !== profile.hostId) {
        // 目标明确指定了另一台主机，绝不在当前主机消费；若注册表里不存在则提示未找到
        const matched = hostRegistry.findByHostId(target.hostId);
        pendingTarget = undefined;
        if (matched) {
          void switchHost(matched, { focusTarget: target });
        } else if (current instanceof CockpitApp) {
          current.showHostNotice('未找到对应 Mac，请先添加该主机。');
        }
        return;
      }
    }
    pendingTarget = undefined;
    if (target.kind === 'session' && target.workItemId) {
      current.focusTask(target.workItemId, target.delegationId);
    }
  };

  const factory = (id?: string, settingsTab?: 'project') => {
    // 远端 Mac 配对会话（device）严禁进入工厂大厅
    if (activeAuthKind === 'device') return;
    const nav = ++navigation;
    app?.stop();
    app = undefined;
    mount.innerHTML = '<main class="connect-room"><p role="status">正在加载工厂大厅…</p></main>';
    void import('./ui/app.js').then(({ App: FactoryApp }) => {
      if (generation !== openGeneration || nav !== navigation) return;
      mount.replaceChildren();
      const current = new FactoryApp(
        client,
        mount,
        signOut,
        hasCockpit ? () => { void mountCockpit(); } : undefined,
        {
          isLocalCore: () => isLocalHostContext(profile, { kind: activeAuthKind }),
          onAuthRevoked: (code, reason) => {
            handleActiveAuthRevoked(generation, profile, code, reason, activeHealthReachedLegacyCore);
          },
          onDisconnect: async () => {
            if (openGeneration !== generation) return;
            await hostRegistry.revokeProfileCredential(profile.id, profile.credentialRevision);
            if (openGeneration !== generation) return;
            showConnectScreen();
          },
        },
      );
      app = current;
      void current.start().then(() => {
        if (settingsTab && app === current) current.openSettings(settingsTab);
        applyPendingTarget(current, id);
      });
    }).catch(error => {
      if (generation !== openGeneration || nav !== navigation) return;
      renderHostRecovery(profile, 'error', `无法加载工厂大厅：${(error as Error).message}`);
    });
  };

  const mountCockpit = async () => {
    const nav = ++navigation;
    app?.stop();
    app = undefined;
    mount.innerHTML = `<main class="connect-room"><p role="status">正在读取 ${esc(displayHostLabel(profile))} 的驾驶舱…</p></main>`;
    try {
      const data = await client.cockpit(undefined, { history: 'summary', limit: 10, view: 'sidebar', archivedLimit: 20 });
      if (generation !== openGeneration || nav !== navigation) return;
      hasCockpit = true;
      const current = new CockpitApp(
        client,
        mount,
        signOut,
        factory,
        data,
        undefined,
        notificationTracker,
        {},
        undefined,
        undefined,
        {
          profile,
          authKind: activeAuthKind,
          remoteProjectAddAllowed: whoami?.remoteProjectAddAllowed,
          registry: hostRegistry,
          capabilities: activeCapabilities,
          onSwitchHost: next => {
            if (openGeneration !== generation) return;
            void switchHost(next);
          },
          onOpenAddRemote: () => {
            if (openGeneration !== generation) return;
            openAddRemoteModal({ initialMode: 'pair' });
          },
          onAuthRevoked: (code, reason) => {
            handleActiveAuthRevoked(generation, profile, code, reason, activeHealthReachedLegacyCore);
          },
          onProfileRemoved: (_removedId, wasActive) => {
            if (openGeneration !== generation) return;
            if (wasActive) switchToNextOrConnect();
          },
          onHostRenamed: updated => {
            if (openGeneration !== generation) return;
            if (activeProfile?.id === updated.id) {
              activeProfile = updated;
              profile = updated;
            }
          },
          onSelfUnpaired: () => {
            if (openGeneration !== generation) return;
            const unpairGen = ++openGeneration;
            stopActiveSession();
            void hostRegistry.removeProfile(profile.id, { tryRemoteUnpair: false }).then(() => {
              if (openGeneration !== unpairGen) return;
              switchToNextOrConnect('已解除与该主机的配对');
            });
          },
        },
      );
      app = current;
      await current.start();
      applyPendingTarget(current);
    } catch (error) {
      if (generation !== openGeneration || nav !== navigation) return;
      const err = error as Error & { status?: number; code?: string };
      if (err instanceof AuthError || err.status === 401) {
        handleActiveAuthRevoked(generation, profile, err.code, err.message, activeHealthReachedLegacyCore);
        return;
      }
      if (err.status === 404 && activeAuthKind === 'admin') {
        hasCockpit = false;
        factory();
        return;
      }
      renderHostRecovery(profile, 'offline', `无法读取驾驶舱：${err.message}`);
    }
  };

  await mountCockpit();
}

function handleIncomingLinkTarget(target: TaskLinkTarget): void {
  if (target.hostId) {
    if (activeProfile?.hostId === target.hostId) {
      if (app) {
        if (target.kind === 'session' && target.workItemId) {
          app.focusTask(target.workItemId, target.delegationId);
        }
      } else {
        pendingTarget = target;
      }
      return;
    }
    const matched = hostRegistry.findByHostId(target.hostId);
    if (matched) {
      if (app instanceof CockpitApp) {
        app.guardUnsavedBeforeHostSwitch(() => {
          void switchHost(matched, { focusTarget: target });
        });
      } else {
        void switchHost(matched, { focusTarget: target });
      }
      return;
    }
    // 当前正在连接尚未回填 hostId 的存量主机（legacy-primary）：先暂存待 whoami 回填后判定，避免误踢回连接页
    if (activeProfile && !activeProfile.hostId && !app) {
      pendingTarget = target;
      return;
    }
    // 显式指定了未保存的 hostId：绝不静默打开当前主机
    const notice = '未找到对应 Mac，请先添加该主机。';
    if (app instanceof CockpitApp) {
      app.showHostNotice(notice);
    } else if (activeProfile) {
      pendingHostNotice = notice;
    } else {
      showConnectScreen(notice);
    }
    return;
  }

  if (target.kind === 'session' && target.workItemId) {
    if (app) app.focusTask(target.workItemId, target.delegationId);
    else pendingTarget = target;
  }
}

async function boot(): Promise<void> {
  hostRegistry.ensureMigrated();
  // 先短暂等待深链接/冷启动通知桥注册并取出冷启动目标，避免竞态覆盖
  await Promise.race([
    listenTaskLinkTargets(handleIncomingLinkTarget).catch(() => undefined),
    new Promise<void>(resolve => setTimeout(resolve, 300)),
  ]);

  const active = hostRegistry.getActive();
  if (!active) {
    showConnectScreen(pendingHostNotice);
    pendingHostNotice = undefined;
    return;
  }

  // 若待处理深链明确指定了另一台已保存主机，启动时直接切过去
  if (pendingTarget?.hostId) {
    const matched = hostRegistry.findByHostId(pendingTarget.hostId);
    if (matched) {
      await switchHost(matched, { focusTarget: pendingTarget });
      return;
    }
  }

  await switchHost(active);
}

void boot();
