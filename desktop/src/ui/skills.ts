/**
 * 驾驶舱「技能管理」主工作区视图（挂载在 .cockpit-body 内，保持左侧 52px 图标栏常驻可见）。
 * 支持全部聚合（三引擎对照矩阵）/ 单引擎视角（按来源分组与诊断）+ 右侧只读 SKILL.md / 附属文件抽屉。
 */
import type {
  CockpitSkillsSnapshot,
  DiscoveredSkill,
  SkillContentResult,
  SkillEngine,
  SkillScope,
} from '../cockpit.js';
import { esc, since } from './dom.js';

export type SkillsViewTab = 'all' | SkillEngine;
export type SkillsStatusFilter = 'all' | 'enabled' | 'disabled' | 'project' | 'issues';

export interface SkillsViewState {
  tab: SkillsViewTab;
  projectId?: string;
  query: string;
  filter: SkillsStatusFilter;
  selectedSkillId?: string;
  selectedFile?: string;
  snapshot?: CockpitSkillsSnapshot;
  loading: boolean;
  refreshing: boolean;
  error: string;
  notice: string;
  togglingKey?: string;
  contentLoading: boolean;
  contentError: string;
  content?: SkillContentResult;
}

const ENGINES: SkillEngine[] = ['claude-code', 'codex', 'agy'];

const ENGINE_LABEL: Record<SkillEngine, string> = {
  'claude-code': 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
};

const SCOPE_LABEL: Record<SkillScope, string> = {
  project: '项目',
  user: '全局',
  plugin: '插件',
  builtin: '内置',
};

export function toggleScopeNote(engine: SkillEngine): string {
  if (engine === 'codex') return '全局 CLI 生效（写入 ~/.codex/config.toml）';
  if (engine === 'claude-code') return '仅 Armil 会话生效（启动/续接传 --disallowedTools，不改 ~/.claude/settings.json）';
  return '仅在 Armil / 菜单隐藏（Antigravity 暂无单条原生禁用开关，模型仍可能自动发现）';
}

function isSkillActive(skill: DiscoveredSkill): boolean {
  return skill.engine === 'agy' ? !skill.hiddenInMenu : skill.enabled && !skill.hiddenInMenu;
}

