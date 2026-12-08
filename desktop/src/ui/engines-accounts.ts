/**
 * 驾驶舱「引擎与账号管理」全页视图渲染（AP-05 重设计版）。
 *
 * 视觉与交互遵循 desktop/DESIGN.md（苹果官网式极简秩序）：
 * - 顶栏：左置返回与 18px 标题，右置全局 7D 等价折算摘要、「重新扫描 CLI」与「+ 添加账号 / 中转」；
 * - 图标化 Agent 分类栏：全部池总览 + Claude Code / Codex / agy（带品牌标识、版本、就绪比与 7D 折算额）+ 虚线预留自定义 ACP；
 * - 单行扁平引擎与接力控制条：合并 CLI 路径、命令/环境变量抽屉、启用拨杆、限额自动轮换开关与实时接力链路预览；
 * - 紧凑「账号小方块」多列自适应网格：左栏 5H/7D 限额进度条与重置倒计时，右栏 5H/7D/累计等价美元与 Token 推算，
 *   底栏活跃会话占用、Prompt Cache 命中率、启停拨杆与按意图显现的快捷切号及更多菜单。
 */
import type {
  CockpitAccountUsageBucket,
  CockpitAccountUsageSummary,
  CockpitAccountView,
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitLoginSessionView,
  CockpitQuotaWindow,
} from '../cockpit.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon } from './icons.js';

export type EnginesViewTab = 'all' | CockpitEngineId;

export interface EnginesViewModalState {
  kind: 'add-account' | 'tos-confirm';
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
}

export interface AccountActionFeedback {
  tone: 'busy' | 'ok' | 'error';
  text: string;
  action?: 'recover' | 'clearCooldown' | 'activate';
}

export interface EnginesAccountsViewState {
  engines: CockpitEngineFullView[];
  selectedTab: EnginesViewTab;
  selectedEngine: CockpitEngineId;
  loading: boolean;
  scanning: boolean;
  refreshingAccounts: boolean;
  notice?: { text: string; tone?: 'info' | 'error' };
  accountFeedback?: ReadonlyMap<string, AccountActionFeedback>;
  commandDraft?: string;
  envDraft?: string;
  testResult?: { ok: boolean; message: string };
  modal?: EnginesViewModalState;
  online: boolean;
}

const ENGINE_LABELS: Record<CockpitEngineId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
};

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
  sliders: reicon('<path d="M4 7h10M18 7h2M14 5v4M4 17h4M12 17h8M8 15v4"/>'),
  more: reicon('<circle cx="6" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="18" cy="12" r="1.2" fill="currentColor"/>'),
  close: reicon('<path d="M6 6l12 12M18 6L6 18"/>'),
  arrowRight: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h10M9.5 4.5 13 8l-3.5 3.5"/></svg>',
} as const;

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 tok';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}B tok`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K tok`;
  return `${Math.round(tokens)} tok`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd >= 1000) {
    return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${usd.toFixed(2)}`;
}

export function formatResetCountdown(resetsAt?: string, nowMs = Date.now()): string {
  if (!resetsAt) return '—';
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return '—';
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec <= 0) return '即将重置';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m`;
  return `${Math.max(1, mins)}m`;
}

