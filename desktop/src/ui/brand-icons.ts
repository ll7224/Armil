/**
 * 33+ 主流 Agent 与自定义 ACP / Pi-RPC 的单色几何品牌标识（MA-04）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 全部采用 `currentColor` 单色矢量（24×24 视框，1.6px 线宽或极简几何实心），绝不制造 30 色彩虹噪点；
 * - 保留 Claude / Codex / Antigravity 既有高辨识度字形；
 * - 按 `iconKey` 或 `engine` ID 双向解析，未知/自定义引擎自动回落到标准 `custom` 插头图标。
 */

export const BRAND_ICON_PATHS: Record<string, string> = {
  // === 3 个深度原生引擎 ===
  claude: '<path d="M11.45 11.96L11.39 3.54A1.2 1.2 0 0 1 13.78 3.7L12.55 12.04ZM11.54 11.69L14.98 5.44A1.2 1.2 0 0 1 16.97 6.78L12.46 12.31ZM11.76 11.51L18.75 7.37A1.2 1.2 0 0 1 19.81 9.53L12.24 12.49ZM12.04 11.45L18.87 11.28A1.2 1.2 0 0 1 18.7 13.67L11.96 12.55ZM12.31 11.54L19.8 15.81A1.2 1.2 0 0 1 18.46 17.8L11.69 12.46ZM12.49 11.76L16.28 18.04A1.2 1.2 0 0 1 14.12 19.09L11.51 12.24ZM12.55 12.04L12.63 20.26A1.2 1.2 0 0 1 10.23 20.1L11.45 11.96ZM12.46 12.31L9.14 18.39A1.2 1.2 0 0 1 7.15 17.05L11.54 11.69ZM12.24 12.49L4.98 16.76A1.2 1.2 0 0 1 3.92 14.6L11.76 11.51ZM11.96 12.55L4.43 12.67A1.2 1.2 0 0 1 4.6 10.28L12.04 11.45ZM11.69 12.46L4.78 8.58A1.2 1.2 0 0 1 6.12 6.59L12.31 11.54ZM11.51 12.24L7.81 6.14A1.2 1.2 0 0 1 9.97 5.09L12.49 11.76Z" fill="currentColor"/><circle cx="12" cy="12" r="1.9" fill="currentColor"/>',
  codex: '<g fill="currentColor"><circle cx="12" cy="12" r="6.4"/><circle cx="12" cy="6.70" r="4.2"/><circle cx="16.59" cy="9.35" r="4.2"/><circle cx="16.59" cy="14.65" r="4.2"/><circle cx="12" cy="17.30" r="4.2"/><circle cx="7.41" cy="14.65" r="4.2"/><circle cx="7.41" cy="9.35" r="4.2"/></g><path d="M8.4 9.5 10.8 12l-2.4 2.5M12.6 14.7h3.3" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>',
  agy: '<path d="M3.9 20.2C6 11.6 9 3.6 12 3.6s6 8 8.1 16.6c-2.7-3.7-5.3-5.5-8.1-5.5s-5.4 1.8-8.1 5.5Z" fill="currentColor"/><path d="M12 3.6c1.6 0 3.3 2.4 4.8 6-1.6-1-3.1-1.4-4.8-1.4s-3.2.4-4.8 1.4c1.5-3.6 3.2-6 4.8-6Z" fill="#fff" opacity=".28"/>',

  // === 国内主流 CLI Agent（10 款）===
  dsh: '<path d="M4.5 14.5c2.2-5 5.4-8 10.5-8.5-1.2 3.2-1 5.8 1.5 7.5-2.8 3.2-7.4 4.4-12 1Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><circle cx="12.5" cy="11" r="1.35" fill="currentColor"/>',
  codebuddy: '<circle cx="9" cy="12" r="4.5" stroke="currentColor" stroke-width="1.65"/><circle cx="15" cy="12" r="4.5" stroke="currentColor" stroke-width="1.65"/>',
  mcode: '<path d="M4.5 17V7l4.5 6 3-4 3 4 4.5-6v10" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  zcode: '<path d="M6 6.5h12L6 17.5h12" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>',
  qoder: '<circle cx="11.5" cy="11.5" r="6" stroke="currentColor" stroke-width="1.65"/><path d="m15.2 15.2 3.8 3.8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>',
  qwen: '<path d="M12 4 19.5 12 12 20 4.5 12 12 4Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><circle cx="12" cy="12" r="2" fill="currentColor"/>',
  kimi: '<path d="M15.5 5.2a7 7 0 1 0 3.3 12.2A5.8 5.8 0 0 1 15.5 5.2Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
  mimo: '<rect x="4.5" y="6.5" width="15" height="11" rx="3" stroke="currentColor" stroke-width="1.65"/><path d="M8.5 14.5v-5l3.5 3.2 3.5-3.2v5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  iflow: '<path d="M5 8.5c2.5-2.5 5.5-2.5 7 0s4.5 2.5 7 0M5 15.5c2.5-2.5 5.5-2.5 7 0s4.5 2.5 7 0" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/>',
  trae: '<path d="M5.5 6.5h13M12 6.5v11.5M8.5 18h7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',

  // === 海外大厂与商业 CLI（12 款）===
  gemini: '<path d="M12 3.5c.8 4.6 3.9 7.7 8.5 8.5-4.6.8-7.7 3.9-8.5 8.5-.8-4.6-3.9-7.7-8.5-8.5 4.6-.8 7.7-3.9 8.5-8.5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
  cursor: '<path d="M5.5 4.5 19 10.2l-6.2 2.2-2.2 6.2L5.5 4.5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
  copilot: '<rect x="4" y="7" width="16" height="10" rx="5" stroke="currentColor" stroke-width="1.65"/><circle cx="9.5" cy="12" r="1.4" fill="currentColor"/><circle cx="14.5" cy="12" r="1.4" fill="currentColor"/>',
  grok: '<path d="M16.5 7.5a6.5 6.5 0 1 0 1.7 6.8L12 12l6.5-6.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  kiro: '<path d="M7 5v14M16.5 5.5 9.5 12l7 6.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  devin: '<path d="M6.5 5.5h4.5a6.5 6.5 0 0 1 0 13H6.5V5.5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
  droid: '<rect x="5.5" y="7" width="13" height="11" rx="3.2" stroke="currentColor" stroke-width="1.65"/><path d="M9 4.5l1.5 2.5M15 4.5 13.5 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="9.8" cy="12.5" r="1.2" fill="currentColor"/><circle cx="14.2" cy="12.5" r="1.2" fill="currentColor"/>',
  auggie: '<path d="M12 4.5 18.8 18.5H5.2L12 4.5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M8.8 14h6.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  junie: '<path d="M14.5 5.5v9.2a3.8 3.8 0 0 1-7.6 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="14.5" cy="5.5" r="1.2" fill="currentColor"/>',
  vibe: '<path d="M5.5 6.5 12 18l6.5-11.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>',
  muse: '<path d="M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Zm0 4v7M8.5 12h7" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/>',
  amp: '<path d="M13.2 4 6.5 13h5l-.7 7 6.7-9h-5l.7-7Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',

  // === 开源 / 极客 CLI（8 款）===
  omp: '<path d="M5 7h14M9 7v11M15 7v8.5c0 1.4.8 2.5 2.2 2.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  pi: '<path d="M5 7.5h14M9.5 7.5v10.5M14.5 7.5v8c0 1.4.8 2.5 2 2.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  opencode: '<path d="M8.5 7 4 12l4.5 5M15.5 7 20 12l-4.5 5M13.2 6l-2.4 12" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  cline: '<path d="M16.8 8.2a6.2 6.2 0 1 0 0 7.6" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M12 12h6.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  kilo: '<path d="M6.5 5.5v13M16.5 6l-6.8 6 6.8 6M6.5 12h3.2" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
  goose: '<path d="M7 16.5c0-4 2.5-6.5 6-6.5h2.5a2 2 0 0 0 0-4h-1.8a3.5 3.5 0 0 0-3.5 3.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.5 18h12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  hermes: '<path d="M5.5 9.5 12 6l6.5 3.5-6.5 3.5-6.5-3.5ZM5.5 14.5 12 18l6.5-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  openclaw: '<path d="M8 6.5 5.5 12 8 17.5M12 5.5v13M16 6.5 18.5 12 16 17.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',

  // === 自定义 ACP / Pi-RPC 兜底 ===
  custom: '<path d="M9 4v4M15 4v4M6 8h12v3.5a6 6 0 0 1-12 0V8ZM12 17.5V20" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>',
};

