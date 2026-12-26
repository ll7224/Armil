/** v5 慢循环门禁。基线、候选必须复用同一组历史输入和在线决策器。 */
import { routeCollaborationTurn, type CollabBrainRule, type RouterWeights, type TurnRoutingFeatures } from './collab-router.js';
import type { EpisodeOutcomeLabel } from './collab-telemetry.js';

type TurnInput = Parameters<typeof routeCollaborationTurn>[0];
export type ReplayEpisodeSample = Omit<TurnInput, 'weights' | 'rules' | 'policy' | 'adaptiveRoutingEnabled'> & {
  policy?: TurnInput['policy'];
  outcomeLabel: EpisodeOutcomeLabel;
} & ({ text: string } | { features: TurnRoutingFeatures });

export interface ReplayMetrics {
  tpRecall: number;
  fpRate: number;
  utility: number;
}

export interface OfflineReplayReport {
  passed: boolean;
  labeledSamples: number;
  baseline: ReplayMetrics;
  candidate: ReplayMetrics;
  tpRecallDelta: number;
  fpRelativeReduction: number;
  utilityDelta: number;
  reasons: string[];
}

function replay(samples: readonly ReplayEpisodeSample[], weights?: Partial<RouterWeights>,
  rules?: readonly CollabBrainRule[]): ReplayMetrics {
  let tp = 0, recalled = 0, fp = 0, triggered = 0, utility = 0;
  for (const sample of samples) {
    const { tier } = routeCollaborationTurn({ ...sample, policy: sample.policy ?? {}, weights, rules });
    // L1 仅允许按需委派；不能把暴露工具当成已经安排了独立复核。
    const review = tier === 'L2' || tier === 'L3';
    switch (sample.outcomeLabel) {
      case 'tp':
        tp++;
        if (review) recalled++;
        utility += review ? 1.2 : -1.1;
        break;
      case 'fp':
        fp++;
        if (review) { triggered++; utility -= 1; }
        break;
      case 'fn':
        // 历史漏协可由候选补救，但不能用补救数冲抵 S_TP 召回的硬门禁。
        utility += review ? 0 : -1.1;
        break;
    }
  }
  return {
    tpRecall: tp ? recalled / tp : 0,
    fpRate: fp ? triggered / fp : 0,
    utility: samples.length ? utility / samples.length : 0,
  };
}

const EPSILON = 1e-12; // 避免把 0.98 - 1 或 0.4 - 0.25 的浮点尾差判成越界。

export function evaluateRouterMutationOffline(input: {
  samples: readonly ReplayEpisodeSample[];
  baselineWeights?: Partial<RouterWeights>;
  candidateWeights: Partial<RouterWeights>;
  rules?: readonly CollabBrainRule[];
  minLabeledSamples?: number;
}): OfflineReplayReport {
  const samples = input.samples.filter(s => s.outcomeLabel === 'tp' || s.outcomeLabel === 'fp' || s.outcomeLabel === 'fn');
  const baseline = replay(samples, input.baselineWeights, input.rules);
  const candidate = replay(samples, { ...input.baselineWeights, ...input.candidateWeights }, input.rules);
  const tpRecallDelta = candidate.tpRecall - baseline.tpRecall;
  const fpRelativeReduction = baseline.fpRate ? (baseline.fpRate - candidate.fpRate) / baseline.fpRate : 0;
  const utilityDelta = candidate.utility - baseline.utility;
  const reasons: string[] = [];
  const minimum = input.minLabeledSamples ?? 30;
  if (samples.length < minimum) reasons.push('有效标注样本不足：' + samples.length + '/' + minimum);
  if (!samples.some(s => s.outcomeLabel === 'tp')) reasons.push('缺少历史 TP，无法验证召回率');
  if (tpRecallDelta < -0.02 - EPSILON) reasons.push('TP 召回率下降超过 2 个百分点');
  // 严格遵守设计稿 §5.3 AND 门禁：综合效用必须严格提升（绝不放行负效用）；
  // 基线存在误触发时须同时满足 FP 相对降幅 ≥ 15%；基线零误触发时不得新增误触发且平均效用提升 ≥ 0.05。
  if (utilityDelta <= EPSILON) {
    reasons.push('平均效用未提升');
  }
  if (baseline.fpRate > EPSILON) {
    if (fpRelativeReduction < 0.15 - EPSILON) reasons.push('FP 相对降幅不足 15%');
  } else {
    if (candidate.fpRate > EPSILON) reasons.push('候选变异引入了新的 FP 误触发');
    if (utilityDelta < 0.05 - EPSILON) reasons.push('平均效用提升不足 0.05');
  }
  return { passed: reasons.length === 0, labeledSamples: samples.length, baseline, candidate,
    tpRecallDelta, fpRelativeReduction, utilityDelta, reasons };
}

export interface CanaryHealthEvaluation {
  shouldRollback: boolean;
  shouldPromote: boolean;
  reasons: string[];
}

export function evaluateCanaryHealth(input: {
  canarySamples: number;
  canaryBudget: number;
  baselineCancelRate: number;
  canaryCancelRate: number;
  baselineManualDispatchRate: number;
  canaryManualDispatchRate: number;
}): CanaryHealthEvaluation {
  const reasons: string[] = [];
  const cancelSpike = input.canaryCancelRate - input.baselineCancelRate > 0.15 + EPSILON;
  const dispatchSpike = input.canaryManualDispatchRate - input.baselineManualDispatchRate > 0.15 + EPSILON;
  if (input.canarySamples >= 3) {
    if (cancelSpike) reasons.push('取消率反弹超过 15 个百分点');
    if (dispatchSpike) reasons.push('手动补派率反弹超过 15 个百分点');
  }
  return {
    shouldRollback: reasons.length > 0,
    shouldPromote: !cancelSpike && !dispatchSpike && input.canaryBudget > 0 && input.canarySamples >= input.canaryBudget,
    reasons,
  };
}