function compactWindowLabel(raw: string, totalWindows: number): string {
  const clean = raw.trim();
  if (totalWindows >= 3) {
    if (/gemini.*5\s*h/i.test(clean)) return 'G·5H';
    if (/gemini.*7\s*d/i.test(clean)) return 'G·7D';
    if (/(?:claude|gpt).*5\s*h/i.test(clean)) return 'C·5H';
    if (/(?:claude|gpt).*7\s*d/i.test(clean)) return 'C·7D';
  }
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

function deriveTierAndMeta(acct: CockpitAccountView): { tier: string; meta: string } {
  const tier = acct.routeLabel
    ? acct.routeLabel
      .replace(/^Google\s+/i, '')
      .replace(/^Anthropic\s+/i, '')
      .replace(/^中转\s*·\s*/i, '中转 ')
    : acct.kind === 'host_default'
      ? '本机默认'
      : acct.kind === 'oauth'
        ? 'OAuth'
        : acct.kind === 'relay'
          ? 'Relay'
          : 'API Key';

  const parts: string[] = [];
  if (acct.kind === 'host_default') {
    parts.push('宿主共享');
  } else if (acct.kind === 'oauth') {
    parts.push('oauth', '隔离目录');
  } else if (acct.kind === 'relay') {
    parts.push('中转通道');
    if (acct.baseUrl) {
      try { parts.push(new URL(acct.baseUrl).host); } catch { parts.push(acct.baseUrl); }
    }
  } else {
    parts.push('API Key', '0600 密钥');
  }
  if (acct.accountLabel && acct.label && acct.label !== acct.accountLabel) {
    parts.push(acct.label);
  }
  return { tier: tier.length > 14 ? tier.slice(0, 14) : tier, meta: parts.join(' · ') };
}

function brandKey(engine: CockpitEngineId): 'claude' | 'codex' | 'agy' {
  return engine === 'claude-code' ? 'claude' : engine === 'codex' ? 'codex' : 'agy';
}

export function formatBucketTokensHtml(bucket: CockpitAccountUsageBucket): string {
  const raw = formatBucketTokens(bucket);
  if (raw.endsWith(' tok')) {
    return `<b>${esc(raw.slice(0, -4))}</b> <i>tok</i>`;
  }
  return `<span class="is-dim-tok">${esc(raw)}</span>`;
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
    const foot = windows.length <= 2
      ? `<div class="ea-q-note">${acct.engine === 'codex' ? '实时推送限额' : '官方额度窗口'}</div>`
      : '';
    return `<div class="ea-quota-col">${rows}${foot}</div>`;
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

export function formatBucketCost(bucket: CockpitAccountUsageBucket): { text: string; unknown: boolean; title: string } {
  if (bucket.costUsd === null) {
    const reason = (bucket.unmeterableCalls ?? 0) > 0 && bucket.tokens === 0
      ? '仅上报上下文窗口占用，缺少逐次请求用量明细，无法折算费用'
      : '模型未录入官方价格表，仅统计 Token，费用未知';
    return { text: '费用未知', unknown: true, title: reason };
  }
  const hasPartialUnknown = (bucket.unpricedTokens ?? 0) > 0 || (bucket.unmeterableCalls ?? 0) > 0;
  if (hasPartialUnknown) {
    return {
      text: `${formatUsd(bucket.costUsd)}+`,
      unknown: false,
      title: `已按官方价格表折算，另有${bucket.unpricedTokens ? ` ${formatCompactTokens(bucket.unpricedTokens)} 未定价` : ''}${bucket.unmeterableCalls ? ` ${bucket.unmeterableCalls} 次缺少用量明细` : ''}`,
    };
  }
  return { text: formatUsd(bucket.costUsd), unknown: false, title: '按官方价格表折算（含缓存读写单价）' };
}

export function formatBucketTokens(bucket: CockpitAccountUsageBucket): string {
  if (bucket.tokens === 0 && (bucket.unmeterableCalls ?? 0) > 0) return '缺少明细';
  return formatCompactTokens(bucket.tokens);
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

function renderAccountTile(
  acct: CockpitAccountView,
  indexInEngine: number,
  totalInEngine: number,
  online: boolean,
  feedback?: AccountActionFeedback,
): string {
  const st = formatStatusBadge(acct);
  const busy = feedback?.tone === 'busy';
  const dis = online && !busy ? '' : ' disabled';
  const { tier, meta } = deriveTierAndMeta(acct);
  const primaryIdentity = acct.accountLabel || acct.label;
  const u = acct.usageSummary ?? emptyUsage();
  const activeSessions = u.activeSessions;
  const slotMax = 6;
  const slotPct = Math.min(100, Math.round((activeSessions / slotMax) * 100));

  // Primary contextual CTA (urgent recovery stays visible; normal "设为当前" reveals on hover/focus)
  let primaryCta = '';
  if (acct.kind === 'oauth' && (acct.status === 'auth_expired' || acct.status === 'unauthenticated')) {
    primaryCta = `<button type="button" class="btn-ink ea-btn-sm ea-intent-btn is-pinned" data-ea-relogin="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>重新登录</button>`;
  } else if (acct.kind !== 'oauth' && acct.status === 'auth_expired') {
    const label = busy && feedback?.action === 'recover' ? '恢复中…' : '恢复就绪';
    primaryCta = `<button type="button" class="btn-ink ea-btn-sm ea-intent-btn is-pinned" data-ea-recover="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${label}</button>`;
  } else if (acct.status === 'cooling') {
    const label = busy && feedback?.action === 'clearCooldown' ? '解除中…' : '解除冷却';
    primaryCta = `<button type="button" class="btn-line ea-btn-sm ea-intent-btn is-pinned" data-ea-clear-cooldown="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${label}</button>`;
  } else if (!acct.active && acct.enabled && acct.status === 'ready') {
    const switching = busy && feedback?.action === 'activate';
    primaryCta = `<button type="button" class="btn-ink ea-btn-sm ea-intent-btn${switching ? ' is-pinned' : ''}" data-ea-activate="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>${switching ? '切换中…' : '设为当前'}</button>`;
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

  return `<article class="ea-acct-card is-brand-${brand}${acct.active ? ' is-active' : ''}${st.cardTone}${acct.enabled ? '' : ' is-disabled'}" data-ea-account="${esc(acct.id)}" data-ea-account-engine="${esc(acct.engine)}">
    <div class="ea-tile-head">
      <div class="ea-tile-title">
        <span class="ea-brand-glyph ${agentEngineClass(acct.engine)}" aria-hidden="true">${agentEngineIcon(acct.engine)}</span>
        <strong class="ea-tile-identity" title="${esc(primaryIdentity)}">${esc(primaryIdentity)}</strong>
      </div>
      <span class="ea-status-tag ${st.cls}">${statusDot}${esc(st.text)}</span>
    </div>

    <div class="ea-tile-meta">
      <div class="ea-tile-tags">
        <span class="ea-tier-pill is-tier-${brand}${acct.active ? ' is-active' : ''}">${esc(tier)}</span>
        <span class="ea-meta-text" title="${esc(meta)}">${esc(meta)}</span>
      </div>
      <span class="ea-order-badge" title="${esc(ENGINE_LABELS[acct.engine])} 顺位 #${indexInEngine + 1}">#${indexInEngine + 1}</span>
    </div>

    <div class="ea-telemetry">
      ${renderQuotaColumn(acct)}
      <div class="ea-telemetry-sep" aria-hidden="true"></div>
      ${renderSpendColumn(acct)}
    </div>

    <div class="ea-tile-sub">
      <span class="ea-probe-note${acct.lastError ? ' is-error' : ''}" ${acct.lastError ? 'role="status"' : ''}>${esc(formatProbeHint(acct))}</span>
      <div class="ea-tile-quick">
        ${cachePillHtml}
        <button type="button" class="btn-ghost ea-btn-icon ea-intent-btn${acct.refreshing ? ' is-pinned is-spinning' : ''}" data-ea-refresh-one="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}" title="${acct.refreshing ? '探测中…' : '刷新该账号额度'}" aria-label="刷新该账号额度"${dis || (acct.refreshing ? ' disabled' : '')}>${EA_ICONS.refreshSm}</button>
        ${primaryCta}
      </div>
    </div>

    ${feedbackHtml}

    <div class="ea-tile-foot">
      <div class="ea-slot-meter" title="当前占用该账号的活跃/常驻会话数">
        <span class="ea-slot-label">活跃会话</span>
        <span class="ea-slot-track" aria-hidden="true"><span class="ea-slot-fill${activeSessions > 0 ? ' is-on' : ''}" style="width:${slotPct}%"></span></span>
        <span class="ea-slot-num${activeSessions > 0 ? ' is-on' : ''}"><b>${activeSessions}</b></span>
      </div>

      <div class="ea-foot-controls">
        <button type="button" class="ea-pill-switch${acct.enabled ? ' is-on' : ''}" role="switch" aria-checked="${acct.enabled ? 'true' : 'false'}" aria-label="${acct.enabled ? '停用账号' : '启用账号'}" title="${acct.enabled ? '已启用（点击停用）' : '已停用（点击启用）'}" data-ea-toggle-acct="${esc(acct.id)}" data-ea-next-enabled="${acct.enabled ? '0' : '1'}"${dis}></button>
        <details class="ea-more-menu">
          <summary class="btn-ghost ea-more-trigger" aria-label="更多账号操作">${EA_ICONS.more}</summary>
          <div class="ea-more-popover" role="menu">
            ${indexInEngine > 0 ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-move-up="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>提高顺位优先级</button>` : ''}
            ${indexInEngine < totalInEngine - 1 ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-move-down="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>降低顺位优先级</button>` : ''}
            <button type="button" class="ea-menu-item" role="menuitem" data-ea-refresh-one="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis || (acct.refreshing ? ' disabled' : '')}>探测模型与剩余额度</button>
            ${acct.status === 'auth_expired' || acct.status === 'cooling' ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-recover="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>恢复为就绪状态</button>` : ''}
            ${acct.kind === 'oauth' ? `<button type="button" class="ea-menu-item" role="menuitem" data-ea-relogin="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>重新拉起 OAuth 登录</button>` : ''}
            ${acct.kind !== 'host_default' ? `<button type="button" class="ea-menu-item is-danger" role="menuitem" data-ea-delete="${esc(acct.id)}" data-ea-acct-engine="${esc(acct.engine)}"${dis}>删除托管账号</button>` : ''}
          </div>
        </details>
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

export function renderEnginesAccountsModal(modal: EnginesViewModalState, engines: readonly CockpitEngineFullView[]): string {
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
  const engName = ENGINE_LABELS[modal.engine];
  const needsPasteInput = Boolean(
    login && (
      /paste\s+the\s+authorization\s+code|paste.*(?:code|url)|enter.*(?:code|url)|device[_ -]?code/i.test(login.outputTail)
      || /redirect_uri=https?(?:%3A%2F%2F|:\/\/)antigravity\.google(?:%2F|\/)oauth-callback/i.test(login.authUrl ?? '')
    ),
  );
  const ptyOpen = modal.showPty ?? (needsPasteInput || login?.status === 'failed');
  const enginePicker = !login && modal.allowPickEngine && engines.length > 1
    ? `<div class="ea-modal-engines" role="radiogroup" aria-label="选择所属引擎">
        ${engines.map(e => `<button type="button" class="ea-modal-engine-btn${e.engine === modal.engine ? ' is-active' : ''}" data-ea-modal-engine="${esc(e.engine)}">
          <span class="ea-brand-glyph ${agentEngineClass(e.engine)}" aria-hidden="true">${agentEngineIcon(e.engine)}</span>
          <span>${esc(ENGINE_LABELS[e.engine])}</span>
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

export function renderEnginesAccountsPageBody(state: EnginesAccountsViewState): string {
  const isAll = state.selectedTab === 'all';
  const current = state.engines.find(e => e.engine === state.selectedEngine) ?? state.engines[0];
  const dis = state.online ? '' : ' disabled';

  // Global aggregate telemetry across all engines
  const installedEngines = state.engines.filter(e => e.installed).length;
  let totalReady = 0;
  let totalAccounts = 0;
  const global7d: Aggregate7dSummary = { costUsd: 0, tokens: 0, hasPriced: false, hasUnknown: false };
  for (const eng of state.engines) {
    totalReady += eng.poolSummary.ready;
    totalAccounts += eng.poolSummary.total;
    const s = sumEngine7d(eng);
    global7d.costUsd += s.costUsd;
    global7d.tokens += s.tokens;
    if (s.hasPriced) global7d.hasPriced = true;
    if (s.hasUnknown) global7d.hasUnknown = true;
  }

  // 1. Iconic Agent Category Bar (All + Claude Code + Codex + Antigravity + Custom ACP)
  const globalCostText = formatAggregateCost(global7d);
  const globalCostCls = globalCostText === '费用未知' ? 'ea-cat-unknown' : 'ea-cat-gold';
  const allCatHtml = `<button type="button" class="ea-cat-card${isAll ? ' is-active' : ''}" data-ea-select-engine="all">
    <span class="ea-cat-icon is-all">${EA_ICONS.grid}</span>
    <span class="ea-cat-body">
      <span class="ea-cat-row1">
        <span class="ea-cat-name">全部池总览</span>
        <span class="ea-cat-count">${totalReady}/${totalAccounts}</span>
      </span>
      <span class="ea-cat-sub">7D <b class="${globalCostCls}">${esc(globalCostText)}</b> · <span class="ea-cat-tok">${esc(formatCompactTokens(global7d.tokens))}</span></span>
    </span>
  </button>`;

  const engineCatsHtml = state.engines.map(eng => {
    const brand = brandKey(eng.engine);
    const active = !isAll && eng.engine === current?.engine ? ' is-active' : '';
    const s7 = sumEngine7d(eng);
    const hasWarn = eng.poolSummary.cooling > 0 || eng.poolSummary.authExpired > 0;
    const subParts: string[] = [];
    if (eng.version) {
      subParts.push(`<code class="ea-cat-ver">v${esc(eng.version)}</code>`);
    }
    if (!eng.installed) {
      subParts.push('未安装 CLI');
    } else if (!eng.enabled) {
      subParts.push('已禁用');
    } else {
      const costText = formatAggregateCost(s7);
      if (costText !== '费用未知') {
        subParts.push(`7D <b class="ea-cat-gold">${esc(costText)}</b>`);
      } else if (s7.tokens > 0) {
        subParts.push(`7D <span class="ea-cat-tok">${esc(formatCompactTokens(s7.tokens))}</span>`);
      } else {
        subParts.push(eng.rotationEnabled ? '自动轮换开' : '手动切号');
      }
    }
    return `<button type="button" class="ea-cat-card is-brand-${brand}${active}" data-ea-select-engine="${esc(eng.engine)}">
      <span class="ea-cat-icon ${agentEngineClass(eng.engine)}" aria-hidden="true">${agentEngineIcon(eng.engine)}</span>
      <span class="ea-cat-body">
        <span class="ea-cat-row1">
          <span class="ea-cat-name" title="${esc(ENGINE_LABELS[eng.engine])}">${esc(ENGINE_LABELS[eng.engine])}</span>
          <span class="ea-cat-count${hasWarn ? ' is-warn' : ''}">${eng.poolSummary.ready}/${eng.poolSummary.total}</span>
        </span>
        <span class="ea-cat-sub">${subParts.join(' · ')}</span>
      </span>
    </button>`;
  }).join('');

  const futureCatHtml = `<div class="ea-cat-card is-future" title="底层架构已预留 custom-acp 扩展位">
    <span class="ea-cat-icon is-future">${EA_ICONS.plug}</span>
    <span class="ea-cat-body">
      <span class="ea-cat-row1">
        <span class="ea-cat-name">自定义 ACP</span>
        <span class="ea-cat-count">即将支持</span>
      </span>
      <span class="ea-cat-sub">标准 ACP 协议扩展槽位</span>
    </span>
  </div>`;

  // 2. Main workspace content
  let mainBody: string;
  if (!state.engines.length) {
    mainBody = `<div class="ea-empty"><p>${state.loading ? '正在加载引擎与账号配置…' : '尚未探测到引擎信息'}</p></div>`;
  } else if (isAll) {
    const allTiles = state.engines.flatMap(eng =>
      eng.accounts.map((acct, idx) => renderAccountTile(acct, idx, eng.accounts.length, state.online, state.accountFeedback?.get(acct.id))),
    );
    mainBody = `<div class="ea-toolbar">
        <div class="ea-toolbar-left">
          <span class="ea-toolbar-path">跨引擎账号池总览 · 点击上方具体引擎可配置 CLI 路径与限额自动轮换策略</span>
        </div>
        <div class="ea-toolbar-right">
          <button type="button" class="btn-line ea-btn-sm" data-ea-refresh-pool${dis || (state.refreshingAccounts ? ' disabled' : '')}>${state.refreshingAccounts ? '串行探测中…' : '刷新全部池额度'}</button>
        </div>
      </div>
      <div class="ea-tiles-grid">
        ${allTiles.join('')}
        <button type="button" class="ea-add-slot" data-ea-open-add="oauth"${dis}>
          ${EA_ICONS.plus}
          <strong>添加账号或中转通道</strong>
          <span>独立隔离目录原生 OAuth 登录 · API Key / 自定义中转兜底</span>
        </button>
      </div>`;
  } else {
    const eng = current!;
    const hostConflictHint = eng.rotationEnabled
      && eng.accounts.some(a => a.kind === 'host_default' && a.enabled)
      && eng.accounts.some(a => a.kind === 'oauth' && a.enabled)
      ? '<p class="ea-hint-banner">检测到同时启用了「本机默认」与托管 OAuth 账号；若外部终端也在使用同一默认号，可能发生 refresh token 互踢，建议停用本机默认条目。</p>'
      : '';

    mainBody = `<div class="ea-toolbar-group">
        <div class="ea-toolbar">
          <div class="ea-toolbar-left">
            <span class="ea-brand-glyph ${agentEngineClass(eng.engine)}" aria-hidden="true">${agentEngineIcon(eng.engine)}</span>
            <span class="ea-toolbar-path" title="${esc(eng.selectedPath ?? '')}">${eng.installed ? esc(eng.selectedPath ?? '已配置自定义命令') : `${esc(ENGINE_LABELS[eng.engine])} 未检测到本机 CLI`}</span>
            <label class="ea-switch" title="禁用后后台不再扫描或探测该引擎">
              <input type="checkbox" data-ea-engine-enabled${eng.enabled ? ' checked' : ''}${dis}>
              <span class="ea-switch-ui" aria-hidden="true"></span>
              <span>${eng.enabled ? '已启用' : '已禁用'}</span>
            </label>
          </div>

          <div class="ea-toolbar-sep" aria-hidden="true"></div>

          <div class="ea-toolbar-mid">
            <label class="ea-switch">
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
            </label>` : ''}
            ${eng.rotationEnabled ? renderFailoverChain(eng) : ''}
          </div>

          <div class="ea-toolbar-right">
            <button type="button" class="btn-line ea-btn-sm" data-ea-refresh-pool${dis || (state.refreshingAccounts ? ' disabled' : '')}>${state.refreshingAccounts ? '探测中…' : '刷新池内额度'}</button>
          </div>
        </div>

        ${!eng.installed ? `<div class="ea-install-card">
          <span class="ea-install-title">官方安装命令</span>
          <code class="ea-install-cmd">${esc(eng.installHint.command)}</code>
          <span class="ea-install-note">${esc(eng.installHint.note)}</span>
        </div>` : ''}

        <details class="ea-cli-drawer"${state.testResult || state.commandDraft ? '' : ''}>
          <summary class="ea-cli-summary">${EA_ICONS.sliders}<span>二进制路径、启动参数与环境变量覆盖（免重启生效）</span></summary>
          <div class="ea-cli-panel">
            ${eng.candidates.length > 1 ? `<div class="ea-candidates"><span>已发现安装：</span>${eng.candidates.map(c => `<button type="button" class="btn-ghost ea-btn-sm" data-ea-pick-candidate="${esc(c.path)}">${esc(c.path)}${c.version ? ` (v${esc(c.version)})` : ''}</button>`).join('')}</div>` : ''}
            <div class="ea-cli-grid">
              <label class="cockpit-branch-field"><span>自定义启动命令（空格分隔，留空恢复自动扫描）</span>
                <input type="text" class="cockpit-branch-input" data-ea-cmd-input value="${esc(state.commandDraft ?? (eng.customCommand?.join(' ') ?? ''))}" placeholder="${esc(eng.engine === 'codex' ? '/opt/homebrew/bin/codex app-server' : eng.engine === 'agy' ? '/Users/you/.local/bin/agy acp' : '/opt/homebrew/bin/claude')}"${dis}>
              </label>
              <label class="cockpit-branch-field"><span>额外非机密环境变量（每行 KEY=VALUE，例如代理）</span>
                <textarea class="cockpit-branch-input ea-textarea" rows="2" data-ea-env-input placeholder="HTTPS_PROXY=http://127.0.0.1:7890"${dis}>${esc(state.envDraft ?? Object.entries(eng.customEnv ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))}</textarea>
              </label>
            </div>
            ${state.testResult ? `<p class="${state.testResult.ok ? 'ea-ok' : 'ea-error'}" role="status">${esc(state.testResult.message)}</p>` : ''}
            <div class="ea-inline-actions">
              <button type="button" class="btn-line ea-btn-sm" data-ea-test-cmd${dis}>测试命令</button>
              <button type="button" class="btn-ink ea-btn-sm" data-ea-save-cmd${dis}>保存覆盖</button>
            </div>
          </div>
        </details>

        ${hostConflictHint}
      </div>

      <div class="ea-tiles-grid">
        ${eng.accounts.map((acct, idx) => renderAccountTile(acct, idx, eng.accounts.length, state.online, state.accountFeedback?.get(acct.id))).join('')}
        <button type="button" class="ea-add-slot" data-ea-open-add="oauth"${dis}>
          ${EA_ICONS.plus}
          <strong>添加 ${esc(ENGINE_LABELS[eng.engine])} 账号或中转</strong>
          <span>独立隔离目录原生 OAuth 登录 · API Key / 自定义中转兜底</span>
        </button>
      </div>`;
  }

  return `<header class="ea-header">
      <div class="ea-header-left">
        <button type="button" class="btn-ghost ea-back-btn" data-ea-close>${EA_ICONS.back}<span>返回会话</span></button>
        <h1>引擎与账号管理</h1>
      </div>
      <div class="ea-header-right">
        <span class="ea-global-stat">本机 ${installedEngines}/${state.engines.length || 3} 引擎就绪 · 7D 折算 <b class="${globalCostCls}">${esc(globalCostText)}</b> (<span class="ea-cat-tok">${esc(formatCompactTokens(global7d.tokens))}</span>)</span>
        <button type="button" class="btn-line ea-top-btn" data-ea-scan${dis || (state.scanning ? ' disabled' : '')}>${EA_ICONS.scan}<span>${state.scanning ? '扫描中…' : '重新扫描 CLI'}</span></button>
        <button type="button" class="btn-ink ea-top-btn" data-ea-open-add="oauth"${dis}>${EA_ICONS.plus}<span>添加账号 / 中转</span></button>
      </div>
    </header>

    ${state.notice ? `<div class="ea-notice${state.notice.tone === 'error' ? ' is-error' : ''}" role="status">${esc(state.notice.text)}</div>` : ''}

    <div class="ea-content">
      <nav class="ea-cat-bar" aria-label="Agent 引擎分类">
        ${allCatHtml}
        ${engineCatsHtml}
        ${futureCatHtml}
      </nav>
      ${mainBody}
    </div>`;
}

export function renderEnginesAccountsView(state: EnginesAccountsViewState): string {
  return `<div class="ea-page" data-ea-view>
    <div class="ea-page-body" data-ea-page-body>${renderEnginesAccountsPageBody(state)}</div>
    <div class="ea-modal-slot" data-ea-modal-slot>${state.modal ? renderEnginesAccountsModal(state.modal, state.engines) : ''}</div>
  </div>`;
}
