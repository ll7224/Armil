/**
 * 侧栏底部的用量面板（纯函数）
 *
 * 随左侧所选项目切换范围：「全部项目」显示所有项目合计，选中某个项目时只显示该项目。
 * 展示三项：按官方价折算的费用、全部 token、缓存率；只用于统计（D21）。
 */
import type { UsageOverview, UsageTotals } from '../types.js';
import { esc, tokenCount, usd } from './dom.js';

/** 没有调用记录时的零值合计 */
const EMPTY: UsageTotals = {
  calls: 0, costUsd: 0, unmeterableCalls: 0,
  tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  unpriced: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

/** 取所选范围的合计；未选项目为全部项目合计，项目没有调用记录时为零 */
export function usageFor(overview: UsageOverview, projectId?: string): UsageTotals {
  if (!projectId) return overview.global;
  return overview.projects.find(project => project.projectId === projectId) ?? EMPTY;
}

/**
 * 缓存率 = 缓存读取 ÷ 全部输入（未命中缓存的输入 + 缓存读取 + 缓存写入）。
 * 没有输入时返回 undefined，界面显示「—」而不是 0%。
 */
export function cacheRate(totals: UsageTotals): number | undefined {
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = totals.tokens;
  const prompt = inputTokens + cacheReadTokens + cacheWriteTokens;
  return prompt > 0 ? cacheReadTokens / prompt : undefined;
}

/** 项目列表里名称旁的费用；用量未取到时不显示 */
export function navCost(overview: UsageOverview | undefined, projectId?: string): string {
  if (!overview) return '';
  const totals = usageFor(overview, projectId);
  const title = `按官方价折算${totals.unpriced.calls ? `，另有 ${totals.unpriced.calls} 次调用费用未知` : ''}`;
  return `<span class="nav-cost mono" title="${esc(title)}">${usd(totals.costUsd)}${totals.unpriced.calls ? '+' : ''}</span>`;
}

/** 用量面板 HTML；overview 未取到时各项显示「—」 */
export function usagePanel(overview: UsageOverview | undefined, projectId: string | undefined, scopeName: string): string {
  const totals = overview ? usageFor(overview, projectId) : undefined;
  const t = totals?.tokens;
  const all = t ? t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens : 0;
  const rate = totals ? cacheRate(totals) : undefined;
  const tokenTitle = t
    ? `输入 ${t.inputTokens.toLocaleString()} · 输出 ${t.outputTokens.toLocaleString()} · 缓存读取 ${t.cacheReadTokens.toLocaleString()} · 缓存写入 ${t.cacheWriteTokens.toLocaleString()}`
    : '';
  return `<div class="usage" aria-label="用量">
      <div class="usage-scope"><span>用量</span><span class="usage-scope-name">${esc(scopeName)}</span></div>
      <div class="spend" title="按官方价格表折算，只用于统计；不含费用未知的调用"><span>费用</span><span class="mono">${totals ? usd(totals.costUsd) : '—'}</span></div>
      ${!projectId && overview?.coordination ? `<div class="spend"><span>其中协调</span><span class="mono">${usd(overview.coordination.costUsd)}${overview.coordination.unpriced.calls ? '+' : ''}</span></div>` : ''}
      <div class="spend" title="${esc(tokenTitle)}"><span>Token</span><span class="mono">${totals ? tokenCount(all) : '—'}</span></div>
      <div class="spend" title="缓存读取占全部输入（含缓存读写）的比例"><span>缓存率</span><span class="mono">${rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`}</span></div>
      ${totals?.unpriced.calls ? `<div class="spend" title="模型不在官方价格表中或响应缺少用量，无法折算费用"><span>费用未知</span><span class="mono">${totals.unpriced.calls} 次调用</span></div>` : ''}
    </div>`;
}
