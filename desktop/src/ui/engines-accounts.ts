/**
 * 驾驶舱「引擎与账号管理」全页视图渲染（AP-05）。
 *
 * 与技能管理页保持一致的视觉语言：
 * - 顶部栏：返回会话、重新扫描本机 CLI、刷新当前引擎池额度；
 * - 引擎标签：Claude Code / Codex / agy + 预留「自定义 ACP Agent（即将支持）」；
 * - 引擎基础配置：启用开关、扫描发现路径/手动命令覆盖、环境变量、连通性检测、未安装引导；
 * - 自动轮换控制条：显式开关（首次开启附带 ToS 风险确认）+ 顺位粘性 / 剩余额度优先 + 可选预切阈值；
 * - 账号池列表：上移/下移优先级、状态点、5h/7d 额度条、冷却倒计时、设为当前、解除冷却、重登、删除；
 * - 双 Tab 添加账号弹窗：官方 OAuth（浏览器直连 + 可展开内嵌终端兜底）与 API Key / 中转配置。
 */
import type {
  CockpitAccountView,
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitLoginSessionView,
} from '../cockpit.js';
import { esc } from './dom.js';

export interface EnginesViewModalState {
  kind: 'add-account' | 'tos-confirm';
  engine: CockpitEngineId;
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
  testMessage?: string;
  testOk?: boolean;
  error?: string;
  busy?: boolean;
}

export interface EnginesAccountsViewState {
  engines: CockpitEngineFullView[];
  selectedEngine: CockpitEngineId;
  loading: boolean;
  scanning: boolean;
  refreshingAccounts: boolean;
  notice?: { text: string; tone?: 'info' | 'error' };
  commandDraft?: string;
  envDraft?: string;
  testResult?: { ok: boolean; message: string };
  modal?: EnginesViewModalState;
  online: boolean;
}

const ENGINE_LABELS: Record<CockpitEngineId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'agy',
};

