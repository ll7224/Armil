/**
 * Armil 桌面端入口（多主机原子切换 + 内置 Sidecar Core 托管 + 单主机恢复 + 深链/通知 hostId 路由，MH-DESK-04 / CR-05）
 *
 * - 启动时在任何迁移写入前捕获初始持久化态，区分全新安装、存量升级与显式移除/断开；
 * - 全新空白 Mac 且安装包携带内置核心时自动拉起 Sidecar Core 并直达驾驶舱；老用户零干扰；
 * - 切机走原子化 `switchHost(profile)`：入口即推进操作代次与期望托管态 → 停旧流/旧心跳（切离内置核心时等待停机）→
 *   切偏好作用域 → 托管核心强制经可信 Rust Supervisor 验证归属，外部核心先核验 `/health.hostId` 再校验 `/whoami` → 挂新 `CockpitApp`；
 * - 单台远端主机被吊销（401 `DEVICE_TOKEN_REVOKED`/`INVALID_TOKEN`）或离线时仅展示该主机恢复卡，绝不影响其他已保存主机；
 * - 深链接 `armil://session/<id>?host=<hostId>`、`armil://host?host=<hostId>` 与原生通知点击在启动判定完成后按 `hostId` 精准路由。
 */
import { CoreClient, type AuthWhoAmIResponse, type CoreClientOptions, type HealthCapabilitiesResponse } from './api.js';
import {
  hasPersistedCoreUrl,
  hasPersistedSavedHosts,
  loadToken,
  setActiveHostPreferenceScope,
} from './credentials.js';
import { listenTaskLinkTargets, type TaskLinkTarget } from './deep-link.js';
import { DesktopActivityHeartbeat } from './desktop-activity.js';
import {
  displayHostLabel,
  HostRegistry,
  hostPreferenceScopeKey,
  isLocalHostContext,
  isLoopbackEndpoint,
  isReservedSidecarProfile,
  newKeychainAccount,
  normalizeEndpoint,
  shortenEndpointLabel,
  shouldRevokeCredentialFor401,
  validateEndpointIdentityBeforeAuth,
  type SavedHostProfile,
} from './hosts.js';
import { installExternalLinks } from './native-open.js';
import { CockpitNotificationTracker } from './notifications.js';
import {
  BUILTIN_SIDECAR_PROFILE_ID,
  ensureSidecarCore,
  getSidecarCoreStatus,
  retrySaveSidecarToken,
  stopSidecarCore,
  type SidecarCoreReady,
  type SidecarCoreStatus,
} from './sidecar-core.js';
import { AuthError } from './sse.js';
import type { App } from './ui/app.js';
import { CockpitApp, type CockpitHostContext } from './ui/cockpit.js';
import { renderConnect } from './ui/connect.js';
import { esc } from './ui/dom.js';
import { openAddRemoteHostDialog } from './ui/host-switcher.js';

export interface DesktopRuntimeDeps {
  registry: HostRegistry;
  hasPersistedSavedHosts: () => boolean;
  hasPersistedCoreUrl: () => boolean;
  loadLegacyToken: (account: string) => Promise<string | undefined>;
  getSidecarCoreStatus: () => Promise<SidecarCoreStatus>;
  ensureSidecarCore: () => Promise<SidecarCoreReady>;
  stopSidecarCore: () => Promise<void>;
  retrySaveSidecarToken: () => Promise<void>;
  listenTaskLinkTargets: (onTarget: (target: TaskLinkTarget) => void) => Promise<void>;
  createClient: (baseUrl: string, token: string, options?: CoreClientOptions) => CoreClient;
  /** 切换主机首连握手超时（毫秒）；未指定时本机回环默认 5000ms、远端 HTTPS 默认 12000ms */
  connectTimeoutMs?: number;
  createCockpitApp?: (
    client: CoreClient,
    mount: HTMLElement,
    onSignOut: (message?: string) => void,
    onFactory: (id?: string, settingsTab?: 'project') => void,
    initial: Awaited<ReturnType<CoreClient['cockpit']>>,
    notificationTracker: CockpitNotificationTracker,
    hostContext: CockpitHostContext,
  ) => CockpitApp;
}

