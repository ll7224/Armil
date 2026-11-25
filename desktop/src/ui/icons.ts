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
} as const;

/** 各 Agent 执行引擎标识图标（24×24 视框，16×16 展示，通过 currentColor 随品牌色/主题适配） */
export const AGENT_ENGINE_ICONS: Record<string, string> = {
  'claude-code': '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M12 2.8v18.4M3.8 12h16.4M7.9 4.9l8.2 14.2M16.1 4.9l-8.2 14.2M4 7.4l16 9.2M20 7.4l-16 9.2" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/></svg>',
  codex: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97"/><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97" transform="rotate(60 12 12)"/><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97" transform="rotate(120 12 12)"/><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97" transform="rotate(180 12 12)"/><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97" transform="rotate(240 12 12)"/><path d="M20.21 12A4.55 4.55 0 0 1 16.11 19.11M10.86 13.97H20.97" transform="rotate(300 12 12)"/></g></svg>',
  agy: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M4.8 19.4C6.8 11.4 9.6 4.4 12 4.4s5.2 7 7.2 15c-2.5-3.6-4.7-5.3-7.2-5.3s-4.7 1.7-7.2 5.3Z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>',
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
