/**
 * 驾驶舱「Agent 接入中心与账号池管理」全页视图渲染（方案 A：线性折叠表 + 统一 Switch 左栏 + 内嵌下载启用流）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 90/10 中性灰留白 + 克制信号蓝强调色，4px 硬栅格，Reicon 18/1.5/24；
 * - 左侧固定 280px 主导航：即时搜索 / 全部总览 / 本机已安装（统一 Switch 开关，未启用保留可见呈关闭态）/ 未下载可折叠分组（行内下载入口）/ 进程治理与自定义入口；
 * - 右侧按选中状态自适应渲染：
 *   - 全部总览 / 原生多账号引擎（full-isolated）：按引擎分组的 50px 线性手风琴折叠表（默认全部折叠，点行展开完整 5H/7D/累计遥测与倒计时）；引擎头合入模型数、技能快捷入口与运行时告警；
 *   - 未下载引擎：内嵌受控安装面板（官方命令预览、前置环境检查、一键下载并启用、实时终端日志与取消、装完自动扫描启用并衔接登录引导）；
 *   - env-profiles / host-only 引擎：能力标签条、命令与环境抽屉、本机默认 + 环境 Profile 列表、模型偏好，零空白配额条；
 * - 统一 3 Tab「发现与接入 Agent」弹窗：30+ 主流目录（支持直接进入下载启用）/ 官方 ACP Registry / 自定义 ACP·Pi-RPC。
 */
import {
  collabChannelLabel,
  engineLabel,
  protocolDisplayLabel,
  safetyTierLabel,
  type AcpRegistryStateView,
  type CockpitAccountUsageBucket,
  type CockpitAccountUsageSummary,
  type CockpitAccountView,
  type CockpitCatalogEntry,
  type CockpitCliInstallOrigin,
  type CockpitEngineFullView,
  type CockpitEngineId,
  type CockpitEngineStatus,
  type CockpitInstallSessionView,
  type CockpitLoginSessionView,
  type CockpitQuotaWindow,
  type CustomEngineProbeResult,
  type EngineAccountPoolCapability,
} from '../cockpit.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon } from './icons.js';
import { formatBucketCost, formatBucketTokens, formatBucketTokensHtml, formatCompactTokens, formatUsd } from './usage-format.js';

export { formatBucketCost, formatBucketTokens, formatBucketTokensHtml, formatCompactTokens, formatUsd };

export type EnginesViewTab = 'all' | CockpitEngineId;

export type DiscoveryModalTab = 'catalog' | 'registry' | 'custom';
export type CatalogFilterKind = 'all' | 'installed' | 'cn' | 'global' | 'oss';

export interface EnginesViewModalState {
  kind: 'add-account' | 'tos-confirm' | 'discovery' | 'add-env-profile';
  engine: CockpitEngineId;
  allowPickEngine?: boolean;
  tab?: 'oauth' | 'relay';
  label?: string;
  claudeMode?: 'claudeai' | 'console';
  sso?: boolean;
  email?: string;
  relayKind?: 'relay' | 'api_key';
  baseUrl?: string;
  apiKey?: string;
  authMode?: 'bearer' | 'x-api-key' | 'x-goog-api-key';
  defaultModel?: string;
  login?: CockpitLoginSessionView;
  showPty?: boolean;
  openUrlFeedback?: { tone: 'ok' | 'error'; text: string };
  testMessage?: string;
  testOk?: boolean;
  error?: string;
  busy?: boolean;
  // Discovery modal fields
  discoveryTab?: DiscoveryModalTab;
  catalogFilter?: CatalogFilterKind;
  catalogQuery?: string;
  copiedKey?: string;
  syncingRegistry?: boolean;
  // Custom engine form fields
  customName?: string;
  customProtocol?: 'acp' | 'pi-rpc';
  customCommand?: string;
  customEnv?: string;
  customDefaultModel?: string;
  customProbe?: CustomEngineProbeResult;
  // Env profile form fields
  profileEnv?: string;
}

export interface AccountActionFeedback {
  tone: 'busy' | 'ok' | 'error';
  text: string;
  action?: 'recover' | 'clearCooldown' | 'activate';
}

export interface EnginesAccountsViewState {
  engines: CockpitEngineFullView[];
  catalogEntries?: CockpitCatalogEntry[];
  registryState?: AcpRegistryStateView;
  liveEngineStatuses?: readonly CockpitEngineStatus[];
  selectedTab: EnginesViewTab;
  selectedEngine: CockpitEngineId;
  loading: boolean;
  scanning: boolean;
  checkingUpdates?: boolean;
  refreshingAccounts: boolean;
  notice?: { text: string; tone?: 'info' | 'error' };
  accountFeedback?: ReadonlyMap<string, AccountActionFeedback>;
  expandedAccountIds?: ReadonlySet<string>;
  railSearch?: string;
  uninstalledOpen?: boolean;
  uninstalledShowAll?: boolean;
  installsByEngine?: ReadonlyMap<string, CockpitInstallSessionView>;
  processSummary?: string;
  canOpenSkills?: boolean;
  canOpenProcesses?: boolean;
  commandDraft?: string;
  envDraft?: string;
  draftExternalConflict?: boolean;
  updatesCheckedAt?: string;
  customModelDraft?: string;
  confirmDeleteCustom?: string;
  updateGuideEngine?: CockpitEngineId;
  testResult?: { ok: boolean; message: string };
  modal?: EnginesViewModalState;
  online: boolean;
  /** 远端 Mac 配对模式：只读查看引擎与账号状态，隐藏并禁用所有修改/安装/登录操作 */
  readOnly?: boolean;
}

export interface EnginesAccountsPageSlots {
  header: string;
  notice: string;
  rail: string;
  detail: string;
}

const NATIVE_FULL_ISOLATED = new Set(['claude-code', 'codex', 'agy']);
const DEFAULT_UNINSTALLED_PREVIEW_COUNT = 6;

/** Reicon 18×18 / 1.5px 线宽图标，置入 24×24 透明框（遵循 DESIGN.md Reicon 18/1.5/24 规范） */
const reicon = (paths: string) =>
  `<span class="ea-icon-box" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg></span>`;

const EA_ICONS = {
  back: reicon('<path d="M15 6l-6 6 6 6"/>'),
  scan: reicon('<path d="M20 11a8 8 0 0 0-14.5-4.6M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.5 4.6M20 20v-4h-4"/>'),
  refreshSm: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.5-4.6M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.5 4.6M20 20v-4h-4"/></svg>',
  plus: reicon('<path d="M12 5v14M5 12h14"/>'),
  grid: reicon('<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'),
  plug: reicon('<path d="M9 3v4M15 3v4M6 7h12v4a6 6 0 0 1-12 0V7ZM12 17v4"/>'),
  search: reicon('<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 4.5 4.5"/>'),
  sliders: reicon('<path d="M4 7h10M18 7h2M14 5v4M4 17h4M12 17h8M8 15v4"/>'),
  more: reicon('<circle cx="6" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="18" cy="12" r="1.2" fill="currentColor"/>'),
  close: reicon('<path d="M6 6l12 12M18 6L6 18"/>'),
  chevDown: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  downloadSm: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M8 11l4 4 4-4M5 19h14"/></svg>',
  upgrade: reicon('<path d="M12 19V5M7 10l5-5 5 5"/>'),
  upgradeSm: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M7 10l5-5 5 5"/></svg>',
  arrowRight: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h10M9.5 4.5 13 8l-3.5 3.5"/></svg>',
} as const;

export function resolveAccountPoolMode(eng: Pick<CockpitEngineFullView, 'engine' | 'capabilities'>): EngineAccountPoolCapability {
  if (eng.capabilities?.accountPool) return eng.capabilities.accountPool;
  return NATIVE_FULL_ISOLATED.has(eng.engine) ? 'full-isolated' : 'env-profiles';
}

function engineDisplayLabel(eng: Pick<CockpitEngineFullView, 'engine' | 'displayName' | 'shortName'>): string {
  if (eng.engine === 'agy' && (!eng.displayName || eng.displayName.toLowerCase() === 'agy')) return 'Antigravity';
  if (eng.engine === 'claude-code' && !eng.displayName) return 'Claude Code';
  if (eng.engine === 'codex' && !eng.displayName) return 'Codex';
  return eng.displayName || engineLabel(eng.engine, eng);
}

function engineDisplayLabelById(engine: string, engines?: readonly CockpitEngineFullView[]): string {
  const matched = engines?.find(e => e.engine === engine);
  if (matched) return engineDisplayLabel(matched);
  if (engine === 'claude-code') return 'Claude Code';
  if (engine === 'codex') return 'Codex';
  if (engine === 'agy') return 'Antigravity';
  return engineLabel(engine);
}

export function formatResetCountdown(resetsAt?: string, nowMs = Date.now()): string {
  if (!resetsAt) return '—';
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target) || target <= 0) return '—';
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec <= 0) return '即将重置';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m`;
  return `${Math.max(1, mins)}m`;
}

function formatAgeLabel(iso?: string, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const mins = Math.max(0, Math.floor((nowMs - ts) / 60000));
  if (mins < 1) return '刚刚检查';
  if (mins < 60) return `${mins}m 前检查`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h 前检查`;
  return `${Math.floor(hours / 24)}d 前检查`;
}

function compactWindowLabel(raw: string, _totalWindows?: number): string {
  const clean = raw.trim();
  if (/gemini.*5\s*h/i.test(clean)) return 'G·5H';
  if (/gemini.*7\s*d/i.test(clean)) return 'G·7D';
  if (/(?:claude|gpt).*5\s*h/i.test(clean)) return 'C·5H';
  if (/(?:claude|gpt).*7\s*d/i.test(clean)) return 'C·7D';
  if (/^5\s*h$/i.test(clean) || /5\s*(?:小时|h)/i.test(clean)) return '5H';
  if (/^7\s*d$/i.test(clean) || /7\s*(?:天|d)/i.test(clean)) return '7D';
  return clean.length > 6 ? clean.slice(0, 6) : clean;
}

function maxUsedPercent(windows?: readonly CockpitQuotaWindow[]): number {
  if (!windows?.length) return 0;
  return windows.reduce((max, w) => Math.max(max, Number.isFinite(w.usedPercent) ? w.usedPercent : 0), 0);
}