function formatStatusLabel(acct: CockpitAccountView): { text: string; cls: string } {
  if (!acct.enabled) return { text: '已停用', cls: 'is-muted' };
  if (acct.status === 'cooling') {
    const until = acct.cooldownUntil ? new Date(acct.cooldownUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    return { text: until ? `冷却至 ${until}` : '限额冷却中', cls: 'is-warn' };
  }
  if (acct.status === 'auth_expired') return { text: '凭据失效，需重登', cls: 'is-stop' };
  if (acct.status === 'unauthenticated') return { text: '未登录', cls: 'is-muted' };
  if (acct.active) return { text: '当前激活', cls: 'is-run' };
  return { text: '就绪可用', cls: 'is-ready' };
}

function renderQuotaBars(acct: CockpitAccountView): string {
  if (acct.quota?.windows.length) {
    return `<div class="cockpit-quota-list">${acct.quota.windows.map(win => {
      const warn = win.usedPercent >= 85 ? ' is-warn' : '';
      const pct = Math.max(0, Math.min(100, win.usedPercent));
      return `<div class="cockpit-quota-row"><div class="cockpit-quota-head"><span>${esc(win.label)}</span><span class="n"><b>已用 ${pct}%</b></span></div><div class="cockpit-quota-track"><div class="cockpit-quota-bar${warn}" style="width:${pct}%"></div></div></div>`;
    }).join('')}</div>`;
  }
  if (acct.kind === 'relay' || acct.routeKind === 'relay') {
    return `<div class="ea-acct-meta">中转接入 · 额度由服务端管理${acct.baseUrl ? ` · <code>${esc(acct.baseUrl)}</code>` : ''}</div>`;
  }
  if (acct.engine === 'claude-code' && acct.routeKind === 'official') {
    return '<div class="ea-acct-meta">Claude 官方直连 · 运行时限额自动感知与冷却（不抓非官方额度接口）</div>';
  }
  return '<div class="ea-acct-meta">暂未探测到剩余额度 · 点击刷新按需探测</div>';
}

function renderAccountCard(acct: CockpitAccountView, index: number, total: number, online: boolean): string {
  const st = formatStatusLabel(acct);
  const dis = online ? '' : ' disabled';
  const kindBadge = acct.kind === 'host_default'
    ? '本机默认'
    : acct.kind === 'oauth'
      ? '官方 OAuth'
      : acct.kind === 'relay'
        ? '中转'
        : 'API Key';
  return `<article class="ea-acct-card${acct.active ? ' is-active' : ''}${acct.enabled ? '' : ' is-disabled'}" data-ea-account="${esc(acct.id)}">
    <div class="ea-acct-head">
      <div class="ea-acct-title">
        <span class="ea-order-badge">#${index + 1}</span>
        <span class="cockpit-rail-dot ${st.cls}" aria-hidden="true"></span>
        <strong>${esc(acct.label)}</strong>
        <span class="ea-pill">${esc(kindBadge)}</span>
        ${acct.routeLabel ? `<span class="ea-pill is-subtle">${esc(acct.routeLabel)}</span>` : ''}
      </div>
      <span class="ea-status-tag ${st.cls}">${esc(st.text)}</span>
    </div>
    ${acct.accountLabel ? `<div class="ea-acct-identity">${esc(acct.accountLabel)}</div>` : ''}
    ${renderQuotaBars(acct)}
    ${acct.lastError ? `<div class="ea-acct-error" role="status">${esc(acct.lastError)}</div>` : ''}
    <div class="ea-acct-actions">
      ${!acct.active && acct.enabled && acct.status === 'ready'
        ? `<button type="button" class="btn-ink ea-btn-sm" data-ea-activate="${esc(acct.id)}"${dis}>设为当前</button>`
        : ''}
      ${acct.status === 'cooling'
        ? `<button type="button" class="btn-line ea-btn-sm" data-ea-clear-cooldown="${esc(acct.id)}"${dis}>解除冷却</button>`
        : ''}
      ${acct.kind === 'oauth' && (acct.status === 'auth_expired' || acct.status === 'unauthenticated')
        ? `<button type="button" class="btn-ink ea-btn-sm" data-ea-relogin="${esc(acct.id)}"${dis}>重新登录</button>`
        : ''}
      <button type="button" class="btn-ghost ea-btn-sm" data-ea-refresh-one="${esc(acct.id)}"${dis || (acct.refreshing ? ' disabled' : '')}>${acct.refreshing ? '探测中…' : '刷新'}</button>
      ${index > 0 ? `<button type="button" class="btn-ghost ea-btn-sm" data-ea-move-up="${esc(acct.id)}" title="提高优先级"${dis}>↑</button>` : ''}
      ${index < total - 1 ? `<button type="button" class="btn-ghost ea-btn-sm" data-ea-move-down="${esc(acct.id)}" title="降低优先级"${dis}>↓</button>` : ''}
      <button type="button" class="btn-ghost ea-btn-sm" data-ea-toggle-acct="${esc(acct.id)}" data-ea-next-enabled="${acct.enabled ? '0' : '1'}"${dis}>${acct.enabled ? '停用' : '启用'}</button>
      ${acct.kind !== 'host_default'
        ? `<button type="button" class="btn-ghost ea-btn-sm is-danger" data-ea-delete="${esc(acct.id)}"${dis}>删除</button>`
        : ''}
    </div>
  </article>`;
}

function renderModal(modal: EnginesViewModalState): string {
  if (modal.kind === 'tos-confirm') {
    return `<div class="ea-modal-backdrop" data-ea-modal-backdrop>
      <div class="ea-modal" role="dialog" aria-label="开启自动轮换风险确认">
        <h3>开启限额自动轮换前请确认</h3>
        <p class="ea-modal-desc">偃师坚持 BYOS 本机自用原则，只调用未修改的官方 CLI，绝不抽取 OAuth 令牌做外部代理或多人共享。</p>
        <p class="ea-modal-desc">请注意：Google Antigravity（agy）、Anthropic 与 OpenAI 均对消费级订阅账号的多号高频轮换有各自使用条款限制。开启后默认采用「顺位粘性 + 撞限额故障转移」，仅在触发限额/429 或达到预切阈值时切至下一可用账号（或末尾中转兜底），相关合规责任由本机账号持有者自行评估。</p>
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
    login && /paste\s+the\s+authorization\s+code|paste.*(?:code|url)|enter.*(?:code|url)|device[_ -]?code/i.test(login.outputTail),
  );
  const oauthBody = login
    ? `<div class="ea-login-flow">
        <p class="ea-modal-desc">状态：<strong>${esc(
          login.status === 'succeeded' ? '登录成功，账号已加入池中'
            : login.status === 'waiting_browser' ? '请在浏览器中完成授权（如浏览器未自动弹出，可点击下方按钮手动打开）…'
              : login.status === 'failed' ? '登录未完成'
                : login.status === 'cancelled' ? '已取消登录'
                  : '正在拉起原生 CLI 登录…',
        )}</strong></p>
        ${login.authUrl ? `<div class="ea-auth-url-box">
          <button type="button" class="btn-ink ea-btn-sm" data-ea-open-auth-url="${esc(login.authUrl)}">在浏览器打开授权页</button>
          <code class="ea-auth-url">${esc(login.authUrl)}</code>
        </div>` : ''}
        ${login.error ? `<p class="ea-error" role="alert">${esc(login.error)}</p>` : ''}
        <details class="ea-pty-box"${modal.showPty || needsPasteInput || login.status === 'failed' ? ' open' : ''}>
          <summary>终端输出与交互兜底（SSO / 设备码 / 手动回调）</summary>
          <pre class="ea-pty-log">${esc(login.outputTail || '等待原生 CLI 输出…')}</pre>
          ${login.status === 'pending' || login.status === 'waiting_browser' ? `<div class="ea-pty-input-row">
            <input type="text" class="cockpit-branch-input" data-ea-pty-input placeholder="需要手动输入验证码或回车时填这里…">
            <button type="button" class="btn-line ea-btn-sm" data-ea-pty-send>发送</button>
          </div>` : ''}
        </details>
      </div>`
    : `<div class="ea-form-stack">
        <p class="ea-modal-desc">将在独立隔离目录中调用本机未修改的 <code>${esc(modal.engine === 'agy' ? 'agy acp --login' : modal.engine === 'codex' ? 'codex login' : 'claude auth login')}</code>，不会覆盖你系统终端的默认登录态。</p>
        <label class="cockpit-branch-field"><span>账号名称（可选）</span><input type="text" class="cockpit-branch-input" data-ea-field="label" value="${esc(modal.label ?? '')}" placeholder="例如：工作号 / 个人 Ultra"></label>
        ${modal.engine === 'claude-code' ? `<div class="ea-inline-row">
          <label class="cockpit-branch-field"><span>登录模式</span>
            <select class="cockpit-branch-input" data-ea-field="claudeMode">
              <option value="claudeai"${modal.claudeMode !== 'console' ? ' selected' : ''}>Claude 订阅账号 (--claudeai)</option>
              <option value="console"${modal.claudeMode === 'console' ? ' selected' : ''}>Anthropic Console (--console)</option>
            </select>
          </label>
          <label class="ea-check"><input type="checkbox" data-ea-field="sso"${modal.sso ? ' checked' : ''}><span>SSO 登录</span></label>
        </div>` : ''}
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
        <button type="button" class="btn-ghost ea-btn-sm" data-ea-modal-close aria-label="关闭">✕</button>
      </div>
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

export function renderEnginesAccountsView(state: EnginesAccountsViewState): string {
  const current = state.engines.find(e => e.engine === state.selectedEngine) ?? state.engines[0];
  const dis = state.online ? '' : ' disabled';

  const tabsHtml = state.engines.map(eng => {
    const active = eng.engine === current?.engine ? ' is-active' : '';
    const dot = !eng.installed ? '' : eng.enabled ? ' is-run' : ' is-muted';
    return `<button type="button" class="ea-engine-tab${active}" data-ea-select-engine="${esc(eng.engine)}">
      <span class="cockpit-rail-dot${dot}" aria-hidden="true"></span>
      <span>${esc(ENGINE_LABELS[eng.engine])}</span>
      <span class="n">${eng.poolSummary.ready}/${eng.poolSummary.total}</span>
    </button>`;
  }).join('');

  const hostConflictHint = current && current.rotationEnabled
    && current.accounts.some(a => a.kind === 'host_default' && a.enabled)
    && current.accounts.some(a => a.kind === 'oauth' && a.enabled)
    ? '<p class="ea-hint-banner">提示：检测到同时启用了「本机默认」与托管 OAuth 账号。若外部终端也在使用同一默认账号，可能出现 refresh token 互踢；建议停用本机默认条目或全用偃师独立隔离登录。</p>'
    : '';

  const mainBody = !current
    ? `<div class="ea-empty"><p>${state.loading ? '正在加载引擎与账号配置…' : '尚未探测到引擎信息'}</p></div>`
    : `<section class="ea-section">
        <div class="ea-section-head">
          <div>
            <h2>${esc(ENGINE_LABELS[current.engine])} ${current.version ? `<code class="cockpit-engine-ver">v${esc(current.version)}</code>` : ''}</h2>
            <p class="setup-note">${current.installed ? `已发现：${esc(current.selectedPath ?? '已配置自定义路径')}` : '本机未检测到该 CLI，可参考下方命令安装或手动指定可执行路径'}</p>
          </div>
          <label class="ea-switch">
            <input type="checkbox" data-ea-engine-enabled${current.enabled ? ' checked' : ''}${dis}>
            <span>${current.enabled ? '已启用' : '已禁用（跳过探测）'}</span>
          </label>
        </div>
        ${!current.installed ? `<div class="ea-install-card">
          <div class="ea-install-title">官方安装命令</div>
          <code class="ea-install-cmd">${esc(current.installHint.command)}</code>
          <p class="setup-note">${esc(current.installHint.note)}</p>
        </div>` : ''}
        <details class="ea-advanced">
          <summary>二进制路径、启动参数与环境变量覆盖（免重启生效）</summary>
          <div class="ea-form-stack">
            ${current.candidates.length > 1 ? `<div class="ea-candidates">发现多个安装：${current.candidates.map(c => `<button type="button" class="btn-ghost ea-btn-sm" data-ea-pick-candidate="${esc(c.path)}">${esc(c.path)}${c.version ? ` (v${esc(c.version)})` : ''}</button>`).join('')}</div>` : ''}
            <label class="cockpit-branch-field"><span>自定义启动命令（空格分隔，留空恢复自动扫描）</span>
              <input type="text" class="cockpit-branch-input" data-ea-cmd-input value="${esc(state.commandDraft ?? (current.customCommand?.join(' ') ?? ''))}" placeholder="${esc(current.engine === 'codex' ? '/opt/homebrew/bin/codex app-server' : current.engine === 'agy' ? '/Users/you/.local/bin/agy acp' : '/opt/homebrew/bin/claude')}"${dis}>
            </label>
            <label class="cockpit-branch-field"><span>额外非机密环境变量（每行 KEY=VALUE，例如代理）</span>
              <textarea class="cockpit-branch-input ea-textarea" rows="2" data-ea-env-input placeholder="HTTPS_PROXY=http://127.0.0.1:7890"${dis}>${esc(state.envDraft ?? Object.entries(current.customEnv ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))}</textarea>
            </label>
            ${state.testResult ? `<p class="${state.testResult.ok ? 'ea-ok' : 'ea-error'}" role="status">${esc(state.testResult.message)}</p>` : ''}
            <div class="ea-inline-actions">
              <button type="button" class="btn-line ea-btn-sm" data-ea-test-cmd${dis}>测试命令</button>
              <button type="button" class="btn-ink ea-btn-sm" data-ea-save-cmd${dis}>保存覆盖</button>
            </div>
          </div>
        </details>
      </section>

      <section class="ea-section">
        <div class="ea-section-head">
          <div>
            <h3>账号池与自动轮换</h3>
            <p class="setup-note">切换账号或自动轮换都在原对话内原地续接，不另开新会话。</p>
          </div>
          <div class="ea-inline-actions">
            <button type="button" class="btn-line ea-btn-sm" data-ea-refresh-pool${dis || (state.refreshingAccounts ? ' disabled' : '')}>${state.refreshingAccounts ? '串行探测中…' : '刷新池内额度'}</button>
            <button type="button" class="btn-ink ea-btn-sm" data-ea-open-add="oauth"${dis}>+ 添加账号 / 中转</button>
          </div>
        </div>

        <div class="ea-rotation-bar">
          <label class="ea-switch">
            <input type="checkbox" data-ea-rotation-toggle${current.rotationEnabled ? ' checked' : ''}${dis}>
            <span>限额后自动轮换</span>
          </label>
          <select class="ea-select-sm" data-ea-rotation-strategy aria-label="轮换策略"${!current.rotationEnabled || !state.online ? ' disabled' : ''}>
            <option value="priority"${current.rotationStrategy === 'priority' ? ' selected' : ''}>顺位粘性故障转移（推荐，保缓存）</option>
            <option value="quota"${current.rotationStrategy === 'quota' ? ' selected' : ''}>剩余额度优先（agy / Codex）</option>
          </select>
          ${current.engine !== 'claude-code' ? `<label class="ea-preempt-field">
            <span>预切阈值</span>
            <select class="ea-select-sm" data-ea-preempt-select${!current.rotationEnabled || !state.online ? ' disabled' : ''}>
              <option value=""${current.rotationPreemptPercent === undefined ? ' selected' : ''}>仅撞限额时切换</option>
              <option value="90"${current.rotationPreemptPercent === 90 ? ' selected' : ''}>已用 ≥ 90%</option>
              <option value="95"${current.rotationPreemptPercent === 95 ? ' selected' : ''}>已用 ≥ 95%</option>
              <option value="98"${current.rotationPreemptPercent === 98 ? ' selected' : ''}>已用 ≥ 98%</option>
            </select>
          </label>` : '<span class="setup-note">Claude 按运行时 429 自动冷却切号</span>'}
        </div>

        ${hostConflictHint}

        <div class="ea-acct-list">
          ${current.accounts.length
            ? current.accounts.map((acct, idx) => renderAccountCard(acct, idx, current.accounts.length, state.online)).join('')
            : '<div class="ea-empty-pool"><p>还没有配置账号。点击右上角「+ 添加账号 / 中转」登录官方账号或接入中转。</p></div>'}
        </div>
      </section>`;

  return `<div class="ea-page" data-ea-view>
    <header class="ea-header">
      <div class="ea-header-left">
        <button type="button" class="btn-ghost ea-back-btn" data-ea-close>← 返回会话</button>
        <h1>引擎与账号管理</h1>
      </div>
      <div class="ea-header-right">
        <button type="button" class="btn-line" data-ea-scan${dis || (state.scanning ? ' disabled' : '')}>${state.scanning ? '扫描中…' : '重新扫描本机 CLI'}</button>
      </div>
    </header>
    ${state.notice ? `<div class="ea-notice${state.notice.tone === 'error' ? ' is-error' : ''}" role="status">${esc(state.notice.text)}</div>` : ''}
    <div class="ea-tabs-row">
      ${tabsHtml}
      <span class="ea-engine-tab is-future" title="底层架构已预留 custom-acp 扩展位">自定义 ACP（即将支持）</span>
    </div>
    <div class="ea-content">${mainBody}</div>
    ${state.modal ? renderModal(state.modal) : ''}
  </div>`;
}