const ENGINE_TO_ICON_KEY: Record<string, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  agy: 'agy',
  dsh: 'dsh',
  codebuddy: 'codebuddy',
  workbuddy: 'codebuddy',
  mcode: 'mcode',
  zcode: 'zcode',
  qoder: 'qoder',
  'qwen-code': 'qwen',
  kimi: 'kimi',
  mimo: 'mimo',
  iflow: 'iflow',
  trae: 'trae',
  'gemini-cli': 'gemini',
  cursor: 'cursor',
  copilot: 'copilot',
  grok: 'grok',
  kiro: 'kiro',
  devin: 'devin',
  droid: 'droid',
  auggie: 'auggie',
  junie: 'junie',
  vibe: 'vibe',
  muse: 'muse',
  amp: 'amp',
  omp: 'omp',
  pi: 'pi',
  opencode: 'opencode',
  cline: 'cline',
  kilo: 'kilo',
  goose: 'goose',
  hermes: 'hermes',
  openclaw: 'openclaw',
};

export function resolveBrandIconKey(engineOrKey?: string): string {
  if (!engineOrKey) return 'custom';
  const normalized = engineOrKey.trim().toLowerCase();
  if (BRAND_ICON_PATHS[normalized]) return normalized;
  if (ENGINE_TO_ICON_KEY[normalized]) return ENGINE_TO_ICON_KEY[normalized];
  return 'custom';
}

export function renderBrandIcon(engineOrKey?: string, size = 16): string {
  const key = resolveBrandIconKey(engineOrKey);
  const inner = BRAND_ICON_PATHS[key] ?? BRAND_ICON_PATHS.custom;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" aria-hidden="true">${inner}</svg>`;
}
