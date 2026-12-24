/**
 * 图标：16×16 视框、1.5 线宽、圆角端点的线描图标，统一用 currentColor。
 * 只画界面真正用到的几个，不引入图标库。
 */
const icon = (paths: string, label?: string) =>
  `<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'}>${paths}</svg>`;

export const ICONS = {
  plus: icon('<path d="M8 3v10M3 8h10"/>'),
  settings: icon('<circle cx="8" cy="8" r="2.4"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>'),
  search: icon('<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>'),
  back: icon('<path d="M9.8 3.5 5.3 8l4.5 4.5"/>'),
  external: icon('<path d="M9 3h4v4"/><path d="M13 3 7.5 8.5"/><path d="M11.5 9.5V13H3V4.5h3.5"/>'),
  logout: icon('<path d="M6 3H3v10h3"/><path d="M10 5.5 12.5 8 10 10.5"/><path d="M12.5 8H6.5"/>'),
  close: icon('<path d="m4 4 8 8M12 4l-8 8"/>'),
  goal: icon('<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.3"/><path d="M11.6 4.4 8 8"/><path d="M11.6 2.4v2h2"/>'),
  collab: icon('<path d="M3 5.5h9.5m0 0-2.5-2.3m2.5 2.3-2.5 2.3M13 10.5H3.5m0 0 2.5-2.3m-2.5 2.3 2.5 2.3"/>'),
} as const;

/** Armil Ⅱ 平面·芯小字形徽标（自适应亮/暗主题，供侧栏顶角与品牌位使用） */
export const ARMIL_PLAN_CORE_ICON = '<svg class="armil-core-mark" viewBox="0 0 1024 1024" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M448 192H576V416H448ZM448 608H576V832H448ZM192 448H416V576H192ZM608 448H832V576H608Z"/><path fill="var(--accent)" d="M448 448H576V576H448Z"/></svg>';

