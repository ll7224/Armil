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
