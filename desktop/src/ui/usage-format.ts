import type { CockpitAccountUsageBucket } from '../cockpit.js';
import { esc } from './dom.js';

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 tok';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}B tok`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K tok`;
  return `${Math.round(tokens)} tok`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd >= 1000) {
    return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${usd.toFixed(2)}`;
}

export function formatBucketTokens(bucket: CockpitAccountUsageBucket): string {
  if (bucket.tokens === 0 && (bucket.unmeterableCalls ?? 0) > 0) return '缺少明细';
  return formatCompactTokens(bucket.tokens);
}

export function formatBucketTokensHtml(bucket: CockpitAccountUsageBucket): string {
  const raw = formatBucketTokens(bucket);
  if (raw.endsWith(' tok')) {
    return `<b>${esc(raw.slice(0, -4))}</b> <i>tok</i>`;
  }
  return `<span class="is-dim-tok">${esc(raw)}</span>`;
}

export function formatBucketCost(bucket: CockpitAccountUsageBucket): { text: string; unknown: boolean; title: string } {
  if (bucket.costUsd === null) {
    const reason = (bucket.unmeterableCalls ?? 0) > 0 && bucket.tokens === 0
      ? '仅上报上下文窗口占用，缺少逐次请求用量明细，无法折算费用'
      : '模型未录入官方价格表，仅统计 Token，费用未知';
    return { text: '费用未知', unknown: true, title: reason };
  }
  const hasPartialUnknown = (bucket.unpricedTokens ?? 0) > 0 || (bucket.unmeterableCalls ?? 0) > 0;
  if (hasPartialUnknown) {
    return {
      text: `${formatUsd(bucket.costUsd)}+`,
      unknown: false,
      title: `已按官方价格表折算，另有${bucket.unpricedTokens ? ` ${formatCompactTokens(bucket.unpricedTokens)} 未定价` : ''}${bucket.unmeterableCalls ? ` ${bucket.unmeterableCalls} 次缺少用量明细` : ''}`,
    };
  }
  return { text: formatUsd(bucket.costUsd), unknown: false, title: '按官方价格表折算（含缓存读写单价）' };
}