const goalIcon = (paths: string, size = 16) =>
  `<svg class="icon" viewBox="0 0 18 18" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** 目标模式停靠条与新建开关专用单色线描图标（Reicon 18px/1.5px 规范，纯 currentColor）。 */
export const GOAL_ICONS = {
  // 同心靶环 + 右上斜入箭矢（对齐 Codex 桌面端目标条图标）
  goal: goalIcon('<path d="M14.5 9a5.5 5.5 0 1 1-5.5-5.5"/><circle cx="9" cy="9" r="2.2"/><path d="M13.8 4.2 9 9"/><path d="M12.2 2.8h2.9v2.9"/>', 16),
  goalSmall: goalIcon('<path d="M14.5 9a5.5 5.5 0 1 1-5.5-5.5"/><circle cx="9" cy="9" r="2.2"/><path d="M13.8 4.2 9 9"/><path d="M12.2 2.8h2.9v2.9"/>', 14),
  goalTiny: goalIcon('<path d="M14.5 9a5.5 5.5 0 1 1-5.5-5.5"/><circle cx="9" cy="9" r="2.2"/><path d="M13.8 4.2 9 9"/>', 12),
  trash: goalIcon('<path d="M3.8 5.2h10.4M7 5.2V3.8a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4M5.4 5.2l.6 8.8a1.2 1.2 0 0 0 1.2 1.1h3.6a1.2 1.2 0 0 0 1.2-1.1l.6-8.8M7.6 8v4.4M10.4 8v4.4"/>', 16),
  pauseCircle: goalIcon('<circle cx="9" cy="9" r="6.2"/><path d="M7.3 6.7v4.6M10.7 6.7v4.6"/>', 16),
  playCircle: goalIcon('<circle cx="9" cy="9" r="6.2"/><path d="M7.6 6.6 11.8 9l-4.2 2.4V6.6Z" fill="currentColor" stroke="none"/>', 16),
  expand: goalIcon('<path d="M10.8 3.6h3.6v3.6M7.2 14.4H3.6v-3.6"/>', 15),
  collapse: goalIcon('<path d="M14.4 7.2h-3.6V3.6M3.6 10.8h3.6v3.6"/>', 15),
} as const;

/** 输入框「＋」统一添加菜单图标（Reicon 18px/1.5px 规范，纯 currentColor）。 */
export const COMPOSER_ADD_ICONS = {
  plus: goalIcon('<path d="M9 3.75v10.5M3.75 9h10.5"/>', 16),
  paperclip: goalIcon('<path d="M12.2 5.2 6.6 10.8a1.7 1.7 0 0 0 2.4 2.4l5.8-5.8a3.2 3.2 0 0 0-4.5-4.5l-6 6a4.7 4.7 0 0 0 6.6 6.6l4.6-4.6"/>', 14),
  check: '<svg class="icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8"/></svg>',
  closeTiny: '<svg class="icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/></svg>',
} as const;

/** Markdown 代码块的复制按钮图标（Reicon 18px/1.5px 规范，纯 currentColor，放进 `.reicon-box` 的 24px 外框）。 */
export const CODE_BLOCK_ICONS = {
  // 前后两张叠放的纸
  copy: goalIcon('<rect x="6.25" y="6.25" width="9" height="9" rx="2"/><path d="M11.75 6.25V4.75a2 2 0 0 0-2-2h-5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h1.5"/>', 18),
  // 复制成功后短暂换成对勾
  check: goalIcon('<path d="m3.75 9.5 3.5 3.5 7-7.5"/>', 18),
} as const;

/** 桌面菜单与会话移交入口，复用 Reicon 的 18px 线描与 24px 点击框。 */
export const OPEN_ICONS = {
  external: goalIcon('<path d="M10 2.75h5.25V8m0-5.25-7 7"/><path d="M7.25 4H4a1.5 1.5 0 0 0-1.5 1.5V14A1.5 1.5 0 0 0 4 15.5h8.5A1.5 1.5 0 0 0 14 14v-3.25"/>', 18),
  preview: goalIcon('<rect x="1.75" y="2.75" width="14.5" height="12.5" rx="2.25"/><path d="M2 6.75h14M5 4.75h.01M7.5 4.75h.01"/>', 18),
  camera: goalIcon('<path d="M3.75 5.25H5.5l1.4-2h4.2l1.4 2h1.75a2 2 0 0 1 2 2V13a2 2 0 0 1-2 2H3.75a2 2 0 0 1-2-2V7.25a2 2 0 0 1 2-2Z"/><circle cx="9" cy="9.75" r="2.75"/>', 18),
  back: goalIcon('<path d="M15 9H3m5-5L3 9l5 5"/>', 18),
  forward: goalIcon('<path d="M3 9h12m-5-5 5 5-5 5"/>', 18),
  reload: goalIcon('<path d="M15.25 6.75a6.5 6.5 0 1 0 0 4.5M15.25 2.75v4h-4"/>', 18),
  pin: goalIcon('<path d="m10.5 2 5.5 5.5m-1.25-1.25-4 4 .25 3.25-6.5-6.5 3.25.25 4-4M8 10l-5.75 5.75"/>', 18),
  focus: goalIcon('<path d="M2.5 6V3.5a1 1 0 0 1 1-1H6m6 0h2.5a1 1 0 0 1 1 1V6m0 6v2.5a1 1 0 0 1-1 1H12m-6 0H3.5a1 1 0 0 1-1-1V12"/><circle cx="9" cy="9" r="2.5"/>', 18),
  close: goalIcon('<path d="m4 4 10 10M4 14 14 4"/>', 18),
  lock: goalIcon('<rect x="3" y="7.5" width="12" height="8.5" rx="2"/><path d="M5.5 7.5V5a3.5 3.5 0 0 1 7 0v2.5M9 11v1.5"/>', 18),
  unlock: goalIcon('<rect x="3" y="7.5" width="12" height="8.5" rx="2"/><path d="M5.5 7.5V5a3.5 3.5 0 0 1 7 0M9 11v1.5"/>', 18),
  folder: goalIcon('<path d="M1.75 5a1.75 1.75 0 0 1 1.75-1.75H7l1.75 2H14.5A1.75 1.75 0 0 1 16.25 7v6a1.75 1.75 0 0 1-1.75 1.75h-11A1.75 1.75 0 0 1 1.75 13Z"/>', 18),
  editor: goalIcon('<path d="m5.25 5-4 4 4 4m7.5-8 4 4-4 4m-2-10-3.5 12"/>', 18),
  terminal: goalIcon('<rect x="1.75" y="2.75" width="14.5" height="12.5" rx="2.25"/><path d="m5 6.5 2.5 2.5L5 11.5m4.5 0h3.25"/>', 18),
  git: goalIcon('<circle cx="4.5" cy="4" r="1.75"/><circle cx="4.5" cy="14" r="1.75"/><circle cx="13.5" cy="4" r="1.75"/><path d="M4.5 5.75v6.5m9-6.5c0 7-9 2-9 6.5"/>', 18),
  down: goalIcon('<path d="m4.5 7 4.5 4.5L13.5 7"/>', 18),
  right: goalIcon('<path d="m7 4.5 4.5 4.5L7 13.5"/>', 18),
  ...CODE_BLOCK_ICONS,
} as const;

import { renderBrandIcon, resolveBrandIconKey } from './brand-icons.js';

/**
 * 各 Agent 执行引擎标识图标（24×24 视框，16×16 展示）。
 * 统一委托给 brand-icons.ts 的 33+ 主流 Agent 单色矢量表（currentColor，零渐变），
 * 保留 Claude / Codex / Antigravity 既有品牌字形与 `.is-engine-*` 样式兼容。
 */
export const AGENT_ENGINE_ICONS: Record<string, string> = {
  'claude-code': renderBrandIcon('claude', 16),
  codex: renderBrandIcon('codex', 16),
  agy: renderBrandIcon('agy', 16),
  'gemini-cli': renderBrandIcon('gemini', 16),
  default: renderBrandIcon('custom', 16),
};

export function agentEngineIcon(engineOrKey?: string, size = 16): string {
  return renderBrandIcon(engineOrKey, size);
}

export function agentEngineClass(engine?: string): string {
  if (engine === 'claude-code') return 'is-engine-claude';
  if (engine === 'codex') return 'is-engine-codex';
  if (engine === 'agy') return 'is-engine-agy';
  if (engine === 'gemini-cli') return 'is-engine-gemini';
  const key = resolveBrandIconKey(engine);
  return key === 'custom' ? 'is-engine-default' : `is-engine-default is-brand-${key}`;
}
