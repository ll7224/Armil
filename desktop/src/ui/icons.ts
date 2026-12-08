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

/**
 * 各 Agent 执行引擎标识图标（24×24 视框，16×16 展示）。
 * 实心、具象的品牌化标识：主体用 currentColor 随 `.is-engine-*` 的品牌色与亮暗主题变化，
 * Codex 的 `>_` 与 agy 的高光固定为白色。不用渐变：重复出现的 SVG 共用 id 时，
 * 第一个定义若落在隐藏的弹层里，WKWebView 可能取不到渐变。
 */
export const AGENT_ENGINE_ICONS: Record<string, string> = {
  // Claude：12 道长短交错、末端圆润的渐尖星芒
  'claude-code': '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M11.45 11.96L11.39 3.54A1.2 1.2 0 0 1 13.78 3.7L12.55 12.04ZM11.54 11.69L14.98 5.44A1.2 1.2 0 0 1 16.97 6.78L12.46 12.31ZM11.76 11.51L18.75 7.37A1.2 1.2 0 0 1 19.81 9.53L12.24 12.49ZM12.04 11.45L18.87 11.28A1.2 1.2 0 0 1 18.7 13.67L11.96 12.55ZM12.31 11.54L19.8 15.81A1.2 1.2 0 0 1 18.46 17.8L11.69 12.46ZM12.49 11.76L16.28 18.04A1.2 1.2 0 0 1 14.12 19.09L11.51 12.24ZM12.55 12.04L12.63 20.26A1.2 1.2 0 0 1 10.23 20.1L11.45 11.96ZM12.46 12.31L9.14 18.39A1.2 1.2 0 0 1 7.15 17.05L11.54 11.69ZM12.24 12.49L4.98 16.76A1.2 1.2 0 0 1 3.92 14.6L11.76 11.51ZM11.96 12.55L4.43 12.67A1.2 1.2 0 0 1 4.6 10.28L12.04 11.45ZM11.69 12.46L4.78 8.58A1.2 1.2 0 0 1 6.12 6.59L12.31 11.54ZM11.51 12.24L7.81 6.14A1.2 1.2 0 0 1 9.97 5.09L12.49 11.76Z" fill="currentColor"/><circle cx="12" cy="12" r="1.9" fill="currentColor"/></svg>',
  // Codex：六瓣圆润的云朵底 + 白色终端提示符 >_
  codex: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><g fill="currentColor"><circle cx="12" cy="12" r="6.4"/><circle cx="12" cy="6.70" r="4.2"/><circle cx="16.59" cy="9.35" r="4.2"/><circle cx="16.59" cy="14.65" r="4.2"/><circle cx="12" cy="17.30" r="4.2"/><circle cx="7.41" cy="14.65" r="4.2"/><circle cx="7.41" cy="9.35" r="4.2"/></g><path d="M8.4 9.5 10.8 12l-2.4 2.5M12.6 14.7h3.3" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  // agy（Antigravity）：实心拱形，顶部叠一层白色高光做出立体感
  agy: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M3.9 20.2C6 11.6 9 3.6 12 3.6s6 8 8.1 16.6c-2.7-3.7-5.3-5.5-8.1-5.5s-5.4 1.8-8.1 5.5Z" fill="currentColor"/><path d="M12 3.6c1.6 0 3.3 2.4 4.8 6-1.6-1-3.1-1.4-4.8-1.4s-3.2.4-4.8 1.4c1.5-3.6 3.2-6 4.8-6Z" fill="#fff" opacity=".28"/></svg>',
  'gemini-cli': '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M12 3c.8 4.8 4.2 8.2 9 9-4.8.8-8.2 4.2-9 9-.8-4.8-4.2-8.2-9-9 4.8-.8 8.2-4.2 9-9Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/></svg>',
  default: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><rect x="4.8" y="5.5" width="14.4" height="13" rx="3" stroke="currentColor" stroke-width="1.7"/><circle cx="9.6" cy="11.2" r="1.2" fill="currentColor"/><circle cx="14.4" cy="11.2" r="1.2" fill="currentColor"/><path d="M9.4 15.2h5.2" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/></svg>',
};

export function agentEngineIcon(engine?: string): string {
  return (engine && AGENT_ENGINE_ICONS[engine]) || AGENT_ENGINE_ICONS.default;
}

export function agentEngineClass(engine?: string): string {
  if (engine === 'claude-code') return 'is-engine-claude';
  if (engine === 'codex') return 'is-engine-codex';
  if (engine === 'agy') return 'is-engine-agy';
  if (engine === 'gemini-cli') return 'is-engine-gemini';
  return 'is-engine-default';
}
