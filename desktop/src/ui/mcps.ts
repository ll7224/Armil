/**
 * 驾驶舱全 Agent 原生 MCP 管理工作区视图（纯渲染模块，挂载在 [data-mcps-pane-host] 独立子宿主）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 苹果极简 90/10 中性色 + 单强调色、18px 标题、14px 正文、4px 栅格、1.5 倍留白、单层扁平；
 * - 零大框套小框、零多余解释性副标题、零 window.confirm（删除采用界面内二次确认）；
 * - 按可用宽度响应式展示多 Agent 徽标，不写死三列；诚实区分可管理 / 只读 / 不支持。
 */
import type {
  CockpitMcpSnapshot,
  DiscoveredMcpServer,
  McpEngineSummary,
  McpScope,
  McpTransportKind,
} from '../cockpit.js';
import { esc, since } from './dom.js';

export type McpsStatusFilter = 'all' | 'enabled' | 'disabled' | 'readonly';
export type McpsEngineScope = 'active' | 'all';

export interface McpSecretRowDraft {
  id: string;
  key: string;
  existing: boolean;
  isEnvRef: boolean;
  preview: string;
  action: 'keep' | 'replace' | 'remove';
  value: string;
  conflictReason?: string;
}

export interface McpEditorDraft {
  mode: 'create' | 'edit';
  engine: string;
  originalServerId?: string;
  originalConfigPath?: string;
  originalResolvedConfigPath?: string;
  originalName?: string;
  originalIdentity?: string;
  originalTargetFingerprint?: string;
  originalUrlIdentity?: string;
  originalTransport?: McpTransportKind;
  originalCommand: string;
  originalArgsSnapshot: string[];
  originalCwd: string;
  originalUrl: string;
  originalBearerTokenEnvVar?: string;
  originalArgEnvRefs: string[];
  originalUrlEnvRefs: string[];
  originalEnvKeys: string[];
  originalHeaderKeys: string[];
  hasExistingCredentials: boolean;
  hasEnvHeaders: boolean;
  hasNativeAuth: boolean;
  expectedFingerprint: string;
  name: string;
  transport: McpTransportKind;
  transportDirty: boolean;
  enabled: boolean;
  command: string;
  commandDirty: boolean;
  argsText: string;
  argsDirty: boolean;
  hasArgSecrets: boolean;
  hasArgCredentialRefs: boolean;
  keepMaskedArgs: boolean;
  cwd: string;
  cwdDirty: boolean;
  url: string;
  urlDirty: boolean;
  hasUrlSecrets: boolean;
  hasUrlCredentialRefs: boolean;
  keepMaskedUrl: boolean;
  bearerTokenEnvVar: string;
  bearerDirty: boolean;
  envRows: McpSecretRowDraft[];
  headerRows: McpSecretRowDraft[];
  externalTargetChanged: boolean;
  forceRetargetConfirm: boolean;
  confirmCredentialRetarget: boolean;
  mergeConflictKeys: string[];
  confirmMergeConflicts: boolean;
}

export interface McpsViewState {
  tab: 'all' | string;
  engineScope: McpsEngineScope;
  projectId?: string;
  query: string;
  filter: McpsStatusFilter;
  selectedServerId?: string;
  snapshot?: CockpitMcpSnapshot;
  loading: boolean;
  refreshing: boolean;
  saving: boolean;
  togglingKey?: string;
  confirmDeleteId?: string;
  error: string;
  conflictPending: boolean;
  notice: string;
  editor?: McpEditorDraft;
  unsupportedCore: boolean;
  remoteBlocked: boolean;
}

const SCOPE_LABEL: Record<McpScope, string> = {
  user: '全局',
  project: '项目',
  plugin: '插件',
};

const TRANSPORT_LABEL: Record<McpTransportKind, string> = {
  stdio: 'stdio',
  http: 'HTTP',
  sse: 'SSE',
};

function endpointSummary(server: DiscoveredMcpServer): string {
  if (server.transport === 'stdio') {
    const parts = [server.command, ...(server.args ?? [])].filter(Boolean);
    return parts.join(' ') || '（未配置命令）';
  }
  return server.url || '（未配置地址）';
}

export function visibleMcpEngines(snapshot: CockpitMcpSnapshot | undefined, scope: McpsEngineScope): McpEngineSummary[] {
  if (!snapshot) return [];
  if (scope === 'all') {
    return snapshot.engines.filter(e => e.enabled || e.installed || e.counts.total > 0);
  }
  return snapshot.engines.filter(e => e.enabled || e.counts.total > 0);
}

