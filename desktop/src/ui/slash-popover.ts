/**
 * 驾驶舱统一 `/` 补全浮层与二级子菜单渲染（模型 / 思考强度 / 权限模式 + 原生命令 + 技能）。
 * 复用于「新建会话」与「进行中会话」两个输入框，保持原生 <textarea> 体验。
 */
import type {
  CockpitSlashCatalog,
  SessionModelOption,
  SlashSkillItem,
} from '../cockpit.js';
import {
  buildSlashSections,
  effortDisplayLabel,
  filterModelOptions,
  scopeBadgeLabel,
  type RankedSlashSection,
  type RecentModelPreset,
  type SlashCandidate,
  type SlashSubmenuKind,
} from '../slash.js';
import type { UnifiedPermissionMode } from '../types.js';
import { esc } from './dom.js';

export const SLASH_ICONS = {
  model: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><path d="M9 2.2 14.8 5.5v6.9L9 15.8 3.2 12.4V5.5L9 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9 9.1 14.8 5.5M9 9.1 3.2 5.5M9 9.1v6.7" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>',
  effort: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><path d="M9 3.2a3.3 3.3 0 0 0-3.2 2.5A2.8 2.8 0 0 0 3.5 8.4a2.9 2.9 0 0 0 1.3 2.4 2.7 2.7 0 0 0 2.5 3.8A2.2 2.2 0 0 0 9 13.7m0-10.5a3.3 3.3 0 0 1 3.2 2.5 2.8 2.8 0 0 1 2.3 2.7 2.9 2.9 0 0 1-1.3 2.4 2.7 2.7 0 0 1-2.5 3.8A2.2 2.2 0 0 1 9 13.7m0-10.5v10.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  mode: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><path d="m9 2.4 5.6 2.4v3.8c0 3.3-2.2 5.5-5.6 6.9-3.4-1.4-5.6-3.6-5.6-6.9V4.8L9 2.4Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  command: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><path d="m4.5 5.5 3.5 3.5-3.5 3.5M9.5 12.5h4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  skill: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><path d="m9 2.4 1.8 4.1 4.4.5-3.3 3 1 4.4L9 12.1 5.1 14.4l1-4.4-3.3-3 4.4-.5L9 2.4Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>',
  chevronRight: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevronLeft: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M7.5 2.5 4 6l3.5 3.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

export type SlashFlatRow =
  | { type: 'main'; candidate: SlashCandidate }
  | { type: 'recent-model'; index: number; preset: RecentModelPreset }
  | { type: 'model'; option: SessionModelOption; selected: boolean }
  | { type: 'custom-model' }
  | { type: 'effort'; level: string; label: string; selected: boolean; isDefault: boolean }
  | { type: 'mode'; mode: UnifiedPermissionMode; label: string; description: string; selected: boolean };

export interface SlashPopoverRenderContext {
  scope: 'new' | 'session';
  engineName: string;
  catalog?: CockpitSlashCatalog;
  query: string;
  atLineStart: boolean;
  submenu: SlashSubmenuKind | null;
  submenuFilter: string;
  activeIndex: number;
  running: boolean;
  canEditModel: boolean;
  canEditEffort: boolean;
  canEditPermission: boolean;
  allowCustomModel: boolean;
  modelDisabledReason?: string;
  effortDisabledReason?: string;
  selectedModel: string;
  modelOptions: readonly SessionModelOption[];
  recentModels: readonly RecentModelPreset[];
  effortLevels: readonly string[];
  activeEffort: string;
  defaultEffort?: string;
  selectedPermissionMode: UnifiedPermissionMode;
  recentSlashKeys: readonly string[];
  appliesNextTurn?: boolean;
}

const MODE_OPTIONS: Array<{ mode: UnifiedPermissionMode; label: string; description: string }> = [
  { mode: 'default', label: '逐项询问', description: '由你逐项批准需要授权的操作' },
  { mode: 'auto', label: '自动判断', description: '自动判断操作风险，必要时请求批准' },
  { mode: 'bypassPermissions', label: '全量放开', description: '不再请求批准，允许访问本机文件和网络' },
];

export interface SlashPopoverViewModel {
  rows: SlashFlatRow[];
  html: string;
  activeIndex: number;
}

function commandIcon(cmd: SlashCandidate & { kind: 'command' }): string {
  if (cmd.command.submenuKind === 'model') return SLASH_ICONS.model;
  if (cmd.command.submenuKind === 'effort') return SLASH_ICONS.effort;
  if (cmd.command.submenuKind === 'mode') return SLASH_ICONS.mode;
  return SLASH_ICONS.command;
}

export function buildSlashPopoverView(ctx: SlashPopoverRenderContext): SlashPopoverViewModel {
  const rows: SlashFlatRow[] = [];

  if (ctx.submenu === 'model') {
    const filter = ctx.submenuFilter.trim();
    const validRecent = filter
      ? ctx.recentModels.filter(p => p.model.toLowerCase().includes(filter.toLowerCase()) || p.label.toLowerCase().includes(filter.toLowerCase()))
      : ctx.recentModels;
    const filteredModels = filterModelOptions(ctx.modelOptions, filter);

    validRecent.forEach((preset, idx) => rows.push({ type: 'recent-model', index: idx + 1, preset }));
    for (const option of filteredModels) {
      rows.push({ type: 'model', option, selected: option.value === ctx.selectedModel });
    }
    if (ctx.allowCustomModel && ctx.canEditModel) rows.push({ type: 'custom-model' });

    const activeIndex = rows.length ? Math.max(0, Math.min(ctx.activeIndex, rows.length - 1)) : 0;
    let cursor = 0;
    const recentHtml = validRecent.length
      ? `<div class="slash-section-head"><span>最近使用的模型</span><span class="slash-kbd-hint">1–${validRecent.length}</span></div><div class="slash-list">${validRecent.map((preset, idx) => {
        const rowIdx = cursor++;
        const active = rowIdx === activeIndex;
        const effortTag = preset.effort ? `<span class="slash-row-meta">${esc(effortDisplayLabel(preset.effort))}</span>` : '';
        return `<button type="button" class="slash-row${active ? ' is-active' : ''}" role="option" aria-selected="${active}" data-slash-idx="${rowIdx}"><span class="slash-num-badge">${idx + 1}</span><span class="slash-row-main"><span class="slash-row-title"><span>${esc(preset.label)}</span>${effortTag}</span></span><span class="slash-row-tail">${esc(ctx.engineName)}</span></button>`;
      }).join('')}</div>`
      : '';

    const modelsHtml = filteredModels.length
      ? `<div class="slash-section-head"><span>可用模型</span>${ctx.appliesNextTurn ? '<span class="slash-sub-note">下一轮生效</span>' : ''}</div><div class="slash-list">${filteredModels.map(opt => {
        const rowIdx = cursor++;
        const active = rowIdx === activeIndex;
        const isSelected = opt.value === ctx.selectedModel;
        const hasEfforts = (opt.supportedEfforts?.length ?? 0) > 1;
        return `<button type="button" class="slash-row${active ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}" role="option" aria-selected="${active}" data-slash-idx="${rowIdx}"><span class="slash-row-icon">${SLASH_ICONS.model}</span><span class="slash-row-main"><span class="slash-row-title">${esc(opt.label)}</span></span><span class="slash-row-tail">${isSelected ? `<span class="slash-check">${SLASH_ICONS.check}</span>` : hasEfforts ? `<span class="slash-chevron">${SLASH_ICONS.chevronRight}</span>` : ''}</span></button>`;
      }).join('')}</div>`
      : '';

    const customHtml = ctx.allowCustomModel && ctx.canEditModel
      ? (() => {
        const rowIdx = cursor++;
        const active = rowIdx === activeIndex;
        return `<div class="slash-foot"><button type="button" class="slash-row${active ? ' is-active' : ''}" role="option" aria-selected="${active}" data-slash-idx="${rowIdx}"><span class="slash-row-icon">${SLASH_ICONS.command}</span><span class="slash-row-main"><span class="slash-row-title">自定义模型…</span></span></button></div>`;
      })()
      : '';

    const body = rows.length
      ? `${recentHtml}${modelsHtml}${customHtml}`
      : '<div class="slash-empty">没有匹配的模型</div>';

    return {
      rows,
      activeIndex,
      html: `<div class="slash-sub-head"><button type="button" class="slash-back-btn" data-slash-back aria-label="返回上级">${SLASH_ICONS.chevronLeft}</button><span class="slash-sub-title">模型 · ${esc(ctx.engineName)}</span><span class="slash-kbd-hint">Esc 返回</span></div>${body}`,
    };
  }

  if (ctx.submenu === 'effort') {
    const filter = ctx.submenuFilter.trim().toLowerCase();
    const levels = ctx.effortLevels.filter(lv => !filter || lv.toLowerCase().includes(filter) || effortDisplayLabel(lv).toLowerCase().includes(filter));
    for (const level of levels) {
      rows.push({
        type: 'effort',
        level,
        label: effortDisplayLabel(level),
        selected: level === ctx.activeEffort,
        isDefault: level === ctx.defaultEffort,
      });
    }
    const activeIndex = rows.length ? Math.max(0, Math.min(ctx.activeIndex, rows.length - 1)) : 0;
    const listHtml = rows.length
      ? `<div class="slash-list">${rows.map((row, idx) => {
        if (row.type !== 'effort') return '';
        const active = idx === activeIndex;
        return `<button type="button" class="slash-row${active ? ' is-active' : ''}${row.selected ? ' is-selected' : ''}" role="option" aria-selected="${active}" data-slash-idx="${idx}"><span class="slash-row-icon">${SLASH_ICONS.effort}</span><span class="slash-row-main"><span class="slash-row-title"><span>${esc(row.label)}</span>${row.isDefault ? '<span class="slash-row-meta">默认</span>' : ''}</span></span><span class="slash-row-tail">${row.selected ? `<span class="slash-check">${SLASH_ICONS.check}</span>` : ''}</span></button>`;
      }).join('')}</div>`
      : '<div class="slash-empty">当前模型不支持调节思考强度</div>';
    return {
      rows,
      activeIndex,
      html: `<div class="slash-sub-head"><button type="button" class="slash-back-btn" data-slash-back aria-label="返回上级">${SLASH_ICONS.chevronLeft}</button><span class="slash-sub-title">思考强度</span>${ctx.appliesNextTurn ? '<span class="slash-sub-note">下一轮生效</span>' : '<span class="slash-kbd-hint">Esc 返回</span>'}</div>${listHtml}`,
    };
  }

  if (ctx.submenu === 'mode') {
    const filter = ctx.submenuFilter.trim().toLowerCase();
    const modes = MODE_OPTIONS.filter(item => !filter || item.mode.toLowerCase().includes(filter) || item.label.includes(filter));
    for (const item of modes) {
      rows.push({
        type: 'mode',
        mode: item.mode,
        label: item.label,
        description: item.description,
        selected: item.mode === ctx.selectedPermissionMode,
      });
    }
    const activeIndex = rows.length ? Math.max(0, Math.min(ctx.activeIndex, rows.length - 1)) : 0;
    const listHtml = rows.length
      ? `<div class="slash-list">${rows.map((row, idx) => {
        if (row.type !== 'mode') return '';
        const active = idx === activeIndex;
        return `<button type="button" class="slash-row${active ? ' is-active' : ''}${row.selected ? ' is-selected' : ''}" role="option" aria-selected="${active}" data-slash-idx="${idx}"><span class="slash-row-icon">${SLASH_ICONS.mode}</span><span class="slash-row-main"><span class="slash-row-title">${esc(row.label)}</span><span class="slash-row-desc">${esc(row.description)}</span></span><span class="slash-row-tail">${row.selected ? `<span class="slash-check">${SLASH_ICONS.check}</span>` : ''}</span></button>`;
      }).join('')}</div>`
      : '<div class="slash-empty">没有匹配的权限模式</div>';
    return {
      rows,
      activeIndex,
      html: `<div class="slash-sub-head"><button type="button" class="slash-back-btn" data-slash-back aria-label="返回上级">${SLASH_ICONS.chevronLeft}</button><span class="slash-sub-title">权限模式 · ${esc(ctx.engineName)}</span>${ctx.appliesNextTurn ? '<span class="slash-sub-note">下一轮生效</span>' : '<span class="slash-kbd-hint">Esc 返回</span>'}</div>${listHtml}`,
    };
  }

  // 主菜单
  const sections: RankedSlashSection[] = buildSlashSections({
    catalog: ctx.catalog,
    query: ctx.query,
    atLineStart: ctx.atLineStart,
    running: ctx.running,
    canEditModel: ctx.canEditModel,
    canEditEffort: ctx.canEditEffort,
    canEditPermission: ctx.canEditPermission,
    recentKeys: ctx.recentSlashKeys,
    modelDisabledReason: ctx.modelDisabledReason,
    effortDisabledReason: ctx.effortDisabledReason,
  });

  for (const section of sections) {
    for (const candidate of section.items) rows.push({ type: 'main', candidate });
  }
  const activeIndex = rows.length ? Math.max(0, Math.min(ctx.activeIndex, rows.length - 1)) : 0;

  if (!rows.length) {
    return {
      rows: [],
      activeIndex: 0,
      html: ctx.catalog
        ? `<div class="slash-empty">没有匹配「/${esc(ctx.query)}」的技能或命令（发送时将作为普通文本）</div>`
        : '<div class="slash-empty">正在加载技能与命令目录…</div>',
    };
  }

  let cursor = 0;
  const sectionsHtml = sections.map(section => {
    const itemsHtml = section.items.map(candidate => {
      const rowIdx = cursor++;
      const active = rowIdx === activeIndex;
      if (candidate.kind === 'command') {
        const isSubmenu = candidate.command.category === 'ui_submenu';
        const badge = isSubmenu
          ? `<span class="slash-chevron">${SLASH_ICONS.chevronRight}</span>`
          : `<span class="slash-badge is-cmd">命令</span>`;
        const hint = candidate.disabled && candidate.disabledReason
          ? `<span class="slash-disabled-hint">${esc(candidate.disabledReason)}</span>`
          : candidate.command.argumentHint
            ? `<span class="slash-row-meta">${esc(candidate.command.argumentHint)}</span>`
            : '';
        return `<button type="button" class="slash-row${active ? ' is-active' : ''}${candidate.disabled ? ' is-disabled' : ''}" role="option" aria-selected="${active}" aria-disabled="${Boolean(candidate.disabled)}" data-slash-idx="${rowIdx}"><span class="slash-row-icon">${commandIcon(candidate)}</span><span class="slash-row-main"><span class="slash-row-title"><span>${esc(isSubmenu ? candidate.label : `/${candidate.name}`)}</span>${!isSubmenu && candidate.label !== candidate.name ? `<span class="slash-row-meta">${esc(candidate.label)}</span>` : ''}${hint}</span><span class="slash-row-desc">${esc(candidate.description)}</span></span><span class="slash-row-tail">${badge}</span></button>`;
      }
      const badgeText = scopeBadgeLabel(candidate.skill.scope, candidate.skill.overridesGlobal);
      const badgeClass = candidate.skill.scope === 'project' ? ' is-project' : candidate.skill.scope === 'plugin' ? ' is-plugin' : '';
      return `<button type="button" class="slash-row${active ? ' is-active' : ''}" role="option" aria-selected="${active}" data-slash-idx="${rowIdx}"><span class="slash-row-icon">${SLASH_ICONS.skill}</span><span class="slash-row-main"><span class="slash-row-title"><span>/${esc(candidate.name)}</span>${candidate.skill.argumentHint ? `<span class="slash-row-meta">${esc(candidate.skill.argumentHint)}</span>` : ''}</span><span class="slash-row-desc">${esc(candidate.description)}</span></span><span class="slash-row-tail"><span class="slash-badge${badgeClass}">${esc(badgeText)}</span></span></button>`;
    }).join('');
    return `<div class="slash-section-head"><span>${esc(section.title)}</span></div><div class="slash-list">${itemsHtml}</div>`;
  }).join('');

  return { rows, activeIndex, html: sectionsHtml };
}

/** 渲染输入框上方的「已引用 Skill」轻量预览条 */
export function composerSkillsHtml(skills: readonly SlashSkillItem[], scope: string): string {
  if (!skills.length) return '';
  return `<ul class="composer-skills" aria-label="已引用的技能">${skills.map(skill => `<li class="composer-skill-chip" data-composer-skill="${esc(skill.name)}"><button type="button" class="composer-skill-preview" data-skill-chip-preview="${esc(skill.id)}" data-skill-chip-name="${esc(skill.name)}" data-skill-chip-scope="${esc(scope)}" title="${esc(skill.description)}"><span class="composer-skill-tag">技能</span><code>/${esc(skill.name)}</code></button><button type="button" class="composer-skill-remove" data-skill-chip-remove="${esc(skill.name)}" data-skill-chip-scope="${esc(scope)}" aria-label="移除 /${esc(skill.name)}">×</button></li>`).join('')}</ul>`;
}