export function skillMatchesFilter(skill: DiscoveredSkill, query: string, filter: SkillsStatusFilter): boolean {
  if (filter === 'enabled' && !isSkillActive(skill)) return false;
  if (filter === 'disabled' && isSkillActive(skill)) return false;
  if (filter === 'project' && skill.scope !== 'project') return false;
  if (filter === 'issues' && !skill.loadError && !skill.shadowedBy) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${skill.name} ${skill.displayName ?? ''} ${skill.description} ${skill.originPath} ${skill.pluginId ?? ''}`.toLowerCase().includes(q);
}

interface AggregatedSkillRow {
  name: string;
  description: string;
  byEngine: Partial<Record<SkillEngine, DiscoveredSkill>>;
  sharedResolvedPath: boolean;
  hasProjectOverride: boolean;
  hasIssues: boolean;
  primary: DiscoveredSkill;
}

function aggregateSkills(skills: readonly DiscoveredSkill[], query: string, filter: SkillsStatusFilter): AggregatedSkillRow[] {
  // 「仅项目技能」在聚合前先过滤来源，避免同名其他引擎的全局技能混入该行并暴露操作开关
  const sourceSkills = filter === 'project' ? skills.filter(s => s.scope === 'project') : skills;
  const groups = new Map<string, DiscoveredSkill[]>();
  for (const skill of sourceSkills) {
    // 聚合矩阵每个引擎优先展示未覆盖的生效条目
    const key = skill.name.toLowerCase();
    const bucket = groups.get(key) ?? [];
    bucket.push(skill);
    groups.set(key, bucket);
  }
  const rows: AggregatedSkillRow[] = [];
  for (const bucket of groups.values()) {
    const byEngine: Partial<Record<SkillEngine, DiscoveredSkill>> = {};
    for (const engine of ENGINES) {
      const candidates = bucket.filter(item => item.engine === engine);
      const effective = candidates.find(item => !item.shadowedBy) ?? candidates[0];
      if (effective) byEngine[engine] = effective;
    }
    const present = Object.values(byEngine).filter((v): v is DiscoveredSkill => Boolean(v));
    if (!present.some(skill => skillMatchesFilter(skill, query, filter))) continue;
    const primary = present.find(s => s.scope === 'project') ?? present[0];
    const resolvedSet = new Set(present.map(s => s.resolvedPath));
    rows.push({
      name: primary.name,
      description: primary.shortDescription || primary.description,
      byEngine,
      sharedResolvedPath: present.length >= 2 && resolvedSet.size === 1,
      hasProjectOverride: present.some(s => Boolean(s.shadows?.length && s.scope === 'project')),
      hasIssues: bucket.some(s => Boolean(s.loadError || s.shadowedBy)),
      primary,
    });
  }
  rows.sort((a, b) => {
    if (a.hasProjectOverride !== b.hasProjectOverride) return a.hasProjectOverride ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return rows;
}

function renderEngineToggleCell(skill: DiscoveredSkill | undefined, togglingKey?: string, online = true): string {
  if (!skill) return '<span class="skills-cell-missing">未装</span>';
  const active = isSkillActive(skill);
  const busy = togglingKey === skill.id;
  const label = skill.engine === 'agy' ? (active ? '显示' : '隐藏') : (active ? '启用' : '禁用');
  const title = `${ENGINE_LABEL[skill.engine]} · ${SCOPE_LABEL[skill.scope]} · ${toggleScopeNote(skill.engine)}`;
  return `<button type="button" class="skills-toggle-pill${active ? ' is-on' : ' is-off'}" data-skill-toggle="${esc(skill.id)}" data-skill-toggle-engine="${esc(skill.engine)}" data-skill-toggle-next="${active ? 'false' : 'true'}" title="${esc(title)}"${!online || busy ? ' disabled' : ''}>${busy ? '…' : label}</button>`;
}

function renderAllMatrixHtml(state: SkillsViewState, online: boolean): string {
  const snapshot = state.snapshot;
  if (!snapshot) return '';
  const rows = aggregateSkills(snapshot.skills, state.query, state.filter);
  if (!rows.length) {
    return '<div class="skills-empty"><p>没有匹配的技能</p><p class="setup-note">可清空搜索词、切换筛选条件或点击右上角刷新重新扫描本机目录。</p></div>';
  }
  return `<div class="skills-table" role="table" aria-label="三引擎技能聚合矩阵">
    <div class="skills-table-head" role="row">
      <span role="columnheader">技能</span>
      <span role="columnheader">Claude</span>
      <span role="columnheader">Codex</span>
      <span role="columnheader">Antigravity</span>
    </div>
    <div class="skills-table-body">${rows.map(row => {
      const selected = Object.values(row.byEngine).some(item => item?.id === state.selectedSkillId);
      const badges: string[] = [];
      if (row.hasProjectOverride) badges.push('<span class="skills-tag is-project">项目覆盖</span>');
      else if (row.primary.scope === 'project') badges.push('<span class="skills-tag is-project">项目</span>');
      if (row.sharedResolvedPath) badges.push('<span class="skills-tag">共享源</span>');
      if (row.hasIssues) badges.push('<span class="skills-tag is-warn">诊断</span>');
      return `<div class="skills-row${selected ? ' is-selected' : ''}" role="row">
        <button type="button" class="skills-row-info" data-skill-select="${esc(row.primary.id)}">
          <span class="skills-row-title"><strong>/${esc(row.name)}</strong>${badges.join('')}</span>
          <span class="skills-row-desc">${esc(row.description)}</span>
        </button>
        <div class="skills-row-cell" role="cell">${renderEngineToggleCell(row.byEngine['claude-code'], state.togglingKey, online)}</div>
        <div class="skills-row-cell" role="cell">${renderEngineToggleCell(row.byEngine.codex, state.togglingKey, online)}</div>
        <div class="skills-row-cell" role="cell">${renderEngineToggleCell(row.byEngine.agy, state.togglingKey, online)}</div>
      </div>`;
    }).join('')}</div>
  </div>`;
}

function renderSingleEngineHtml(state: SkillsViewState, engine: SkillEngine, online: boolean): string {
  const snapshot = state.snapshot;
  if (!snapshot) return '';
  const engineSkills = snapshot.skills.filter(skill => skill.engine === engine && skillMatchesFilter(skill, state.query, state.filter));
  const engineDiags = snapshot.diagnostics.filter(d => d.engine === engine);
  const engineMeta = snapshot.engines[engine];

  const diagHtml = (engineDiags.length || engineMeta?.error)
    ? `<details class="skills-diagnostics" open><summary>诊断提示（${engineDiags.length + (engineMeta?.error ? 1 : 0)}）</summary><ul>${engineMeta?.error ? `<li>${esc(engineMeta.error)}</li>` : ''}${engineDiags.map(d => `<li><code>${esc(d.path)}</code> — ${esc(d.message)}</li>`).join('')}</ul></details>`
    : '';

  if (!engineSkills.length) {
    return `${diagHtml}<div class="skills-empty"><p>${ENGINE_LABEL[engine]} 下没有匹配的技能</p></div>`;
  }

  const scopeOrder: SkillScope[] = ['project', 'user', 'plugin'];
  const groupsHtml = scopeOrder.map(scope => {
    const items = engineSkills.filter(skill => skill.scope === scope).sort((a, b) => a.name.localeCompare(b.name));
    if (!items.length) return '';
    return `<section class="skills-scope-group">
      <h3>${SCOPE_LABEL[scope]} <span class="n">${items.length}</span></h3>
      <div class="skills-scope-list">${items.map(skill => {
        const selected = skill.id === state.selectedSkillId;
        const badges: string[] = [];
        if (skill.pluginId) badges.push(`<span class="skills-tag">${esc(skill.pluginId)}</span>`);
        if (skill.shadows?.length) badges.push('<span class="skills-tag is-project">覆盖低优先级</span>');
        if (skill.shadowedBy) badges.push(`<span class="skills-tag is-warn">被${SCOPE_LABEL[skill.shadowedBy.scope]}覆盖</span>`);
        if (skill.loadError) badges.push('<span class="skills-tag is-warn">告警</span>');
        return `<div class="skills-single-row${selected ? ' is-selected' : ''}${skill.shadowedBy ? ' is-shadowed' : ''}">
          <button type="button" class="skills-row-info" data-skill-select="${esc(skill.id)}">
            <span class="skills-row-title"><strong>/${esc(skill.name)}</strong>${badges.join('')}</span>
            <span class="skills-row-desc">${esc(skill.shortDescription || skill.description)}</span>
          </button>
          <div class="skills-row-cell">${renderEngineToggleCell(skill, state.togglingKey, online)}</div>
        </div>`;
      }).join('')}</div>
    </section>`;
  }).join('');

  return `${diagHtml}<div class="skills-single-note">${esc(toggleScopeNote(engine))}</div>${groupsHtml}`;
}

function renderDetailDrawerHtml(
  state: SkillsViewState,
  renderMarkdown: (md: string) => string,
  canRevealInFinder: boolean,
  online: boolean,
): string {
  const snapshot = state.snapshot;
  const skill = snapshot?.skills.find(candidate => candidate.id === state.selectedSkillId);
  if (!skill) {
    return '<aside class="skills-detail is-empty" aria-label="技能详情"><p class="setup-note">点击左侧任意技能查看 SKILL.md、来源路径、附属文件与三引擎状态。</p></aside>';
  }

  const sameName = snapshot?.skills.filter(candidate =>
    candidate.name.toLowerCase() === skill.name.toLowerCase()
    && !candidate.shadowedBy
    && (state.filter !== 'project' || candidate.scope === 'project'),
  ) ?? [skill];
  const sharedSource = sameName.length >= 2 && new Set(sameName.map(s => s.resolvedPath)).size === 1;
  const currentFile = state.selectedFile || 'SKILL.md';
  const extraFiles = skill.extraFiles ?? [];
  const fileTabs = [
    `<button type="button" class="skills-file-tab${!state.selectedFile ? ' is-active' : ''}" data-skill-file="">SKILL.md</button>`,
    ...extraFiles.map(file => `<button type="button" class="skills-file-tab${state.selectedFile === file.relativePath ? ' is-active' : ''}" data-skill-file="${esc(file.relativePath)}">${esc(file.relativePath)}</button>`),
  ].join('');

  const contentBody = state.contentLoading
    ? '<p class="setup-note">正在读取技能文件内容…</p>'
    : state.contentError
      ? `<p class="skills-detail-error" role="alert">${esc(state.contentError)}</p>`
      : state.content
        ? (/\.md$/i.test(state.content.file)
          ? `<div class="session-markdown skills-markdown">${renderMarkdown(state.content.content)}</div>`
          : `<pre class="skills-code-preview"><code>${esc(state.content.content)}</code></pre>`)
        : '<p class="setup-note">暂无预览内容。</p>';

  const engineSwitches = sameName.map(entry => {
    const active = isSkillActive(entry);
    const busy = state.togglingKey === entry.id;
    const label = entry.engine === 'agy' ? (active ? '菜单显示' : '菜单隐藏') : (active ? '已启用' : '已禁用');
    return `<div class="skills-detail-engine-row">
      <div><strong>${ENGINE_LABEL[entry.engine]}</strong> <span class="skills-tag">${SCOPE_LABEL[entry.scope]}</span><div class="setup-note">${esc(toggleScopeNote(entry.engine))}</div></div>
      <button type="button" class="skills-toggle-pill${active ? ' is-on' : ' is-off'}" data-skill-toggle="${esc(entry.id)}" data-skill-toggle-engine="${esc(entry.engine)}" data-skill-toggle-next="${active ? 'false' : 'true'}"${!online || busy ? ' disabled' : ''}>${busy ? '…' : label}</button>
    </div>`;
  }).join('');

  return `<aside class="skills-detail" aria-label="技能详情">
    <header class="skills-detail-head">
      <div class="skills-detail-title">
        <h2>/${esc(skill.name)}</h2>
        <div class="skills-detail-badges">
          <span class="skills-tag${skill.scope === 'project' ? ' is-project' : ''}">${SCOPE_LABEL[skill.scope]}</span>
          ${skill.pluginId ? `<span class="skills-tag">${esc(skill.pluginId)}</span>` : ''}
          ${sharedSource ? '<span class="skills-tag">跨引擎共享源文件</span>' : ''}
          ${skill.isSymlink ? '<span class="skills-tag">软链</span>' : ''}
        </div>
      </div>
      <div class="skills-detail-actions">
        ${canRevealInFinder
          ? `<button type="button" class="btn-line" data-skill-reveal="${esc(skill.id)}">在 Finder 中显示</button>`
          : `<button type="button" class="btn-line" data-skill-copy-path="${esc(skill.resolvedPath)}">复制路径</button>`}
      </div>
    </header>
    <div class="skills-detail-meta">
      <div><span class="skills-meta-label">来源路径</span><code>${esc(skill.originPath)}</code></div>
      ${skill.isSymlink && skill.resolvedPath !== skill.originPath ? `<div><span class="skills-meta-label">真实指向</span><code>${esc(skill.resolvedPath)}</code></div>` : ''}
      ${skill.shadowedBy ? `<div class="skills-detail-warn">被同引擎 ${SCOPE_LABEL[skill.shadowedBy.scope]} 技能覆盖（<code>${esc(skill.shadowedBy.originPath)}</code>），当前不出现在 / 菜单。</div>` : ''}
      ${skill.loadError ? `<div class="skills-detail-warn">加载诊断：${esc(skill.loadError)}</div>` : ''}
    </div>
    <div class="skills-detail-engines">${engineSwitches}</div>
    <div class="skills-file-tabs" role="tablist" aria-label="技能文件">${fileTabs}</div>
    <div class="skills-detail-body" data-skill-content-file="${esc(currentFile)}">${state.content?.truncated ? '<p class="setup-note">文件较大，仅展示前 256 KB。</p>' : ''}${contentBody}</div>
  </aside>`;
}

export function renderSkillsWorkspaceHtml(params: {
  state: SkillsViewState;
  renderMarkdown: (md: string) => string;
  canRevealInFinder: boolean;
  online: boolean;
  refreshIcon: string;
}): string {
  const { state, renderMarkdown, canRevealInFinder, online, refreshIcon } = params;
  const snap = state.snapshot;
  const totalUnique = snap ? new Set(snap.skills.map(s => s.name.toLowerCase())).size : 0;
  const latestProbe = snap
    ? ENGINES.map(e => snap.engines[e]?.probedAt).filter((v): v is string => Boolean(v)).sort().at(-1)
    : undefined;
  const projects = snap?.projects ?? [];

  const tabButton = (tab: SkillsViewTab, label: string, count?: number, errs = 0) =>
    `<button type="button" class="skills-tab${state.tab === tab ? ' is-active' : ''}" data-skills-tab="${tab}" aria-pressed="${state.tab === tab}"><span>${label}</span>${count !== undefined ? `<span class="n">${count}</span>` : ''}${errs > 0 ? `<span class="skills-tab-err" title="${errs} 条诊断">${errs}</span>` : ''}</button>`;

  const mainList = state.loading && !snap
    ? '<div class="skills-empty"><p>正在扫描三引擎技能目录…</p></div>'
    : state.tab === 'all'
      ? renderAllMatrixHtml(state, online)
      : renderSingleEngineHtml(state, state.tab, online);

  return `<section class="skills-workspace" data-skills-workspace aria-label="技能管理">
    <header class="skills-head">
      <div class="skills-head-top">
        <div class="skills-head-title-group">
          <h1>技能</h1>
          ${latestProbe ? `<span class="mcp-scanned-at">${esc(since(latestProbe))}前</span>` : ''}
        </div>
        <div class="skills-head-actions">
          ${projects.length > 1 ? `<label class="cockpit-ghost-select" title="预览项目级技能"><select data-skills-project aria-label="选择项目">${projects.map(p => `<option value="${esc(p.id)}"${p.id === (state.projectId ?? snap?.selectedProjectId) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>` : projects[0] ? `<span class="cockpit-project-pill">${esc(projects[0].name)}</span>` : ''}
          <button type="button" class="btn-line cockpit-refresh-btn${state.refreshing ? ' is-spinning' : ''}" data-skills-refresh${!online || state.refreshing ? ' disabled' : ''}>${refreshIcon}<span>${state.refreshing ? '刷新中' : '刷新'}</span></button>
        </div>
      </div>
      <div class="skills-toolbar">
        <div class="skills-tabs" role="tablist" aria-label="引擎视角">
          ${tabButton('all', '全部聚合', totalUnique, snap?.diagnostics.length ?? 0)}
          ${tabButton('claude-code', 'Claude', snap?.engines['claude-code']?.counts.total ?? 0, snap?.engines['claude-code']?.counts.errors ?? 0)}
          ${tabButton('codex', 'Codex', snap?.engines.codex?.counts.total ?? 0, snap?.engines.codex?.counts.errors ?? 0)}
          ${tabButton('agy', 'Antigravity', snap?.engines.agy?.counts.total ?? 0, snap?.engines.agy?.counts.errors ?? 0)}
        </div>
        <div class="skills-filters">
          <input type="search" class="skills-search" data-skills-search value="${esc(state.query)}" placeholder="搜索技能名、描述或路径…" aria-label="搜索技能">
          <select class="skills-filter-select" data-skills-filter aria-label="按状态筛选">
            <option value="all"${state.filter === 'all' ? ' selected' : ''}>全部状态</option>
            <option value="enabled"${state.filter === 'enabled' ? ' selected' : ''}>已启用 / 显示</option>
            <option value="disabled"${state.filter === 'disabled' ? ' selected' : ''}>已禁用 / 隐藏</option>
            <option value="project"${state.filter === 'project' ? ' selected' : ''}>仅项目技能</option>
            <option value="issues"${state.filter === 'issues' ? ' selected' : ''}>含告警或覆盖</option>
          </select>
        </div>
      </div>
      ${state.notice ? `<p class="skills-notice" role="status">${esc(state.notice)}</p>` : ''}
      ${state.error ? `<p class="session-feedback" role="alert">${esc(state.error)}</p>` : ''}
    </header>
    <div class="skills-split">
      <div class="skills-list-pane">${mainList}</div>
      ${renderDetailDrawerHtml(state, renderMarkdown, canRevealInFinder, online)}
    </div>
  </section>`;
}