export interface DesktopRuntimeController {
  boot(): Promise<void>;
  switchHost(
    profile: SavedHostProfile,
    options?: {
      prefetchedToken?: string;
      focusTarget?: TaskLinkTarget;
      sidecarPid?: number;
      sidecarKeychainUnsaved?: boolean;
    },
  ): Promise<void>;
  openSidecarCore(
    existingProfile?: SavedHostProfile,
    options?: { focusTarget?: TaskLinkTarget },
  ): Promise<void>;
  showConnectScreen(message?: string): void;
  handleIncomingLinkTarget(target: TaskLinkTarget): void;
  stop(): void;
  getActiveProfile(): SavedHostProfile | undefined;
  isSidecarAvailable(): boolean;
}

export function createDesktopRuntime(
  root: HTMLElement,
  overrides: Partial<DesktopRuntimeDeps> = {},
): DesktopRuntimeController {
  const deps: DesktopRuntimeDeps = {
    registry: overrides.registry ?? new HostRegistry(),
    hasPersistedSavedHosts: overrides.hasPersistedSavedHosts ?? hasPersistedSavedHosts,
    hasPersistedCoreUrl: overrides.hasPersistedCoreUrl ?? hasPersistedCoreUrl,
    loadLegacyToken: overrides.loadLegacyToken ?? loadToken,
    getSidecarCoreStatus: overrides.getSidecarCoreStatus ?? getSidecarCoreStatus,
    ensureSidecarCore: overrides.ensureSidecarCore ?? ensureSidecarCore,
    stopSidecarCore: overrides.stopSidecarCore ?? stopSidecarCore,
    retrySaveSidecarToken: overrides.retrySaveSidecarToken ?? retrySaveSidecarToken,
    listenTaskLinkTargets: overrides.listenTaskLinkTargets ?? (onTarget => listenTaskLinkTargets(onTarget)),
    createClient: overrides.createClient ?? ((baseUrl, token, options) => new CoreClient(baseUrl, token, options)),
    connectTimeoutMs: overrides.connectTimeoutMs,
    createCockpitApp: overrides.createCockpitApp,
  };
  const hostRegistry = deps.registry;

  /** 深链接或通知点击的目标：启动探测与主界面还没就绪时先暂存 */
  let pendingTarget: TaskLinkTarget | undefined;
  /** 正在连接途中收到未命中 hostId 的温和提示，待当前驾驶舱挂载后展示而不打断启动 */
  let pendingHostNotice: string | undefined;
  let app: App | CockpitApp | undefined;
  let activeProfile: SavedHostProfile | undefined;
  let activeAuthKind: 'admin' | 'device' = 'admin';
  let activeCapabilities: HealthCapabilitiesResponse['capabilities'] | undefined;
  let activeHealthReachedLegacyCore = false;
  let activityHeartbeat: DesktopActivityHeartbeat | undefined;
  let disposeActiveClient: (() => void) | undefined;
  let openGeneration = 0;
  let desiredSidecar = false;
  let sidecarAvailable = false;
  let sidecarStopEpoch = 0;
  let bootReady = false;

  function requestStopSidecar(): Promise<void> {
    sidecarStopEpoch += 1;
    return deps.stopSidecarCore();
  }

  function stopActiveSession(): void {
    disposeActiveClient?.();
    disposeActiveClient = undefined;
    activityHeartbeat?.stop();
    activityHeartbeat = undefined;
    app?.stop();
    app = undefined;
  }

  async function openSidecarCore(
    existingProfile?: SavedHostProfile,
    options: { focusTarget?: TaskLinkTarget } = {},
  ): Promise<void> {
    const generation = ++openGeneration;
    desiredSidecar = true;
    const launchStopEpoch = sidecarStopEpoch;
    stopActiveSession();
    if (options.focusTarget) pendingTarget = options.focusTarget;

    const others = hostRegistry.listExisting().filter(p => p.id !== existingProfile?.id && !isReservedSidecarProfile(p));
    root.innerHTML = `<main class="connect-room">
    <div class="empty" role="status">
      <p class="empty-title">正在启动内置本机核心…</p>
      <p class="empty-text">正在初始化本机工作空间与安全凭据</p>
      ${others.length
        ? `<div class="host-recovery-other-list">${others.map(o => `<button type="button" class="btn-ghost" data-loading-switch="${esc(o.id)}">切到 ${esc(displayHostLabel(o))}</button>`).join('')}</div>`
        : '<button type="button" class="btn-ghost" data-loading-connect>手动连接外部核心</button>'}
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

    try {
      const ready = await deps.ensureSidecarCore();
      if (openGeneration !== generation) {
        // P1-06：仅当更新一轮操作不再希望运行内置核心且尚未触发停机时才停机，避免旧重叠请求误杀新实例或与 showConnectScreen 重复停机两次
        if (!desiredSidecar && sidecarStopEpoch === launchStopEpoch) {
          void requestStopSidecar();
        }
        return;
      }
      const existingSidecar = existingProfile
        ?? hostRegistry.list().find(p => isReservedSidecarProfile(p));
      const nextRevision = ready.recoveredToken
        ? (existingSidecar?.credentialRevision ?? 0) + 1
        : (existingSidecar?.credentialRevision ?? 1);
      const profile = hostRegistry.upsertProfile({
        id: existingSidecar?.id ?? BUILTIN_SIDECAR_PROFILE_ID,
        baseUrl: ready.baseUrl,
        ...(ready.hostId ? { hostId: ready.hostId } : {}),
        ...(ready.hostName ? { hostName: ready.hostName } : {}),
        ...(existingSidecar?.alias ? { alias: existingSidecar.alias } : {}),
        authKind: 'admin',
        localHostConfirmed: true,
        managedSidecar: true,
        // 钥匙串槽位严格固定为 Rust 侧返回的 `sidecar:default`（Rust 为唯一写入方，绝不覆盖外部核心账户，P1-01/P1-07）
        keychainAccount: ready.keychainAccount,
        credentialRevision: nextRevision,
        revoked: false,
        replaceFields: true,
      });
      if (openGeneration !== generation) {
        if (!desiredSidecar && sidecarStopEpoch === launchStopEpoch) {
          void requestStopSidecar();
        }
        return;
      }
      // P2：保留 ensureSidecarCore 期间延迟抵达的暂存深链目标（pendingTarget 优先于早先捕获的 options.focusTarget）
      await switchHost(profile, {
        prefetchedToken: ready.token,
        sidecarPid: ready.pid,
        sidecarKeychainUnsaved: !ready.keychainSaved,
        focusTarget: pendingTarget ?? options.focusTarget,
        preservePendingTarget: true,
      });
    } catch (error) {
      if (openGeneration !== generation) return;
      desiredSidecar = false;
      void requestStopSidecar();
      const msg = error instanceof Error ? error.message : String(error);
      showConnectScreen(`内置核心启动失败：${msg}`);
    }
  }

  function openAddRemoteModal(options: { initialMode?: 'pair' | 'token'; initialEndpoint?: string } = {}): void {
    openAddRemoteHostDialog({
      registry: hostRegistry,
      initialMode: options.initialMode,
      initialEndpoint: options.initialEndpoint,
      onConnected: (profile, token) => {
        void switchHost(profile, { prefetchedToken: token, justAuthenticated: true });
      },
    });
  }

  function showConnectScreen(message?: string): void {
    const shouldStopSidecar = sidecarAvailable && desiredSidecar;
    openGeneration++;
    desiredSidecar = false;
    stopActiveSession();
    if (shouldStopSidecar) {
      void requestStopSidecar();
    }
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
        sidecarAvailable,
        onUseSidecar: sidecarAvailable
          ? () => {
            void openSidecarCore();
          }
          : undefined,
        onProfileConnected: (profile, token) => {
          void switchHost(profile, { prefetchedToken: token, justAuthenticated: true });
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
    // P1-01：手动连接仅匹配或新建外部主机槽位，绝不复用内置核心的 `builtin-sidecar` / `sidecar:default`
    const existing = hostRegistry.findExternalByBaseUrl(baseUrl, 'admin');
    const profile = hostRegistry.upsertProfile({
      ...(existing ? { id: existing.id } : {}),
      baseUrl,
      authKind: 'admin',
      keychainAccount: existing?.keychainAccount ?? newKeychainAccount('admin', baseUrl),
    });
    const saved = await hostRegistry.saveProfileCredential(profile.id, client.token);
    void switchHost(saved, { prefetchedToken: client.token, justAuthenticated: true });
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
    const isSidecarProfile = isReservedSidecarProfile(profile);
    if (isSidecarProfile && desiredSidecar) {
      desiredSidecar = false;
      if (sidecarAvailable) {
        void requestStopSidecar();
      }
    }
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

    const canRepairSidecar = isSidecarProfile && sidecarAvailable;
    const showRepairBtn = !isSidecarProfile || canRepairSidecar;

    root.innerHTML = `<main class="connect-room">
    <section class="host-recovery-card" data-host-recovery="${esc(kind)}" role="status">
      <div class="host-recovery-head">
        <h2>${esc(title)}</h2>
        <p class="host-recovery-target"><strong>${esc(label)}</strong> · <code>${esc(endpoint)}</code></p>
      </div>
      <p class="host-recovery-detail">${esc(detail)}</p>
      <div class="host-recovery-actions">
        ${(kind === 'offline' || kind === 'proxy_auth' || kind === 'error') && !isSidecarProfile
          ? '<button type="button" class="btn-ink" data-recovery-retry>重试连接</button>'
          : ''}
        ${showRepairBtn
          ? `<button type="button" class="${(kind === 'offline' || kind === 'proxy_auth' || kind === 'error') && !isSidecarProfile ? 'btn-line' : 'btn-ink'}" data-recovery-repair>${canRepairSidecar ? '启用内置本机核心' : profile.authKind === 'device' ? '重新配对' : '重新认证'}</button>`
          : ''}
        <button type="button" class="btn-ghost" data-recovery-connect>打开连接页</button>
      </div>
      ${othersHtml}
    </section>
  </main>`;

    root.querySelector('[data-recovery-retry]')?.addEventListener('click', () => {
      void switchHost(profile);
    });
    root.querySelector('[data-recovery-repair]')?.addEventListener('click', () => {
      if (canRepairSidecar) {
        void openSidecarCore(profile);
        return;
      }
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
    desiredSidecar = false;
    stopActiveSession();
    if (isReservedSidecarProfile(profile)) {
      void requestStopSidecar();
    }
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
    options: {
      prefetchedToken?: string;
      focusTarget?: TaskLinkTarget;
      sidecarPid?: number;
      sidecarKeychainUnsaved?: boolean;
      justAuthenticated?: boolean;
      preservePendingTarget?: boolean;
    } = {},
  ): Promise<void> {
    const initialLatest = hostRegistry.get(initialProfile.id) ?? initialProfile;
    const isSidecarTarget = isReservedSidecarProfile(initialLatest);

    // P0-01 Path A / P1-06 #3：托管主机严禁降级走普通 URL + 钥匙串路径，必须统一经 Rust Supervisor 获取已核验连接
    if (isSidecarTarget && !options.prefetchedToken) {
      if (initialLatest.revoked) {
        openGeneration++;
        desiredSidecar = false;
        stopActiveSession();
        activeProfile = initialLatest;
        renderHostRecovery(
          initialLatest,
          'revoked',
          '内置本机核心已断开。如需恢复本地运行，请点击下方「启用内置本机核心」。',
        );
        return;
      }
      if (!sidecarAvailable) {
        openGeneration++;
        desiredSidecar = false;
        stopActiveSession();
        activeProfile = initialLatest;
        renderHostRecovery(
          initialLatest,
          'offline',
          '当前安装包未包含内置核心运行时，无法验证并连接托管核心；请改用带内置核心的桌面版本或打开连接页接入外部核心。',
        );
        return;
      }
      await openSidecarCore(initialLatest, { focusTarget: options.focusTarget });
      return;
    }

    // P1-06：切机动作入口即刻推进操作代次与期望托管态（在任何 await 前淘汰旧异步任务）
    const generation = ++openGeneration;
    desiredSidecar = isSidecarTarget;
    stopActiveSession();

    // P1-06 #1：切往任意外部或远端主机前统一等待内置 Sidecar 优雅停机释放端口
    if (sidecarAvailable && !isSidecarTarget) {
      await requestStopSidecar();
      if (openGeneration !== generation) return;
    }

    let profile = initialLatest;
    activeProfile = profile;
    activeAuthKind = profile.authKind;
    activeCapabilities = profile.capabilities;
    activeHealthReachedLegacyCore = false;
    hostRegistry.setActiveId(profile.id);
    setActiveHostPreferenceScope(hostPreferenceScopeKey(profile));

    if (options.focusTarget) {
      pendingTarget = options.focusTarget;
    } else if (!options.preservePendingTarget && pendingTarget && !pendingTarget.hostId) {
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

    // P0-01 Path C-4：四态连接归属守卫（ready / needs_verify / restarting / disposed）+ 代次校验：
    // - 任何离开当前连接代次的操作立刻置 disposed，彻底失效旧 CoreClient；
    // - restarting 仅在 Rust Supervisor 报告新 PID 时解除，绝不因旧 PID 提前放行；
    // - needs_verify（如偶发 HTTP 断连）在下次请求前执行受控单飞复核，兼顾安全与可恢复性。
    type SidecarGateState = 'ready' | 'needs_verify' | 'restarting' | 'disposed';
    let gateState: SidecarGateState = 'ready';
    let verifiedSidecarPid = options.sidecarPid;
    let restartPreviousPid: number | undefined;
    let pendingVerifyPromise: Promise<boolean> | undefined;
    const isGateDisposed = (): boolean => openGeneration !== generation || gateState === 'disposed';
    const connectTimeoutMs = deps.connectTimeoutMs
      ?? (isLoopbackEndpoint(profile.baseUrl).loopback ? 5_000 : 12_000);
    const connectAbort = new AbortController();
    let connectTimedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      connectTimedOut = true;
      connectAbort.abort();
    }, connectTimeoutMs);
    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const timeoutDetail = `连接 ${label} 超时（目标主机可能离线，或当前网络 / Tailscale 隧道受阻）。可点击重试或切换到其他主机。`;
    disposeActiveClient = () => {
      gateState = 'disposed';
      clearConnectTimer();
      connectAbort.abort();
    };

    const markSidecarDisconnected = () => {
      if (isSidecarTarget && gateState === 'ready') {
        gateState = 'needs_verify';
      }
    };
    const markSidecarRestarting = (previousPid?: number) => {
      if (!isSidecarTarget || isGateDisposed()) return;
      gateState = 'restarting';
      restartPreviousPid = previousPid ?? verifiedSidecarPid;
    };
    const markSidecarRestartEnded = () => {
      if (!isSidecarTarget || isGateDisposed()) return;
      // 重启超时/失败/中止后不盲目解锁为 ready，而是回落到 needs_verify，避免「重试重启」与 LiveBoard 永久死锁在 restarting
      if (gateState === 'restarting') {
        gateState = 'needs_verify';
        restartPreviousPid = undefined;
      }
    };
    const verifySidecarBeforeConnect = isSidecarTarget
      ? async (isReconnect: boolean): Promise<boolean> => {
        if (isGateDisposed()) return false;
        if (!isReconnect && gateState === 'ready') return true;
        if (pendingVerifyPromise) return pendingVerifyPromise;
        const run = (async (): Promise<boolean> => {
          const st = await deps.getSidecarCoreStatus().catch(() => ({ available: false, running: false } as SidecarCoreStatus));
          if (isGateDisposed()) return false;
          if (st.running && st.baseUrl && st.baseUrl !== profile.baseUrl) {
            gateState = 'disposed';
            void openSidecarCore(profile);
            return false;
          }
          if (gateState === 'restarting') {
            if (
              st.running
              && st.baseUrl === profile.baseUrl
              && st.pid !== undefined
              && (restartPreviousPid === undefined || st.pid !== restartPreviousPid)
            ) {
              verifiedSidecarPid = st.pid;
              restartPreviousPid = undefined;
              gateState = 'ready';
              return true;
            }
            return false;
          }
          if (st.running && st.baseUrl === profile.baseUrl && st.pid !== undefined) {
            verifiedSidecarPid = st.pid;
            gateState = 'ready';
            return true;
          }
          gateState = 'needs_verify';
          return false;
        })().finally(() => {
          if (pendingVerifyPromise === run) pendingVerifyPromise = undefined;
        });
        pendingVerifyPromise = run;
        return run;
      }
      : undefined;

    const clientOptions: CoreClientOptions = isSidecarTarget
      ? {
        isDisposed: isGateDisposed,
        isReadyToSend: () => !isGateDisposed() && gateState === 'ready',
        beforeAuthenticatedRequest: async () => {
          if (isGateDisposed()) {
            throw new Error('当前内置核心连接已失效，已阻止发送凭据');
          }
          if (gateState === 'restarting') {
            throw new Error('内置核心正在重启并等待新实例就绪，已暂停发送凭据');
          }
          if (gateState === 'needs_verify') {
            const ok = await verifySidecarBeforeConnect!(true);
            if (!ok) {
              throw new Error('内置核心正在重新验证归属，已暂停发送凭据');
            }
          }
        },
        onTransportError: markSidecarDisconnected,
      }
      : {
        isDisposed: isGateDisposed,
        isReadyToSend: () => !isGateDisposed(),
        beforeAuthenticatedRequest: () => {
          if (isGateDisposed()) {
            throw new Error('当前连接已失效，已阻止发送凭据');
          }
        },
      };

    const client = deps.createClient(profile.baseUrl, token, clientOptions);

    // 先探测无鉴权 /health（与 connect / host-switcher / probeOtherHosts 共享统一身份核验策略，P0-01 Path B）：
    // 仅允许首次存量升级迁移（legacy-primary 且尚未完成过连接）或本次刚经手动表单认证的新连接在无 hostId 时放行，
    // 其余已保存回环主机快捷重连均要求绑定 hostId，避免向无身份依据的本地端口发送旧管理员令牌。
    const health = await client.healthInfo(connectAbort.signal).catch(() => null);
    if (openGeneration !== generation) {
      clearConnectTimer();
      return;
    }
    if (connectTimedOut) {
      clearConnectTimer();
      renderHostRecovery(profile, 'offline', timeoutDetail);
      return;
    }
    activeCapabilities = health?.capabilities ?? profile.capabilities;
    activeHealthReachedLegacyCore = Boolean(health?.ok && health.capabilities?.multiHost !== true);

    const isInitialLegacyMigration = profile.id === 'legacy-primary' && !profile.lastConnectedAt;
    const identityCheck = validateEndpointIdentityBeforeAuth({
      baseUrl: profile.baseUrl,
      expectedHostId: profile.hostId,
      isManagedSidecar: isSidecarTarget,
      requireBoundHostId: !options.justAuthenticated && !isInitialLegacyMigration,
      health,
    });
    if (!identityCheck.ok) {
      clearConnectTimer();
      renderHostRecovery(
        profile,
        identityCheck.kind === 'offline' ? 'offline' : 'host_mismatch',
        identityCheck.reason,
      );
      return;
    }

    const whoamiOutcome = await client.whoami(connectAbort.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    if (openGeneration !== generation) {
      clearConnectTimer();
      return;
    }

    let whoami: AuthWhoAmIResponse | undefined;
    if (whoamiOutcome.ok) {
      whoami = whoamiOutcome.value;
      const synced = hostRegistry.syncMetadataFromServer(profile.id, whoami, health);
      if (synced.hostIdMismatch) {
        clearConnectTimer();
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
      if (connectTimedOut || err.name === 'AbortError') {
        clearConnectTimer();
        renderHostRecovery(profile, 'offline', timeoutDetail);
        return;
      }
      if (err instanceof AuthError || err.status === 401) {
        clearConnectTimer();
        handleActiveAuthRevoked(generation, profile, err.code, err.message, activeHealthReachedLegacyCore);
        return;
      }
      // 仅旧版 Core 无 /auth/whoami（404）才放行继续拉 /cockpit；网络/5xx 错误直接进离线恢复卡（保留令牌）
      if (err.status !== 404) {
        clearConnectTimer();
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
              // P1-06：工厂大厅断开统一经 signOut 触发 Sidecar 优雅停机，避免残留占用端口
              signOut();
            },
            ...(verifySidecarBeforeConnect ? { verifySidecarBeforeConnect } : {}),
            ...(isSidecarTarget ? {
              onSidecarDisconnected: markSidecarDisconnected,
              onSidecarRestarting: markSidecarRestarting,
              onSidecarRestartEnded: markSidecarRestartEnded,
              verifySidecarOwner: () => deps.getSidecarCoreStatus().catch(() => null),
              onSidecarRebound: () => {
                if (openGeneration === generation) void openSidecarCore(profile);
              },
            } : {}),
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

    const mountCockpit = async (initialSignal?: AbortSignal) => {
      const nav = ++navigation;
      app?.stop();
      app = undefined;
      mount.innerHTML = `<main class="connect-room"><p role="status">正在读取 ${esc(displayHostLabel(profile))} 的驾驶舱…</p></main>`;
      try {
        const data = await client.cockpit(initialSignal, { history: 'summary', limit: 10, view: 'sidebar', archivedLimit: 20 });
        clearConnectTimer();
        if (generation !== openGeneration || nav !== navigation) return;
        hasCockpit = true;
        const hostContext: CockpitHostContext = {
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
          sidecarAvailable,
          onUseSidecar: sidecarAvailable
            ? () => {
              if (openGeneration !== generation) return;
              void openSidecarCore();
            }
            : undefined,
          onAuthRevoked: (code, reason) => {
            handleActiveAuthRevoked(generation, profile, code, reason, activeHealthReachedLegacyCore);
          },
          onProfileRemoved: (removedId, wasActive) => {
            if (removedId === BUILTIN_SIDECAR_PROFILE_ID || (wasActive && isSidecarTarget)) {
              desiredSidecar = false;
              void requestStopSidecar();
            }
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
            desiredSidecar = false;
            stopActiveSession();
            void hostRegistry.removeProfile(profile.id, { tryRemoteUnpair: false }).then(() => {
              if (openGeneration !== unpairGen) return;
              switchToNextOrConnect('已解除与该主机的配对');
            });
          },
          ...(verifySidecarBeforeConnect ? { verifySidecarBeforeConnect } : {}),
          ...(isSidecarTarget ? {
            onSidecarDisconnected: markSidecarDisconnected,
            onSidecarRestarting: markSidecarRestarting,
            onSidecarRestartEnded: markSidecarRestartEnded,
            verifySidecarOwner: () => deps.getSidecarCoreStatus().catch(() => null),
            onSidecarRebound: () => {
              if (openGeneration === generation) void openSidecarCore(profile);
            },
            sidecarKeychainUnsaved: Boolean(options.sidecarKeychainUnsaved),
            onRetrySaveSidecarToken: () => deps.retrySaveSidecarToken(),
          } : {}),
        };
        const current = deps.createCockpitApp
          ? deps.createCockpitApp(client, mount, signOut, factory, data, notificationTracker, hostContext)
          : new CockpitApp(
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
            hostContext,
          );
        app = current;
        await current.start();
        applyPendingTarget(current);
      } catch (error) {
        clearConnectTimer();
        if (generation !== openGeneration || nav !== navigation) return;
        const err = error as Error & { status?: number; code?: string };
        if (connectTimedOut || err.name === 'AbortError') {
          renderHostRecovery(profile, 'offline', timeoutDetail);
          return;
        }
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

    await mountCockpit(connectAbort.signal);
  }

  function handleIncomingLinkTarget(target: TaskLinkTarget): void {
    // P0-01 Path A：冷启动探测 sidecarAvailable 完成前一律先暂存，避免深链绕过 Supervisor 提前发令
    if (!bootReady) {
      pendingTarget = target;
      return;
    }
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
      // 当前正在首次启动内置核心或连接尚未回填 hostId 的存量主机：先暂存待挂载后判定，避免误踢回连接页
      if (((activeProfile && !activeProfile.hostId) || desiredSidecar) && !app) {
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
    // P0-03：必须在调用 ensureMigrated()（其会写入默认地址）之前，捕获原始持久化态！
    const hadPersistedSavedHosts = deps.hasPersistedSavedHosts();
    const hadPersistedLegacyUrl = deps.hasPersistedCoreUrl();
    const isFreshInstall = !hadPersistedSavedHosts && !hadPersistedLegacyUrl;

    // P0-01 Path A：先确定内置核心可用性，再挂载深链接监听（冷启动深链一律在 bootReady 前暂存）
    const sidecarStatus = await deps.getSidecarCoreStatus().catch(() => ({ available: false, running: false }));
    sidecarAvailable = sidecarStatus.available;

    await Promise.race([
      deps.listenTaskLinkTargets(handleIncomingLinkTarget).catch(() => undefined),
      new Promise<void>(resolve => setTimeout(resolve, 300)),
    ]);

    if (isFreshInstall) {
      // P1-02：空白存储环境下先只读核对默认旧地址钥匙串条目，明确区分「无记录 / 有旧令牌 / 读取异常（拒绝授权）」
      let legacyTokenReadOk = false;
      let legacyToken: string | undefined;
      try {
        legacyToken = await deps.loadLegacyToken('http://127.0.0.1:7420');
        legacyTokenReadOk = true;
      } catch {
        legacyTokenReadOk = false;
      }

      if (sidecarAvailable && legacyTokenReadOk && !legacyToken) {
        // 真正的全新空白安装：先显式落盘空主机清单，绝不创建 legacy-primary 占位，直接自动拉起内置核心（P0-03）
        hostRegistry.ensureInitializedEmpty();
        bootReady = true;
        await openSidecarCore(undefined, { focusTarget: pendingTarget });
        return;
      }

      // 存在旧钥匙串令牌、钥匙串拒绝授权、或非内置打包模式：保留存量迁移路径，绝不删除任何历史凭据
      hostRegistry.ensureMigrated('http://127.0.0.1:7420');
      bootReady = true;
      const active = hostRegistry.getActive();
      if (!active) {
        showConnectScreen(pendingHostNotice);
        pendingHostNotice = undefined;
        return;
      }
      if (legacyTokenReadOk && legacyToken) {
        await switchHost(active, { prefetchedToken: legacyToken, focusTarget: pendingTarget, preservePendingTarget: true });
        return;
      }
      if (!legacyTokenReadOk) {
        activeProfile = active;
        renderHostRecovery(
          active,
          'missing_token',
          '无法读取钥匙串，请在 macOS 系统弹窗中确认权限后重试，或重新认证。',
        );
        return;
      }
      showConnectScreen(pendingHostNotice);
      pendingHostNotice = undefined;
      return;
    }

    // 存量用户或已有主机列表（含用户主动清空全部主机后的空数组）：按既有配置恢复，绝不强行重置为内置核心
    hostRegistry.ensureMigrated();
    bootReady = true;

    const active = hostRegistry.getActive();
    if (!active) {
      showConnectScreen(pendingHostNotice);
      pendingHostNotice = undefined;
      return;
    }

    // 若冷启动深链明确指定了另一台已保存主机，启动时直接切过去（由 switchHost 统一走托管核验）
    if (pendingTarget?.hostId) {
      const matched = hostRegistry.findByHostId(pendingTarget.hostId);
      if (matched) {
        await switchHost(matched, { focusTarget: pendingTarget, preservePendingTarget: true });
        return;
      }
    }

    // P2：保留不含 hostId 的冷启动深链焦点目标（如 armil://session/<id>、agent-os://task/<id>）
    await switchHost(active, { focusTarget: pendingTarget, preservePendingTarget: true });
  }

  return {
    boot,
    switchHost,
    openSidecarCore,
    showConnectScreen,
    handleIncomingLinkTarget,
    stop: () => {
      openGeneration++;
      desiredSidecar = false;
      stopActiveSession();
    },
    getActiveProfile: () => activeProfile,
    isSidecarAvailable: () => sidecarAvailable,
  };
}

const autoRoot = typeof document !== 'undefined' ? document.querySelector<HTMLDivElement>('#app') : null;
if (autoRoot && !(globalThis as { __ARMIL_DISABLE_AUTO_BOOT__?: boolean }).__ARMIL_DISABLE_AUTO_BOOT__) {
  // 工厂页、设置页等处的网页链接交给系统浏览器，不在 WebView 里导航走
  installExternalLinks(document);
  void createDesktopRuntime(autoRoot).boot();
}