function serverMatchesFilter(server: DiscoveredMcpServer, query: string, filter: McpsStatusFilter): boolean {
  if (filter === 'enabled' && !server.enabled) return false;
  if (filter === 'disabled' && server.enabled) return false;
  if (filter === 'readonly' && server.writable) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${server.name} ${server.engine} ${server.command ?? ''} ${(server.args ?? []).join(' ')} ${server.url ?? ''} ${server.configPath} ${server.pluginId ?? ''}`
    .toLowerCase()
    .includes(q);
}

interface AggregatedMcpRow {
  name: string;
  primary: DiscoveredMcpServer;
  entries: DiscoveredMcpServer[];
}

function aggregateServers(
  servers: readonly DiscoveredMcpServer[],
  visibleEngineIds: ReadonlySet<string>,
  query: string,
  filter: McpsStatusFilter,
): AggregatedMcpRow[] {
  const byName = new Map<string, DiscoveredMcpServer[]>();
  for (const srv of servers) {
    if (!visibleEngineIds.has(srv.engine)) continue;
    const key = srv.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(srv);
    byName.set(key, list);
  }
  const rows: AggregatedMcpRow[] = [];
  for (const entries of byName.values()) {
    if (!entries.some(srv => serverMatchesFilter(srv, query, filter))) continue;
    const primary = entries.find(e => e.scope === 'user') ?? entries[0];
    rows.push({ name: primary.name, primary, entries });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

function renderEnginePill(
  entry: DiscoveredMcpServer,
  engineMap: ReadonlyMap<string, McpEngineSummary>,
  togglingKey: string | undefined,
  online: boolean,
): string {
  const meta = engineMap.get(entry.engine);
  const label = meta?.shortName ?? entry.engine;
  const busy = togglingKey === entry.id;
  if (entry.writable && entry.toggleCapability === 'native') {
    const stateText = entry.enabled ? '启用' : '禁用';
    return `<button type="button" class="mcp-agent-pill${entry.enabled ? ' is-on' : ' is-off'}" data-mcp-toggle="${esc(entry.id)}" data-mcp-toggle-next="${entry.enabled ? 'false' : 'true'}" title="${esc(`${label} · 点击切换原生启停`)}"${!online || busy ? ' disabled' : ''}><span>${esc(label)}</span><span class="mcp-agent-state">${busy ? '…' : stateText}</span></button>`;
  }
  const stateLabel = entry.scope !== 'user'
    ? SCOPE_LABEL[entry.scope]
    : entry.enabled ? '已配' : '禁用';
  const title = entry.readOnlyReason ?? `${label} · ${stateLabel}`;
  return `<button type="button" class="mcp-agent-pill is-static${entry.enabled ? ' is-on' : ' is-off'}" data-mcp-select="${esc(entry.id)}" title="${esc(title)}"><span>${esc(label)}</span><span class="mcp-agent-state">${esc(stateLabel)}</span></button>`;
}

function renderAllMatrixHtml(state: McpsViewState, engines: readonly McpEngineSummary[], online: boolean): string {
  const snapshot = state.snapshot;
  if (!snapshot) return '';
  const visibleIds = new Set(engines.map(e => e.engine));
  const engineMap = new Map(snapshot.engines.map(e => [e.engine, e]));
  const rows = aggregateServers(snapshot.servers, visibleIds, state.query, state.filter);
  if (!rows.length) {
    return '<div class="mcp-empty"><p>暂无匹配的 MCP 服务</p></div>';
  }
  return `<div class="mcp-list" role="list" aria-label="全部 Agent MCP 列表">${rows.map(row => {
    const selected = row.entries.some(e => e.id === state.selectedServerId);
    const hasReadonlyOnly = row.entries.every(e => !e.writable);
    const badges: string[] = [
      `<span class="mcp-tag">${esc(TRANSPORT_LABEL[row.primary.transport])}</span>`,
    ];
    if (row.primary.scope !== 'user') {
      badges.push(`<span class="mcp-tag is-scope">${esc(SCOPE_LABEL[row.primary.scope])}</span>`);
    } else if (hasReadonlyOnly) {
      badges.push('<span class="mcp-tag">只读</span>');
    }
    return `<div class="mcp-row${selected ? ' is-selected' : ''}" role="listitem">
      <button type="button" class="mcp-row-info" data-mcp-select="${esc(row.primary.id)}">
        <span class="mcp-row-title"><strong>${esc(row.name)}</strong>${badges.join('')}</span>
        <span class="mcp-row-endpoint">${esc(endpointSummary(row.primary))}</span>
      </button>
      <div class="mcp-row-agents">${row.entries.map(entry => renderEnginePill(entry, engineMap, state.togglingKey, online)).join('')}</div>
    </div>`;
  }).join('')}</div>`;
}

function renderSingleEngineHtml(
  state: McpsViewState,
  engineSummary: McpEngineSummary | undefined,
  online: boolean,
): string {
  const snapshot = state.snapshot;
  if (!snapshot || !engineSummary) return '<div class="mcp-empty"><p>未找到该 Agent 的配置信息</p></div>';

  const tierLabel = engineSummary.tier === 'managed'
    ? (engineSummary.userConfigWritable ? '原生可管理' : '已降级只读')
    : engineSummary.tier === 'readonly'
      ? '只读盘点'
      : '不支持原生配置';
  const toggleLabel = engineSummary.nativeToggle === 'native' ? '支持原生启停' : '无原生启停开关';

  const statusBar = `<div class="mcp-engine-banner">
    <div class="mcp-engine-banner-row">
      <span class="mcp-tag${engineSummary.tier === 'managed' && engineSummary.userConfigWritable ? ' is-accent' : ''}">${esc(tierLabel)}</span>
      ${engineSummary.tier === 'managed' ? `<span class="mcp-tag">${esc(toggleLabel)}</span>` : ''}
      ${engineSummary.userConfigPath ? `<code class="mcp-config-path">${esc(engineSummary.userConfigPath)}</code>` : ''}
    </div>
    <div class="mcp-engine-banner-note">${esc(engineSummary.unsupportedReason ?? engineSummary.userConfigReadOnlyReason ?? engineSummary.accountSharingNote)}</div>
  </div>`;

  const diags = snapshot.diagnostics.filter(d => d.engine === engineSummary.engine);
  const diagHtml = diags.length
    ? `<details class="skills-diagnostics" open><summary>配置诊断（${diags.length}）</summary><ul>${diags.map(d => `<li><code>${esc(d.path)}</code> — ${esc(d.message)}</li>`).join('')}</ul></details>`
    : '';

  if (engineSummary.tier === 'unsupported') {
    return `${statusBar}${diagHtml}<div class="mcp-empty"><p>${esc(engineSummary.displayName)} 未内置原生 MCP 配置文件路径</p></div>`;
  }

  const servers = snapshot.servers.filter(s => s.engine === engineSummary.engine && serverMatchesFilter(s, state.query, state.filter));
  if (!servers.length) {
    return `${statusBar}${diagHtml}<div class="mcp-empty"><p>${esc(engineSummary.shortName)} 下暂无匹配的 MCP 服务</p></div>`;
  }

  const scopes: McpScope[] = ['user', 'project', 'plugin'];
  const groupsHtml = scopes.map(scope => {
    const items = servers.filter(s => s.scope === scope).sort((a, b) => a.name.localeCompare(b.name));
    if (!items.length) return '';
    const groupTitle = scope === 'user' ? '用户全局' : scope === 'project' ? '项目仓库（只读）' : '插件（只读）';
    return `<section class="mcp-scope-group">
      <h3>${groupTitle} <span class="n">${items.length}</span></h3>
      <div class="mcp-list">${items.map(srv => {
        const selected = srv.id === state.selectedServerId;
        const busy = state.togglingKey === srv.id;
        return `<div class="mcp-single-row${selected ? ' is-selected' : ''}">
          <button type="button" class="mcp-row-info" data-mcp-select="${esc(srv.id)}">
            <span class="mcp-row-title">
              <strong>${esc(srv.name)}</strong>
              <span class="mcp-tag">${esc(TRANSPORT_LABEL[srv.transport])}</span>
              ${srv.pluginId ? `<span class="mcp-tag">${esc(srv.pluginId)}</span>` : ''}
              ${!srv.writable ? '<span class="mcp-tag">只读</span>' : ''}
            </span>
            <span class="mcp-row-endpoint">${esc(endpointSummary(srv))}</span>
          </button>
          <div class="mcp-single-actions">
            ${srv.writable ? `<button type="button" class="mcp-intent-btn" data-mcp-edit="${esc(srv.id)}"${!online ? ' disabled' : ''}>编辑</button>` : ''}
            ${srv.writable && srv.toggleCapability === 'native'
              ? `<button type="button" class="skills-toggle-pill${srv.enabled ? ' is-on' : ' is-off'}" data-mcp-toggle="${esc(srv.id)}" data-mcp-toggle-next="${srv.enabled ? 'false' : 'true'}"${!online || busy ? ' disabled' : ''}>${busy ? '…' : srv.enabled ? '启用' : '禁用'}</button>`
              : `<span class="mcp-status-text">${srv.enabled ? '已配' : '禁用'}</span>`}
          </div>
        </div>`;
      }).join('')}</div>
    </section>`;
  }).join('');

  return `${statusBar}${diagHtml}${groupsHtml}`;
}

function renderSecretEditorSection(
  kind: 'env' | 'headers',
  title: string,
  rows: readonly McpSecretRowDraft[],
  saving: boolean,
): string {
  return `<div class="mcp-form-section">
    <div class="mcp-form-section-head">
      <label>${title}</label>
      <button type="button" class="btn-line mcp-mini-btn" data-mcp-add-kv="${kind}"${saving ? ' disabled' : ''}>+ 添加</button>
    </div>
    ${rows.length ? `<div class="mcp-kv-list">${rows.map(row => {
      const removed = row.action === 'remove';
      return `<div class="mcp-kv-row${removed ? ' is-removed' : ''}" data-mcp-kv-row="${esc(row.id)}">
        <input type="text" class="mcp-input mcp-kv-key" data-mcp-kv-field="key" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}" value="${esc(row.key)}" placeholder="${kind === 'env' ? 'ENV_NAME' : 'Header-Name'}"${row.existing || saving ? ' readonly' : ''}>
        ${row.existing && row.action === 'keep'
          ? `<span class="mcp-kv-keep-chip">${row.isEnvRef ? esc(row.preview) : '已配置（保持不变）'}</span>`
          : row.action === 'remove'
            ? '<span class="mcp-kv-keep-chip is-removed">保存后移除</span>'
            : `<input type="text" class="mcp-input mcp-kv-val" data-mcp-kv-field="value" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}" value="${esc(row.value)}" placeholder="输入新值或 \${ENV_VAR}" autocomplete="off"${saving ? ' disabled' : ''}>`}
        <div class="mcp-kv-actions">
          ${row.conflictReason ? `<span class="mcp-tag is-warn" title="${esc(row.conflictReason)}">冲突</span>` : ''}
          ${row.existing
            ? (row.action === 'keep'
              ? `<button type="button" class="mcp-mini-link" data-mcp-kv-action="replace" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}"${saving ? ' disabled' : ''}>替换</button>
                 <button type="button" class="mcp-mini-link is-danger" data-mcp-kv-action="remove" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}"${saving ? ' disabled' : ''}>移除</button>`
              : `<button type="button" class="mcp-mini-link" data-mcp-kv-action="keep" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}"${saving ? ' disabled' : ''}>还原保留</button>`)
            : `<button type="button" class="mcp-mini-link is-danger" data-mcp-kv-action="remove" data-mcp-kv-kind="${kind}" data-mcp-kv-id="${esc(row.id)}"${saving ? ' disabled' : ''}>删除</button>`}
        </div>
      </div>`;
    }).join('')}</div>` : '<p class="mcp-muted">未配置</p>'}
  </div>`;
}

const FRONTEND_SENSITIVE_KEY_TOKENS = new Set([
  'token', 'apikey', 'key', 'secret', 'password', 'passwd', 'pwd',
  'auth', 'authorization', 'bearer', 'pat', 'credential', 'credentials', 'cred',
  'cookie', 'session', 'jwt', 'sig', 'signature', 'pass', 'passphrase',
]);
const FRONTEND_COMPACT_SENSITIVE_ALIASES = new Set([
  'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken', 'bearertoken',
  'apitoken', 'oauthtoken', 'clientsecret', 'appsecret', 'apisecret', 'webhooksecret',
  'signingsecret', 'sharedsecret', 'privatekey', 'secretkey', 'accesskey', 'signingkey',
  'masterkey', 'encryptionkey', 'sessionid', 'sessionkey', 'authkey', 'authheader',
  'userpassword', 'dbpassword', 'rootpassword', 'adminpassword', 'githubpat', 'gitlabpat',
  'personalaccesstoken', 'basicauth', 'bearerauth',
]);
const FRONTEND_SENSITIVE_COMPOUND_RE = /(?:token|secret|password|passwd|credential|apikey|privatekey|signingkey|passphrase)$/i;
const FRONTEND_ENV_REF_EXTRACT_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}|\$([A-Za-z_][A-Za-z0-9_]{0,127})\b/g;

export function extractEnvRefNamesForUi(texts: readonly string[]): string[] {
  const names = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(FRONTEND_ENV_REF_EXTRACT_RE)) {
      const name = m[1] || m[2];
      if (name) names.add(name);
    }
  }
  return [...names];
}

function isSensitiveParamKeyForUi(key: string): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (FRONTEND_COMPACT_SENSITIVE_ALIASES.has(compact) || FRONTEND_SENSITIVE_COMPOUND_RE.test(compact)) {
    return true;
  }
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some(tok =>
    FRONTEND_SENSITIVE_KEY_TOKENS.has(tok)
    || FRONTEND_COMPACT_SENSITIVE_ALIASES.has(tok)
    || FRONTEND_SENSITIVE_COMPOUND_RE.test(tok),
  );
}

function sortQueryPairsPreservingSameKeyOrderUi(pairs: Array<[string, string]>): Array<[string, string]> {
  return pairs
    .map((pair, idx) => ({ pair, idx }))
    .sort((a, b) => (a.pair[0] === b.pair[0] ? a.idx - b.idx : a.pair[0].localeCompare(b.pair[0])))
    .map(item => item.pair);
}

function normalizeUrlFragmentForUi(rawHash: string): unknown {
  if (!rawHash) return '';
  const body = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (!body) return '';
  const qIdx = body.indexOf('?');
  if (qIdx >= 0) {
    const hashPath = body.slice(0, qIdx);
    const params = new URLSearchParams(body.slice(qIdx + 1));
    const pairs: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      pairs.push([k, isSensitiveParamKeyForUi(k) ? '<secret>' : v]);
    }
    return [hashPath, sortQueryPairsPreservingSameKeyOrderUi(pairs)];
  }
  if (body.includes('=')) {
    const params = new URLSearchParams(body);
    const pairs: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      pairs.push([k, isSensitiveParamKeyForUi(k) ? '<secret>' : v]);
    }
    return sortQueryPairsPreservingSameKeyOrderUi(pairs);
  }
  return body;
}

export function normalizeUrlIdentityForUi(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const pairs: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      pairs.push([k, isSensitiveParamKeyForUi(k) ? '<secret>' : v]);
    }
    return JSON.stringify([
      parsed.protocol,
      parsed.host,
      parsed.pathname,
      sortQueryPairsPreservingSameKeyOrderUi(pairs),
      normalizeUrlFragmentForUi(parsed.hash),
    ]);
  } catch {
    return JSON.stringify(['raw', trimmed]);
  }
}

function draftIdentity(draft: McpEditorDraft): string {
  if (draft.transport === 'stdio') {
    const args = draft.keepMaskedArgs || !draft.argsDirty
      ? draft.originalArgsSnapshot
      : draft.argsText.split(/\r?\n/).filter(line => line.length > 0);
    return JSON.stringify([
      'stdio',
      draft.command.trim(),
      args,
      draft.cwd.trim(),
    ]);
  }
  if (draft.mode === 'edit' && (draft.keepMaskedUrl || !draft.urlDirty)) {
    return JSON.stringify([draft.transport, draft.originalUrlIdentity ?? '']);
  }
  return JSON.stringify([draft.transport, normalizeUrlIdentityForUi(draft.url)]);
}

export function draftNeedsRetargetConfirm(draft: McpEditorDraft): boolean {
  if (draft.mode !== 'edit' || !draft.originalIdentity) return false;
  // 409 期间外部变更目标或后端明确返回 CREDENTIAL_RETARGET_CONFIRM_REQUIRED 时一律强制要求确认
  if (draft.externalTargetChanged || draft.forceRetargetConfirm) return true;
  const currentId = draftIdentity(draft);
  const identityChanged = currentId !== draft.originalIdentity;
  if (!identityChanged) return false;
  const retainsBearer = Boolean(
    draft.transport !== 'stdio'
    && draft.bearerTokenEnvVar.trim()
    && draft.originalBearerTokenEnvVar
    && draft.bearerTokenEnvVar.trim() === draft.originalBearerTokenEnvVar,
  );
  // 跨传输方式（args <-> URL）统一合并原/新全部环境变量引用集合计算交集
  const prevAllRefs = new Set([...draft.originalArgEnvRefs, ...draft.originalUrlEnvRefs]);
  const nextRefSources: string[] = [];
  if (draft.transport === 'stdio' && !draft.keepMaskedArgs && draft.argsDirty) {
    nextRefSources.push(...draft.argsText.split(/\r?\n/).filter(line => line.length > 0));
  }
  if (draft.transport !== 'stdio' && !draft.keepMaskedUrl && draft.urlDirty) {
    nextRefSources.push(draft.url);
  }
  const nextAllRefs = extractEnvRefNamesForUi(nextRefSources);
  const retainsCrossRef = prevAllRefs.size > 0 && nextAllRefs.some(ref => prevAllRefs.has(ref));
  const retainsArgCreds = draft.transport === 'stdio'
    && (draft.hasArgSecrets || draft.hasArgCredentialRefs)
    && (draft.keepMaskedArgs || !draft.argsDirty);
  const retainsUrlCreds = draft.transport !== 'stdio'
    && (draft.hasUrlSecrets || draft.hasUrlCredentialRefs)
    && (draft.keepMaskedUrl || !draft.urlDirty);
  const hasKeptCreds = draft.envRows.some(r => r.existing && r.action === 'keep')
    || draft.headerRows.some(r => r.existing && r.action === 'keep')
    || retainsArgCreds
    || retainsUrlCreds
    || retainsCrossRef
    || draft.hasEnvHeaders
    || draft.hasNativeAuth
    || retainsBearer;
  return hasKeptCreds;
}

export function formatMergeConflictLabel(conflictId: string): string {
  if (conflictId.startsWith('env:')) return `环境变量 ${conflictId.slice(4)}`;
  if (conflictId.startsWith('headers:')) return `请求头 ${conflictId.slice(8)}`;
  if (conflictId.startsWith('field:')) return conflictId.slice(6);
  return conflictId;
}

function renderEditorDrawerHtml(state: McpsViewState, online: boolean): string {
  const draft = state.editor!;
  const snap = state.snapshot;
  const writableEngines = (snap?.engines ?? []).filter(e => e.userConfigWritable);
  const activeEngine = snap?.engines.find(e => e.engine === draft.engine);
  const transports: McpTransportKind[] = activeEngine?.supportedTransports.length
    ? activeEngine.supportedTransports
    : ['stdio', 'http'];
  const needsRetargetConfirm = draftNeedsRetargetConfirm(draft);

  return `<aside class="mcp-detail mcp-editor" aria-label="${draft.mode === 'create' ? '添加 MCP' : '编辑 MCP'}">
    <header class="mcp-detail-head">
      <div class="mcp-detail-title">
        <h2>${draft.mode === 'create' ? '添加 MCP' : `编辑 ${esc(draft.originalName ?? draft.name)}`}</h2>
      </div>
      <div class="mcp-detail-actions">
        <button type="button" class="btn-line" data-mcp-editor-cancel${state.saving ? ' disabled' : ''}>取消</button>
        <button type="button" class="btn-primary mcp-save-btn" data-mcp-editor-save${!online || state.saving ? ' disabled' : ''}>${state.saving ? '保存中…' : '保存'}</button>
      </div>
    </header>
    <div class="mcp-detail-body">
      ${state.conflictPending
        ? `<div class="mcp-conflict-bar" role="alert"><span>配置文件已变化，请先拉取最新指纹再重试保存（草稿不会丢失）。</span><button type="button" class="btn-line mcp-mini-btn" data-mcp-reload-fingerprint>刷新指纹</button></div>`
        : ''}
      <div class="mcp-form">
        <div class="mcp-form-row">
          <label for="mcp-field-engine">目标 Agent</label>
          ${draft.mode === 'create'
            ? `<select id="mcp-field-engine" class="mcp-input" data-mcp-field="engine"${state.saving ? ' disabled' : ''}>${writableEngines.map(eng => `<option value="${esc(eng.engine)}"${eng.engine === draft.engine ? ' selected' : ''}>${esc(eng.displayName)}</option>`).join('')}</select>`
            : `<input id="mcp-field-engine" type="text" class="mcp-input" value="${esc(activeEngine?.displayName ?? draft.engine)}" readonly>`}
        </div>
        ${activeEngine?.userConfigPath ? `<div class="mcp-form-hint">写入：<code>${esc(activeEngine.userConfigPath)}</code></div>` : ''}
        <div class="mcp-form-row">
          <label for="mcp-field-name">服务名称</label>
          <input id="mcp-field-name" type="text" class="mcp-input" data-mcp-field="name" value="${esc(draft.name)}" placeholder="例如 context7、playwright"${draft.mode === 'edit' || state.saving ? ' readonly' : ''}>
        </div>
        <div class="mcp-form-row">
          <label>传输方式</label>
          <div class="mcp-seg-group" role="radiogroup" aria-label="传输方式">
            ${transports.map(t => `<button type="button" class="mcp-seg-btn${draft.transport === t ? ' is-active' : ''}" data-mcp-transport="${t}" aria-pressed="${draft.transport === t}"${state.saving ? ' disabled' : ''}>${esc(TRANSPORT_LABEL[t])}</button>`).join('')}
          </div>
        </div>
        ${draft.transport === 'stdio' ? `
          <div class="mcp-form-row">
            <label for="mcp-field-command">启动命令</label>
            <input id="mcp-field-command" type="text" class="mcp-input" data-mcp-field="command" value="${esc(draft.command)}" placeholder="例如 npx、uvx、node"${state.saving ? ' disabled' : ''}>
          </div>
          <div class="mcp-form-row">
            <label for="mcp-field-args">命令参数（每行一个）</label>
            ${draft.hasArgSecrets ? `<label class="mcp-check-row"><input type="checkbox" data-mcp-field="keepMaskedArgs"${draft.keepMaskedArgs ? ' checked' : ''}${state.saving ? ' disabled' : ''}><span>原参数含敏感令牌，保持原参数不变</span></label>` : ''}
            <textarea id="mcp-field-args" class="mcp-textarea" rows="3" data-mcp-field="argsText" placeholder="-y&#10;@upstash/context7-mcp"${draft.keepMaskedArgs || state.saving ? ' disabled' : ''}>${esc(draft.argsText)}</textarea>
          </div>
          ${activeEngine?.supportsCwd !== false ? `<div class="mcp-form-row">
            <label for="mcp-field-cwd">工作目录（可选）</label>
            <input id="mcp-field-cwd" type="text" class="mcp-input" data-mcp-field="cwd" value="${esc(draft.cwd)}" placeholder="留空则使用当前会话目录"${state.saving ? ' disabled' : ''}>
          </div>` : ''}
        ` : `
          <div class="mcp-form-row">
            <label for="mcp-field-url">服务 URL</label>
            ${draft.hasUrlSecrets ? `<label class="mcp-check-row"><input type="checkbox" data-mcp-field="keepMaskedUrl"${draft.keepMaskedUrl ? ' checked' : ''}${state.saving ? ' disabled' : ''}><span>原 URL 含认证或敏感参数，保持原地址不变</span></label>` : ''}
            <input id="mcp-field-url" type="url" class="mcp-input" data-mcp-field="url" value="${esc(draft.url)}" placeholder="https://mcp.example.com/mcp"${draft.keepMaskedUrl || state.saving ? ' disabled' : ''}>
          </div>
          ${activeEngine?.engine === 'codex' ? `<div class="mcp-form-row">
            <label for="mcp-field-bearer-env">Bearer 环境变量名（可选）</label>
            <input id="mcp-field-bearer-env" type="text" class="mcp-input" data-mcp-field="bearerTokenEnvVar" value="${esc(draft.bearerTokenEnvVar)}" placeholder="例如 GITHUB_PAT"${state.saving ? ' disabled' : ''}>
          </div>` : ''}
        `}
        ${renderSecretEditorSection('env', '环境变量（env）', draft.envRows, state.saving)}
        ${draft.transport !== 'stdio' ? renderSecretEditorSection('headers', '请求头（headers）', draft.headerRows, state.saving) : ''}
        ${needsRetargetConfirm ? `
          <label class="mcp-retarget-confirm">
            <input type="checkbox" data-mcp-field="confirmCredentialRetarget"${draft.confirmCredentialRetarget ? ' checked' : ''}${state.saving ? ' disabled' : ''}>
            <span>${draft.externalTargetChanged ? '外部已变更执行目标或参数，我已核对最新目标并确认继续保存' : '目标命令或地址已变更，我确认将保留的原有凭据继续用于新目标'}</span>
          </label>
        ` : ''}
        ${draft.mergeConflictKeys.length > 0 ? `
          <label class="mcp-retarget-confirm">
            <input type="checkbox" data-mcp-field="confirmMergeConflicts"${draft.confirmMergeConflicts ? ' checked' : ''}${state.saving ? ' disabled' : ''}>
            <span>字段（${esc(draft.mergeConflictKeys.map(formatMergeConflictLabel).join('、'))}）在并发刷新期间被外部删除或变更，我已核对并确认继续保存当前草稿</span>
          </label>
        ` : ''}
      </div>
    </div>
  </aside>`;
}

function renderInspectDrawerHtml(
  state: McpsViewState,
  canRevealInFinder: boolean,
  online: boolean,
): string {
  const snapshot = state.snapshot;
  const server = snapshot?.servers.find(s => s.id === state.selectedServerId);
  if (!server) {
    return '<aside class="mcp-detail is-empty" aria-label="MCP 详情"><p class="mcp-muted">选择左侧任意 MCP 查看连接配置、脱敏凭据与各 Agent 状态</p></aside>';
  }

  const sameName = snapshot?.servers.filter(s => s.name.toLowerCase() === server.name.toLowerCase()) ?? [server];
  const engineMap = new Map((snapshot?.engines ?? []).map(e => [e.engine, e]));
  const ownerEngine = engineMap.get(server.engine);
  const confirmingDelete = state.confirmDeleteId === server.id;

  return `<aside class="mcp-detail" aria-label="MCP 详情">
    <header class="mcp-detail-head">
      <div class="mcp-detail-title">
        <h2>${esc(server.name)}</h2>
        <div class="mcp-detail-badges">
          <span class="mcp-tag is-accent">${esc(ownerEngine?.displayName ?? server.engine)}</span>
          <span class="mcp-tag">${esc(TRANSPORT_LABEL[server.transport])}</span>
          <span class="mcp-tag${server.scope !== 'user' ? ' is-scope' : ''}">${esc(SCOPE_LABEL[server.scope])}</span>
          ${server.pluginId ? `<span class="mcp-tag">${esc(server.pluginId)}</span>` : ''}
          ${!server.writable ? '<span class="mcp-tag">只读</span>' : ''}
        </div>
      </div>
      <div class="mcp-detail-actions">
        ${server.writable ? `<button type="button" class="btn-line" data-mcp-edit="${esc(server.id)}"${!online ? ' disabled' : ''}>编辑</button>` : ''}
        ${server.writable
          ? (confirmingDelete
            ? `<button type="button" class="btn-danger mcp-mini-btn" data-mcp-delete-confirm="${esc(server.id)}"${!online || state.saving ? ' disabled' : ''}>${state.saving ? '删除中…' : '确认删除'}</button>
               <button type="button" class="btn-line" data-mcp-delete-cancel${state.saving ? ' disabled' : ''}>取消</button>`
            : `<button type="button" class="btn-line is-danger" data-mcp-delete-arm="${esc(server.id)}"${!online ? ' disabled' : ''}>删除</button>`)
          : ''}
        ${canRevealInFinder
          ? `<button type="button" class="btn-line" data-mcp-reveal="${esc(server.id)}">在 Finder 中显示</button>`
          : `<button type="button" class="btn-line" data-mcp-copy-path="${esc(server.resolvedConfigPath)}">复制路径</button>`}
      </div>
    </header>
    <div class="mcp-detail-body">
      <div class="mcp-kv-summary">
        ${server.transport === 'stdio'
          ? `<div><span class="mcp-meta-label">命令</span><code>${esc(server.command ?? '')}</code></div>
             ${server.args?.length ? `<div><span class="mcp-meta-label">参数</span><code>${esc(server.args.join(' '))}</code></div>` : ''}
             ${server.cwd ? `<div><span class="mcp-meta-label">工作目录</span><code>${esc(server.cwd)}</code></div>` : ''}`
          : `<div><span class="mcp-meta-label">地址</span><code>${esc(server.url ?? '')}</code></div>
             ${server.bearerTokenEnvVar ? `<div><span class="mcp-meta-label">令牌变量</span><code>${esc(server.bearerTokenEnvVar)}</code></div>` : ''}`}
        <div><span class="mcp-meta-label">配置文件</span><code>${esc(server.configPath)}</code></div>
        ${server.readOnlyReason ? `<div class="mcp-detail-note">${esc(server.readOnlyReason)}</div>` : ''}
      </div>

      <section class="mcp-detail-section">
        <h3>已配置 Agent</h3>
        <div class="mcp-detail-agents">${sameName.map(entry => {
          const eng = engineMap.get(entry.engine);
          const busy = state.togglingKey === entry.id;
          return `<div class="mcp-detail-agent-row">
            <div class="mcp-detail-agent-info">
              <div class="mcp-detail-agent-head">
                <strong>${esc(eng?.displayName ?? entry.engine)}</strong>
                <span class="mcp-tag">${esc(SCOPE_LABEL[entry.scope])}</span>
              </div>
              <div class="mcp-muted">${esc(entry.readOnlyReason ?? eng?.accountSharingNote ?? '')}</div>
            </div>
            ${entry.writable && entry.toggleCapability === 'native'
              ? `<button type="button" class="skills-toggle-pill${entry.enabled ? ' is-on' : ' is-off'}" data-mcp-toggle="${esc(entry.id)}" data-mcp-toggle-next="${entry.enabled ? 'false' : 'true'}"${!online || busy ? ' disabled' : ''}>${busy ? '…' : entry.enabled ? '已启用' : '已禁用'}</button>`
              : `<span class="mcp-status-text">${entry.enabled ? '已配置' : '已禁用'}</span>`}
          </div>`;
        }).join('')}</div>
      </section>

      ${server.env.length ? `<section class="mcp-detail-section">
        <h3>环境变量</h3>
        <div class="mcp-secret-list">${server.env.map(item => `<div class="mcp-secret-item"><code>${esc(item.key)}</code><span class="mcp-secret-mask">${esc(item.preview)}</span></div>`).join('')}</div>
      </section>` : ''}

      ${(server.headers.length || server.envHeaders?.length) ? `<section class="mcp-detail-section">
        <h3>请求头</h3>
        <div class="mcp-secret-list">
          ${server.headers.map(item => `<div class="mcp-secret-item"><code>${esc(item.key)}</code><span class="mcp-secret-mask">${esc(item.preview)}</span></div>`).join('')}
          ${(server.envHeaders ?? []).map(item => `<div class="mcp-secret-item"><code>${esc(item.header)}</code><span class="mcp-secret-mask">\${${esc(item.envVar)}}</span></div>`).join('')}
        </div>
      </section>` : ''}
    </div>
  </aside>`;
}

export function renderMcpsWorkspaceHtml(params: {
  state: McpsViewState;
  canRevealInFinder: boolean;
  online: boolean;
  refreshIcon: string;
}): string {
  const { state, canRevealInFinder, online, refreshIcon } = params;

  if (state.remoteBlocked) {
    return `<section class="mcp-workspace" data-mcp-workspace aria-label="MCP 管理">
      <div class="mcp-empty"><p>MCP 管理仅限本机桌面端管理员使用</p></div>
    </section>`;
  }
  if (state.unsupportedCore) {
    return `<section class="mcp-workspace" data-mcp-workspace aria-label="MCP 管理">
      <div class="mcp-empty"><p>当前连接的核心版本暂不支持 MCP 管理，请升级核心后重试</p></div>
    </section>`;
  }

  const snap = state.snapshot;
  const engines = visibleMcpEngines(snap, state.engineScope);
  const visibleIds = new Set(engines.map(e => e.engine));
  const totalUnique = snap
    ? new Set(snap.servers.filter(s => visibleIds.has(s.engine)).map(s => s.name.toLowerCase())).size
    : 0;
  const projects = snap?.projects ?? [];
  const activeEngineSummary = state.tab !== 'all' ? snap?.engines.find(e => e.engine === state.tab) : undefined;
  const canCreateInCurrentTab = state.tab === 'all'
    ? Boolean(snap?.engines.some(e => e.userConfigWritable))
    : Boolean(activeEngineSummary?.userConfigWritable);

  const mainList = state.loading && !snap
    ? '<div class="mcp-empty"><p>正在读取本机 Agent MCP 配置…</p></div>'
    : state.tab === 'all'
      ? renderAllMatrixHtml(state, engines, online)
      : renderSingleEngineHtml(state, activeEngineSummary, online);

  const rightDrawer = state.editor
    ? renderEditorDrawerHtml(state, online)
    : renderInspectDrawerHtml(state, canRevealInFinder, online);

  return `<section class="mcp-workspace" data-mcp-workspace aria-label="MCP 管理">
    <header class="mcp-head">
      <div class="mcp-head-top">
        <div class="mcp-head-title-group">
          <h1>MCP</h1>
          ${snap?.scannedAt ? `<span class="mcp-scanned-at">${esc(since(snap.scannedAt))}前</span>` : ''}
        </div>
        <div class="mcp-head-actions">
          <div class="mcp-scope-switch" role="group" aria-label="Agent 范围">
            <button type="button" class="mcp-scope-btn${state.engineScope === 'active' ? ' is-active' : ''}" data-mcp-engine-scope="active">已启用</button>
            <button type="button" class="mcp-scope-btn${state.engineScope === 'all' ? ' is-active' : ''}" data-mcp-engine-scope="all">全部已检测</button>
          </div>
          ${projects.length > 1
            ? `<label class="cockpit-ghost-select" title="项目级只读 MCP"><select data-mcp-project aria-label="选择项目">${projects.map(p => `<option value="${esc(p.id)}"${p.id === (state.projectId ?? snap?.selectedProjectId) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>`
            : projects[0] ? `<span class="cockpit-project-pill">${esc(projects[0].name)}</span>` : ''}
          <button type="button" class="btn-line cockpit-refresh-btn${state.refreshing ? ' is-spinning' : ''}" data-mcp-refresh${!online || state.refreshing ? ' disabled' : ''}>${refreshIcon}<span>${state.refreshing ? '刷新中' : '刷新'}</span></button>
          ${canCreateInCurrentTab
            ? `<button type="button" class="btn-primary mcp-add-btn" data-mcp-create${!online ? ' disabled' : ''}>添加 MCP</button>`
            : ''}
        </div>
      </div>
      <div class="mcp-toolbar">
        <div class="mcp-tabs" role="tablist" aria-label="Agent 筛选">
          <button type="button" class="skills-tab${state.tab === 'all' ? ' is-active' : ''}" data-mcp-tab="all" aria-pressed="${state.tab === 'all'}"><span>全部</span><span class="n">${totalUnique}</span></button>
          ${engines.map(eng => `<button type="button" class="skills-tab${state.tab === eng.engine ? ' is-active' : ''}" data-mcp-tab="${esc(eng.engine)}" aria-pressed="${state.tab === eng.engine}"><span>${esc(eng.shortName)}</span><span class="n">${eng.counts.total}</span>${eng.counts.errors > 0 ? `<span class="skills-tab-err">${eng.counts.errors}</span>` : ''}</button>`).join('')}
        </div>
        <div class="mcp-filters">
          <input type="search" class="skills-search" data-mcp-search value="${esc(state.query)}" placeholder="搜索服务名、命令、地址…" aria-label="搜索 MCP">
          <select class="skills-filter-select" data-mcp-filter aria-label="按状态筛选">
            <option value="all"${state.filter === 'all' ? ' selected' : ''}>全部状态</option>
            <option value="enabled"${state.filter === 'enabled' ? ' selected' : ''}>已启用</option>
            <option value="disabled"${state.filter === 'disabled' ? ' selected' : ''}>已禁用</option>
            <option value="readonly"${state.filter === 'readonly' ? ' selected' : ''}>仅只读项</option>
          </select>
        </div>
      </div>
      ${state.notice ? `<p class="skills-notice" role="status">${esc(state.notice)}</p>` : ''}
      ${state.error ? `<p class="session-feedback" role="alert">${esc(state.error)}</p>` : ''}
    </header>
    <div class="mcp-split">
      <div class="mcp-list-pane">${mainList}</div>
      ${rightDrawer}
    </div>
  </section>`;
}