function formatStatusBadge(acct: CockpitAccountView): { text: string; cls: string; cardTone: string } {
  if (!acct.enabled) return { text: '已停用', cls: 'is-muted', cardTone: '' };
  if (acct.status === 'auth_expired') return { text: '凭据失效', cls: 'is-stop', cardTone: ' is-stop' };
  if (acct.status === 'unauthenticated') return { text: '待完成登录', cls: 'is-muted', cardTone: '' };
  if (acct.status === 'cooling') {
    const until = acct.cooldownUntil
      ? new Date(acct.cooldownUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    return { text: until ? `冷却至 ${until}` : '限额冷却中', cls: 'is-warn', cardTone: ' is-warn' };
  }
  const peak = maxUsedPercent(acct.quota?.windows);
  if (peak >= 85) {
    return {
      text: acct.active ? '临近闸线 · 当前' : '临近闸线',
      cls: 'is-warn',
      cardTone: ' is-warn',
    };
  }
  if (acct.active) return { text: '当前激活', cls: 'is-run', cardTone: '' };
  return { text: '就绪待命', cls: 'is-ready', cardTone: '' };
}

function deriveCompactRoute(acct: CockpitAccountView): string {
  const primaryIdentity = (acct.accountLabel || acct.label || '').trim();
  const cleanTier = acct.routeLabel
    ? acct.routeLabel
      .replace(/^Google\s+/i, '')
      .replace(/^Anthropic\s+/i, '')
      .replace(/^中转\s*·\s*/i, '中转 ')
      .trim()
    : '';
  const parts: string[] = [];
  if (acct.kind === 'host_default') {
    if (cleanTier && cleanTier !== primaryIdentity && cleanTier !== '本机默认') parts.push(cleanTier);
    else parts.push('宿主共享');
  } else if (acct.kind === 'oauth') {
    parts.push(cleanTier ? `OAuth · ${cleanTier}` : 'OAuth');
  } else if (acct.kind === 'relay') {
    let host = '';
    if (acct.baseUrl) {
      try { host = new URL(acct.baseUrl).host; } catch { host = acct.baseUrl; }
    }
    parts.push(host ? `Relay · ${host}` : (cleanTier || '中转'));
  } else if (acct.kind === 'api_key') {
    parts.push(cleanTier || 'API Key');
  } else if (acct.kind === 'env_profile') {
    const envKeys = Object.keys(acct.config?.extraEnv ?? {});
    parts.push(envKeys.length ? envKeys.slice(0, 2).join(', ') : '环境 Profile');
  }
  if (acct.accountLabel && acct.label && acct.label !== acct.accountLabel && !parts.includes(acct.label)) {
    parts.push(acct.label);
  }
  return parts.join(' · ');
}

function brandKey(engine: CockpitEngineId): string {
  if (engine === 'claude-code') return 'claude';
  if (engine === 'codex') return 'codex';
  if (engine === 'agy') return 'agy';
  return 'generic';
}

function renderMiniQuotaSummary(acct: CockpitAccountView): string {
  const windows = acct.quota?.windows ?? [];
  if (windows.length) {
    // Pick up to 2 most informative windows (for 4-window agy show G·5H & C·5H; for 2-window show 5H & 7D)
    const picked = windows.length >= 3
      ? [
        windows.find(w => /gemini.*5\s*h/i.test(w.label)) ?? windows[0],
        windows.find(w => /(?:claude|gpt).*5\s*h/i.test(w.label)) ?? windows[1],
      ].filter((w, i, arr): w is CockpitQuotaWindow => Boolean(w) && arr.indexOf(w) === i)
      : windows.slice(0, 2);

    return `<div class="ea-mini-bars">${picked.map(win => {
      const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
      const barTone = pct >= 100 ? ' is-stop' : pct >= 85 ? ' is-warn' : pct >= 60 ? ' is-mid' : ' is-ok';
      const short = compactWindowLabel(win.label, windows.length);
      const grpTone = short.startsWith('G·') ? ' is-grp-g' : short.startsWith('C·') ? ' is-grp-c' : '';
      return `<span class="ea-mini-bar" title="${esc(win.label)}：已用 ${pct}%">
        <span class="ea-mini-label${grpTone}">${esc(short)}</span>
        <span class="ea-mini-track" aria-hidden="true"><span class="ea-mini-fill${barTone}" style="width:${pct}%"></span></span>
        <span class="ea-mini-pct${barTone}">${pct}%</span>
      </span>`;
    }).join('')}</div>`;
  }

  if (acct.status === 'auth_expired') return '<span class="ea-ledger-fallback is-stop">凭据失效 · 已暂停</span>';
  if (acct.kind === 'relay' || acct.routeKind === 'relay') return '<span class="ea-ledger-fallback">服务端管理 · 兜底</span>';
  if (acct.kind === 'api_key' || acct.routeKind === 'api-key') return '<span class="ea-ledger-fallback">按量计费通道</span>';
  if (acct.engine === 'claude-code' && acct.routeKind === 'official') return '<span class="ea-ledger-fallback">官方直连 · 被动感知</span>';
  return '<span class="ea-ledger-fallback">暂未探测额度</span>';
}

function renderQuotaColumn(acct: CockpitAccountView): string {
  const windows = acct.quota?.windows ?? [];
  if (windows.length) {
    const rows = windows.map(win => {
      const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
      const barTone = pct >= 100 ? ' is-stop' : pct >= 85 ? ' is-warn' : pct >= 60 ? ' is-mid' : ' is-ok';
      const pctTone = pct === 0 ? ' is-zero' : barTone;
      const short = compactWindowLabel(win.label, windows.length);
      const grpTone = short.startsWith('G·') ? ' is-grp-g' : short.startsWith('C·') ? ' is-grp-c' : '';
      const reset = formatResetCountdown(win.resetsAt);
      const rstTone = reset === '—' ? ' is-dim' : pct >= 85 ? ' is-warn-rst' : '';
      return `<div class="ea-q-row" title="${esc(win.label)}：已用 ${pct}%">
        <span class="ea-q-label${grpTone}">${esc(short)}</span>
        <div class="ea-q-track"><div class="ea-q-fill${barTone}" style="width:${pct}%"></div></div>
        <span class="ea-q-pct${pctTone}">${pct}%</span>
        <span class="ea-q-reset${rstTone}">${esc(reset)}</span>
      </div>`;
    }).join('');
    const credits = acct.quota?.creditsSummary
      ? `<div class="ea-q-note">${esc(acct.quota.creditsSummary)}</div>`
      : windows.length <= 2
        ? `<div class="ea-q-note">${acct.engine === 'codex' ? '实时推送限额' : '官方额度窗口'}</div>`
        : '';
    return `<div class="ea-quota-col">${rows}${credits}</div>`;
  }

  if (acct.status === 'auth_expired') {
    const isExternalRelay = acct.kind === 'relay' || acct.kind === 'api_key' || acct.routeKind === 'relay' || acct.routeKind === 'api-key';
    const stateLabel = isExternalRelay ? '凭据或额度异常 · 已暂停调度' : '鉴权失效 · 已暂停调度';
    const noteLabel = acct.kind === 'oauth'
      ? '重新登录后保留原会话上下文'
      : isExternalRelay
        ? '充值额度或更新密钥后点击「恢复就绪」'
        : '在本机 CLI 重新登录后点击「恢复就绪」';
    return `<div class="ea-quota-col ea-quota-fallback">
      <div class="ea-q-state is-stop">${stateLabel}</div>
      <div class="ea-q-note">${noteLabel}</div>
    </div>`;
  }
  if (acct.kind === 'relay' || acct.routeKind === 'relay') {
    return `<div class="ea-quota-col ea-quota-fallback">
      <div class="ea-q-state">服务端管理额度</div>
      <div class="ea-q-note">${acct.baseUrl ? `上游 <code>${esc(acct.baseUrl)}</code>` : '官方账号全部冷却时兜底'}</div>
    </div>`;
  }
  if (acct.kind === 'api_key' || acct.routeKind === 'api-key') {
    return `<div class="ea-quota-col ea-quota-fallback">
      <div class="ea-q-state">按量计费通道</div>
      <div class="ea-q-note">无固定 5H/7D 订阅窗口上限</div>
    </div>`;
  }
  if (acct.engine === 'claude-code' && acct.routeKind === 'official') {
    return `<div class="ea-quota-col ea-quota-fallback">
      <div class="ea-q-state">官方直连 · 被动感知</div>
      <div class="ea-q-note">触发 429 自动标记冷却并顺位切号</div>
    </div>`;
  }
  return `<div class="ea-quota-col ea-quota-fallback">
    <div class="ea-q-state">暂未探测额度</div>
    <div class="ea-q-note">点击刷新按需探测剩余窗口</div>
  </div>`;
}

function emptyUsage(): CockpitAccountUsageSummary {
  const z = { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  return { window5h: z, window7d: z, total: z, activeSessions: 0 };
}

function renderSpendColumn(acct: CockpitAccountView): string {
  const u = acct.usageSummary ?? emptyUsage();
  const rows: Array<{ label: string; bucket: CockpitAccountUsageBucket; isTotal?: boolean }> = [
    { label: '5H', bucket: u.window5h },
    { label: '7D', bucket: u.window7d },
    { label: '累计', bucket: u.total, isTotal: true },
  ];
  return `<div class="ea-spend-col" aria-label="等价 API 金额与 Token 统计">
    ${rows.map(r => {
      const cost = formatBucketCost(r.bucket);
      return `<div class="ea-s-row${r.isTotal ? ' is-total' : ''}">
        <span class="ea-s-label">${r.label}</span>
        <span class="ea-s-cost${cost.unknown ? ' is-unknown' : ''}" title="${esc(cost.title)}">${esc(cost.text)}</span>
        <span class="ea-s-tok">${formatBucketTokensHtml(r.bucket)}</span>
      </div>`;
    }).join('')}
  </div>`;
}

function formatProbeHint(acct: CockpitAccountView): string {
  if (acct.refreshing) return '正在探测模型与额度…';
  if (acct.lastError) return acct.lastError;
  if (acct.probedAt) {
    const mins = Math.max(0, Math.floor((Date.now() - Date.parse(acct.probedAt)) / 60000));
    return mins < 1 ? '刚刚更新' : mins < 60 ? `${mins}m 前更新` : '已缓存探测';
  }
  return '本机会话实测折算';
}

function renderAccountLedgerRow(
  acct: CockpitAccountView,
  indexInEngine: number,
  totalInEngine: number,
  online: boolean,
  isOpen: boolean,
  feedback?: AccountActionFeedback,
  engines?: readonly CockpitEngineFullView[],
  readOnly = false,
): string {
  const st = formatStatusBadge(acct);
  const busy = feedback?.tone === 'busy';
  const dis = online && !busy && !readOnly ? '' : ' disabled';
  const primaryIdentity = acct.accountLabel || acct.label;
  const routeMeta = deriveCompactRoute(acct);
  const u = acct.usageSummary ?? emptyUsage();
  const activeSessions = u.activeSessions;
  const cost7d = formatBucketCost(u.window7d);

  let primaryCta = '';
  let rowPinnedCta = '';
  if (acct.kind === 'oauth' && (acct.status === 'auth_expired' || acct.status === 'unauthenticated')) {
    primaryCta = `<button type="button" class="btn-ink ea-btn-xs ea-intent-btn is-pinned" data-ea-relogin="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>重新登录</button>`;
    rowPinnedCta = primaryCta;
  } else if (acct.kind !== 'oauth' && acct.status === 'auth_expired') {
    const label = busy && feedback?.action === 'recover' ? '恢复中…' : '恢复就绪';
    primaryCta = `<button type="button" class="btn-ink ea-btn-xs ea-intent-btn is-pinned" data-ea-recover="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${label}</button>`;
    rowPinnedCta = primaryCta;
  } else if (acct.status === 'cooling') {
    const label = busy && feedback?.action === 'clearCooldown' ? '解除中…' : '解除冷却';
    primaryCta = `<button type="button" class="btn-line ea-btn-xs ea-intent-btn is-pinned" data-ea-clear-cooldown="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${label}</button>`;
    rowPinnedCta = primaryCta;
  } else if (!acct.active && acct.enabled && acct.status === 'ready') {
    const switching = busy && feedback?.action === 'activate';
    primaryCta = `<button type="button" class="btn-ink ea-btn-xs ea-intent-btn${switching ? ' is-pinned' : ''}" data-ea-activate="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${switching ? '切换中…' : '设为当前'}</button>`;
    rowPinnedCta = primaryCta;
  }

  const feedbackHtml = feedback
    ? `<div class="ea-tile-feedback is-${feedback.tone}" data-ea-account-feedback="${esc(acct.id)}" role="${feedback.tone === 'error' ? 'alert' : 'status'}">${esc(feedback.text)}</div>`
    : '';

  const brand = brandKey(acct.engine);
  const cachePct = acct.usageSummary?.cacheHitRate !== undefined
    ? Math.round(acct.usageSummary.cacheHitRate * 100)
    : undefined;
  const cachePillHtml = cachePct !== undefined
    ? `<span class="ea-cache-pill${cachePct >= 80 ? ' is-high' : ' is-mid'}" title="本机会话 Prompt Cache 命中率">Cache ${cachePct}%</span>`
    : '';
  const statusDot = st.cls === 'is-run' ? '<i class="ea-status-dot" aria-hidden="true"></i>' : '';

  return `<article class="ea-ledger-item is-brand-${brand}${acct.active ? ' is-active' : ''}${st.cardTone}${acct.enabled ? '' : ' is-disabled'}${isOpen ? ' is-open' : ''}" data-ea-account="${esc(acct.id)}" data-ea-account-engine="${esc(acct.engine)}">
    <div class="ea-ledger-row" data-ea-toggle-expand="${esc(acct.id)}" role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}" aria-label="${esc(primaryIdentity)} 账号详情">
      <span class="ea-order-badge" title="${esc(engineDisplayLabelById(acct.engine, engines))} 顺位 #${indexInEngine + 1}">#${indexInEngine + 1}</span>
      <div class="ea-ledger-ident">
        <strong class="ea-ledger-name" title="${esc(primaryIdentity)}">${esc(primaryIdentity)}</strong>
        ${routeMeta ? `<span class="ea-ledger-route" title="${esc(routeMeta)}">${esc(routeMeta)}</span>` : ''}
      </div>
      <div class="ea-ledger-status">
        <span class="ea-status-tag ${st.cls}">${statusDot}${esc(st.text)}</span>
      </div>
      <div class="ea-ledger-quota">${renderMiniQuotaSummary(acct)}</div>
      <div class="ea-ledger-cost">
        <span class="ea-s-cost${cost7d.unknown ? ' is-unknown' : ''}" title="${esc(cost7d.title)}">${esc(cost7d.text)}</span>
      </div>
      <div class="ea-ledger-sessions" title="当前占用该账号的活跃会话数">
        <span class="ea-slot-num${activeSessions > 0 ? ' is-on' : ''}"><b>${activeSessions}</b> 会话</span>
      </div>
      <div class="ea-ledger-controls">
        ${readOnly ? '' : `${rowPinnedCta}
        <button type="button" class="ea-pill-switch is-sm${acct.enabled ? ' is-on' : ''}" role="switch" aria-checked="${acct.enabled ? 'true' : 'false'}" aria-label="${acct.enabled ? '停用账号' : '启用账号'}" title="${acct.enabled ? '已启用（点击停用）' : '已停用（点击启用）'}" data-ea-toggle-acct="${esc(acct.id)}" data-ea-next-enabled="${acct.enabled ? '0' : '1'}"${dis}></button>
        <details class="ea-more-menu">
          <summary class="btn-ghost ea-more-trigger" aria-label="更多账号操作">${EA_ICONS.more}</summary>
          <div class="ea-more-popover" role="menu">
            ${!acct.active && acct.enabled && acct.status === 'ready' ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-activate="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>设为当前账号</button>` : ''}
            ${indexInEngine > 0 ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-move-up="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>提高顺位优先级</button>` : ''}
            ${indexInEngine < totalInEngine - 1 ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-move-down="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>降低顺位优先级</button>` : ''}
            <button type="button" class="ea-menu-item" role="menuitem" data-ea-refresh-one="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis || (acct.refreshing ? ' disabled' : '')}>探测模型与剩余额度</button>
            ${acct.status === 'auth_expired' || acct.status === 'cooling' ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-recover="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>恢复为就绪状态</button>` : ''}
            ${acct.kind === 'oauth' ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-relogin="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>重新拉起 OAuth 登录</button>` : ''}
            ${acct.kind !== 'host_default' ? `<button type="button" class="ea-menu-item is-danger" role="menuitem" data-ea-delete="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>删除托管账号</button>` : ''}
          </div>
        </details>`}
        <span class="ea-ledger-chev" aria-hidden="true">${EA_ICONS.chevDown}</span>
      </div>
    </div>

    ${feedbackHtml && !isOpen ? `<div class="ea-ledger-feedback-inline">${feedbackHtml}</div>` : ''}

    <div class="ea-ledger-expand"${isOpen ? '' : ' hidden'}>
      <div class="ea-telemetry">
        ${renderQuotaColumn(acct)}
        <div class="ea-telemetry-sep" aria-hidden="true"></div>
        ${renderSpendColumn(acct)}
      </div>
      ${isOpen ? feedbackHtml : ''}
      <div class="ea-expand-foot">
        <div class="ea-expand-foot-left">
          <span class="ea-probe-note${acct.lastError ? ' is-error' : ''}" ${acct.lastError ? 'role="status"' : ''}>${esc(formatProbeHint(acct))}</span>
          ${cachePillHtml}
          <span class="ea-order-badge">顺位 #${indexInEngine + 1}</span>
        </div>
        <div class="ea-expand-foot-right">
          ${readOnly ? '' : `<button type="button" class="btn-line ea-btn-xs${acct.refreshing ? ' is-spinning' : ''}" data-ea-refresh-one="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis || (acct.refreshing ? ' disabled' : '')}>${acct.refreshing ? '探测中…' : '刷新额度'}</button>`}
        </div>
      </div>
    </div>
  </article>`;
}

function shortChainName(acct: CockpitAccountView): string {
  const lbl = acct.label.trim();
  if (lbl && lbl.length <= 14) return lbl;
  const raw = (acct.accountLabel || lbl).trim();
  const atIdx = raw.indexOf('@');
  if (atIdx > 0) return raw.slice(0, Math.min(12, atIdx));
  return raw.length > 14 ? `${raw.slice(0, 13)}…` : raw;
}

function quotaScoreForPreview(acct: CockpitAccountView): { hasQuota: boolean; rem5h: number; rem7d: number } {
  const wins = acct.quota?.windows ?? [];
  if (!wins.length) return { hasQuota: false, rem5h: -1, rem7d: -1 };
  const w5 = wins.find(w => w.windowMinutes === 300 || /\b5h\b/i.test(w.label)) ?? wins[0];
  const w7 = wins.find(w => w.windowMinutes === 10080 || /\b7d\b/i.test(w.label)) ?? wins[wins.length - 1];
  return {
    hasQuota: true,
    rem5h: 100 - w5.usedPercent,
    rem7d: 100 - w7.usedPercent,
  };
}

/**
 * 与后端 `AccountPoolSelector.failoverOrder` 保持 1:1 一致的真实接力顺序计算：
 * 优先使用后端下发的 `engine.failoverOrder`，独立渲染时执行相同的就绪过滤、预切阈值分区与策略排序。
 */
export function planFailoverOrder(engine: CockpitEngineFullView): CockpitAccountView[] {
  if (engine.failoverOrder) {
    const byId = new Map(engine.accounts.map(a => [a.id, a]));
    return engine.failoverOrder.map(id => byId.get(id)).filter((a): a is CockpitAccountView => Boolean(a));
  }
  const healthy = engine.accounts.filter(a => a.enabled && a.status === 'ready');
  if (!healthy.length) return [];

  const sortPartition = (items: CockpitAccountView[]): CockpitAccountView[] => {
    if (engine.rotationEnabled && engine.rotationStrategy === 'quota') {
      return items
        .map(account => ({ account, score: quotaScoreForPreview(account) }))
        .sort((a, b) => {
          if (a.score.hasQuota && b.score.hasQuota) {
            if (b.score.rem5h !== a.score.rem5h) return b.score.rem5h - a.score.rem5h;
            if (b.score.rem7d !== a.score.rem7d) return b.score.rem7d - a.score.rem7d;
          } else if (a.score.hasQuota !== b.score.hasQuota) {
            return a.score.hasQuota ? -1 : 1;
          }
          return a.account.sortOrder - b.account.sortOrder;
        })
        .map(x => x.account);
    }
    const ordered = [...items].sort((a, b) => a.sortOrder - b.sortOrder);
    if (engine.activeAccountId) {
      const idx = ordered.findIndex(a => a.id === engine.activeAccountId);
      if (idx > 0) {
        const [lead] = ordered.splice(idx, 1);
        ordered.unshift(lead);
      }
    }
    return ordered;
  };

  if (engine.rotationEnabled && engine.rotationPreemptPercent !== undefined) {
    const threshold = engine.rotationPreemptPercent;
    const below: CockpitAccountView[] = [];
    const above: CockpitAccountView[] = [];
    for (const acct of healthy) {
      const hasWins = Boolean(acct.quota?.windows.length);
      if (hasWins && maxUsedPercent(acct.quota?.windows) >= threshold) above.push(acct);
      else below.push(acct);
    }
    return [...sortPartition(below), ...sortPartition(above)];
  }
  return sortPartition(healthy);
}

function renderFailoverChain(engine: CockpitEngineFullView): string {
  const enabled = engine.accounts.filter(a => a.enabled);
  if (enabled.length < 2) return '';
  const ordered = planFailoverOrder(engine);
  const pausedCount = enabled.length - ordered.length;
  if (!ordered.length) {
    return `<div class="ea-failover-chain" title="当前无就绪状态的可调度账号">
      <span class="ea-chain-label">接力序</span>
      <span class="ea-chain-node is-muted">无就绪账号（${pausedCount} 个冷却/失效）</span>
    </div>`;
  }
  const preempt = engine.rotationPreemptPercent;
  const steps = ordered.slice(0, 3).map((acct, i) => {
    const hasWins = Boolean(acct.quota?.windows.length);
    const peak = maxUsedPercent(acct.quota?.windows);
    const shortName = shortChainName(acct);
    const exceedsPreempt = preempt !== undefined && hasWins && peak >= preempt;
    const tone = exceedsPreempt || peak >= 85
      ? 'is-warn'
      : i === 0
        ? 'is-lead'
        : '';
    const suffix = acct.kind === 'relay'
      ? '兜底'
      : hasWins
        ? (exceedsPreempt ? `${peak}% 预切` : `${peak}%`)
        : i === 0 ? '首选' : '待命';
    return `<span class="ea-chain-node ${tone}">#${i + 1} ${esc(shortName)} (${esc(suffix)})</span>`;
  });
  if (ordered.length > 3) {
    steps.push(`<span class="ea-chain-node">+${ordered.length - 3}</span>`);
  }
  const pausedSuffix = pausedCount > 0
    ? `<span class="ea-chain-node is-muted">· ${pausedCount} 冷却/不可用</span>`
    : '';
  return `<div class="ea-failover-chain" title="按当前轮换策略与预切阈值计算的真实自动接力顺序">
    <span class="ea-chain-label">接力序</span>
    ${steps.join(`<span class="ea-chain-arrow">${EA_ICONS.arrowRight}</span>`)}
    ${pausedSuffix}
  </div>`;
}

function capabilityTagsForEngine(eng: Pick<CockpitEngineFullView, 'engine' | 'protocol' | 'capabilities' | 'safetyTier'>): string[] {
  const caps = eng.capabilities;
  const out: string[] = [];
  out.push(protocolDisplayLabel(eng.protocol, eng.engine));
  if (caps) {
    out.push(caps.nativeResume === 'native' ? '原生续接' : '自动摘要降级');
    if (caps.hostApproval && caps.hostApproval !== 'none') out.push('宿主审批拦截');
    if (caps.goalMode && caps.goalMode !== 'none') out.push(caps.goalMode === 'native' ? '原生 Goal' : '标记 Goal');
    if (caps.effort) out.push('思考强度');
    if (caps.serviceTier) out.push('速度档位');
    if (caps.images === 'native') out.push('原生图片');
    else if (caps.images === 'path-fallback') out.push('图片路径降级');
    out.push(`${collabChannelLabel(eng)} 协作`);
  } else {
    out.push(safetyTierLabel(eng.safetyTier, eng.engine));
  }
  return out;
}

function renderEnvProfilesSection(eng: CockpitEngineFullView, online: boolean, readOnly = false): string {
  const dis = online && !readOnly ? '' : ' disabled';
  const mode = resolveAccountPoolMode(eng);
  const accounts = eng.accounts.length
    ? eng.accounts
    : [{
      id: `host_default:${eng.engine}`,
      engine: eng.engine,
      kind: 'host_default' as const,
      label: '本机默认环境',
      sortOrder: 0,
      enabled: true,
      active: true,
      routeKind: 'official' as const,
      secretConfigured: false,
      status: eng.installed ? 'ready' as const : 'unauthenticated' as const,
      createdAt: '',
      updatedAt: '',
    }];

  const authCmd = eng.authHint?.command ?? eng.authCommand;
  const rows = accounts.map(acct => {
    const isWarn = acct.status === 'auth_expired' || acct.status === 'unauthenticated';
    const envKeys = Object.keys(acct.config?.extraEnv ?? {});
    const detail = acct.kind === 'host_default'
      ? (authCmd && isWarn
        ? `未检测到登录凭据 · 请在本机终端运行 ${authCmd}`
        : `复用本机 CLI 默认配置与环境变量${eng.selectedPath ? ` · ${eng.selectedPath}` : ''}`)
      : envKeys.length
        ? `自定义环境：${envKeys.join(' · ')}`
        : acct.baseUrl
          ? `上游地址：${acct.baseUrl}`
          : '独立环境 Profile';
    return `<div class="ea-profile-row${acct.active ? ' is-active' : ''}" data-ea-profile-row="${esc(acct.id)}">
      <div class="ea-profile-left">
        <span class="ea-profile-dot${isWarn ? ' is-warn' : ' is-ready'}" aria-hidden="true"></span>
        <div class="ea-profile-info">
          <div class="ea-profile-name">${esc(acct.label || '本机默认环境')}</div>
          <div class="ea-profile-sub">${esc(detail)}</div>
        </div>
      </div>
      <div class="ea-profile-actions">
        ${authCmd && acct.kind === 'host_default'
          ? `<button type="button" class="btn-line ea-btn-sm" data-ea-copy-cmd="${esc(authCmd)}">复制 ${esc(authCmd)}</button>`
          : ''}
        ${acct.active
          ? '<span class="ea-chip is-accent">当前使用</span>'
          : readOnly
            ? ''
            : `<button type="button" class="btn-line ea-btn-sm" data-ea-activate="${esc(acct.id)}" data-ea-acct-engine="${esc(eng.engine)}"${dis}>切换使用</button>`}
        ${!readOnly && acct.kind !== 'host_default'
          ? `<button type="button" class="btn-ghost ea-btn-sm is-danger" data-ea-delete="${esc(acct.id)}" data-ea-acct-engine="${esc(eng.engine)}"${dis}>删除</button>`
          : ''}
      </div>
    </div>`;
  }).join('');

  return `<section class="ea-block" data-ea-env-profiles>
    <div class="ea-block-head">
      <h3 class="ea-block-title">身份与环境配置</h3>
      ${!readOnly && mode === 'env-profiles'
        ? `<button type="button" class="btn-line ea-btn-sm" data-ea-open-env-profile="${esc(eng.engine)}"${dis}>${EA_ICONS.plus}<span>新增环境 Profile</span></button>`
        : '<span class="ea-muted-sm">本机宿主默认凭据</span>'}
    </div>
    <div class="ea-profile-list">${rows}</div>
  </section>`;
}

function renderModelPrefsSection(eng: CockpitEngineFullView, state: EnginesAccountsViewState): string {
  const readOnly = Boolean(state.readOnly);
  const dis = state.online && !readOnly ? '' : ' disabled';
  const prefs = eng.modelPrefs;
  const allowCustom = !readOnly && (eng.capabilities?.allowCustomModel ?? true);
  const hiddenSet = new Set(prefs?.hiddenModels ?? []);
  const customModels = prefs?.customModels ?? [];
  const defaultModel = prefs?.defaultModel;
  const modelIds = [...new Set([
    ...(defaultModel ? [defaultModel] : []),
    ...customModels,
    ...hiddenSet,
  ])];
  if (!modelIds.length && !allowCustom) return '';

  return `<section class="ea-block" data-ea-model-prefs>
    <div class="ea-block-head">
      <h3 class="ea-block-title">模型偏好</h3>
      <span class="ea-muted-sm">${defaultModel ? `默认：${esc(defaultModel)}` : '跟随 CLI 默认'}</span>
    </div>
    ${modelIds.length ? `<div class="ea-model-list">
      ${modelIds.map(modelId => {
        const isDefault = defaultModel === modelId;
        const isHidden = hiddenSet.has(modelId);
        return `<div class="ea-model-row${isHidden ? ' is-hidden' : ''}">
          <div class="ea-model-left">
            ${readOnly
              ? (isDefault ? '<span class="ea-chip is-accent">默认</span>' : '')
              : `<button type="button" class="ea-chip${isDefault ? ' is-accent' : ''}" data-ea-set-default-model="${esc(modelId)}"${dis}>${isDefault ? '默认' : '设为默认'}</button>`}
            <code class="ea-model-id">${esc(modelId)}</code>
          </div>
          <div class="ea-model-actions">
            ${readOnly
              ? (isHidden ? '<span class="ea-muted-sm">已隐藏</span>' : '')
              : `<button type="button" class="btn-ghost ea-btn-sm" data-ea-toggle-hide-model="${esc(modelId)}"${dis}>${isHidden ? '已隐藏' : '显示中'}</button>`}
          </div>
        </div>`;
      }).join('')}
    </div>` : '<p class="ea-muted-sm">启动或探测后自动同步可用模型；也可直接追加常用模型 ID。</p>'}
    ${allowCustom ? `<div class="ea-inline-input">
      <input type="text" class="cockpit-branch-input" data-ea-custom-model-input value="${esc(state.customModelDraft ?? '')}" placeholder="输入自定义模型 ID（如 deepseek-reasoner / kimi-k2.5）"${dis}>
      <button type="button" class="btn-line ea-btn-sm" data-ea-add-custom-model${dis}>追加模型</button>
    </div>` : ''}
  </section>`;
}

function formatInstallOriginLabel(origin: CockpitCliInstallOrigin, pkg?: string, selectedPath?: string): string {
  if (origin === 'homebrew-cask') return pkg ? `Homebrew Cask (${pkg})` : 'Homebrew Cask';
  if (origin === 'homebrew-formula') return pkg ? `Homebrew (${pkg})` : 'Homebrew';
  if (origin === 'npm') return pkg ? `npm (${pkg})` : 'npm';
  if (origin === 'pnpm') return pkg ? `pnpm (${pkg})` : 'pnpm';
  if (origin === 'bun') return pkg ? `bun (${pkg})` : 'bun';
  if (origin === 'uv') return pkg ? `uv (${pkg})` : 'uv';
  if (origin === 'standalone') return '官方独立安装器';
  if (origin === 'app-bundle') {
    const appName = /(?:^|\/)([^/]+\.app)\/Contents\//i.exec((selectedPath ?? '').replace(/\\/g, '/'))?.[1];
    return appName ? `桌面应用内置 (${appName})` : '桌面应用内置';
  }
  if (origin === 'script') return '官方安装脚本';
  if (origin === 'custom') return '自定义命令';
  return '本机路径';
}

function renderInlineUpgradePanel(session: CockpitInstallSessionView): string {
  const isInstall = session.action !== 'upgrade';
  const pct = session.status === 'verifying'
    ? 90
    : session.status === 'failed'
      ? 100
      : 56;
  const statusText = session.status === 'running'
    ? (isInstall ? '安装中…' : '升级中…')
    : session.status === 'verifying'
      ? (isInstall ? '校验版本并切换 CLI…' : '校验版本并回收旧进程…')
      : '已中止';
  return `<div class="ea-upgrade-panel" data-ea-upgrade-panel="${esc(session.engine)}" data-ea-install-status="${esc(session.status)}">
    <div class="ea-install-stage-row">
      <span class="ea-install-stage${session.status === 'failed' ? ' is-error' : ''}">${esc(session.stage)}</span>
      <span class="ea-install-stage-right">
        <span class="ea-muted-sm">${statusText}</span>
        ${session.status === 'failed' ? `<button type="button" class="btn-ghost ea-btn-xs" data-ea-dismiss-upgrade="${esc(session.engine)}">收起</button>` : ''}
      </span>
    </div>
    <div class="ea-install-bar${session.status === 'running' || session.status === 'verifying' ? ' is-active' : ''}">
      <div class="ea-install-bar-fill${session.status === 'failed' ? ' is-stop' : ''}" style="width:${pct}%"></div>
    </div>
    ${session.error ? `<p class="ea-error" role="alert">${esc(session.error)}</p>` : ''}
    <pre class="ea-install-log">${esc(session.outputTail || `$ ${session.command}`)}</pre>
  </div>`;
}

function renderUninstalledDetailPanel(
  entry: CockpitCatalogEntry,
  state: EnginesAccountsViewState,
): string {
  const dis = state.online ? '' : ' disabled';
  const install = state.installsByEngine?.get(entry.engine) ?? entry.activeInstall;
  const isRunning = install?.status === 'running' || install?.status === 'verifying';
  const manualOnly = Boolean(entry.installHint.manualOnly);
  const prereq = entry.installPrereq;
  const prereqBlocked = !manualOnly && Boolean(prereq && !prereq.available);
  const protoLabel = protocolDisplayLabel(entry.protocol, entry.engine);
  const safetyLabel = safetyTierLabel(entry.safetyTier, entry.engine);
  const capTags = capabilityTagsForEngine(entry).filter(tag => tag !== protoLabel && tag !== safetyLabel);

  let ctaHtml: string;
  if (state.readOnly) {
    ctaHtml = `<button type="button" class="btn-line ea-btn-sm" data-ea-copy-cmd="${esc(entry.installHint.command)}">复制官方命令</button>`;
  } else if (manualOnly) {
    ctaHtml = `<button type="button" class="btn-ink ea-btn-sm" data-ea-open-docs="${esc(entry.installHint.docsUrl || entry.docsUrl || '')}">打开官方文档</button>`;
  } else if (isRunning && install) {
    ctaHtml = `<button type="button" class="btn-line ea-btn-sm" data-ea-cancel-install="${esc(install.installId)}"${dis}>取消安装</button>`;
  } else if (install?.status === 'succeeded') {
    ctaHtml = `<button type="button" class="btn-ink ea-btn-sm" data-ea-select-engine="${esc(entry.engine)}">进入配置</button>`;
  } else if (prereqBlocked) {
    ctaHtml = `<button type="button" class="btn-line ea-btn-sm" data-ea-copy-cmd="${esc(entry.installHint.command)}">复制官方命令</button>`;
  } else {
    ctaHtml = `<button type="button" class="btn-ink ea-btn-sm" data-ea-start-install="${esc(entry.engine)}"${dis}>${EA_ICONS.downloadSm}<span>${install?.status === 'failed' ? '重试下载并启用' : '下载并启用'}</span></button>`;
  }

  const prereqChipHtml = manualOnly
    ? '<span class="ea-chip">需手动安装</span>'
    : prereq
      ? `<span class="ea-chip${prereq.available ? ' is-ok' : ' is-warn'}" title="${esc(prereq.binaryPath ?? prereq.detail)}">${esc(prereq.detail)}</span>`
      : '';

  const installProgressHtml = install && !manualOnly
    ? `<div class="ea-install-progress" data-ea-install-status="${esc(install.status)}">
        <div class="ea-install-stage-row">
          <span class="ea-install-stage${install.status === 'failed' ? ' is-error' : install.status === 'succeeded' ? ' is-ok' : ''}">${esc(install.stage)}</span>
          <span class="ea-muted-sm">${install.status === 'running' ? '执行中…' : install.status === 'verifying' ? '自动探测中…' : install.status === 'succeeded' ? '已完成' : install.status === 'cancelled' ? '已取消' : '已中止'}</span>
        </div>
        <div class="ea-install-bar${install.status === 'running' || install.status === 'verifying' ? ' is-active' : ''}">
          <div class="ea-install-bar-fill${install.status === 'succeeded' ? ' is-ok' : install.status === 'failed' ? ' is-stop' : ''}" style="width:${install.status === 'succeeded' ? 100 : install.status === 'verifying' ? 90 : install.status === 'failed' ? 100 : 56}%"></div>
        </div>
        ${install.error ? `<p class="ea-error" role="alert">${esc(install.error)}</p>` : ''}
        <pre class="ea-install-log">${esc(install.outputTail || `$ ${install.command}`)}</pre>
        ${install.status === 'succeeded' && (install.authHint?.command || entry.authHint?.command) ? `<div class="ea-install-next">
          <span>后续登录命令：<code>${esc(install.authHint?.command ?? entry.authHint?.command ?? '')}</code></span>
          <button type="button" class="btn-line ea-btn-xs" data-ea-copy-cmd="${esc(install.authHint?.command ?? entry.authHint?.command ?? '')}">复制登录命令</button>
        </div>` : ''}
      </div>`
    : manualOnly && entry.installHint.note
      ? ''
      : `<div class="ea-install-note-row">
        <span class="ea-muted-sm">${state.readOnly
          ? '远端配对模式仅提供官方安装命令参考；请在宿主机完成安装后再在远端查看。'
          : manualOnly
            ? '官方暂未发布独立一键 CLI 安装包，请按官方文档在本机安装完成后点击顶部「扫描本机」即可自动识别启用。'
            : prereqBlocked
              ? `本机未检测到前置工具 ${prereq?.binary ?? ''}，请先安装前置工具后再点「扫描本机」，或复制上方命令自行安装。`
              : `点击「下载并启用」后将在本机受控终端中执行上述官方安装命令，安装完成后自动扫描并启用。${entry.authHint?.command ? ` 启用后可在终端运行 ${entry.authHint.command} 登录。` : ''}`}</span>
      </div>`;

  return `<section class="ea-install-panel" data-ea-install-panel="${esc(entry.engine)}">
    <div class="ea-hero">
      <div class="ea-hero-main">
        <span class="ea-hero-icon ${agentEngineClass(entry.engine)}" aria-hidden="true">${agentEngineIcon(entry.iconKey || entry.engine, 22)}</span>
        <div class="ea-hero-title-group">
          <h2>${esc(entry.displayName)}</h2>
          <div class="ea-hero-meta">
            <span class="ea-chip">${esc(protocolDisplayLabel(entry.protocol, entry.engine))}</span>
            <span class="ea-chip">${esc(safetyTierLabel(entry.safetyTier, entry.engine))}</span>
            ${prereqChipHtml}
          </div>
        </div>
      </div>
      <div class="ea-hero-actions">
        ${ctaHtml}
      </div>
    </div>

    ${capTags.length ? `<div class="ea-cap-strip" aria-label="引擎能力标签">
      ${capTags.map(tag => `<span class="ea-cap-item"><i class="ea-cap-dot" aria-hidden="true"></i><span>${esc(tag)}</span></span>`).join('')}
    </div>` : ''}

    <div class="ea-block">
      <div class="ea-block-head">
        <h3 class="ea-block-title">${manualOnly ? '手动安装参考' : '官方安装命令'}</h3>
        <button type="button" class="btn-line ea-btn-xs" data-ea-copy-cmd="${esc(entry.installHint.command)}">复制命令</button>
      </div>
      <div class="ea-install-cmd-box">
        <code>${esc(entry.installHint.command)}</code>
      </div>
      ${entry.installHint.note ? `<p class="ea-muted-sm">${esc(entry.installHint.note)}</p>` : ''}
      ${installProgressHtml}
    </div>
  </section>`;
}

function renderDiscoveryModal(
  modal: EnginesViewModalState,
  engines: readonly CockpitEngineFullView[],
  catalogEntries: readonly CockpitCatalogEntry[] = [],
  registryState?: AcpRegistryStateView,
  installsByEngine?: ReadonlyMap<string, CockpitInstallSessionView>,
): string {
  const tab: DiscoveryModalTab = modal.discoveryTab ?? 'catalog';
  const filter: CatalogFilterKind = modal.catalogFilter ?? 'all';
  const query = (modal.catalogQuery ?? '').trim().toLowerCase();
  const engineById = new Map(engines.map(e => [e.engine, e]));

  let bodyHtml = '';
  if (tab === 'catalog') {
    const filtered = catalogEntries.filter(entry => {
      if (filter === 'installed' && !entry.installed) return false;
      if (filter !== 'all' && filter !== 'installed' && entry.category !== filter) return false;
      if (query) {
        const hay = `${entry.engine} ${entry.displayName} ${entry.shortName} ${entry.vendor ?? ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const filterBtns: Array<{ id: CatalogFilterKind; label: string }> = [
      { id: 'all', label: `全部 (${catalogEntries.length})` },
      { id: 'installed', label: `已安装 (${catalogEntries.filter(e => e.installed).length})` },
      { id: 'cn', label: '国内主流' },
      { id: 'global', label: '海外大厂' },
      { id: 'oss', label: '开源极客' },
    ];

    bodyHtml = `<div class="ea-disc-body" data-ea-discovery-tab-panel="catalog">
      <div class="ea-disc-search-row">
        <input type="search" class="cockpit-branch-input" data-ea-catalog-search value="${esc(modal.catalogQuery ?? '')}" placeholder="搜索 30+ 主流 Agent（如 dsh、codebuddy、zcode、omp、pi、gemini…）">
      </div>
      <div class="ea-disc-filters" role="group" aria-label="按分类筛选">
        ${filterBtns.map(f => `<button type="button" class="ea-filter-pill${filter === f.id ? ' is-active' : ''}" data-ea-catalog-filter="${f.id}">${esc(f.label)}</button>`).join('')}
      </div>
      <div class="ea-catalog-list">
        ${filtered.length ? filtered.map(entry => {
          const live = engineById.get(entry.engine);
          const installed = live?.installed ?? entry.installed;
          const enabled = live?.enabled ?? entry.enabled;
          const copied = modal.copiedKey === entry.engine;
          const activeInstall = installsByEngine?.get(entry.engine) ?? entry.activeInstall;
          const installing = activeInstall?.status === 'running' || activeInstall?.status === 'verifying';
          const manualOnly = Boolean(entry.installHint.manualOnly);
          let actionHtml: string;
          if (enabled) {
            actionHtml = `<button type="button" class="btn-line ea-btn-sm" data-ea-catalog-open="${esc(entry.engine)}">已启用 · 配置</button>`;
          } else if (installed) {
            actionHtml = `<button type="button" class="btn-ink ea-btn-sm" data-ea-quick-enable="${esc(entry.engine)}"${modal.busy ? ' disabled' : ''}>立即启用</button>`;
          } else if (manualOnly) {
            actionHtml = `<button type="button" class="btn-ghost ea-btn-sm" data-ea-copy-install="${esc(entry.engine)}" data-ea-copy-cmd="${esc(entry.installHint.command)}">${copied ? '已复制' : '复制参考'}</button>
              <button type="button" class="btn-line ea-btn-sm" data-ea-open-docs="${esc(entry.installHint.docsUrl || entry.docsUrl || '')}">官方文档</button>`;
          } else if (installing) {
            actionHtml = `<button type="button" class="btn-line ea-btn-sm" data-ea-open-install="${esc(entry.engine)}">安装中 · 查看</button>`;
          } else {
            actionHtml = `<button type="button" class="btn-ghost ea-btn-sm" data-ea-copy-install="${esc(entry.engine)}" data-ea-copy-cmd="${esc(entry.installHint.command)}">${copied ? '已复制' : '复制命令'}</button>
              <button type="button" class="btn-ink ea-btn-sm" data-ea-open-install="${esc(entry.engine)}">下载并启用</button>`;
          }
          return `<div class="ea-catalog-row" data-ea-catalog-row="${esc(entry.engine)}">
            <div class="ea-catalog-left">
              <span class="ea-brand-glyph ${agentEngineClass(entry.engine)}" aria-hidden="true">${agentEngineIcon(entry.iconKey || entry.engine)}</span>
              <div class="ea-catalog-info">
                <div class="ea-catalog-name">
                  <strong>${esc(entry.displayName)}</strong>
                  <span class="ea-chip">${esc(protocolDisplayLabel(entry.protocol, entry.engine))}</span>
                  <span class="ea-chip">${esc(safetyTierLabel(entry.safetyTier, entry.engine))}</span>
                  ${installed ? '<span class="ea-chip is-ok">本机已安装</span>' : manualOnly ? '<span class="ea-chip">手动安装</span>' : entry.installPrereq ? `<span class="ea-chip${entry.installPrereq.available ? ' is-ok' : ' is-warn'}">${esc(entry.installPrereq.binary)}</span>` : ''}
                </div>
                <div class="ea-catalog-sub"><code>${esc(entry.installHint.command)}</code></div>
              </div>
            </div>
            <div class="ea-catalog-right">${actionHtml}</div>
          </div>`;
        }).join('') : '<p class="ea-muted-sm">没有匹配的 Agent，可在「自定义 ACP / Pi-RPC」标签页手动接入任意 CLI。</p>'}
      </div>
    </div>`;
  } else if (tab === 'registry') {
    const items = registryState?.items ?? [];
    const syncText = registryState?.syncedAt
      ? `上次同步：${new Date(registryState.syncedAt).toLocaleString()}（${registryState.source === 'remote' ? '远端实时' : registryState.source === 'cache' ? '本地缓存' : '离线快照'}）`
      : '仅作只读目录发现，绝不自动下载或执行远端二进制';
    bodyHtml = `<div class="ea-disc-body" data-ea-discovery-tab-panel="registry">
      <div class="ea-registry-bar">
        <span class="ea-muted-sm">${esc(syncText)}</span>
        <button type="button" class="btn-line ea-btn-sm" data-ea-sync-registry${modal.syncingRegistry ? ' disabled' : ''}>${modal.syncingRegistry ? '同步中…' : '同步官方 Registry'}</button>
      </div>
      ${(registryState?.lastError || registryState?.error) ? `<p class="ea-error" role="status">${esc(registryState?.lastError || registryState?.error || '')}</p>` : ''}
      <div class="ea-catalog-list">
        ${items.map(item => `<div class="ea-catalog-row" data-ea-registry-row="${esc(item.id)}">
          <div class="ea-catalog-left">
            <span class="ea-brand-glyph is-engine-default" aria-hidden="true">${agentEngineIcon(item.id)}</span>
            <div class="ea-catalog-info">
              <div class="ea-catalog-name">
                <strong>${esc(item.name)}</strong>
                ${item.version ? `<span class="ea-chip">v${esc(item.version)}</span>` : ''}
                ${item.vendor ? `<span class="ea-muted-sm">${esc(item.vendor)}</span>` : ''}
              </div>
              <div class="ea-catalog-sub">${esc(item.description)}</div>
            </div>
          </div>
          <div class="ea-catalog-right">
            <button type="button" class="btn-line ea-btn-sm" data-ea-prefill-custom="${esc(item.id)}">填入自定义表单</button>
          </div>
        </div>`).join('')}
      </div>
    </div>`;
  } else {
    const proto = modal.customProtocol ?? 'acp';
    const probe = modal.customProbe;
    bodyHtml = `<div class="ea-form-stack" data-ea-discovery-tab-panel="custom">
      <p class="ea-modal-desc">接入任意遵循标准 ACP（JSON-RPC stdio）或 Pi / OMP RPC（JSONL stdio）的本机 CLI。命令逐项直接执行，不经过 Shell 展开；环境变量支持 <code>\${env:VAR}</code> 引用，不落盘明文密钥。</p>
      <div class="ea-inline-row">
        <label class="cockpit-branch-field"><span>显示名称</span>
          <input type="text" class="cockpit-branch-input" data-ea-field="customName" value="${esc(modal.customName ?? '')}" placeholder="例如：公司内网 Agent / My Pi">
        </label>
        <label class="cockpit-branch-field"><span>通信协议</span>
          <select class="cockpit-branch-input" data-ea-field="customProtocol">
            <option value="acp"${proto === 'acp' ? ' selected' : ''}>标准 ACP（JSON-RPC stdio）</option>
            <option value="pi-rpc"${proto === 'pi-rpc' ? ' selected' : ''}>Pi / OMP RPC（JSONL stdio）</option>
          </select>
        </label>
      </div>
      <label class="cockpit-branch-field"><span>启动命令与参数（空格分隔，含空格路径可用引号包裹）</span>
        <input type="text" class="cockpit-branch-input" data-ea-field="customCommand" value="${esc(modal.customCommand ?? '')}" placeholder="${proto === 'pi-rpc' ? '/opt/homebrew/bin/pi --mode rpc' : '/usr/local/bin/my-agent --acp'}">
      </label>
      <p class="ea-muted-sm">提示：若命令包含 <code>npx</code> / <code>uvx</code>，点击「测试连接」时将现场拉取并运行对应命令行包。</p>
      <label class="cockpit-branch-field"><span>附加非机密环境变量（每行 KEY=VALUE，可选）</span>
        <textarea class="cockpit-branch-input ea-textarea" rows="2" data-ea-field="customEnv" placeholder="API_BASE=https://llm.internal/v1&#10;API_KEY=\${env:MY_AGENT_KEY}">${esc(modal.customEnv ?? '')}</textarea>
      </label>
      <label class="cockpit-branch-field"><span>默认模型 ID（可选）</span>
        <input type="text" class="cockpit-branch-input" data-ea-field="customDefaultModel" value="${esc(modal.customDefaultModel ?? '')}" placeholder="留空由握手探测决定">
      </label>
      ${(() => {
        if (!probe) return '';
        const detectedModels = probe.handshake?.models ?? probe.models ?? [];
        const latencyMs = probe.handshake?.latencyMs ?? probe.latencyMs;
        return `<div class="${probe.ok ? 'ea-ok' : 'ea-error'}" role="status" data-ea-custom-probe-result>
        ${esc(probe.message)}${probe.ok && detectedModels.length ? ` · 探测到 ${detectedModels.length} 个模型` : ''}${latencyMs !== undefined ? ` (${latencyMs}ms)` : ''}
      </div>`;
      })()}
      ${modal.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
      <div class="ea-modal-actions">
        <button type="button" class="btn-line" data-ea-probe-custom${modal.busy ? ' disabled' : ''}>${modal.busy ? '探测中…' : '测试连接'}</button>
        <button type="button" class="btn-line" data-ea-modal-close>取消</button>
        <button type="button" class="btn-ink" data-ea-create-custom${modal.busy ? ' disabled' : ''}>${modal.busy ? '保存中…' : '保存并启用'}</button>
      </div>
    </div>`;
  }

  return `<div class="ea-modal-backdrop" data-ea-modal-backdrop>
    <div class="ea-modal is-wide" role="dialog" aria-label="发现与接入 Agent">
      <div class="ea-modal-head">
        <h3>发现与接入 Agent</h3>
        <button type="button" class="btn-ghost ea-btn-icon" data-ea-modal-close aria-label="关闭">${EA_ICONS.close}</button>
      </div>
      <div class="ea-tabs" role="tablist">
        <button type="button" class="ea-tab${tab === 'catalog' ? ' is-active' : ''}" data-ea-discovery-tab="catalog" role="tab">30+ 主流目录</button>
        <button type="button" class="ea-tab${tab === 'registry' ? ' is-active' : ''}" data-ea-discovery-tab="registry" role="tab">官方 ACP Registry</button>
        <button type="button" class="ea-tab${tab === 'custom' ? ' is-active' : ''}" data-ea-discovery-tab="custom" role="tab">自定义 ACP / Pi-RPC</button>
      </div>
      ${bodyHtml}
    </div>
  </div>`;
}

export function renderEnginesAccountsModal(
  modal: EnginesViewModalState,
  engines: readonly CockpitEngineFullView[],
  catalogEntries?: readonly CockpitCatalogEntry[],
  registryState?: AcpRegistryStateView,
  installsByEngine?: ReadonlyMap<string, CockpitInstallSessionView>,
): string {
  if (modal.kind === 'discovery') {
    return renderDiscoveryModal(modal, engines, catalogEntries, registryState, installsByEngine);
  }

  if (modal.kind === 'add-env-profile') {
    const engName = engineDisplayLabelById(modal.engine, engines);
    return `<div class="ea-modal-backdrop" data-ea-modal-backdrop>
      <div class="ea-modal" role="dialog" aria-label="新增环境 Profile">
        <div class="ea-modal-head">
          <h3>为 ${esc(engName)} 新增环境 Profile</h3>
          <button type="button" class="btn-ghost ea-btn-icon" data-ea-modal-close aria-label="关闭">${EA_ICONS.close}</button>
        </div>
        <div class="ea-form-stack">
          <p class="ea-modal-desc">通过环境变量切换不同网关、模型源或团队配置；推荐使用 <code>\${env:VAR}</code> 引用本机 Shell 变量，如需独立密钥可填在下方 0600 密钥框中。</p>
          <label class="cockpit-branch-field"><span>Profile 名称</span>
            <input type="text" class="cockpit-branch-input" data-ea-field="label" value="${esc(modal.label ?? '')}" placeholder="例如：公司内网网关 / OpenRouter">
          </label>
          <label class="cockpit-branch-field"><span>环境变量覆盖（每行 KEY=VALUE）</span>
            <textarea class="cockpit-branch-input ea-textarea" rows="3" data-ea-field="profileEnv" placeholder="DEEPSEEK_BASE_URL=https://llm.internal/v1&#10;DEEPSEEK_API_KEY=\${env:CORP_DS_KEY}">${esc(modal.profileEnv ?? '')}</textarea>
          </label>
          <label class="cockpit-branch-field"><span>可选 0600 托管密钥（不回显）</span>
            <input type="password" class="cockpit-branch-input" data-ea-field="apiKey" value="${esc(modal.apiKey ?? '')}" autocomplete="new-password" placeholder="留空则仅使用上述环境变量">
          </label>
          ${modal.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
          <div class="ea-modal-actions">
            <button type="button" class="btn-line" data-ea-modal-close>取消</button>
            <button type="button" class="btn-ink" data-ea-save-env-profile${modal.busy ? ' disabled' : ''}>${modal.busy ? '保存中…' : '保存 Profile'}</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  if (modal.kind === 'tos-confirm') {
    return `<div class="ea-modal-backdrop" data-ea-modal-backdrop>
      <div class="ea-modal" role="dialog" aria-label="开启自动轮换风险确认">
        <div class="ea-modal-head">
          <h3>开启限额自动轮换前请确认</h3>
          <button type="button" class="btn-ghost ea-btn-icon" data-ea-modal-close aria-label="关闭">${EA_ICONS.close}</button>
        </div>
        <p class="ea-modal-desc">Armil 坚持 BYOS 本机自用原则，只调用未修改的官方 CLI，绝不抽取 OAuth 令牌做外部代理或多人共享。</p>
        <p class="ea-modal-desc">Google Antigravity、Anthropic 与 OpenAI 均对消费级订阅账号的多号高频轮换有各自使用条款限制。开启后默认采用「顺位粘性 + 撞限额故障转移」，仅在触发限额/429 或达到预切阈值时切至下一可用账号（或末尾中转兜底），相关合规责任由本机账号持有者自行评估。</p>
        ${modal.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
        <div class="ea-modal-actions">
          <button type="button" class="btn-line" data-ea-modal-close>取消</button>
          <button type="button" class="btn-ink" data-ea-tos-confirm${modal.busy ? ' disabled' : ''}>我已了解，开启自动轮换</button>
        </div>
      </div>
    </div>`;
  }

  const tab = modal.tab ?? 'oauth';
  const login = modal.login;
  const engName = engineDisplayLabelById(modal.engine, engines);
  const fullIsolatedEngines = engines.filter(e => resolveAccountPoolMode(e) === 'full-isolated');
  const needsPasteInput = Boolean(
    login && (
      /paste\s+the\s+authorization\s+code|paste.*(?:code|url)|enter.*(?:code|url)|device[_ -]?code/i.test(login.outputTail)
      || /redirect_uri=https?(?:%3A%2F%2F|:\/\/)antigravity\.google(?:%2F|\/)oauth-callback/i.test(login.authUrl ?? '')
    ),
  );
  const ptyOpen = modal.showPty ?? (needsPasteInput || login?.status === 'failed');
  const enginePicker = !login && modal.allowPickEngine && fullIsolatedEngines.length > 1
    ? `<div class="ea-modal-engines" role="radiogroup" aria-label="选择所属引擎">
        ${fullIsolatedEngines.map(e => `<button type="button" class="ea-modal-engine-btn${e.engine === modal.engine ? ' is-active' : ''}" data-ea-modal-engine="${esc(e.engine)}">
          <span class="ea-brand-glyph ${agentEngineClass(e.engine)}" aria-hidden="true">${agentEngineIcon(e.iconKey || e.engine)}</span>
          <span>${esc(engineDisplayLabel(e))}</span>
        </button>`).join('')}
      </div>`
    : '';

  const oauthBody = login
    ? `<div class="ea-login-flow">
        <p class="ea-modal-desc">状态：<strong>${esc(
          login.status === 'succeeded' ? '登录成功，账号已加入池中'
            : login.status === 'waiting_browser'
              ? (needsPasteInput
                ? '请在浏览器中完成授权，然后将授权码或完整回调链接粘贴到下方输入框并发送…'
                : '请在浏览器中完成授权（如浏览器未自动弹出，可点击下方按钮手动打开）…')
              : login.status === 'failed' ? '登录未完成'
                : login.status === 'cancelled' ? '已取消登录'
                  : '正在拉起原生 CLI 登录…',
        )}</strong></p>
        ${login.authUrl ? `<div class="ea-auth-url-box">
          <div class="ea-auth-url-actions">
            <button type="button" class="btn-ink ea-btn-sm" data-ea-open-auth-url="${esc(login.authUrl)}">在浏览器打开授权页</button>
            <button type="button" class="btn-line ea-btn-sm" data-ea-copy-auth-url="${esc(login.authUrl)}">复制链接</button>
          </div>
          <code class="ea-auth-url">${esc(login.authUrl)}</code>
        </div>` : ''}
        ${modal.openUrlFeedback ? `<p class="${modal.openUrlFeedback.tone === 'error' ? 'ea-error' : 'ea-ok'}" role="${modal.openUrlFeedback.tone === 'error' ? 'alert' : 'status'}" data-ea-open-url-feedback>${esc(modal.openUrlFeedback.text)}</p>` : ''}
        ${login.error ? `<p class="ea-error" role="alert">${esc(login.error)}</p>` : ''}
        ${modal.error && modal.error !== login.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
        <details class="ea-pty-box"${ptyOpen ? ' open' : ''}>
          <summary>终端输出与交互兜底（SSO / 设备码 / 手动回调）</summary>
          <pre class="ea-pty-log">${esc(login.outputTail || '等待原生 CLI 输出…')}</pre>
          ${login.status === 'pending' || login.status === 'waiting_browser' ? `<div class="ea-pty-input-row">
            <input type="text" class="cockpit-branch-input" data-ea-pty-input placeholder="${esc(needsPasteInput ? '粘贴浏览器授权码或完整回调链接，按回车发送…' : '需要手动输入验证码或回车时填这里…')}">
            <button type="button" class="btn-line ea-btn-sm" data-ea-pty-send>发送</button>
          </div>` : ''}
        </details>
      </div>`
    : `<div class="ea-form-stack">
        <p class="ea-modal-desc">将在独立隔离目录中调用本机未修改的 <code>${esc(modal.engine === 'agy' ? 'agy acp --login' : modal.engine === 'codex' ? 'codex login' : 'claude auth login')}</code>，不会覆盖系统终端的默认登录态。</p>
        <label class="cockpit-branch-field"><span>账号名称（可选）</span><input type="text" class="cockpit-branch-input" data-ea-field="label" value="${esc(modal.label ?? '')}" placeholder="例如：工作主号 / 个人 Ultra"></label>
        ${modal.engine === 'claude-code' ? `<div class="ea-inline-row">
          <label class="cockpit-branch-field"><span>登录模式</span>
            <select class="cockpit-branch-input" data-ea-field="claudeMode">
              <option value="claudeai"${modal.claudeMode !== 'console' ? ' selected' : ''}>Claude 订阅账号 (--claudeai)</option>
              <option value="console"${modal.claudeMode === 'console' ? ' selected' : ''}>Anthropic Console (--console)</option>
            </select>
          </label>
          <label class="ea-check"><input type="checkbox" data-ea-field="sso"${modal.sso ? ' checked' : ''}><span>SSO 登录</span></label>
        </div>` : ''}
        ${modal.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
        <div class="ea-modal-actions">
          <button type="button" class="btn-line" data-ea-modal-close>取消</button>
          <button type="button" class="btn-ink" data-ea-start-oauth${modal.busy ? ' disabled' : ''}>${modal.busy ? '启动中…' : `使用 ${esc(engName)} 官方登录`}</button>
        </div>
      </div>`;

  const relayBody = `<div class="ea-form-stack">
    <p class="ea-modal-desc">密钥仅保存在本机核心数据目录的 <code>0600</code> 受限文件中，绝不回显或上传。新增的中转/API Key 默认排在官方账号之后作为兜底。</p>
    <label class="cockpit-branch-field"><span>通道名称</span><input type="text" class="cockpit-branch-input" data-ea-field="label" value="${esc(modal.label ?? '')}" placeholder="例如：本地中转 127.0.0.1"></label>
    <label class="cockpit-branch-field"><span>类型</span>
      <select class="cockpit-branch-input" data-ea-field="relayKind">
        <option value="relay"${modal.relayKind !== 'api_key' ? ' selected' : ''}>自定义中转（自定义地址 + Key）</option>
        <option value="api_key"${modal.relayKind === 'api_key' ? ' selected' : ''}>官方 API Key</option>
      </select>
    </label>
    ${modal.relayKind !== 'api_key' ? `<label class="cockpit-branch-field"><span>上游地址</span><input type="url" class="cockpit-branch-input" data-ea-field="baseUrl" value="${esc(modal.baseUrl ?? '')}" placeholder="${esc(modal.engine === 'codex' ? 'http://127.0.0.1:8317/v1' : modal.engine === 'claude-code' ? 'https://relay.example.com' : 'https://generativelanguage.googleapis.com')}"></label>` : ''}
    <label class="cockpit-branch-field"><span>API Key</span><input type="password" class="cockpit-branch-input" data-ea-field="apiKey" value="${esc(modal.apiKey ?? '')}" autocomplete="new-password" placeholder="粘贴 API Key 或中转令牌"></label>
    <label class="cockpit-branch-field"><span>鉴权方式</span>
      <select class="cockpit-branch-input" data-ea-field="authMode">
        <option value="bearer"${modal.authMode === 'bearer' ? ' selected' : ''}>Authorization: Bearer</option>
        <option value="x-api-key"${modal.authMode === 'x-api-key' ? ' selected' : ''}>x-api-key</option>
        <option value="x-goog-api-key"${modal.authMode === 'x-goog-api-key' ? ' selected' : ''}>x-goog-api-key</option>
      </select>
    </label>
    <label class="cockpit-branch-field"><span>默认模型（可选）</span><input type="text" class="cockpit-branch-input" data-ea-field="defaultModel" value="${esc(modal.defaultModel ?? '')}" placeholder="留空跟随 CLI 默认"></label>
    ${modal.testMessage ? `<p class="${modal.testOk ? 'ea-ok' : 'ea-error'}" role="status">${esc(modal.testMessage)}</p>` : ''}
    ${modal.error ? `<p class="ea-error" role="alert">${esc(modal.error)}</p>` : ''}
    <div class="ea-modal-actions">
      <button type="button" class="btn-line" data-ea-test-relay${modal.busy ? ' disabled' : ''}>测试连通</button>
      <button type="button" class="btn-line" data-ea-modal-close>取消</button>
      <button type="button" class="btn-ink" data-ea-save-relay${modal.busy ? ' disabled' : ''}>${modal.busy ? '保存中…' : '保存通道'}</button>
    </div>
  </div>`;

  return `<div class="ea-modal-backdrop" data-ea-modal-backdrop>
    <div class="ea-modal" role="dialog" aria-label="添加账号或通道">
      <div class="ea-modal-head">
        <h3>为 ${esc(engName)} 添加账号 / 通道</h3>
        <button type="button" class="btn-ghost ea-btn-icon" data-ea-modal-close aria-label="关闭">${EA_ICONS.close}</button>
      </div>
      ${enginePicker}
      ${!login ? `<div class="ea-tabs" role="tablist">
        <button type="button" class="ea-tab${tab === 'oauth' ? ' is-active' : ''}" data-ea-modal-tab="oauth" role="tab">官方账号登录</button>
        <button type="button" class="ea-tab${tab === 'relay' ? ' is-active' : ''}" data-ea-modal-tab="relay" role="tab">API Key / 中转</button>
      </div>` : ''}
      ${tab === 'oauth' ? oauthBody : relayBody}
      ${login && (login.status === 'pending' || login.status === 'waiting_browser')
        ? `<div class="ea-modal-actions"><button type="button" class="btn-line" data-ea-cancel-login>取消登录</button></div>`
        : login
          ? `<div class="ea-modal-actions"><button type="button" class="btn-ink" data-ea-modal-close>完成</button></div>`
          : ''}
    </div>
  </div>`;
}

interface Aggregate7dSummary {
  costUsd: number;
  tokens: number;
  hasPriced: boolean;
  hasUnknown: boolean;
}

function sumEngine7d(eng: CockpitEngineFullView): Aggregate7dSummary {
  let costUsd = 0;
  let tokens = 0;
  let hasPriced = false;
  let hasUnknown = false;
  for (const acct of eng.accounts) {
    const w = acct.usageSummary?.window7d;
    if (!w) continue;
    tokens += w.tokens;
    if (w.costUsd === null) {
      hasUnknown = true;
    } else {
      costUsd += w.costUsd;
      if (w.costUsd > 0 || (w.tokens > 0 && !(w.unpricedTokens && w.unpricedTokens >= w.tokens))) hasPriced = true;
      if ((w.unpricedTokens ?? 0) > 0 || (w.unmeterableCalls ?? 0) > 0) hasUnknown = true;
    }
  }
  return { costUsd, tokens, hasPriced, hasUnknown };
}

function formatAggregateCost(agg: Aggregate7dSummary): string {
  if (agg.hasUnknown && !agg.hasPriced) return '费用未知';
  return `${formatUsd(agg.costUsd)}${agg.hasUnknown ? '+' : ''}`;
}

interface InstalledRailItem {
  engine: string;
  displayName: string;
  iconKey: string;
  protocol?: CockpitEngineFullView['protocol'];
  version?: string;
  latestVersion?: string;
  hasUpdate?: boolean;
  canUpgradeInApp?: boolean;
  enabled: boolean;
  installed: boolean;
  isFullIsolated: boolean;
  readyCount: number;
  totalCount: number;
  hasWarn: boolean;
  hasAlert: boolean;
  draggable: boolean;
  sortOrder: number;
}

function resolveEngineStatus(
  eng: CockpitEngineFullView,
  liveStatuses?: readonly CockpitEngineStatus[],
): CockpitEngineStatus | undefined {
  return liveStatuses?.find(s => s.engine === eng.engine) ?? eng.status;
}

function renderEngineMetaLinks(
  eng: CockpitEngineFullView,
  status: CockpitEngineStatus | undefined,
  canOpenSkills: boolean,
): string {
  const parts: string[] = [];
  if (typeof status?.modelCount === 'number' && status.modelCount > 0) {
    parts.push(`<span class="ea-meta-stat">${status.modelCount} 模型</span>`);
  }
  if (typeof status?.skillCount === 'number') {
    const hasSkillErr = Boolean(status.skillErrorCount && status.skillErrorCount > 0);
    const skillLabel = `${status.skillCount} 技能${hasSkillErr ? ` · ${status.skillErrorCount} 告警` : ''}`;
    if (canOpenSkills) {
      parts.push(`<button type="button" class="btn-ghost ea-link-xs${hasSkillErr ? ' is-warn' : ''}" data-ea-open-skills="${esc(eng.engine)}">${esc(skillLabel)} →</button>`);
    } else {
      parts.push(`<span class="ea-meta-stat${hasSkillErr ? ' is-warn' : ''}">${esc(skillLabel)}</span>`);
    }
  } else if (canOpenSkills && (eng.engine === 'claude-code' || eng.engine === 'codex' || eng.engine === 'agy')) {
    parts.push(`<button type="button" class="btn-ghost ea-link-xs" data-ea-open-skills="${esc(eng.engine)}">管理技能 →</button>`);
  }
  return parts.join('');
}

export function renderEnginesAccountsSlots(state: EnginesAccountsViewState): EnginesAccountsPageSlots {
  const isAll = state.selectedTab === 'all';
  const readOnly = Boolean(state.readOnly);
  const dis = state.online && !readOnly ? '' : ' disabled';
  const railQuery = (state.railSearch ?? '').trim().toLowerCase();
  const expandedIds = state.expandedAccountIds ?? new Set<string>();
  const catalogEntries = Array.isArray(state.catalogEntries) ? state.catalogEntries : [];
  const enginesList = Array.isArray(state.engines) ? state.engines : [];
  const engineById = new Map(enginesList.map(e => [e.engine, e]));
  const catalogById = new Map(catalogEntries.map(c => [c.engine, c]));

  // Build unified Installed list (enabled + installed-but-disabled) and Uninstalled list
  const installedItems: InstalledRailItem[] = [];
  const seenInstalled = new Set<string>();
  for (const eng of state.engines) {
    if (!eng.installed && !eng.enabled && !eng.isCustom) {
      // Uninstalled & disabled preset goes to the "未下载" list if present in catalog
      if (catalogById.has(eng.engine)) continue;
    }
    seenInstalled.add(eng.engine);
    const liveStatus = resolveEngineStatus(eng, state.liveEngineStatuses);
    const isFull = resolveAccountPoolMode(eng) === 'full-isolated';
    installedItems.push({
      engine: eng.engine,
      displayName: engineDisplayLabel(eng),
      iconKey: eng.iconKey || eng.engine,
      protocol: eng.protocol,
      version: eng.version ?? liveStatus?.version,
      latestVersion: eng.updateInfo?.status === 'update-available' ? eng.updateInfo.latestVersion : undefined,
      hasUpdate: eng.updateInfo?.status === 'update-available',
      canUpgradeInApp: Boolean(eng.updateInfo?.canUpgradeInApp),
      enabled: eng.enabled,
      installed: eng.installed,
      isFullIsolated: isFull,
      readyCount: eng.poolSummary.ready,
      totalCount: eng.poolSummary.total,
      hasWarn: eng.poolSummary.cooling > 0 || eng.poolSummary.authExpired > 0,
      hasAlert: Boolean(liveStatus?.lastRuntimeAlert || liveStatus?.error),
      draggable: eng.enabled,
      sortOrder: eng.sortOrder ?? 100,
    });
  }
  for (const cat of catalogEntries) {
    if (seenInstalled.has(cat.engine)) continue;
    if (cat.installed || cat.enabled) {
      seenInstalled.add(cat.engine);
      installedItems.push({
        engine: cat.engine,
        displayName: cat.displayName,
        iconKey: cat.iconKey || cat.engine,
        protocol: cat.protocol,
        version: cat.version,
        enabled: cat.enabled,
        installed: cat.installed,
        isFullIsolated: cat.capabilities?.accountPool === 'full-isolated',
        readyCount: 0,
        totalCount: 0,
        hasWarn: false,
        hasAlert: false,
        draggable: cat.enabled,
        sortOrder: 500,
      });
    }
  }
  // Enabled first (by sortOrder), then installed-but-disabled below (by sortOrder)
  installedItems.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.sortOrder - b.sortOrder || a.displayName.localeCompare(b.displayName);
  });

  const uninstalledEntries = catalogEntries.filter(cat => !seenInstalled.has(cat.engine));

  const matchesSearch = (id: string, name: string, extra = '') => {
    if (!railQuery) return true;
    return `${id} ${name} ${extra}`.toLowerCase().includes(railQuery);
  };
  const visibleInstalled = installedItems.filter(item => matchesSearch(item.engine, item.displayName));
  const visibleUninstalled = uninstalledEntries.filter(entry => matchesSearch(entry.engine, entry.displayName, `${entry.vendor ?? ''} ${entry.shortName}`));

  const currentEngine = state.engines.find(e => e.engine === state.selectedEngine);
  const currentCatalog = catalogById.get(state.selectedEngine);
  const selectedUninstalled = !isAll && currentCatalog && (!currentEngine || (!currentEngine.installed && !currentEngine.enabled))
    ? currentCatalog
    : undefined;
  const current = currentEngine ?? state.engines[0];

  // Global aggregate telemetry across all engines
  const installedCount = installedItems.filter(i => i.installed).length;
  const enabledCount = installedItems.filter(i => i.enabled).length;
  let totalReady = 0;
  let totalAccounts = 0;
  const global7d: Aggregate7dSummary = { costUsd: 0, tokens: 0, hasPriced: false, hasUnknown: false };
  const probeTimestamps: string[] = [];
  if (state.updatesCheckedAt) probeTimestamps.push(state.updatesCheckedAt);
  for (const eng of state.engines) {
    totalReady += eng.poolSummary.ready;
    totalAccounts += eng.poolSummary.total;
    const s = sumEngine7d(eng);
    global7d.costUsd += s.costUsd;
    global7d.tokens += s.tokens;
    if (s.hasPriced) global7d.hasPriced = true;
    if (s.hasUnknown) global7d.hasUnknown = true;
    const st = resolveEngineStatus(eng, state.liveEngineStatuses);
    if (st?.probedAt) probeTimestamps.push(st.probedAt);
    if (eng.updateInfo?.checkedAt) probeTimestamps.push(eng.updateInfo.checkedAt);
  }
  const latestProbeLabel = formatAgeLabel(probeTimestamps.sort().at(-1));

  // 1. Left Master Rail (Search + All Overview + Unified Installed with Switch + Collapsible Uninstalled + Footer)
  const globalCostText = formatAggregateCost(global7d);
  const globalCostCls = globalCostText === '费用未知' ? 'ea-cat-unknown' : 'ea-cat-gold';

  const allCatHtml = `<button type="button" class="ea-cat-card${isAll ? ' is-active' : ''}" data-ea-select-engine="all">
    <span class="ea-cat-icon is-all">${EA_ICONS.grid}</span>
    <span class="ea-cat-body">
      <span class="ea-cat-row1">
        <span class="ea-cat-name">全部总览</span>
        <span class="ea-cat-count">${totalReady}/${totalAccounts}</span>
      </span>
      <span class="ea-cat-sub">7D <b class="${globalCostCls}">${esc(globalCostText)}</b> · <span class="ea-cat-tok">${esc(formatCompactTokens(global7d.tokens))}</span></span>
    </span>
  </button>`;

  const installedRailHtml = visibleInstalled.map(item => {
    const brand = brandKey(item.engine);
    const active = !isAll && item.engine === state.selectedEngine ? ' is-active' : '';
    const subParts: string[] = [];
    if (item.version && item.hasUpdate && item.latestVersion) {
      subParts.push(`v${item.version} → v${item.latestVersion}`);
    } else if (item.version) {
      subParts.push(`v${item.version}`);
    }
    if (!item.installed) {
      subParts.push('未安装 CLI');
    } else if (!item.enabled) {
      subParts.push('未启用');
    } else if (item.isFullIsolated) {
      subParts.push(`${item.readyCount}/${item.totalCount}`);
    } else {
      subParts.push(protocolDisplayLabel(item.protocol, item.engine));
    }
    const alertDot = item.hasAlert
      ? '<i class="ea-rail-dot is-stop" title="运行告警" aria-hidden="true"></i>'
      : item.hasWarn
        ? '<i class="ea-rail-dot is-warn" title="存在冷却或异常账号" aria-hidden="true"></i>'
        : item.hasUpdate
          ? `<i class="ea-rail-dot is-accent" title="${esc(item.canUpgradeInApp ? `可一键升级至 v${item.latestVersion ?? ''}` : `发现新版本 v${item.latestVersion ?? ''}（点击查看更新方式）`)}" aria-hidden="true"></i>`
          : '';
    return `<div class="ea-rail-row is-brand-${brand}${active}${item.enabled ? '' : ' is-off'}" data-ea-rail-engine="${esc(item.engine)}" data-ea-select-engine="${esc(item.engine)}"${!readOnly && item.draggable ? ` data-ea-drag-engine="${esc(item.engine)}" draggable="true"` : ''}>
      <span class="ea-rail-icon ${agentEngineClass(item.engine)}" aria-hidden="true">${agentEngineIcon(item.iconKey)}</span>
      <span class="ea-rail-text">
        <span class="ea-rail-name-row">
          <span class="ea-rail-name" title="${esc(item.displayName)}">${esc(item.displayName)}</span>
          ${alertDot}
        </span>
        <span class="ea-rail-sub">${esc(subParts.join(' · '))}</span>
      </span>
      ${readOnly ? '' : `<button type="button" class="ea-pill-switch is-sm${item.enabled ? ' is-on' : ''}" role="switch" aria-checked="${item.enabled ? 'true' : 'false'}" aria-label="${item.enabled ? `停用 ${item.displayName}` : `启用 ${item.displayName}`}" title="${item.enabled ? '已启用（点击关闭）' : '未启用（点击开启）'}" data-ea-toggle-engine="${esc(item.engine)}" data-ea-next-enabled="${item.enabled ? '0' : '1'}"${dis}></button>`}
    </div>`;
  }).join('');

  const uninstalledExpanded = Boolean(railQuery) || (state.uninstalledOpen ?? true);
  const showAllUninstalled = Boolean(railQuery) || Boolean(state.uninstalledShowAll);
  const shownUninstalled = showAllUninstalled
    ? visibleUninstalled
    : visibleUninstalled.slice(0, DEFAULT_UNINSTALLED_PREVIEW_COUNT);

  const uninstalledRailHtml = visibleUninstalled.length
    ? `<button type="button" class="ea-rail-sec-toggle" data-ea-toggle-uninstalled aria-expanded="${uninstalledExpanded ? 'true' : 'false'}">
        <span>未下载 · 可安装 (${visibleUninstalled.length})</span>
        <span class="ea-sec-chev${uninstalledExpanded ? ' is-open' : ''}" aria-hidden="true">${EA_ICONS.chevDown}</span>
      </button>
      ${uninstalledExpanded ? `<div class="ea-rail-list" data-ea-uninstalled-list>
        ${shownUninstalled.map(entry => {
          const active = !isAll && entry.engine === state.selectedEngine ? ' is-active' : '';
          const inst = state.installsByEngine?.get(entry.engine) ?? entry.activeInstall;
          const installing = inst?.status === 'running' || inst?.status === 'verifying';
          const manualOnly = Boolean(entry.installHint.manualOnly);
          const mgr = manualOnly ? '手动' : (entry.installPrereq?.manager ?? 'cli');
          return `<div class="ea-rail-row is-off${active}" data-ea-uninstalled-row="${esc(entry.engine)}" data-ea-open-install="${esc(entry.engine)}">
            <span class="ea-rail-icon ${agentEngineClass(entry.engine)}" aria-hidden="true">${agentEngineIcon(entry.iconKey || entry.engine)}</span>
            <span class="ea-rail-text">
              <span class="ea-rail-name" title="${esc(entry.displayName)}">${esc(entry.displayName)}</span>
              <span class="ea-rail-sub">${esc(mgr)} · ${esc(protocolDisplayLabel(entry.protocol, entry.engine))}</span>
            </span>
            ${installing
              ? `<span class="ea-dl-pill is-installing" data-ea-open-install="${esc(entry.engine)}">${inst?.status === 'verifying' ? '探测中' : '安装中'}</span>`
              : readOnly
                ? `<button type="button" class="ea-dl-pill" data-ea-open-install="${esc(entry.engine)}" title="查看官方安装命令参考"><span>参考</span></button>`
                : manualOnly
                  ? `<button type="button" class="ea-dl-pill" data-ea-open-install="${esc(entry.engine)}" title="查看官方手动安装指引"${dis}><span>指引</span></button>`
                  : `<button type="button" class="ea-dl-pill" data-ea-open-install="${esc(entry.engine)}" title="查看安装命令并下载启用"${dis}>${EA_ICONS.downloadSm}<span>下载</span></button>`}
          </div>`;
        }).join('')}
        ${!showAllUninstalled && visibleUninstalled.length > DEFAULT_UNINSTALLED_PREVIEW_COUNT
          ? `<button type="button" class="btn-ghost ea-rail-more-btn" data-ea-expand-uninstalled-all>展开全部 ${visibleUninstalled.length} 项</button>`
          : ''}
      </div>` : ''}`
    : '';

  const processFooterHtml = state.canOpenProcesses
    ? `<div class="ea-rail-proc-row">
        <span class="ea-rail-proc-text">${esc(state.processSummary || '本机进程状态')}</span>
        <button type="button" class="btn-ghost ea-link-xs" data-ea-open-processes${state.online ? '' : ' disabled'}>进程治理 →</button>
      </div>`
    : '';

  // 2. Right Detail Pane
  let mainBody: string;
  if (!state.engines.length && !catalogEntries.length) {
    mainBody = `<div class="ea-empty"><p>${state.loading ? '正在加载引擎与账号配置…' : '尚未探测到引擎信息'}</p></div>`;
  } else if (selectedUninstalled) {
    mainBody = renderUninstalledDetailPanel(selectedUninstalled, state);
  } else if (isAll) {
    const fullIsolatedEngines = state.engines.filter(e => resolveAccountPoolMode(e) === 'full-isolated' && (e.installed || e.accounts.length > 0));
    const lightweightEngines = state.engines.filter(e => e.enabled && resolveAccountPoolMode(e) !== 'full-isolated');
    const allAccountIds = fullIsolatedEngines.flatMap(eng => eng.accounts.map(a => a.id));
    const allExpanded = allAccountIds.length > 0 && allAccountIds.every(id => expandedIds.has(id));

    const lightweightStrip = lightweightEngines.length
      ? `<section class="ea-block" data-ea-lightweight-overview>
          <div class="ea-block-head">
            <h3 class="ea-block-title">已启用的 ACP / Pi-RPC 引擎</h3>
            <span class="ea-muted-sm">${lightweightEngines.length} 个已启用</span>
          </div>
          <div class="ea-overview-grid">
            ${lightweightEngines.map(eng => {
              const liveStatus = resolveEngineStatus(eng, state.liveEngineStatuses);
              return `<div class="ea-overview-card" data-ea-select-engine="${esc(eng.engine)}" role="button" tabindex="0">
                <div class="ea-overview-top">
                  <span class="ea-overview-title">
                    <span class="ea-brand-glyph ${agentEngineClass(eng.engine)}" aria-hidden="true">${agentEngineIcon(eng.iconKey || eng.engine)}</span>
                    <strong>${esc(engineDisplayLabel(eng))}</strong>
                  </span>
                  <span class="ea-profile-dot ${eng.installed ? 'is-ready' : 'is-warn'}" aria-hidden="true"></span>
                </div>
                <div class="ea-overview-chips">
                  <span class="ea-chip">${esc(protocolDisplayLabel(eng.protocol, eng.engine))}</span>
                  <span class="ea-chip">${esc(safetyTierLabel(eng.safetyTier, eng.engine))}</span>
                  ${typeof liveStatus?.skillCount === 'number' ? `<span class="ea-chip">${liveStatus.skillCount} 技能</span>` : ''}
                </div>
              </div>`;
            }).join('')}
          </div>
        </section>`
      : '';

    const ledgerGroupsHtml = fullIsolatedEngines.map(eng => {
      const liveStatus = resolveEngineStatus(eng, state.liveEngineStatuses);
      const s7 = sumEngine7d(eng);
      const costText = formatAggregateCost(s7);
      const alertText = liveStatus?.lastRuntimeAlert?.summary || liveStatus?.error;
      const metaLinks = renderEngineMetaLinks(eng, liveStatus, Boolean(state.canOpenSkills));

      return `<section class="ea-ledger-group" data-ea-ledger-group="${esc(eng.engine)}">
        <div class="ea-ledger-group-head">
          <div class="ea-ledger-group-left">
            <button type="button" class="ea-ledger-group-title" data-ea-select-engine="${esc(eng.engine)}">
              <span class="ea-brand-glyph ${agentEngineClass(eng.engine)}" aria-hidden="true">${agentEngineIcon(eng.iconKey || eng.engine)}</span>
              <strong>${esc(engineDisplayLabel(eng))}</strong>
              ${eng.version ? `<code class="ea-hero-ver">v${esc(eng.version)}</code>` : ''}
            </button>
            ${eng.rotationEnabled ? renderFailoverChain(eng) : ''}
            ${alertText ? `<span class="ea-chip is-stop" title="${esc(alertText)}">告警：${esc(alertText)}</span>` : ''}
          </div>
          <div class="ea-ledger-group-right">
            ${metaLinks}
            <span class="ea-group-cost">7D <b class="${costText === '费用未知' ? 'ea-cat-unknown' : 'ea-cat-gold'}">${esc(costText)}</b></span>
            <span class="ea-muted-sm">${eng.poolSummary.ready}/${eng.poolSummary.total} 就绪</span>
          </div>
        </div>
        <div class="ea-ledger-table">
          ${eng.accounts.map((acct, idx) => renderAccountLedgerRow(
            acct,
            idx,
            eng.accounts.length,
            state.online,
            expandedIds.has(acct.id),
            state.accountFeedback?.get(acct.id),
            state.engines,
            readOnly,
          )).join('')}
        </div>
      </section>`;
    }).join('');

    mainBody = `<div class="ea-toolbar">
        <div class="ea-toolbar-left">
          <span class="ea-block-title">跨引擎账号池</span>
        </div>
        <div class="ea-toolbar-right">
          ${allAccountIds.length ? `<button type="button" class="btn-ghost ea-btn-sm" data-ea-toggle-expand-all>${allExpanded ? '全部收起' : '全部展开'}</button>` : ''}
          ${readOnly ? '' : `<button type="button" class="btn-line ea-btn-sm" data-ea-refresh-pool${dis || (state.refreshingAccounts ? ' disabled' : '')}>${state.refreshingAccounts ? '探测中…' : '刷新池额度'}</button>`}
        </div>
      </div>
      ${lightweightStrip}
      ${ledgerGroupsHtml}
      ${readOnly ? '' : `<button type="button" class="ea-add-row" data-ea-open-add="oauth"${dis}>
        ${EA_ICONS.plus}
        <span>添加账号或中转通道（独立隔离目录原生 OAuth 登录 · API Key / 自定义中转兜底）</span>
      </button>`}`;
  } else {
    const eng = current!;
    const liveStatus = resolveEngineStatus(eng, state.liveEngineStatuses);
    const poolMode = resolveAccountPoolMode(eng);
    const isFullIsolated = poolMode === 'full-isolated';
    const isCustom = Boolean(eng.isCustom || eng.kind === 'custom-acp' || eng.kind === 'custom-pi');
    const hostConflictHint = isFullIsolated
      && eng.rotationEnabled
      && eng.accounts.some(a => a.kind === 'host_default' && a.enabled)
      && eng.accounts.some(a => a.kind === 'oauth' && a.enabled)
      ? '<p class="ea-hint-banner">检测到同时启用了「本机默认」与托管 OAuth 账号；若外部终端也在使用同一默认号，可能发生 refresh token 互踢，建议停用本机默认条目。</p>'
      : '';
    const alertBanner = (liveStatus?.lastRuntimeAlert?.summary || liveStatus?.error)
      ? `<p class="ea-error" role="status">运行告警：${esc(liveStatus?.lastRuntimeAlert?.summary || liveStatus?.error || '')}</p>`
      : '';
    const capTags = capabilityTagsForEngine(eng);
    const metaLinks = renderEngineMetaLinks(eng, liveStatus, Boolean(state.canOpenSkills));
    const updateInfo = eng.updateInfo;
    const upgradeSession = state.installsByEngine?.get(eng.engine) ?? eng.activeInstall;
    const isInlineSession = Boolean(upgradeSession && (upgradeSession.action === 'upgrade' || eng.installed));
    const isUpgrading = Boolean(isInlineSession && (upgradeSession?.status === 'running' || upgradeSession?.status === 'verifying'));
    const hasNewVersion = Boolean(eng.installed && updateInfo?.status === 'update-available' && updateInfo.latestVersion);
    const displayVersion = eng.version ?? updateInfo?.installedVersion;
    const versionBadgeHtml = hasNewVersion
      ? `<code class="ea-hero-ver is-upgradable" title="${esc(updateInfo?.canUpgradeInApp ? `有新版本 v${updateInfo.latestVersion}` : (updateInfo?.reason ?? `有新版本 v${updateInfo?.latestVersion ?? ''}`))}">${displayVersion ? `v${esc(displayVersion)} → ` : ''}v${esc(updateInfo?.latestVersion ?? '')}</code>`
      : displayVersion
        ? `<code class="ea-hero-ver">v${esc(displayVersion)}</code>`
        : '';
    const upgradeHeroBtnHtml = isUpgrading && upgradeSession
      ? `<button type="button" class="btn-line ea-btn-sm" data-ea-cancel-install="${esc(upgradeSession.installId)}"${dis}>${upgradeSession.action === 'upgrade' ? '取消升级' : '取消安装'}</button>`
      : hasNewVersion && updateInfo?.canUpgradeInApp
        ? `<button type="button" class="btn-ink ea-btn-sm" data-ea-start-upgrade="${esc(eng.engine)}"${dis}>${EA_ICONS.upgradeSm}<span>升级到 v${esc(updateInfo.latestVersion ?? '')}</span></button>`
        : hasNewVersion
          ? `<button type="button" class="btn-line ea-btn-sm" data-ea-show-update-guide="${esc(eng.engine)}" title="${esc(updateInfo?.reason ?? '查看更新方式')}">${EA_ICONS.upgradeSm}<span>更新方式</span></button>`
          : '';
    const upgradePanelHtml = isInlineSession
      && upgradeSession
      && (upgradeSession.status === 'running' || upgradeSession.status === 'verifying' || upgradeSession.status === 'failed')
      ? renderInlineUpgradePanel(upgradeSession)
      : '';

    const heroHtml = `<div class="ea-hero" data-ea-engine-hero="${esc(eng.engine)}">
      <div class="ea-hero-main">
        <span class="ea-hero-icon ${agentEngineClass(eng.engine)}" aria-hidden="true">${agentEngineIcon(eng.iconKey || eng.engine, 22)}</span>
        <div class="ea-hero-title-group">
          <h2>${esc(engineDisplayLabel(eng))}</h2>
          <div class="ea-hero-meta">
            <span class="ea-chip">${esc(protocolDisplayLabel(eng.protocol, eng.engine))}</span>
            ${versionBadgeHtml}
            <span class="ea-chip">${esc(safetyTierLabel(eng.safetyTier, eng.engine))}</span>
            ${metaLinks}
          </div>
        </div>
      </div>
      <div class="ea-hero-actions">
        ${readOnly ? `<span class="ea-chip">${eng.enabled ? '已启用' : '已关闭'}</span>` : `${upgradeHeroBtnHtml}
        <button type="button" class="btn-line ea-btn-sm" data-ea-test-cmd${dis}>测试连接</button>
        ${isCustom ? (state.confirmDeleteCustom === eng.engine
          ? `<button type="button" class="btn-line ea-btn-sm is-danger" data-ea-confirm-delete-custom="${esc(eng.engine)}"${dis}>确认删除</button>
             <button type="button" class="btn-ghost ea-btn-sm" data-ea-cancel-delete-custom>取消</button>`
          : `<button type="button" class="btn-ghost ea-btn-sm is-danger" data-ea-ask-delete-custom="${esc(eng.engine)}"${dis}>删除自定义</button>`) : ''}
        <label class="ea-switch" title="禁用后后台不再扫描或探测该引擎">
          <input type="checkbox" data-ea-engine-enabled${eng.enabled ? ' checked' : ''}${dis}>
          <span class="ea-switch-ui" aria-hidden="true"></span>
          <span>${eng.enabled ? '已启用' : '已关闭'}</span>
        </label>`}
      </div>
    </div>
    ${alertBanner}
    ${upgradePanelHtml}
    ${capTags.length ? `<div class="ea-cap-strip" aria-label="引擎能力标签">
      ${capTags.map(tag => `<span class="ea-cap-item"><i class="ea-cap-dot" aria-hidden="true"></i><span>${esc(tag)}</span></span>`).join('')}
    </div>` : ''}`;

    const engCatalog = catalogById.get(eng.engine);
    const standaloneCmd = !eng.installHint?.manualOnly ? eng.installHint?.command?.trim() ?? '' : '';
    const supportsStandaloneSwitch = Boolean(
      updateInfo?.installOrigin === 'app-bundle'
      && !updateInfo.canUpgradeInApp
      && standaloneCmd
      && (eng.engine === 'codex' || eng.engine === 'agy'),
    );
    const standalonePrereqOk = !engCatalog?.installPrereq || engCatalog.installPrereq.available;
    const updateGuideOpen = state.updateGuideEngine === eng.engine;
    const displayCmd = updateInfo?.upgradeCommand || (supportsStandaloneSwitch ? standaloneCmd : '');
    const cliUpdateRowHtml = eng.installed && updateInfo
      ? `<div class="ea-cli-update-row${updateGuideOpen ? ' is-highlighted' : ''}" data-ea-update-row="${esc(eng.engine)}">
          <div class="ea-cli-update-meta">
            <span>来源：${esc(formatInstallOriginLabel(updateInfo.installOrigin, updateInfo.originPackage, eng.selectedPath))}</span>
            ${updateInfo.status === 'up-to-date' && updateInfo.latestVersion ? `<span class="ea-chip is-ok">已是最新 v${esc(updateInfo.latestVersion)}</span>` : ''}
            ${updateInfo.reason ? `<span>${esc(updateInfo.reason)}</span>` : ''}
            ${displayCmd ? `<code>${esc(displayCmd)}</code>` : ''}
          </div>
          <div class="ea-inline-actions">
            ${supportsStandaloneSwitch && standalonePrereqOk && !isUpgrading
              ? `<button type="button" class="btn-ink ea-btn-sm" data-ea-start-install="${esc(eng.engine)}"${dis}>${EA_ICONS.downloadSm}<span>安装独立版${updateInfo.latestVersion ? ` v${esc(updateInfo.latestVersion)}` : ''}</span></button>`
              : ''}
            ${updateInfo.canUpgradeInApp && !isUpgrading && !hasNewVersion && updateInfo.installOrigin === 'script'
              ? `<button type="button" class="btn-line ea-btn-sm" data-ea-start-upgrade="${esc(eng.engine)}"${dis}>运行官方脚本更新</button>`
              : ''}
            ${displayCmd
              ? `<button type="button" class="btn-ghost ea-btn-sm" data-ea-copy-cmd="${esc(displayCmd)}">${updateInfo.upgradeCommand ? '复制升级命令' : '复制安装命令'}</button>`
              : ''}
          </div>
        </div>`
      : '';

    const draftConflictHtml = state.draftExternalConflict
      ? `<div class="ea-draft-conflict" data-ea-draft-conflict role="status">
          <span>服务端配置已更新，当前保留你的未保存草稿</span>
          <button type="button" class="btn-ghost ea-btn-xs" data-ea-reset-draft>载入最新</button>
        </div>`
      : '';

    const cliDrawerHtml = readOnly ? '' : `<details class="ea-cli-drawer"${updateGuideOpen ? ' open' : ''}>
      <summary class="ea-cli-summary">${EA_ICONS.sliders}<span>二进制路径、版本来源与环境变量覆盖（免重启生效）</span></summary>
      <div class="ea-cli-panel">
        ${cliUpdateRowHtml}
        ${draftConflictHtml}
        ${eng.candidates.length > 1 ? `<div class="ea-candidates"><span>已发现安装：</span>${eng.candidates.map(c => `<button type="button" class="btn-ghost ea-btn-sm" data-ea-pick-candidate="${esc(c.path)}">${esc(c.path)}${c.version ? ` (v${esc(c.version)})` : ''}</button>`).join('')}</div>` : ''}
        <div class="ea-cli-grid">
          <label class="cockpit-branch-field"><span>自定义启动命令（空格分隔，留空恢复自动扫描）</span>
            <input type="text" class="cockpit-branch-input" data-ea-cmd-input value="${esc(state.commandDraft ?? (eng.customCommand?.join(' ') ?? ''))}" placeholder="${esc(eng.engine === 'codex' ? '/opt/homebrew/bin/codex app-server' : eng.engine === 'agy' ? '/Users/you/.local/bin/agy acp' : eng.selectedPath || eng.engine)}"${dis}>
          </label>
          <label class="cockpit-branch-field"><span>额外非机密环境变量（每行 KEY=VALUE，支持 \${env:VAR}）</span>
            <textarea class="cockpit-branch-input ea-textarea" rows="2" data-ea-env-input placeholder="HTTPS_PROXY=http://127.0.0.1:7890">${esc(state.envDraft ?? Object.entries(eng.customEnv ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))}</textarea>
          </label>
        </div>
        ${state.testResult ? `<p class="${state.testResult.ok ? 'ea-ok' : 'ea-error'}" role="status">${esc(state.testResult.message)}</p>` : ''}
        <div class="ea-inline-actions">
          <button type="button" class="btn-line ea-btn-sm" data-ea-test-cmd${dis}>测试命令</button>
          <button type="button" class="btn-ink ea-btn-sm" data-ea-save-cmd${dis}>保存覆盖</button>
        </div>
      </div>
    </details>`;

    if (isFullIsolated) {
      const engAcctIds = eng.accounts.map(a => a.id);
      const engAllExpanded = engAcctIds.length > 0 && engAcctIds.every(id => expandedIds.has(id));
      mainBody = `${heroHtml}
        <div class="ea-toolbar-group">
          <div class="ea-toolbar">
            <div class="ea-toolbar-left">
              <span class="ea-toolbar-path" title="${esc(eng.selectedPath ?? '')}">${eng.installed ? esc(eng.selectedPath ?? '已配置自定义命令') : `${esc(engineDisplayLabel(eng))} 未检测到本机 CLI`}</span>
            </div>

            <div class="ea-toolbar-sep" aria-hidden="true"></div>

            <div class="ea-toolbar-mid">
              ${readOnly
                ? `<span class="ea-muted-sm">轮换：${eng.rotationEnabled ? (eng.rotationStrategy === 'quota' ? '剩余额度优先' : '顺位粘性') : '未开启'}</span>`
                : `<label class="ea-switch">
                <input type="checkbox" data-ea-rotation-toggle${eng.rotationEnabled ? ' checked' : ''}${dis}>
                <span class="ea-switch-ui" aria-hidden="true"></span>
                <span>限额自动轮换</span>
              </label>
              <select class="ea-select-sm" data-ea-rotation-strategy aria-label="轮换策略"${!eng.rotationEnabled || !state.online ? ' disabled' : ''}>
                <option value="priority"${eng.rotationStrategy === 'priority' ? ' selected' : ''}>顺位粘性（保缓存）</option>
                <option value="quota"${eng.rotationStrategy === 'quota' ? ' selected' : ''}>剩余额度优先</option>
              </select>
              ${eng.engine !== 'claude-code' ? `<label class="ea-preempt-field">
                <span>预切</span>
                <select class="ea-select-sm" data-ea-preempt-select aria-label="预切阈值"${!eng.rotationEnabled || !state.online ? ' disabled' : ''}>
                  <option value=""${eng.rotationPreemptPercent === undefined ? ' selected' : ''}>仅撞限额切号</option>
                  <option value="90"${eng.rotationPreemptPercent === 90 ? ' selected' : ''}>≥ 90%</option>
                  <option value="95"${eng.rotationPreemptPercent === 95 ? ' selected' : ''}>≥ 95%</option>
                  <option value="98"${eng.rotationPreemptPercent === 98 ? ' selected' : ''}>≥ 98%</option>
                </select>
              </label>` : ''}`}
              ${eng.rotationEnabled ? renderFailoverChain(eng) : ''}
            </div>

            <div class="ea-toolbar-right">
              ${engAcctIds.length ? `<button type="button" class="btn-ghost ea-btn-sm" data-ea-toggle-expand-all>${engAllExpanded ? '全部收起' : '全部展开'}</button>` : ''}
              ${readOnly ? '' : `<button type="button" class="btn-line ea-btn-sm" data-ea-refresh-pool${dis || (state.refreshingAccounts ? ' disabled' : '')}>${state.refreshingAccounts ? '探测中…' : '刷新池内额度'}</button>`}
            </div>
          </div>

          ${!readOnly && !eng.installed && eng.installHint?.command ? `<div class="ea-install-card">
            <span class="ea-install-title">官方安装命令</span>
            <code class="ea-install-cmd">${esc(eng.installHint.command)}</code>
            <button type="button" class="btn-ink ea-btn-xs" data-ea-start-install="${esc(eng.engine)}"${dis}>下载并启用</button>
          </div>` : ''}

          ${cliDrawerHtml}
          ${hostConflictHint}
        </div>

        <div class="ea-ledger-table">
          ${eng.accounts.map((acct, idx) => renderAccountLedgerRow(
            acct,
            idx,
            eng.accounts.length,
            state.online,
            expandedIds.has(acct.id),
            state.accountFeedback?.get(acct.id),
            state.engines,
            readOnly,
          )).join('')}
        </div>
        ${readOnly ? '' : `<button type="button" class="ea-add-row" data-ea-open-add="oauth"${dis}>
          ${EA_ICONS.plus}
          <span>添加 ${esc(engineDisplayLabel(eng))} 账号或中转通道</span>
        </button>`}
        ${renderModelPrefsSection(eng, state)}`;
    } else {
      mainBody = `${heroHtml}
        ${state.testResult ? `<p class="${state.testResult.ok ? 'ea-ok' : 'ea-error'}" role="status">${esc(state.testResult.message)}</p>` : ''}
        <div class="ea-toolbar-group">
          ${!readOnly && !eng.installed && !isCustom && eng.installHint?.command ? `<div class="ea-install-card">
            <span class="ea-install-title">${eng.installHint.manualOnly ? '手动安装指引' : '安装命令'}</span>
            <code class="ea-install-cmd">${esc(eng.installHint.command)}</code>
            <button type="button" class="btn-line ea-btn-xs" data-ea-copy-cmd="${esc(eng.installHint.command)}">复制</button>
            ${eng.installHint.manualOnly
              ? `<button type="button" class="btn-ink ea-btn-xs" data-ea-open-docs="${esc(eng.installHint.docsUrl ?? '')}">官方文档</button>`
              : `<button type="button" class="btn-ink ea-btn-xs" data-ea-start-install="${esc(eng.engine)}"${dis}>下载并启用</button>`}
          </div>` : ''}
          ${cliDrawerHtml}
        </div>
        ${renderEnvProfilesSection(eng, state.online, readOnly)}
        ${renderModelPrefsSection(eng, state)}`;
    }
  }

  const showAddAccountBtn = !readOnly && !selectedUninstalled && (isAll || (current && resolveAccountPoolMode(current) === 'full-isolated'));

  const header = `<div class="ea-header-left">
        <button type="button" class="btn-ghost ea-back-btn" data-ea-close>${EA_ICONS.back}<span>返回会话</span></button>
        <h1>Agent 接入中心</h1>
      </div>
      <div class="ea-header-right">
        <span class="ea-global-stat">已装 ${installedCount} · 已启 ${enabledCount} · 7D <b class="${globalCostCls}">${esc(globalCostText)}</b> (<span class="ea-cat-tok">${esc(formatCompactTokens(global7d.tokens))}</span>)${latestProbeLabel ? ` · ${esc(latestProbeLabel)}` : ''}</span>
        ${readOnly
          ? '<span class="ea-chip" data-ea-readonly-badge>只读 · 需宿主机管理员修改</span>'
          : `<button type="button" class="btn-line ea-top-btn" data-ea-check-updates${dis || (state.checkingUpdates ? ' disabled' : '')}>${EA_ICONS.upgrade}<span>${state.checkingUpdates ? '检查中…' : '检查更新'}</span></button>
        <button type="button" class="btn-line ea-top-btn" data-ea-scan${dis || (state.scanning ? ' disabled' : '')}>${EA_ICONS.scan}<span>${state.scanning ? '扫描中…' : '扫描本机'}</span></button>
        ${showAddAccountBtn ? `<button type="button" class="btn-ink ea-top-btn" data-ea-open-add="oauth"${dis}>${EA_ICONS.plus}<span>添加账号</span></button>` : ''}`}
      </div>`;

  const notice = state.notice
    ? `<div class="ea-notice${state.notice.tone === 'error' ? ' is-error' : ''}" role="status">${esc(state.notice.text)}</div>`
    : '';

  const rail = `<div class="ea-rail-top">
          <input type="search" class="ea-rail-search" data-ea-rail-search value="${esc(state.railSearch ?? '')}" placeholder="筛选 Agent…">
          ${allCatHtml}
        </div>
        <nav class="ea-cat-bar ea-rail-scroll" aria-label="Agent 引擎分类">
          <div class="ea-rail-section-title"><span>本机已安装</span><span>${visibleInstalled.length}</span></div>
          <div class="ea-rail-list" data-ea-installed-list>${installedRailHtml || '<p class="ea-muted-sm ea-rail-empty">无匹配已安装引擎</p>'}</div>
          ${uninstalledRailHtml}
        </nav>
        <div class="ea-rail-footer">
          ${processFooterHtml}
          ${readOnly ? '' : `<div class="ea-rail-foot-links">
            <button type="button" class="btn-ghost ea-rail-foot-link" data-ea-open-discovery="custom">${EA_ICONS.plus}<span>自定义 ACP</span></button>
            <button type="button" class="btn-ghost ea-rail-foot-link" data-ea-open-discovery="catalog">${EA_ICONS.search}<span>发现 / Registry</span></button>
          </div>`}
        </div>`;

  return { header, notice, rail, detail: mainBody };
}

export function renderEnginesAccountsPageBody(state: EnginesAccountsViewState): string {
  const slots = renderEnginesAccountsSlots(state);
  return `<header class="ea-header" data-ea-header-slot>${slots.header}</header>
    <div class="ea-notice-slot" data-ea-notice-slot>${slots.notice}</div>
    <div class="ea-content ea-master-detail">
      <aside class="ea-master-rail" aria-label="Agent 引擎列表" data-ea-rail-slot>${slots.rail}</aside>
      <section class="ea-detail-pane" data-ea-detail-slot>${slots.detail}</section>
    </div>`;
}

export function renderEnginesAccountsView(state: EnginesAccountsViewState): string {
  return `<div class="ea-page" data-ea-view>
    <div class="ea-page-body" data-ea-page-body>${renderEnginesAccountsPageBody(state)}</div>
    <div class="ea-modal-slot" data-ea-modal-slot>${state.modal ? renderEnginesAccountsModal(state.modal, state.engines, state.catalogEntries, state.registryState, state.installsByEngine) : ''}</div>
  </div>`;
}
