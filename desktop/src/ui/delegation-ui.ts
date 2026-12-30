import { formatChainUsage, inspector, taskNote, taskStatus, inlineControls, type InspectorOptions } from './collaboration-inspector.js';
import { lifecyclePhaseShortLabel, lifecycleWorkbenchSectionHtml } from './collaboration-lifecycle.js';
import { brainReviewCount, collabBrainWorkbenchHtml, collabTimelineModeSwitchHtml, type CollabBrainWorkbenchOptions, type CollabTimelineView } from './collaboration-brain.js';
/**
 * 驾驶舱三引擎自主协作 UI 纯渲染模块（CD-04 / CD-05 / B+C 融合改版）。
 *
 * 严格遵循 desktop/DESIGN.md 与 craft-floor：
 * - 90% 中性灰留白 + 10% 克制强调色（信号蓝=运行/当前策略、静默红=等我/漏检告警、墨黑/浅灰=完结）；
 * - 全边框平实容器（无单侧彩色竖条、无渐变、无嵌套卡片），图标采用统一 1.5px 线宽内联 SVG；
 * - 策略化配置彻底替代向输入框正文塞 `/collab-*` 文本，支持为兜底校验 / 双引擎复核直接指定 SOTA 强模型与推理强度；
 * - 顶栏脉冲胶囊 + 右侧分屏工作台「协作链路」时间线 + 轮次工序进度条与漏检一键补派，让是否协作 100% 可感知；
 * - 零 DOM 依赖、纯字符串输出，便于独立单测与 DOM 快照断言。
 */
import {
  collabChannelLabel,
  collaborationStrategyLabel,
  compareDelegationsByLatestActivity,
  delegationModeLabel,
  delegationStatusLabel,
  engineLabel,
  formatDelegationElapsed,
  formatReviewerBadgeLabel,
  isActiveDelegationStatus,
  normalizeCollaborationStrategyScopeUi,
  normalizeCollaborationStrategyUi,
  resolveEffectiveReviewers,
  reviewerEffortOptions,
  safetyTierLabel,
  shortModelLabel,
  type CockpitAgent,
  type CollaborationComplexity,
  type CollaborationDecisionNode,
  type CollaborationDecisionStage,
  type CollaborationPresetRecord,
  type DelegationPendingApproval,
  type DelegationRecord,
  type NativeSubagentRecord,
  type SessionCollaborationState,
  type SessionRound,
} from '../cockpit.js';
import type {
  CollaborationReviewerSpec,
  CollaborationStrategy,
  CollaborationStrategyScope,
  SessionCollaborationPolicyInput,
  StageApproval,
} from '../types.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon, ICONS } from './icons.js';
import { approvalContext, permissionLabel, safetyReasons, turnPermission, childRequestKey } from './session-approvals.js';
import { questionCardHtml, type QuestionDraft } from './question-card.js';

const SVG_CHECK = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.2 9.4 3.1 3.1 6.5-6.8"/></svg>';
const SVG_ALERT = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="6.5"/><path d="M9 6v3.5M9 12.2h.01"/></svg>';
const SVG_CHEV_RIGHT = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 5 4 4-4 4"/></svg>';
const SVG_CHEV_DOWN = '<svg viewBox="0 0 18 18" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 7 4 4 4-4"/></svg>';
const SVG_CLOSE_SM = '<svg viewBox="0 0 18 18" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M5 5l8 8M13 5l-8 8"/></svg>';
const SVG_CLOSE_18 = '<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5.25 5.25l7.5 7.5M12.75 5.25l-7.5 7.5"/></svg>';
const SVG_RETURN = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 4.5v5a2 2 0 0 1-2 2h-7m0 0 2.8-2.8M4.5 11.5l2.8 2.8"/></svg>';
const SVG_BACK_SM = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.8 4.8 6.5 9l4.3 4.2"/></svg>';
const SVG_SHIELD = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2.5 14.2 4.5v4.3c0 3.4-2.2 5.5-5.2 6.5-3-1-5.2-3.1-5.2-6.5V4.5L9 2.5Z"/><path d="m6.6 9.1 1.7 1.7 3.2-3.5"/></svg>';
const SVG_FILE_SM = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.8 3h5.4l3.3 3.3V14a1 1 0 0 1-1 1H4.8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M10 3v3.5h3.5"/></svg>';
const SVG_OVERVIEW_LIST = '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="5.2" cy="6" r="1.6"/><path d="M9.2 6h4.8"/><circle cx="5.2" cy="12" r="1.6"/><path d="M9.2 12h4.8"/></svg>';
const SVG_BRANCH_SM = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 3.5v6a2.5 2.5 0 0 0 2.5 2.5h6.5"/><path d="m11 9.5 2.5 2.5-2.5 2.5"/><path d="M13.5 5.5H9.5A2.5 2.5 0 0 0 7 8"/><path d="m11 3 2.5 2.5L11 8"/></svg>';
const SVG_COLLAB_SM = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="9" r="2"/><circle cx="13" cy="5.5" r="2"/><circle cx="13" cy="12.5" r="2"/><path d="M6.9 8.2 11.1 6.3M6.9 9.8l4.2 1.9"/></svg>';
const SVG_SUBAGENT_SM = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="4.5" height="4.5" rx="1.2"/><rect x="10" y="10" width="4.5" height="4.5" rx="1.2"/><path d="M5.75 8v2.25a2 2 0 0 0 2 2H10"/></svg>';

function permissionModeShortLabel(mode?: string): string {
  if (mode === 'bypassPermissions' || mode === 'never') return '全量放开';
  if (mode === 'default' || mode === 'untrusted') return '逐项询问';
  return '自动判断';
}

/** 剥离 Markdown 语法噪音（## / ** / ` / 列表符 / 链接）生成干净的单行摘要 */
export function stripMarkdownForExcerpt(text: string | undefined, max = 140): string {
  if (!text) return '';
  const cleanedLines = text
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .map(raw => raw
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*~`]+/g, '')
      .replace(/(^|\s)_+|_+(\s|$)/g, '$1$2')
      .trim())
    .filter(line => line.length > 0 && !/^[-=─—]{3,}$/.test(line));
  const joined = cleanedLines.join(' · ').replace(/\s+/g, ' ').trim();
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}

export interface DelegationVerdictInfo {
  badge?: string;
  tone?: 'is-ok' | 'is-warn' | 'is-failed';
  summary: string;
}

/** 从子任务结论中提取结构化复核结论徽标（PASS / 尚不能 PASS / REQUEST_CHANGES）与去噪摘要 */
export function extractDelegationVerdict(conclusion: string | undefined, max = 150): DelegationVerdictInfo {
  if (!conclusion?.trim()) return { summary: '' };
  const rawLines = conclusion
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const firstPlain = stripMarkdownForExcerpt(rawLines[0] ?? '', 120);

  let badge: string | undefined;
  let tone: 'is-ok' | 'is-warn' | 'is-failed' | undefined;
  let skipFirstForSummary = false;

  if (/REQUEST_CHANGES/i.test(firstPlain)) {
    badge = '需修改';
    tone = 'is-warn';
    skipFirstForSummary = true;
  } else if (/(暂不能|尚不能|未通过|不能)\s*PASS/i.test(firstPlain)) {
    const m = /(暂不能|尚不能)\s*PASS/i.exec(firstPlain);
    badge = m ? `${m[1]} PASS` : '暂不能 PASS';
    tone = 'is-warn';
    // 若首行还带有具体摘要（如 "尚不能 PASS，剩余 1 项 P2"），保留逗号后的实质信息
    skipFirstForSummary = !/[，,：:；;].+\S/.test(firstPlain.replace(/^.*?(暂不能|尚不能|未通过|不能)\s*PASS/i, ''));
  } else if (/\bPASS\b/i.test(firstPlain) && !/(未|不|非|尚不能|暂不能)\s*PASS/i.test(firstPlain)) {
    badge = 'PASS';
    tone = 'is-ok';
    skipFirstForSummary = true;
  }

  let summarySource = conclusion;
  if (skipFirstForSummary && rawLines.length > 1) {
    summarySource = rawLines.slice(1).join('\n');
  } else if (badge) {
    const tail = firstPlain.replace(/^.*?(?:复检结论|结论|结论正文)\s*[：:]\s*/i, '').replace(/^(?:暂不能|尚不能|未通过|不能)?\s*PASS\s*[，,：:；;—-]*\s*/i, '').trim();
    if (tail) {
      const rest = rawLines.length > 1 ? rawLines.slice(1).join('\n') : '';
      summarySource = rest ? `${tail}\n${rest}` : tail;
    }
  }
  const summary = stripMarkdownForExcerpt(summarySource, max) || firstPlain;
  return { ...(badge ? { badge, tone } : {}), summary };
}

export interface SubtaskTouchedFile {
  path: string;
  name: string;
  dir: string;
  action: '已读' | '已改';
}

function normalizeRepoRelativePath(raw: string, worktree?: string): string | undefined {
  let clean = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
  if (!clean) return undefined;
  if (clean.startsWith('file://')) clean = clean.slice(7);
  clean = clean.replace(/:\d+(?:[-–]\d+)?$/, '').replace(/#L\d+(?:-L\d+)?$/, '');
  if (worktree) {
    const prefix = worktree.endsWith('/') ? worktree : `${worktree}/`;
    if (clean.startsWith(prefix)) clean = clean.slice(prefix.length);
  }
  if (clean.startsWith('./')) clean = clean.slice(2);
  if (!clean || clean.startsWith('/') || clean.startsWith('..') || clean.includes('://') || clean.length > 200) {
    return undefined;
  }
  if (!/[/.]/.test(clean) || /\s/.test(clean)) return undefined;
  return clean;
}

/** 从子任务各轮次的步骤与结论中提取其实际读取或修改的文件清单（用于取代 606 文件树） */
export function extractSubtaskTouchedFiles(
  rounds: readonly SessionRound[],
  worktree?: string,
  breachFiles?: readonly string[],
): SubtaskTouchedFile[] {
  const map = new Map<string, '已读' | '已改'>();
  const record = (raw: unknown, action: '已读' | '已改') => {
    if (typeof raw !== 'string') return;
    const rel = normalizeRepoRelativePath(raw, worktree);
    if (!rel) return;
    const prev = map.get(rel);
    if (!prev || (prev === '已读' && action === '已改')) {
      map.set(rel, action);
    }
  };
  for (const f of breachFiles ?? []) record(f, '已改');
  for (const round of rounds) {
    for (const step of round.steps) {
      const action: '已读' | '已改' = step.kind === 'edit' ? '已改' : '已读';
      if (step.kind === 'read' || step.kind === 'edit') {
        const inp = step.input ?? {};
        record(inp.file_path ?? inp.path ?? inp.Path ?? inp.target_file ?? inp.filePath, action);
        if (Array.isArray(inp.paths)) {
          for (const p of inp.paths) record(p, action);
        }
        if (step.text) record(step.text, action);
      } else if (step.kind === 'command') {
        const cmd = typeof step.input?.command === 'string'
          ? step.input.command
          : typeof step.input?.CommandLine === 'string'
            ? step.input.CommandLine
            : step.text ?? '';
        const matches = cmd.match(/(?:desktop\/|src\/|tests\/|scripts\/|docs\/)[A-Za-z0-9._/-]+\.[A-Za-z0-9]+/g);
        if (matches) {
          for (const m of matches) record(m, '已读');
        }
      }
    }
    if (round.conclusion) {
      const matches = round.conclusion.match(/(?:desktop\/|src\/|tests\/|scripts\/|docs\/)[A-Za-z0-9._/-]+\.[A-Za-z0-9]+/g);
      if (matches) {
        for (const m of matches) record(m, '已读');
      }
    }
  }
  return [...map.entries()].slice(0, 24).map(([path, action]) => {
    const idx = path.lastIndexOf('/');
    return {
      path,
      name: idx >= 0 ? path.slice(idx + 1) : path,
      dir: idx >= 0 ? path.slice(0, idx) : '',
      action,
    };
  });
}

/** 去掉模型显示名中的渠道/账号后缀（如 "GPT-6 Astra · codex 2" → "GPT-6 Astra"），保持紧凑按钮不冗长 */
function compactReviewerModelName(
  models: readonly import('../cockpit.js').SessionModelOption[],
  model?: string,
): string {
  if (!model) return '';
  const full = shortModelLabel(models, model);
  const sepIdx = full.indexOf(' · ');
  return sepIdx > 0 ? full.slice(0, sepIdx).trim() : full;
}

/** 历史事实不经过今天的模型目录。请求强度不能冒充本次引擎回执。 */
function delegationModelText(d: DelegationRecord): string {
  const call = d.execution;
  if (!call) {
    const planned = [d.targetModel, d.targetEffort].filter(Boolean).join(' · ');
    if (d.status === 'queued' || d.startApprovalStatus === 'pending') return planned ? `拟用 ${planned}` : '等待启动';
    return planned ? `拟用 ${planned} · 实际未确认` : '实际未确认';
  }
  const requested = [call.requestedModel === 'default' ? '引擎默认' : call.requestedModel ?? '未记录', call.requestedEffort].filter(Boolean).join(' · ');
  const reported = [call.reportedModel, call.reportedEffort].filter(Boolean).join(' · ');
  if (!call.reportedModel) return `请求 ${requested} · 实际未确认`;
  if (reported === requested) return `已确认 ${reported}`;
  return `请求 ${requested} · 引擎报告 ${reported}`;
}

function executionHtml(d: DelegationRecord, agent?: { name: string; engine: string }): string {
  const call = d.execution;
  const route = call?.routeLabel ? `${call.routeLabel}（上游未确认）` : '渠道未确认';
  const who = agent ? `<span class="dlg-call-agent"><span class="agent-engine-mark ${agentEngineClass(agent.engine)}" aria-hidden="true">${agentEngineIcon(agent.engine)}</span>${esc(agent.name)}</span>` : '';
  return `<div class="dlg-call" data-dlg-execution="${esc(d.id)}">
    ${who}<span class="dlg-call-model">${esc(delegationModelText(d))}</span>
    ${call ? `<span class="dlg-call-route">${esc(call.accountLabel ?? '账号未确认')} · ${esc(route)}</span>` : d.task ? `<span class="dlg-call-route">拟用 ${esc(d.task.route.accountLabel)} · ${esc(d.task.route.routeLabel)}</span>` : ''}
  </div>`;
}

function providerAction(d: DelegationRecord, busy: boolean): string {
  if (d.status !== 'failed') return '';
  const label = d.faultKind === 'client_not_allowed' ? '检查渠道' : d.faultKind === 'model_unavailable' ? '检查模型' : '';
  return label ? `<button type="button" class="dlg-card-action is-accent" data-open-engines-view="${esc(d.targetEngine)}"${busy ? ' disabled' : ''}>${label}</button>` : '';
}

function strategyDiagramSvg(strategy: CollaborationStrategy): string {
  if (strategy === 'auto') {
    return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="10" cy="10" r="3.6" fill="currentColor"/><path d="M16 10h24" stroke-dasharray="3 3" opacity="0.65"/><circle cx="46" cy="10" r="3.2" opacity="0.65"/></svg>';
  }
  if (strategy === 'verify') {
    return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="9" cy="10" r="3.6" fill="currentColor"/><path d="M14.5 10h16m0 0-2.6-2.6m2.6 2.6-2.6 2.6"/><circle cx="39" cy="10" r="3.6"/><path d="M44.5 10h16m0 0-2.6-2.6m2.6 2.6-2.6 2.6"/><circle cx="69" cy="10" r="3.2" fill="currentColor"/></svg>';
  }
  return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="9" cy="10" r="3.6" fill="currentColor"/><path d="M14.5 10c7 0 7-5.5 15.5-5.5M14.5 10c7 0 7 5.5 15.5 5.5"/><circle cx="35.5" cy="4.5" r="2.9"/><circle cx="35.5" cy="15.5" r="2.9"/><path d="M41 4.5c8 0 8 5.5 15.5 5.5M41 15.5c8 0 8-5.5 15.5-5.5"/><circle cx="64.5" cy="10" r="3.2" fill="currentColor"/></svg>';
}

function statusToneClass(d: Pick<DelegationRecord, 'status' | 'readonlyBreachFiles'>): string {
  if (d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0) return 'is-needs-me';
  if (d.status === 'waiting_approval' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed') return 'is-needs-me';
  if (d.status === 'running' || d.status === 'queued') return 'is-running';
  if (d.status === 'failed') return 'is-failed';
  return 'is-ended';
}

function agentDisplay(agents: readonly CockpitAgent[], agentId: string, engine: string): { name: string; engine: string; agent?: CockpitAgent } {
  const found = agents.find(a => a.id === agentId);
  return {
    name: found?.name ?? agentId,
    engine: found?.engine ?? engine,
    agent: found,
  };
}

function singleLineExcerpt(text: string | undefined, max = 140): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatCompactDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export interface DelegationWorkbenchRenderOptions {
  tab: WorkbenchDelegationTab;
  agents: readonly CockpitAgent[];
  roundsHtml: string;
  mountRounds?: boolean;
  renderApprovalCard: (approval: StageApproval, stageId: string, attempt: number, delegationId: string) => string;
  busy?: boolean;
  nowMs?: number;
  outlineOpen?: boolean;
  siblingDelegations?: readonly DelegationRecord[];
  parentPermissionMode?: string;
  worktree?: string;
  inspector?: InspectorOptions;
  briefExpanded?: boolean;
}

export interface DelegationWorkbenchParts {
  headHtml: string;
  scrollBodyHtml: string;
  approvalsHtml: string;
  footerHtml: string;
  outlineHtml: string;
}

export function buildDelegationWorkbenchParts(opts: DelegationWorkbenchRenderOptions): DelegationWorkbenchParts {
  const {
    tab,
    agents,
    roundsHtml,
    renderApprovalCard,
    busy = false,
    nowMs = Date.now(),
    outlineOpen = false,
    siblingDelegations = [],
    parentPermissionMode,
    worktree,
    briefExpanded = false,
  } = opts;
  const del = tab.delegation;
  const status = del?.status ?? 'running';
  const info = agentDisplay(agents, tab.targetAgentId, tab.targetEngine);
  const tone = del ? statusToneClass(del) : 'is-running';
  const elapsed = del ? formatDelegationElapsed(del, nowMs) : '0s';
  const modeText = delegationModeLabel(tab.mode);
  const effectivePerm = del?.effectivePermissionMode ?? tab.item?.session.permissionMode ?? parentPermissionMode;
  const permNote = effectivePerm ? `跟随${permissionModeShortLabel(effectivePerm)}` : '';
  const breachFiles = del?.readonlyBreachFiles ?? [];
  const isActive = isActiveDelegationStatus(status);
  const canDiff = Boolean(del && (del.changedFilesCount > 0 || breachFiles.length > 0 || (tab.mode === 'write' && del.beforeTree && del.afterTree && del.beforeTree !== del.afterTree)));
  const canReassign = status === 'rate_limited' || status === 'failed' || status === 'cancelled';
  const otherAgents = agents.filter(a => a.id !== tab.targetAgentId);
  const childRounds = tab.item?.session.rounds ?? [];
  const showRounds = Boolean(roundsHtml || opts.mountRounds);
  const touchedFiles = outlineOpen || (showRounds && status === 'completed' && tab.mode === 'readonly')
    ? extractSubtaskTouchedFiles(childRounds, worktree ?? tab.item?.session.worktree, breachFiles) : [];

  const metaParts: string[] = [info.name];
  metaParts.push(modeText);
  if (permNote) metaParts.push(permNote);
  if (del && del.continuedFromRun > 0) metaParts.push(`第 ${del.continuedFromRun} 次复检`);

  const runPillsHtml = childRounds.length > 1
    ? `<div class="wb-dlg-run-pills n" role="navigation" aria-label="复检轮次跳转">${childRounds.map((r, idx) => {
        const isLast = idx === childRounds.length - 1;
        const v = extractDelegationVerdict(r.conclusion, 40);
        const dotCls = r.state === 'running'
          ? 'is-run'
          : v.tone === 'is-ok'
            ? 'is-ok'
            : v.tone === 'is-warn'
              ? 'is-warn'
              : 'is-muted';
        const pillText = isLast && v.badge === 'PASS' ? `#${r.number} PASS` : `#${r.number}`;
        return `<button type="button" class="wb-dlg-run-pill${isLast ? ' is-active' : ''}" data-wb-dlg-jump-round="${r.number}" title="跳到第 ${r.number} 轮"><span class="wb-dlg-run-dot ${dotCls}" aria-hidden="true"></span><span>${esc(pillText)}</span></button>`;
      }).join('')}</div>`
    : '';

  const statusPillContent = status === 'completed'
    ? `${SVG_CHECK}<span>${esc(delegationStatusLabel(status))}</span>`
    : esc(delegationStatusLabel(status));

  const headerHtml = `<header class="wb-dlg-head">
    <div class="wb-dlg-head-top">
      <div class="wb-dlg-head-left">
        <button type="button" class="wb-dlg-back-chip" data-collab-timeline-open title="返回本会话协作链路">${SVG_BACK_SM}<span>协作链路</span></button>
        <strong class="wb-dlg-title" title="${esc(tab.title)}">${esc(tab.title)}</strong>
      </div>
      <div class="wb-dlg-head-actions">
        <span class="dlg-status-pill ${tone}${status === 'completed' ? ' is-ok' : ''}" data-wb-dlg-status>${statusPillContent}</span>
        ${canDiff ? `<button type="button" class="btn-line wb-dlg-btn" data-dlg-diff="${esc(tab.delegationId)}">查看本次改动 ›</button>` : ''}
        ${isActive ? `<button type="button" class="btn-line wb-dlg-btn" data-dlg-cancel="${esc(tab.delegationId)}"${busy ? ' disabled' : ''}>取消</button>` : ''}
      </div>
    </div>
    <div class="wb-dlg-head-sub">
      <div class="wb-dlg-meta">
        ${metaParts.map((part, idx) => `${idx > 0 ? '<span class="wb-dlg-sep" aria-hidden="true">·</span>' : ''}<span>${esc(part)}</span>`).join('')}
        <span class="wb-dlg-sep" aria-hidden="true">·</span>
        <span class="n" data-dlg-elapsed="${esc(tab.delegationId)}">${esc(elapsed)}</span>
      </div>
      ${runPillsHtml}
    </div>
    ${del ? executionHtml(del) : ''}
  </header>`;

  const rawInstruction = del?.instruction?.trim();
  const briefHtml = rawInstruction
    ? `<details class="wb-dlg-brief" data-wb-dlg-brief${briefExpanded ? ' open' : ''}>
        <summary class="wb-dlg-brief-summary">
          <span class="wb-dlg-brief-left">
            <span class="wb-dlg-brief-caret" aria-hidden="true">▸</span>
            <span class="wb-dlg-brief-label">委派要求</span>
            <span class="wb-dlg-brief-excerpt">${esc(stripMarkdownForExcerpt(rawInstruction, 120))}</span>
          </span>
          <span class="wb-dlg-brief-cue">展开详情</span>
        </summary>
        <div class="wb-dlg-brief-body">${esc(rawInstruction)}</div>
      </details>`
    : '';

  const breachBannerHtml = breachFiles.length > 0
    ? `<div class="wb-dlg-alert is-needs-me" role="alert" data-wb-dlg-breach>
        <div class="wb-dlg-alert-text">只读子任务检测到工作区改动（${breachFiles.length} 个文件）：${esc(breachFiles.slice(0, 5).join('、'))}${breachFiles.length > 5 ? '…' : ''}</div>
        <button type="button" class="btn-line wb-dlg-btn" data-dlg-diff="${esc(tab.delegationId)}">检查改动 ›</button>
      </div>`
    : '';

  const errorBannerHtml = tab.error
    ? `<div class="wb-dlg-alert is-failed" role="alert">${esc(tab.error)}</div>`
    : del?.error && (status === 'failed' || status === 'rate_limited' || status === 'stop_unconfirmed')
      ? `<div class="wb-dlg-alert ${status === 'rate_limited' || status === 'stop_unconfirmed' ? 'is-needs-me' : 'is-failed'}" role="alert">
          <div class="wb-dlg-alert-text">${esc(del.error)} ${providerAction(del, busy)}</div>
          ${canReassign && otherAgents.length > 0 ? `<div class="wb-dlg-reassign-row">
            <label class="wb-dlg-reassign-label">一键改派：</label>
            ${otherAgents.map(a => `<button type="button" class="btn-line wb-dlg-btn" data-dlg-reassign="${esc(tab.delegationId)}" data-dlg-target="${esc(a.id)}"${busy ? ' disabled' : ''}>${esc(a.name)}</button>`).join('')}
          </div>` : ''}
        </div>`
      : '';

  const pendingApprovals = tab.item?.session.approvals.filter(a => a.status === 'pending') ?? [];
  const childStageId = tab.item?.stage.id ?? tab.childStageId;
  const childAttempt = tab.item?.stage.attempts ?? 1;
  const approvalsHtml = pendingApprovals.length > 0
    ? `<div class="wb-dlg-approvals" data-wb-dlg-approvals>${pendingApprovals.map(a => renderApprovalCard(a, childStageId, childAttempt, tab.delegationId)).join('')}</div>`
    : '';

  const readonlyReceiptHtml = tab.mode === 'readonly' && breachFiles.length === 0 && status === 'completed' && del?.readonlyVerification === 'clean' && showRounds
    ? `<div class="wb-dlg-readonly-receipt" data-wb-dlg-readonly-receipt>
        <span class="wb-dlg-receipt-left">${SVG_SHIELD}<span><strong>只读边界完整</strong> · 本子任务未修改任何工作区文件</span></span>
        ${touchedFiles.length > 0 && !outlineOpen ? `<button type="button" class="wb-dlg-receipt-link" data-wb-dlg-open-outline>查看涉及的 ${touchedFiles.length} 个文件 ${SVG_CHEV_RIGHT}</button>` : ''}
      </div>`
    : '';

  const scrollBodyHtml = tab.loading && !tab.item
    ? '<p class="wb-dlg-empty">正在加载子会话记录…</p>'
    : showRounds
      ? `<div class="wb-dlg-rounds" data-wb-dlg-rounds>${roundsHtml}</div>${readonlyReceiptHtml}`
      : '<p class="wb-dlg-empty">子会话已创建，等待首轮输出…</p>';

  const canFollowup = Boolean(tab.item && !tab.item.workItem.archivedAt && status !== 'cancelled');
  const footerHtml = canFollowup
    ? `<form class="wb-dlg-compose" data-wb-dlg-compose data-dlg-id="${esc(tab.delegationId)}" data-child-stage-id="${esc(childStageId)}">
        <input type="text" class="wb-dlg-input" name="body" data-wb-dlg-input placeholder="直接向子任务 ${esc(info.name)} 追问或补充…" maxlength="4000"${busy ? ' disabled' : ''}>
        <button type="submit" class="btn-ink wb-dlg-send"${busy ? ' disabled' : ''}>发送</button>
      </form>`
    : '';

  let outlineHtml = '';
  if (outlineOpen) {
    const reversedRounds = [...childRounds].reverse();
    const runsHtml = reversedRounds.length > 0
      ? reversedRounds.map((r, idx) => {
          const v = extractDelegationVerdict(r.conclusion, 32);
          const dotCls = r.state === 'running'
            ? 'is-run'
            : v.tone === 'is-ok'
              ? 'is-ok'
              : v.tone === 'is-warn'
                ? 'is-warn'
                : 'is-muted';
          const shortDesc = r.state === 'running'
            ? '运行中'
            : v.badge ?? (v.summary ? v.summary.slice(0, 14) : '已完成');
          const dur = formatCompactDuration(r.durationMs);
          return `<button type="button" class="wb-dlg-outline-run${idx === 0 ? ' is-active' : ''}" data-wb-dlg-jump-round="${r.number}">
            <span class="wb-dlg-outline-run-l"><span class="wb-dlg-run-dot ${dotCls}" aria-hidden="true"></span><span class="wb-dlg-outline-run-text">#${r.number} · ${esc(shortDesc)}</span></span>
            ${dur ? `<span class="wb-dlg-outline-sub n">${esc(dur)}</span>` : ''}
          </button>`;
        }).join('')
      : '<p class="wb-dlg-outline-empty">暂无轮次记录</p>';

    const filesHtml = touchedFiles.length > 0
      ? touchedFiles.map(f => `<button type="button" class="wb-dlg-outline-file" data-file-open-path="${esc(f.path)}" title="${esc(f.path)}">
          <span class="wb-dlg-outline-file-ic" aria-hidden="true">${SVG_FILE_SM}</span>
          <span class="wb-dlg-outline-file-meta">
            <span class="wb-dlg-outline-file-top"><span class="wb-dlg-outline-file-name">${esc(f.name)}</span><span class="wb-dlg-outline-file-badge${f.action === '已改' ? ' is-edit' : ''}">${esc(f.action)}</span></span>
            ${f.dir ? `<span class="wb-dlg-outline-file-dir">${esc(f.dir)}</span>` : ''}
          </span>
        </button>`).join('')
      : '<p class="wb-dlg-outline-empty">本子任务暂未涉及具体文件</p>';

    const siblings = siblingDelegations
      .filter(s => s.id !== tab.delegationId)
      .sort(compareDelegationsByLatestActivity);
    const siblingsHtml = siblings.slice(0, 5).map(s => {
      const sInfo = agentDisplay(agents, s.targetAgentId, s.targetEngine);
      return `<button type="button" class="wb-dlg-outline-sibling" data-dlg-open="${esc(s.id)}">
        <span class="wb-dlg-outline-sibling-l"><span class="agent-engine-mark ${agentEngineClass(sInfo.engine)}" aria-hidden="true">${agentEngineIcon(sInfo.engine)}</span><span class="wb-dlg-outline-sibling-name">${esc(sInfo.name)} · ${esc(s.title)}</span></span>
        ${SVG_CHEV_RIGHT}
      </button>`;
    }).join('');

    outlineHtml = `<aside class="wb-dlg-outline" data-wb-dlg-outline aria-label="子任务大纲">
      <section class="wb-dlg-outline-sec">
        <div class="wb-dlg-outline-head"><span>执行历程</span><span class="n">${childRounds.length} 轮</span></div>
        <div class="wb-dlg-outline-list">${runsHtml}</div>
      </section>
      <section class="wb-dlg-outline-sec">
        <div class="wb-dlg-outline-head"><span>本任务涉及文件</span><span class="n">${touchedFiles.length}</span></div>
        <div class="wb-dlg-outline-list">${filesHtml}</div>
      </section>
      <section class="wb-dlg-outline-sec">
        <div class="wb-dlg-outline-head"><span>同会话协作</span></div>
        <div class="wb-dlg-outline-list">
          ${siblingsHtml}
          <button type="button" class="wb-dlg-outline-sibling is-all" data-collab-timeline-open><span>查看全部协作链路</span>${SVG_CHEV_RIGHT}</button>
        </div>
      </section>
    </aside>`;
  }

  if (del?.task && opts.inspector) {
    const content = inspector(tab, opts.inspector, busy, scrollBodyHtml, footerHtml);
    return { ...content, headHtml: content.headHtml + breachBannerHtml, approvalsHtml, outlineHtml };
  }
  return {
    headHtml: `${headerHtml}${briefHtml}${breachBannerHtml}${errorBannerHtml}`,
    scrollBodyHtml,
    approvalsHtml,
    footerHtml,
    outlineHtml,
  };
}

/**
 * CD-04：右侧分屏工作台内的「子会话透视」视图（默认 100% 单栏阅读，按需展开右侧专属子任务大纲）。
 */
export function delegationWorkbenchHtml(opts: DelegationWorkbenchRenderOptions, parts = buildDelegationWorkbenchParts(opts)): string {
  const hasOutline = Boolean(parts.outlineHtml);
  return `<div class="wb-dlg-shell${hasOutline ? ' has-outline' : ''}" data-wb-delegation="${esc(opts.tab.delegationId)}">
    <div class="wb-dlg-main">
      <div data-wb-dlg-head-slot>${parts.headHtml}</div>
      <div class="wb-dlg-scroll" data-wb-dlg-scroll tabindex="0" aria-label="子任务记录">${parts.scrollBodyHtml}</div>
      <div data-wb-dlg-approvals-slot>${parts.approvalsHtml}</div>
      <div data-wb-dlg-compose-slot>${parts.footerHtml}</div>
    </div>
    <div class="wb-dlg-outline-slot" data-wb-dlg-outline-slot${hasOutline ? '' : ' hidden'}>${parts.outlineHtml}</div>
  </div>`;
}

/** 收集当前导致停靠条阻塞的具体子任务 ID（优先使用核心返回的 blockedDelegationIds，旧核心按状态推导）。 */
function resolveBlockedDelegationIds(collab: SessionCollaborationState): string[] {
  if (collab.blockedDelegationIds?.length) return collab.blockedDelegationIds;
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const undelivered = collab.delegations.filter(d => !d.deliveredToParent && !isActiveDelegationStatus(d.status) && !d.task?.waived);
  if (collab.blockedReason === 'stop_unconfirmed') return active.filter(d => d.status === 'stop_unconfirmed').map(d => d.id);
  if (collab.blockedReason === 'rate_limited') {
    return collab.delegations
      .filter(d => d.status === 'rate_limited' || (d.status === 'failed' && d.faultKind === 'quota' && !d.deliveredToParent && !d.task?.waived && Boolean(d.task?.hold)))
      .map(d => d.id);
  }
  if (collab.blockedReason === 'consecutive_failures') {
    return undelivered.filter(d => d.status === 'failed' && d.consecutiveFailures >= 2).map(d => d.id);
  }
  return [];
}

/** 收集交付缺口下可一键放弃结案的已终态失败/挂起子任务 ID（排除安全红线与正常进行中项）。 */
function resolveDismissableFailedGapIds(collab: SessionCollaborationState): string[] {
  return collab.delegations
    .filter(d =>
      !d.task?.waived
      && d.startApprovalStatus !== 'pending'
      && (d.status === 'rate_limited' || (d.status === 'failed' && (!d.deliveredToParent || Boolean(d.task?.hold)))),
    )
    .map(d => d.id);
}

/** 计算停靠条的暂先收起指纹；不可收起的安全红线或活跃运行态返回空字符串。 */
export function collaborationDockFingerprint(collab: SessionCollaborationState | undefined): string {
  if (!collab) return '';
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const hasRunning = active.some(d => d.status === 'running' || d.status === 'queued' || d.status === 'waiting_approval');
  if (collab.blockedReason === 'stop_unconfirmed') return '';
  const chainId = collab.activeChainId ?? '';
  if (collab.blockedReason === 'consecutive_failures' || collab.blockedReason === 'rate_limited') {
    const ids = resolveBlockedDelegationIds(collab);
    const sig = ids.map(id => {
      const d = collab.delegations.find(item => item.id === id);
      return d ? `${d.id}@${d.task?.revision ?? 0}:${d.status}:${d.consecutiveFailures}` : id;
    }).join(',');
    return `dock:${collab.blockedReason}:${chainId}:${sig || collab.blockedDetail || ''}`;
  }
  if (collab.blockedReason === 'limit_reached') {
    return `dock:limit_reached:${chainId}:${collab.activeChainUsed}/${collab.activeChainLimit}`;
  }
  if (collab.blockedReason === 'loop_detected') {
    return `dock:loop_detected:${chainId}:${collab.blockedDetail ?? ''}`;
  }
  if (collab.autoResumePaused && !hasRunning) {
    const undeliveredSig = collab.delegations
      .filter(d => !d.deliveredToParent && !isActiveDelegationStatus(d.status) && !d.task?.waived)
      .map(d => `${d.id}@${d.task?.revision ?? 0}`)
      .join(',');
    return `dock:paused:${chainId}:${undeliveredSig}`;
  }
  if (!hasRunning && collab.pendingRestartNotice) {
    return `dock:restart:${collab.pendingRestartNotice}`;
  }
  return '';
}

/** 计算交付缺口条的暂先收起指纹。 */
export function deliveryGapFingerprint(collab: SessionCollaborationState | undefined): string {
  if (!collab?.deliveryGap || collab.delegations.some(d => isActiveDelegationStatus(d.status))) return '';
  const chainId = collab.activeChainId ?? '';
  const namedIds = (collab.deliveryGapDelegationIds ?? []).join(',');
  const failedSig = resolveDismissableFailedGapIds(collab)
    .map(id => {
      const d = collab.delegations.find(item => item.id === id);
      return d ? `${d.id}@${d.task?.revision ?? 0}:${d.status}` : id;
    })
    .join(',');
  return `gap:${chainId}:${collab.deliveryGap}:${namedIds}:${failedSig}`;
}

/**
 * 会话主区上方的交付缺口提示条（子任务都结束后才显示）。
 * 缺口来自未处理完的发现时，按核心给出的 deliveryGapDelegationIds 点名是哪个协作任务；
 * 支持一键放弃失败项与暂先收起至顶栏，避免长期悬停分散注意力。
 */
export function deliveryGapBarHtml(
  collab: SessionCollaborationState | undefined,
  opts: { busy?: boolean; dismissedFingerprints?: ReadonlySet<string> } = {},
): string {
  if (!collab?.deliveryGap || collab.delegations.some(d => isActiveDelegationStatus(d.status))) return '';
  const fp = deliveryGapFingerprint(collab);
  if (fp && opts.dismissedFingerprints?.has(fp)) return '';
  const busy = Boolean(opts.busy);
  const titles = (collab.deliveryGapDelegationIds ?? [])
    .map(id => collab.delegations.find(d => d.id === id)?.title)
    .filter((title): title is string => !!title);
  const named = titles.length === 0 ? '' : titles.length === 1 ? `：${titles[0]}` : `：${titles[0]} 等 ${titles.length} 项`;
  const failedIds = resolveDismissableFailedGapIds(collab);
  const abandonBtn = failedIds.length > 0
    ? `<button type="button" class="cv-gap-abandon" data-collab-dismiss="held_tasks" data-collab-dismiss-ids="${esc(failedIds.join(','))}"${busy ? ' disabled' : ''}>放弃失败项</button>`
    : '';
  const hideBtn = fp
    ? `<button type="button" class="collab-dock-close" data-collab-bar-hide="${esc(fp)}" aria-label="暂先收起至顶栏协作入口" title="暂先收起至顶栏协作入口">${SVG_CLOSE_18}</button>`
    : '';
  return `<div class="cv-gap" role="status">${esc(collab.deliveryGap + named)} <button type="button" data-collab-timeline-open>查看协作</button>${abandonBtn}${hideBtn}</div>`;
}

const DECISION_STAGE_LABELS: Record<CollaborationDecisionStage, string> = {
  assess: '研判',
  plan: '方案',
  delegate: '选人委派',
  execute: '执行调整',
  verify: '验证决策',
  deliver: '闭环收口',
  skip: '独立直通',
};

const COMPLEXITY_LABELS: Record<CollaborationComplexity, string> = {
  simple: '简单',
  moderate: '中等',
  complex: '复杂',
};

function formatDecisionClock(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * B+C 融合：右侧分屏工作台内的「自主决策与协作链路」可视化视图（与子会话透视/Diff 共享右侧工作台）。
 */
export function collaborationTimelineWorkbenchHtml(opts: {
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  parentRoundsCount: number;
  busy?: boolean;
  nowMs?: number;
  /** v5：核心支持协作认知时传入，顶部才出现「当前链路 | 协作认知」 */
  brain?: CollabBrainWorkbenchOptions;
  view?: CollabTimelineView;
}): string {
  const { collab, agents, parentAgentId, busy = false, nowMs = Date.now(), brain, view = 'timeline' } = opts;
  const modeSwitchHtml = brain ? collabTimelineModeSwitchHtml(view, brainReviewCount(brain.brain)) : '';
  if (brain && view === 'brain') {
    return `<div class="wb-tl-shell" data-wb-collab-timeline>
    <header class="wb-dlg-head wb-tl-head">${modeSwitchHtml}</header>
    ${collabBrainWorkbenchHtml(brain)}
  </div>`;
  }
  const policy = collab?.policy;
  const strategy = normalizeCollaborationStrategyUi(policy?.strategy);
  const strategyText = policy?.enabled ? collaborationStrategyLabel(strategy) : '未开启';
  const delegations = collab?.delegations ?? [];
  const decisions = collab?.decisions ?? [];
  const active = delegations.filter(d => isActiveDelegationStatus(d.status));
  /** 核心点名的、结果还卡在未处理发现上的任务 */
  const gapIds = new Set(collab?.deliveryGapDelegationIds ?? []);
  const used = collab?.activeChainUsed ?? 0;
  const limit = collab?.activeChainLimit ?? policy?.maxDelegationsPerChain ?? 6;
  const readinessLabel = !policy?.enabled
    ? '协作未开启'
    : collab?.envReady === false || collab?.pendingRestartNotice
      ? '下轮生效'
      : '本轮已就绪';
  const readinessTone = !policy?.enabled
    ? 'is-ended'
    : collab?.envReady === false || collab?.pendingRestartNotice
      ? 'is-needs-me'
      : 'is-running';

  const effectiveReviewers = policy?.enabled
    ? resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers)
    : [];
  const dispatchPreset: 'verify' | 'dual_review' = strategy === 'dual_review' ? 'dual_review' : 'verify';
  const dispatchDisabled = busy || active.length > 0 || agents.length === 0;
  const dispatchLabel = strategy === 'dual_review'
    ? '立即发起双引擎复核'
    : effectiveReviewers[0]
      ? `立即派发 ${formatReviewerBadgeLabel(effectiveReviewers[0], agents)} 校验`
      : '立即补派只读校验';

  const reviewerSummaryHtml = effectiveReviewers.length > 0
    ? `<div class="wb-tl-reviewers" data-wb-tl-reviewers>
        <span class="wb-tl-reviewers-label">指定复核模型</span>
        <div class="wb-tl-reviewers-list">${effectiveReviewers.map((spec, idx) => {
          const info = agentDisplay(agents, spec.agentId, '');
          const modelText = spec.model ? shortModelLabel(info.agent?.models ?? [], spec.model) : '默认模型';
          const focusLabel = strategy === 'dual_review' && spec.focus ? `${idx + 1} · ${spec.focus}` : '兜底校验';
          return `<span class="wb-tl-reviewer-chip"><span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span><span class="wb-tl-reviewer-focus">${esc(focusLabel)}</span><strong>${esc(info.name)}</strong><span class="n">${esc(modelText)}${spec.effort ? ` · ${esc(spec.effort)}` : ''}</span></span>`;
        }).join('')}</div>
      </div>`
    : '';

  const delegationById = new Map<string, DelegationRecord>();
  for (const d of delegations) delegationById.set(d.id, d);

  // 为每条已关联到决策节点的委派只绑一次（优先 delegate 阶段，否则按首个匹配），避免重复渲染
  const primaryDecisionForDelegation = new Map<string, string>();
  for (const dec of decisions) {
    if (!dec.delegationId || !delegationById.has(dec.delegationId)) continue;
    const prev = primaryDecisionForDelegation.get(dec.delegationId);
    if (!prev || dec.stage === 'delegate') {
      primaryDecisionForDelegation.set(dec.delegationId, dec.id);
    }
  }
  const linkedDelegationIds = new Set(primaryDecisionForDelegation.keys());

  type FlowEntry =
    | { kind: 'decision'; round: number; ts: number; order: number; node: CollaborationDecisionNode; linked?: DelegationRecord }
    | { kind: 'delegation'; round: number; ts: number; order: number; delegation: DelegationRecord };

  const entriesByRound = new Map<number, FlowEntry[]>();
  const pushEntry = (entry: FlowEntry) => {
    const bucket = entriesByRound.get(entry.round) ?? [];
    bucket.push(entry);
    entriesByRound.set(entry.round, bucket);
  };

  for (const dec of decisions) {
    const linked = dec.delegationId && primaryDecisionForDelegation.get(dec.delegationId) === dec.id
      ? delegationById.get(dec.delegationId)
      : undefined;
    const ts = Date.parse(dec.createdAt);
    pushEntry({
      kind: 'decision',
      round: dec.roundNumber || linked?.parentRoundNumber || 1,
      ts: Number.isFinite(ts) ? ts : 0,
      order: dec.seq,
      node: dec,
      linked,
    });
  }

  for (const d of delegations) {
    if (linkedDelegationIds.has(d.id)) continue;
    const ts = Date.parse(d.startedAt ?? d.finishedAt ?? d.createdAt);
    pushEntry({
      kind: 'delegation',
      round: d.parentRoundNumber,
      ts: Number.isFinite(ts) ? ts : 0,
      order: 10_000 + d.chainSeq,
      delegation: d,
    });
  }

  for (const bucket of entriesByRound.values()) {
    bucket.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.order - b.order;
    });
  }
  const roundNums = [...entriesByRound.keys()].sort((a, b) => a - b);

  const renderDelegationFoot = (d: DelegationRecord) => {
    const isActive = isActiveDelegationStatus(d.status);
    const canDiff = d.changedFilesCount > 0 || Boolean(d.readonlyBreachFiles?.length);
    const snippet = singleLineExcerpt(d.error || (isActive ? d.livePreview : d.conclusion) || delegationStatusLabel(d.status), 120);
    return `${executionHtml(d)}
      <p class="wb-tl-snippet">${esc(snippet)}</p>
      <div class="wb-tl-actions">
        <button type="button" class="dlg-card-action" data-dlg-open="${esc(d.id)}">透视子会话 ${SVG_CHEV_RIGHT}</button>
        ${canDiff ? `<button type="button" class="dlg-card-action" data-dlg-diff="${esc(d.id)}">改动（${d.changedFilesCount || d.readonlyBreachFiles?.length || 0}）${SVG_CHEV_RIGHT}</button>` : ''}
        ${isActive && !d.task ? `<button type="button" class="dlg-card-action is-danger" data-dlg-cancel="${esc(d.id)}"${busy ? ' disabled' : ''}>取消</button>` : ''}
      </div>`;
  };

  let timelineBodyHtml = '';
  if (delegations.length === 0 && decisions.length === 0) {
    timelineBodyHtml = `<div class="wb-tl-empty" data-wb-tl-empty>
      <p class="wb-tl-empty-title">${policy?.enabled ? '本会话已开启自主协作，等待主 Agent 研判与决策' : '本会话尚未触发协作子任务'}</p>
      <div class="wb-tl-empty-actions">
        <button type="button" class="btn-ink" data-collab-dispatch-preset="${dispatchPreset}"${dispatchDisabled ? ' disabled' : ''}>${esc(dispatchLabel)}</button>
      </div>
    </div>`;
  } else {
    const groupsHtml = roundNums.map(roundNum => {
      const list = entriesByRound.get(roundNum)!;
      const roundDecCount = list.filter(e => e.kind === 'decision').length;
      const roundDelCount = list.filter(e => e.kind === 'delegation' || Boolean(e.linked)).length;
      const countSummary = roundDecCount > 0 && roundDelCount > 0
        ? `${roundDecCount} 步决策 · ${roundDelCount} 项委派`
        : roundDecCount > 0
          ? `${roundDecCount} 步决策`
          : `${roundDelCount} 项委派`;

      const nodesHtml = list.map((entry, idx) => {
        const isLast = idx === list.length - 1;
        if (entry.kind === 'decision') {
          const dec = entry.node;
          const d = entry.linked;
          const dotTone = d
            ? statusToneClass(d)
            : dec.stage === 'deliver'
              ? 'is-ended'
              : dec.stage === 'skip'
                ? 'is-muted'
                : 'is-accent';
          const stageLabel = DECISION_STAGE_LABELS[dec.stage] ?? dec.stage;
          const complexityHtml = dec.complexity
            ? `<span class="wb-dec-complexity">${esc(COMPLEXITY_LABELS[dec.complexity])}</span>`
            : '';
          const rightMetaHtml = d
            ? `<div class="wb-tl-card-right">
                <span class="dlg-status-pill ${statusToneClass(d)}">${esc(d.task && gapIds.has(d.id) ? taskStatus(d) : delegationStatusLabel(d.status))}</span>
                <span class="n wb-tl-elapsed" data-dlg-elapsed="${esc(d.id)}">${esc(formatDelegationElapsed(d, nowMs))}</span>
              </div>`
            : `<span class="n wb-dec-time">${esc(formatDecisionClock(dec.createdAt))}</span>`;
          const choicesHtml = dec.agentChoices?.length
            ? `<div class="wb-dec-choices" data-wb-dec-choices>${dec.agentChoices.map(c => {
                const info = agentDisplay(agents, c.agentId, c.engine ?? '');
                const chosen = c.selected !== false;
                const modelMeta = c.model && c.model !== 'default'
                  ? shortModelLabel(info.agent?.models ?? [], c.model, c.model)
                  : '';
                const subMeta = [modelMeta, c.role].filter(Boolean).join(' · ');
                return `<div class="wb-dec-choice${chosen ? ' is-selected' : ' is-skipped'}">
                  <div class="wb-dec-choice-head">
                    <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
                    <strong class="wb-dec-choice-name">${esc(c.agentName || info.name)}</strong>
                    ${subMeta ? `<span class="wb-dec-choice-meta n">${esc(subMeta)}</span>` : ''}
                    <span class="wb-dec-choice-flag${chosen ? ' is-selected' : ''}">${chosen ? '选定' : '跳过'}</span>
                  </div>
                  <div class="wb-dec-choice-reason">${esc(c.reason)}</div>
                </div>`;
              }).join('')}</div>`
            : '';
          const evidenceHtml = dec.evidence?.length
            ? `<div class="wb-dec-evidence" data-wb-dec-evidence>${dec.evidence.map(ev => `<span class="wb-dec-ev-tag n">${esc(ev)}</span>`).join('')}</div>`
            : '';
          const linkedFootHtml = d
            ? `<div class="wb-dec-linked">${renderDelegationFoot(d)}</div>`
            : '';
          return `<div class="wb-tl-node wb-dec-node ${dotTone}" data-wb-dec-node="${esc(dec.id)}" data-wb-dec-stage="${esc(dec.stage)}"${d ? ` data-wb-tl-node="${esc(d.id)}"` : ''}>
            <div class="wb-tl-axis">
              <span class="wb-tl-dot ${dotTone}" aria-hidden="true"></span>
              ${isLast ? '' : '<span class="wb-tl-line" aria-hidden="true"></span>'}
            </div>
            <div class="wb-dec-body">
              <div class="wb-dec-head">
                <div class="wb-dec-tags">
                  <span class="wb-dec-stage${dec.source === 'model' ? ' is-model' : ''}">${esc(stageLabel)}</span>
                  ${complexityHtml}
                  ${d ? `<span class="dlg-pill ${d.mode === 'write' ? 'is-write' : 'is-readonly'}">${esc(delegationModeLabel(d.mode))}</span>` : ''}
                </div>
                ${rightMetaHtml}
              </div>
              <div class="wb-dec-title">${esc(dec.decision)}</div>
              <p class="wb-dec-rationale">${esc(dec.rationale)}</p>
              ${choicesHtml}
              ${evidenceHtml}
              ${linkedFootHtml}
            </div>
          </div>`;
        }

        const d = entry.delegation;
        const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
        const tone = statusToneClass(d);
        const elapsed = formatDelegationElapsed(d, nowMs);
        const statusText = d.task && gapIds.has(d.id) ? taskStatus(d) : delegationStatusLabel(d.status);
        return `<div class="wb-tl-node ${tone}" data-wb-tl-node="${esc(d.id)}">
          <div class="wb-tl-axis">
            <span class="wb-tl-dot ${tone}" aria-hidden="true"></span>
            ${isLast ? '' : '<span class="wb-tl-line" aria-hidden="true"></span>'}
          </div>
          <div class="wb-tl-card">
            <div class="wb-tl-card-head">
              <div class="wb-tl-card-who">
                <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
                <strong class="wb-tl-agent">${esc(info.name)}</strong>
                <span class="dlg-pill ${d.mode === 'write' ? 'is-write' : 'is-readonly'}">${esc(delegationModeLabel(d.mode))}</span>
                ${d.continuedFromRun > 0 ? `<span class="dlg-pill is-muted">复检 #${d.continuedFromRun}</span>` : ''}
              </div>
              <div class="wb-tl-card-right">
                <span class="dlg-status-pill ${tone}">${esc(statusText)}</span>
                <span class="n wb-tl-elapsed" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span>
              </div>
            </div>
            <div class="wb-tl-title">${esc(d.title)}</div>
            ${renderDelegationFoot(d)}
          </div>
        </div>`;
      }).join('');
      return `<section class="wb-tl-round" data-wb-tl-round="${roundNum}">
        <div class="wb-tl-round-head">
          <span class="wb-tl-round-badge n">第 ${roundNum} 轮</span>
          <span class="wb-tl-round-count">${esc(countSummary)}</span>
        </div>
        <div class="wb-tl-list">${nodesHtml}</div>
      </section>`;
    }).join('');
    timelineBodyHtml = `<div class="wb-tl-groups">${groupsHtml}</div>`;
  }

  const chainSummary = collab?.activeChainSummary;
  const chainSummaryHtml = chainSummary
    ? `<div class="wb-tl-chain-meta" data-wb-tl-chain-summary>全链共启动 ${chainSummary.startedCount} 次 · 全链用量 ${esc(formatChainUsage(chainSummary))}</div>`
    : '';

  const lifecycleHtml = lifecycleWorkbenchSectionHtml(collab?.lifecycle, agents);

  return `<div class="wb-tl-shell" data-wb-collab-timeline>
    <header class="wb-dlg-head wb-tl-head">
      ${modeSwitchHtml}
      <div class="wb-dlg-head-main">
        <div class="wb-dlg-title-row">
          ${modeSwitchHtml ? '' : `<span class="wb-tl-icon" aria-hidden="true">${ICONS.collab}</span>
          <strong class="wb-dlg-title">决策与协作链路</strong>`}
          <span class="dlg-status-pill ${readinessTone}">${esc(readinessLabel)}</span>
          <span class="dlg-pill is-muted">${esc(policy?.lifecycleMode === 'full_cycle' ? '全流程闭环' : strategyText)}</span>
          ${decisions.length > 0 ? `<span class="dlg-pill is-muted n">${decisions.length} 步决策</span>` : ''}
          <span class="collab-dock-quota n">${used}/${limit}</span>
        </div>
        ${chainSummaryHtml}
      </div>
      <div class="wb-dlg-head-actions">
        <button type="button" class="btn-line wb-dlg-btn" data-collab-dispatch-preset="${dispatchPreset}"${dispatchDisabled ? ' disabled' : ''}>${esc(strategy === 'dual_review' ? '补派双引擎复核' : '补派校验')}</button>
      </div>
    </header>
    ${reviewerSummaryHtml}
    <div class="wb-dlg-scroll wb-tl-scroll">${lifecycleHtml}${timelineBodyHtml}</div>
  </div>`;
}

/**
 * B+C 融合：会话顶栏右侧常驻「协作脉冲胶囊」（点击展开右侧自主决策与协作链路抽屉）。
 */
export function sessionCollabHeaderPillHtml(opts: {
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  sessionRunning: boolean;
  timelineOpen: boolean;
  nowMs?: number;
}): string {
  const { collab, agents, sessionRunning, timelineOpen, nowMs = Date.now() } = opts;
  const decisionsCount = collab?.decisions?.length ?? 0;
  if (!collab || (!collab.policy.enabled && collab.delegations.length === 0 && decisionsCount === 0)) return '';
  const delegations = collab.delegations;
  const active = delegations.filter(d => isActiveDelegationStatus(d.status));
  const needsMe = Boolean(
    collab.lifecycle?.phase === 'awaiting_plan_approval'
    || collab.pendingApprovals?.length
    || collab.blockedReason
    || delegations.some(d =>
      d.status === 'waiting_approval'
      || d.status === 'rate_limited'
      || d.status === 'stop_unconfirmed'
      || Boolean(d.task && !d.task.waived && !d.task.stopping && (d.task.hold || d.task.owner === 'user'))
      || (Boolean(d.readonlyBreachFiles?.length) && !d.deliveredToParent),
    ),
  );
  const used = collab.activeChainUsed;
  const limit = collab.activeChainLimit;
  const strategy = normalizeCollaborationStrategyUi(collab.policy.strategy);
  const strategyShort = collab.policy.lifecycleMode === 'full_cycle'
    ? lifecyclePhaseShortLabel(collab.lifecycle)
    : collaborationStrategyLabel(strategy, true);

  let tone = 'is-ended';
  let dotHtml = '<span class="collab-pill-dot is-muted" aria-hidden="true"></span>';
  let labelHtml = '';

  if (collab.lifecycle?.phase === 'awaiting_plan_approval') {
    tone = 'is-needs-me';
    dotHtml = '<span class="collab-pill-dot is-needs-me" aria-hidden="true"></span>';
    labelHtml = `<span>方案等你审批</span>`;
  } else if (needsMe) {
    tone = 'is-needs-me';
    dotHtml = '<span class="collab-pill-dot is-needs-me" aria-hidden="true"></span>';
    labelHtml = `<span>协作等你处理</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (active.length > 0) {
    tone = 'is-running';
    dotHtml = '<span class="collab-pill-dot is-running" aria-hidden="true"></span>';
    const first = active[0];
    const name = agentDisplay(agents, first.targetAgentId, first.targetEngine).name;
    const elapsed = formatDelegationElapsed(first, nowMs);
    const text = active.length > 1 ? `${active.length} 并行中` : `${name} 协作中`;
    labelHtml = `<span>${esc(text)}</span><span class="collab-pill-elapsed n" data-dlg-elapsed="${esc(first.id)}">${esc(elapsed)}</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (collab.policy.enabled && (collab.envReady === false || collab.pendingRestartNotice)) {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 下轮生效</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (delegations.length > 0) {
    tone = 'is-done';
    dotHtml = `<span class="collab-pill-check" aria-hidden="true">${SVG_CHECK}</span>`;
    labelHtml = `<span>已协作 · ${delegations.length} 次</span>`;
  } else if (decisionsCount > 0) {
    tone = 'is-done';
    dotHtml = `<span class="collab-pill-check" aria-hidden="true">${SVG_CHECK}</span>`;
    labelHtml = `<span>决策链路 · ${decisionsCount} 步</span>`;
  } else if (sessionRunning) {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 主控执行中</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 未委派</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  }

  return `<button type="button" class="session-collab-pill ${tone}${timelineOpen ? ' is-open' : ''}" data-collab-timeline-open aria-pressed="${timelineOpen ? 'true' : 'false'}" title="打开右侧自主决策与协作链路">${dotHtml}${labelHtml}</button>`;
}

export interface SessionOverviewAnchorOptions {
  open: boolean;
  collab: SessionCollaborationState | undefined;
  nativeSubagents?: readonly NativeSubagentRecord[];
  agents: readonly CockpitAgent[];
  isChildSession?: boolean;
  isGitRepo: boolean;
  workspaceMode: 'worktree' | 'local';
  branchLabel?: string;
  changes?: { additions: number; deletions: number };
  diffDisabled: boolean;
  diffLabel: string;
  diffTitle: string;
  wbDiffOpen: boolean;
  wbCollabOpen: boolean;
  busy?: boolean;
  nowMs?: number;
}

function formatNativeSubagentElapsed(sub: NativeSubagentRecord, nowMs: number): string {
  const start = sub.startedAt ? Date.parse(sub.startedAt) : NaN;
  if (!Number.isFinite(start)) return '';
  const end = sub.completedAt ? Date.parse(sub.completedAt) : nowMs;
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * 方案 B：顶栏右上角统一「工作区改动 + 协作子任务 / 原生子智能体」头像胶囊与 Codex 式速览浮层。
 * 彻底取代左侧栏的子任务嵌套行，同时将顶栏独立 `±` 改动图标一并收束入浮层。
 */
export function sessionOverviewAnchorHtml(opts: SessionOverviewAnchorOptions): string {
  const {
    open,
    collab,
    nativeSubagents: rawNativeSubagents = [],
    agents,
    isChildSession = false,
    isGitRepo,
    workspaceMode,
    branchLabel,
    changes,
    diffDisabled,
    diffLabel,
    diffTitle,
    wbDiffOpen,
    wbCollabOpen,
    busy = false,
    nowMs = Date.now(),
  } = opts;
  const delegations = isChildSession ? [] : (collab?.delegations ?? []);
  const nativeSubagents = isChildSession ? [] : rawNativeSubagents;
  const active = delegations.filter(d => isActiveDelegationStatus(d.status));
  const activeNative = nativeSubagents.filter(s => s.status === 'running');
  const totalActiveCount = active.length + activeNative.length;
  const totalSubCount = delegations.length + nativeSubagents.length;
  const needsMe = !isChildSession && Boolean(
    collab?.pendingApprovals?.length
    || collab?.blockedReason
    || delegations.some(d =>
      d.status === 'waiting_approval'
      || d.status === 'rate_limited'
      || d.status === 'stop_unconfirmed'
      || Boolean(d.task && !d.task.waived && !d.task.stopping && (d.task.hold || d.task.owner === 'user'))
      || (Boolean(d.readonlyBreachFiles?.length) && !d.deliveredToParent),
    ),
  );
  const used = collab?.activeChainUsed ?? 0;
  const limit = collab?.activeChainLimit ?? collab?.policy.maxDelegationsPerChain ?? 6;
  const strategy = normalizeCollaborationStrategyUi(collab?.policy.strategy);
  const hasChanges = Boolean(changes && (changes.additions > 0 || changes.deletions > 0));
  const collabEnabled = !isChildSession && Boolean(collab?.policy.enabled);

  // 收集去重引擎图标（最多叠放 3 个，同时涵盖跨引擎协作与原生子智能体）
  const uniqueEngines: string[] = [];
  const seenEngines = new Set<string>();
  const orderedEngines: string[] = [
    ...active.map(d => agentDisplay(agents, d.targetAgentId, d.targetEngine).engine),
    ...activeNative.map(s => s.engine),
    ...delegations.map(d => agentDisplay(agents, d.targetAgentId, d.targetEngine).engine),
    ...nativeSubagents.map(s => s.engine),
  ];
  for (const eng of orderedEngines) {
    if (seenEngines.has(eng)) continue;
    seenEngines.add(eng);
    uniqueEngines.push(eng);
    if (uniqueEngines.length >= 3) break;
  }
  const avatarStackHtml = uniqueEngines.length > 0
    ? `<span class="session-ov-avatars" aria-hidden="true">${uniqueEngines.map(eng => `<span class="session-ov-avatar"><span class="agent-engine-mark ${agentEngineClass(eng)}">${agentEngineIcon(eng)}</span></span>`).join('')}</span>`
    : '';

  // 顶栏触发器：有协作子任务或原生子智能体 → 头像胶囊；仅改动 → 精简 +N -M 胶囊；空态 → Codex 风格 [o=] 图标
  let triggerHtml = '';
  const openCls = open || wbDiffOpen || wbCollabOpen ? ' is-open' : '';
  const triggerAttrs = `data-session-overview-toggle aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}"`;
  if (needsMe) {
    triggerHtml = `<button type="button" class="session-ov-trigger is-needs-me${openCls}" ${triggerAttrs} title="协作子任务等你处理，点击查看总览">${avatarStackHtml}<span class="session-ov-dot is-needs-me" aria-hidden="true"></span><span>等你处理</span><span class="session-ov-count n">${used}/${limit}</span></button>`;
  } else if (totalActiveCount > 0) {
    const firstDlg = active[0];
    const firstNative = activeNative[0];
    const runLabel = totalActiveCount > 1
      ? `${totalActiveCount} 并行`
      : firstDlg
        ? agentDisplay(agents, firstDlg.targetAgentId, firstDlg.targetEngine).name
        : (firstNative?.role ?? '子智能体');
    const elapsed = firstDlg
      ? formatDelegationElapsed(firstDlg, nowMs)
      : firstNative
        ? formatNativeSubagentElapsed(firstNative, nowMs)
        : '';
    const elapsedAttr = firstDlg ? ` data-dlg-elapsed="${esc(firstDlg.id)}"` : '';
    triggerHtml = `<button type="button" class="session-ov-trigger is-running${openCls}" ${triggerAttrs} title="子智能体执行中，点击查看总览">${avatarStackHtml}<span class="session-ov-dot is-running" aria-hidden="true"></span><span>${esc(runLabel)}</span>${elapsed ? `<span class="session-ov-elapsed n"${elapsedAttr}>${esc(elapsed)}</span>` : ''}</button>`;
  } else if (totalSubCount > 0) {
    const idleTitle = delegations.length > 0 && nativeSubagents.length > 0
      ? `工作区改动 · ${delegations.length} 个协作子任务 · ${nativeSubagents.length} 个原生子智能体`
      : nativeSubagents.length > 0
        ? `工作区改动与 ${nativeSubagents.length} 个原生子智能体`
        : `工作区改动与 ${delegations.length} 个协作子任务`;
    const countHtml = delegations.length > 0 && nativeSubagents.length > 0
      ? `<span class="session-ov-count n">${delegations.length}<span class="session-ov-count-native">+${nativeSubagents.length}</span></span>`
      : `<span class="session-ov-count n">${totalSubCount}</span>`;
    triggerHtml = `<button type="button" class="session-ov-trigger is-avatars${openCls}" ${triggerAttrs} title="${esc(idleTitle)}">${avatarStackHtml}${countHtml}${hasChanges ? '<span class="session-ov-change-dot" aria-hidden="true"></span>' : ''}</button>`;
  } else if (hasChanges && changes) {
    triggerHtml = `<button type="button" class="session-ov-trigger is-diff${openCls}" ${triggerAttrs} title="${esc(diffTitle)}">${SVG_BRANCH_SM}<span class="session-ov-trigger-stats n"><span class="is-add">+${changes.additions}</span><span class="is-del">−${changes.deletions}</span></span>${collabEnabled ? '<span class="session-ov-dot is-ready" aria-hidden="true"></span>' : ''}</button>`;
  } else {
    triggerHtml = `<button type="button" class="session-head-icon-btn session-ov-icon-btn${openCls}" ${triggerAttrs} aria-label="工作区改动与协作子任务" title="工作区改动与协作子任务">${SVG_OVERVIEW_LIST}${collabEnabled ? '<span class="session-head-dot is-ready" aria-hidden="true"></span>' : ''}</button>`;
  }

  // 浮层上段：工作区更改（完整保留 data-session-diff-open 语义与禁用态）
  const branchDisplay = !isGitRepo
    ? '非 Git 目录'
    : branchLabel?.trim() || (workspaceMode === 'worktree' ? '独立工作树' : '本地工作区');
  const diffStatsHtml = !isGitRepo
    ? '<span class="is-zero">—</span>'
    : changes
      ? `<span class="is-add">+${changes.additions}</span><span class="is-del">−${changes.deletions}</span>`
      : '<span class="is-zero">+0 −0</span>';
  const diffSectionHtml = `<div class="session-ov-sec" data-session-ov-section="diff"><button type="button" class="session-ov-diff-btn${wbDiffOpen ? ' is-active' : ''}" data-session-diff-open aria-label="${esc(diffLabel)}" title="${esc(diffTitle)}"${diffDisabled ? ' disabled' : ''}><span class="session-ov-sec-head"><span>工作区改动</span><span class="session-ov-link-cue">${isGitRepo ? '查看 Diff ›' : '不可用'}</span></span><span class="session-ov-diff-row"><span class="session-ov-diff-branch">${SVG_BRANCH_SM}<span class="session-ov-diff-name">${esc(branchDisplay)}</span></span><span class="session-ov-diff-stats n">${diffStatsHtml}</span></span></button></div>`;

  // 浮层下段：协作子任务与原生子智能体分栏展示，避免混在同一列表里
  let collabSectionHtml = '';
  let nativeSectionHtml = '';
  let footerHtml = '';
  if (!isChildSession) {
    const sorted = [...delegations].sort(compareDelegationsByLatestActivity);
    const nativeActivityTs = (sub: NativeSubagentRecord): number => {
      const ts = Date.parse(sub.lastActivityAt ?? sub.completedAt ?? sub.startedAt ?? '');
      return Number.isFinite(ts) ? ts : 0;
    };
    const sortedNative = [...nativeSubagents].sort((a, b) => {
      const aAct = a.status === 'running' ? 0 : 1;
      const bAct = b.status === 'running' ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return nativeActivityTs(b) - nativeActivityTs(a);
    });
    const dlgRowsHtml = sorted.map(d => {
      const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const isAct = isActiveDelegationStatus(d.status);
      const elapsed = formatDelegationElapsed(d, nowMs);
      const verdict = !isAct && d.status === 'completed' ? extractDelegationVerdict(d.conclusion, 40) : undefined;
      let stHtml = '';
      if (d.readonlyBreachFiles?.length) {
        stHtml = '<span class="session-ov-st is-needs-me"><span class="session-ov-dot is-needs-me"></span>越权</span>';
      } else if (d.task) {
        const label = taskStatus(d);
        if (d.task.waived) {
          stHtml = `<span class="session-ov-st is-ended">${esc(label)}</span>`;
        } else if (d.task.owner === 'user' || (!d.task.stopping && d.task.hold) || d.startApprovalStatus === 'pending' || d.status === 'waiting_approval' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed') {
          stHtml = `<span class="session-ov-st is-needs-me"><span class="session-ov-dot is-needs-me"></span>${esc(label)}</span>`;
        } else if (d.status === 'queued' || d.status === 'running') {
          stHtml = `<span class="session-ov-st is-running n"><span class="session-ov-dot is-running"></span><span data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span></span>`;
        } else if (d.status === 'failed') {
          stHtml = `<span class="session-ov-st is-failed">${esc(label)}</span>`;
        } else if (d.status === 'completed') {
          const ok = label === '已处理';
          stHtml = `<span class="session-ov-st ${ok ? 'is-ok' : 'is-ended'}">${ok ? SVG_CHECK : ''}<span>${esc(label)}</span></span>`;
        } else {
          stHtml = `<span class="session-ov-st is-ended">${esc(label)}</span>`;
        }
      } else if (d.status === 'queued' || d.status === 'running') {
        stHtml = `<span class="session-ov-st is-running n"><span class="session-ov-dot is-running"></span><span data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span></span>`;
      } else if (d.status === 'waiting_approval' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed') {
        stHtml = `<span class="session-ov-st is-needs-me"><span class="session-ov-dot is-needs-me"></span>${esc(delegationStatusLabel(d.status))}</span>`;
      } else if (d.status === 'failed') {
        stHtml = '<span class="session-ov-st is-failed">失败</span>';
      } else if (verdict?.badge) {
        const ic = verdict.tone === 'is-ok' ? SVG_CHECK : '<span class="session-ov-dot is-warn"></span>';
        stHtml = `<span class="session-ov-st ${verdict.tone ?? 'is-ended'}">${ic}<span>${esc(verdict.badge)}</span></span>`;
      } else if (d.status === 'completed') {
        stHtml = `<span class="session-ov-st is-ok">${SVG_CHECK}<span>完成</span></span>`;
      } else {
        stHtml = `<span class="session-ov-st is-ended">${esc(delegationStatusLabel(d.status))}</span>`;
      }
      const titleLabel = d.continuedFromRun > 0 ? `${d.title} · 复检 #${d.continuedFromRun}` : d.title;
      return `<button type="button" class="session-ov-sub-item" data-dlg-open="${esc(d.id)}" title="${esc(`${info.name} · ${titleLabel}`)}">
        <span class="session-ov-sub-l"><span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span><span class="session-ov-sub-title">${esc(titleLabel)}</span></span>
        ${stHtml}
      </button>`;
    }).join('');
    const nativeRowsHtml = sortedNative.map(sub => {
      const isAct = sub.status === 'running';
      const elapsed = formatNativeSubagentElapsed(sub, nowMs);
      let stHtml = '';
      if (isAct) {
        stHtml = `<span class="session-ov-st is-running n"><span class="session-ov-dot is-running"></span><span>${esc(elapsed || '运行中')}</span></span>`;
      } else if (sub.status === 'failed') {
        stHtml = '<span class="session-ov-st is-failed">失败</span>';
      } else if (sub.status === 'cancelled') {
        stHtml = '<span class="session-ov-st is-ended">已中止</span>';
      } else {
        stHtml = `<span class="session-ov-st is-ok">${SVG_CHECK}<span>完成</span></span>`;
      }
      const activityLine = isAct
        ? (sub.liveActivity || '正在分析…')
        : (sub.liveActivity || (sub.toolCallCount ? `${sub.toolCallCount} 次调用` : ''));
      const displayTitle = sub.role && sub.role !== sub.title ? sub.role : sub.title;
      return `<button type="button" class="session-ov-sub-item is-native" data-native-subagent-open="${esc(sub.id)}" title="${esc(`${sub.role} · ${sub.title}`)}">
        <span class="session-ov-sub-l">
          <span class="agent-engine-mark ${agentEngineClass(sub.engine)}" aria-hidden="true">${agentEngineIcon(sub.engine)}</span>
          <span class="session-ov-sub-copy">
            <span class="session-ov-sub-title-row"><span class="session-ov-sub-title">${esc(displayTitle)}</span>${sub.typeName && sub.typeName !== displayTitle ? `<span class="session-ov-sub-tag">${esc(sub.typeName)}</span>` : ''}</span>
            ${activityLine ? `<span class="session-ov-sub-activity">${esc(activityLine)}</span>` : ''}
          </span>
        </span>
        ${stHtml}
      </button>`;
    }).join('');

    const showCollabSection = delegations.length > 0 || collabEnabled || nativeSubagents.length === 0;
    if (showCollabSection) {
      const collabListHtml = dlgRowsHtml
        ? `<div class="session-ov-sub-list">${dlgRowsHtml}</div>`
        : `<p class="session-ov-empty">${collabEnabled ? (collab?.envReady === false ? '策略已开启，将在下轮生效' : `已开启${esc(collaborationStrategyLabel(strategy))}，当前 0 个子任务`) : '本会话暂无协作子任务'}</p>`;
      const collabCountMeta = delegations.length > 0
        ? `${used}/${limit}`
        : collabEnabled
          ? collaborationStrategyLabel(strategy, true)
          : '0';
      collabSectionHtml = `<div class="session-ov-sec" data-session-ov-section="delegations">
        <div class="session-ov-sec-head"><span class="session-ov-sec-title">${SVG_COLLAB_SM}<span>协作子任务</span></span><span class="n">${esc(collabCountMeta)}</span></div>
        ${collabListHtml}
      </div>`;
    }

    if (nativeSubagents.length > 0) {
      const nativeCountMeta = activeNative.length > 0
        ? `${activeNative.length} 运行中 / ${nativeSubagents.length}`
        : `${nativeSubagents.length} 个`;
      nativeSectionHtml = `<div class="session-ov-sec is-native-sec" data-session-ov-section="native-subagents">
        <div class="session-ov-sec-head"><span class="session-ov-sec-title">${SVG_SUBAGENT_SM}<span>原生子智能体</span></span><span class="n">${esc(nativeCountMeta)}</span></div>
        <div class="session-ov-sub-list">${nativeRowsHtml}</div>
      </div>`;
    }

    const dispatchPreset: 'verify' | 'dual_review' = strategy === 'dual_review' ? 'dual_review' : 'verify';
    const dispatchDisabled = busy || active.length > 0 || agents.length === 0;
    footerHtml = `<div class="session-ov-foot">
      <button type="button" class="session-ov-foot-btn is-muted" data-collab-dispatch-preset="${dispatchPreset}"${dispatchDisabled ? ' disabled' : ''}>+ ${strategy === 'dual_review' ? '双引擎复核' : '补派校验'}</button>
      <button type="button" class="session-ov-foot-btn is-accent" data-collab-timeline-open aria-pressed="${wbCollabOpen ? 'true' : 'false'}"><span>在右侧展开链路</span>${SVG_CHEV_RIGHT}</button>
    </div>`;
  }

  return `<span class="session-overview-anchor" data-session-overview-anchor>
    ${triggerHtml}
    <div class="session-ov-popover" data-session-overview-popover role="dialog" aria-label="工作区改动、协作子任务与原生子智能体"${open ? '' : ' hidden'}>
      ${diffSectionHtml}
      ${collabSectionHtml}
      ${nativeSectionHtml}
      ${footerHtml}
    </div>
  </span>`;
}

/** 右侧分屏工作台：原生子智能体只读透视面板（展示实时活动、最近工具步骤与结论摘要） */
export function nativeSubagentWorkbenchHtml(sub: NativeSubagentRecord, nowMs = Date.now()): string {
  const isAct = sub.status === 'running';
  const tone = isAct ? 'is-running' : sub.status === 'failed' ? 'is-failed' : sub.status === 'cancelled' ? 'is-ended' : 'is-ok';
  const statusLabel = isAct ? '运行中' : sub.status === 'failed' ? '失败' : sub.status === 'cancelled' ? '已中止' : '已完成';
  const elapsed = formatNativeSubagentElapsed(sub, nowMs);
  const steps = sub.recentSteps ?? [];
  const stepsHtml = steps.length
    ? `<div class="wb-native-sub-sec">
        <div class="wb-native-sub-sec-head"><span>执行轨迹</span><span class="n">${sub.toolCallCount ?? steps.length} 步</span></div>
        <ol class="wb-native-sub-steps">${steps.map(step => {
          const stCls = step.status === 'running' ? 'is-running' : step.status === 'failed' ? 'is-failed' : 'is-ok';
          const stText = step.status === 'running' ? '进行中' : step.status === 'failed' ? '失败' : '完成';
          return `<li class="wb-native-sub-step ${stCls}"><span class="wb-native-sub-dot" aria-hidden="true"></span><span class="wb-native-sub-step-name">${esc(step.name)}</span><span class="wb-native-sub-step-st">${stText}</span></li>`;
        }).join('')}</ol>
      </div>`
    : `<p class="wb-native-sub-empty">${isAct ? '子智能体正在启动或思考中，工具步骤将自动同步…' : '暂无记录到的工具步骤。'}</p>`;
  const summaryHtml = sub.resultSummary
    ? `<div class="wb-native-sub-sec">
        <div class="wb-native-sub-sec-head"><span>输出摘要</span></div>
        <pre class="wb-native-sub-summary"><code>${esc(sub.resultSummary)}</code></pre>
      </div>`
    : '';
  return `<div class="wb-dlg-shell wb-native-sub-shell" data-wb-native-subagent="${esc(sub.id)}">
    <header class="wb-dlg-head">
      <div class="wb-dlg-head-main">
        <div class="wb-dlg-title-row">
          <span class="agent-engine-mark ${agentEngineClass(sub.engine)}" aria-hidden="true">${agentEngineIcon(sub.engine)}</span>
          <strong class="wb-dlg-title">${esc(sub.role)}</strong>
          ${sub.typeName && sub.typeName !== sub.role ? `<span class="dlg-pill is-muted">${esc(sub.typeName)}</span>` : ''}
          ${sub.model ? `<span class="dlg-pill is-muted n">${esc(sub.model)}</span>` : ''}
          <span class="dlg-pill is-muted">原生子智能体 · 第 ${sub.roundNumber} 轮</span>
        </div>
        <p class="wb-native-sub-task">${esc(sub.title)}</p>
      </div>
      <div class="wb-dlg-head-right">
        <span class="dlg-status-pill ${tone}">${statusLabel}</span>
        ${elapsed ? `<span class="n wb-tl-elapsed">${esc(elapsed)}</span>` : ''}
      </div>
    </header>
    <div class="wb-native-sub-body">
      ${isAct && sub.liveActivity ? `<div class="wb-native-sub-live" role="status"><span class="session-ov-dot is-running" aria-hidden="true"></span><span>当前进展：${esc(sub.liveActivity)}</span></div>` : ''}
      ${stepsHtml}
      ${summaryHtml}
    </div>
  </div>`;
}

/**
 * B+C 融合：单轮工序进度条 + 漏检兜底告警 + 单引擎独立完成回执。
 */
export function roundCollaborationStepperHtml(opts: {
  round: SessionRound;
  delegations: readonly DelegationRecord[];
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  parentAgentName: string;
  isCallbackRound: boolean;
  isLatestRound: boolean;
  dismissed?: boolean;
  busy?: boolean;
  nowMs?: number;
}): string {
  const {
    round,
    delegations,
    collab,
    agents,
    parentAgentId,
    parentAgentName,
    isCallbackRound,
    isLatestRound,
    dismissed = false,
    busy = false,
    nowMs = Date.now(),
  } = opts;
  const strategy = normalizeCollaborationStrategyUi(collab?.policy.strategy);
  const parentDur = formatCompactDuration(round.durationMs);

  // Case 1: 本轮存在实际委派记录 → 渲染紧凑单行工序进度条（历史轮与当前轮均忠实展示真实协作记录）
  if (delegations.length > 0) {
    const anyActive = delegations.some(d => isActiveDelegationStatus(d.status));
    const allDone = !anyActive && delegations.every(d => d.status === 'completed');
    const stepNodes = delegations.map(d => {
      const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const tone = statusToneClass(d);
      const elapsed = formatDelegationElapsed(d, nowMs);
      const badgeText = `${info.name} · ${delegationModelText(d)}`;
      const recheck = d.continuedFromRun > 0 ? ` · 复检 #${d.continuedFromRun}` : '';
      const iconHtml = isActiveDelegationStatus(d.status)
        ? '<span class="collab-pill-dot is-running" aria-hidden="true"></span>'
        : d.status === 'completed'
          ? SVG_CHECK
          : SVG_ALERT;
      return `<button type="button" class="collab-step-node ${tone}" data-dlg-open="${esc(d.id)}" title="在右侧透视 ${esc(d.title)}">${iconHtml}<span>${esc(badgeText)}${esc(recheck)}</span><span class="n collab-step-time" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span></button>`;
    }).join('<span class="collab-step-plus" aria-hidden="true">+</span>');

    const deliverCls = allDone ? 'is-done' : 'is-pending';
    return `<div class="collab-round-stepper" data-collab-round-stepper="${round.number}">
      <div class="collab-stepper-track">
        <span class="collab-step-node is-done">${SVG_CHECK}<span>${esc(parentAgentName)}${parentDur ? ` · ${esc(parentDur)}` : ''}</span></span>
        <span class="collab-step-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
        ${stepNodes}
        <span class="collab-step-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
        <span class="collab-step-node ${deliverCls}">${allDone ? SVG_CHECK : ''}<span>${allDone ? '已回传' : '待回传'}</span></span>
      </div>
    </div>`;
  }

  // Case 2: 历史轮（非最新一轮）若 0 委派，绝不往对话流里插入提示，保持历史记录干净
  if (!isLatestRound || dismissed) return '';

  // 仅在「显式锁定持续每轮（strategyScope === 'session'）且环境已就绪且最新轮已正常结算」时渲染克制单行补派尾注；
  // 默认「仅本轮（turn）」与「按需自主（auto）」绝不在主对话流插入漏检噪音条（CD2-02）
  const settled = round.state === 'review' || round.state === 'waiting' || round.state === 'question';
  const effectiveScope = normalizeCollaborationStrategyScopeUi(collab?.policy.strategyScope, 'session');
  if (
    !collab?.policy.enabled
    || (strategy !== 'verify' && strategy !== 'dual_review')
    || effectiveScope !== 'session'
    || collab.envReady === false
    || !settled
    || isCallbackRound
    || !round.conclusion?.trim()
  ) {
    return '';
  }

  // 保守判定：必须存在有效的策略激活时间戳，且本轮发起时间不早于该激活时间，避免旧会话或会中刚开启策略时误报
  const activatedAt = collab.policy.strategyActivatedAt;
  const roundStartAt = round.inputs[0]?.at;
  if (!activatedAt || !roundStartAt) return '';
  const activatedMs = Date.parse(activatedAt);
  const roundStartMs = Date.parse(roundStartAt);
  if (!Number.isFinite(activatedMs) || !Number.isFinite(roundStartMs) || roundStartMs < activatedMs) {
    return '';
  }

  const effectiveReviewers = resolveEffectiveReviewers(agents, parentAgentId, strategy, collab.policy.reviewers);
  const activeAny = collab.delegations.some(d => isActiveDelegationStatus(d.status));
  const disabled = busy || activeAny || agents.length === 0;
  const fullSummary = effectiveReviewers.length > 0
    ? effectiveReviewers.map(r => formatReviewerBadgeLabel(r, agents)).join(' + ')
    : (strategy === 'dual_review' ? '双引擎' : '兜底校验');
  const firstSpec = effectiveReviewers[0];
  const firstInfo = firstSpec ? agentDisplay(agents, firstSpec.agentId, '') : undefined;
  const firstCompactModel = firstSpec ? compactReviewerModelName(firstInfo?.agent?.models ?? [], firstSpec.model) : '';
  const compactTarget = firstSpec && firstInfo
    ? [firstCompactModel || firstInfo.name, firstSpec.effort].filter(Boolean).join(' · ')
    : '校验';
  const btnLabel = strategy === 'dual_review'
    ? '补派双引擎复核'
    : `补派 ${compactTarget}`;

  return `<div class="collab-missed-inline" data-collab-round-missed="${round.number}" role="status">
    <span class="collab-missed-msg">${SVG_ALERT}<span>本轮未触发${esc(collaborationStrategyLabel(strategy))}</span></span>
    <span class="collab-missed-actions">
      <button type="button" class="collab-missed-dispatch" data-collab-dispatch-preset="${strategy}" data-collab-dispatch-round="${round.number}" title="${esc(`补派目标：${fullSummary}`)}"${disabled ? ' disabled' : ''}><span>${esc(btnLabel)}</span>${SVG_CHEV_RIGHT}</button>
      <button type="button" class="collab-missed-dismiss" data-collab-dismiss-missed="${round.number}" aria-label="忽略本轮提示" title="忽略本轮提示">${SVG_CLOSE_SM}</button>
    </span>
  </div>`;
}

/**
 * 主对话流中的轻量「协作回传」分隔线（单行细线，不打断阅读流，点开可查看完整回传正文）。
 */
export function collabCallbackInputHtml(opts: {
  msgKey: string;
  headline: string;
  rawText: string;
  expanded: boolean;
}): string {
  const { msgKey, headline, rawText, expanded } = opts;
  return `<div class="collab-callback-row" data-user-row="${esc(msgKey)}" data-collab-callback-row>
    <details class="collab-callback-node" data-collab-callback="${esc(msgKey)}"${expanded ? ' open' : ''}>
      <summary class="collab-callback-summary">
        <span class="collab-callback-inner">
          <span class="collab-callback-icon" aria-hidden="true">${SVG_RETURN}</span>
          <span class="collab-callback-title">${esc(headline)}</span>
          <span class="collab-callback-cue">查看回传 ${SVG_CHEV_DOWN}</span>
        </span>
      </summary>
      <pre class="collab-callback-body">${esc(rawText)}</pre>
    </details>
  </div>`;
}

/**
 * 主对话流中的统一轻量协作卡片（单条直接扁平卡片，2-3 条并行同容器细线分隔，零叠框、零原始 Markdown 符号）。
 */
export function delegationFeedCardsHtml(
  delegations: readonly DelegationRecord[],
  agents: readonly CockpitAgent[],
  opts: {
    activeDelegationId?: string;
    expandedConclusionIds?: ReadonlySet<string>;
    expandedActivityIds?: ReadonlySet<string>;
    busy?: boolean;
    nowMs?: number;
    renderMarkdown?: (md: string) => string;
  } = {},
): string {
  if (!delegations.length) return '';
  const nowMs = opts.nowMs ?? Date.now();
  const busy = Boolean(opts.busy);

  const renderSingleCard = (d: DelegationRecord, inGroup = false): string => {
    const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
    const tone = statusToneClass(d);
    const isActive = isActiveDelegationStatus(d.status);
    const isSelected = opts.activeDelegationId === d.id;
    const elapsed = formatDelegationElapsed(d, nowMs);
    const modeText = delegationModeLabel(d.mode);
    const breachCount = d.readonlyBreachFiles?.length ?? 0;
    const hasDiff = d.changedFilesCount > 0 || breachCount > 0;
    const canReassign = d.status === 'rate_limited' || d.status === 'failed';
    const otherAgents = canReassign ? agents.filter(a => a.id !== d.targetAgentId) : [];

    const verdictInfo = !isActive && d.status === 'completed' && d.conclusion
      ? extractDelegationVerdict(d.conclusion, 150)
      : undefined;

    // 右侧轻量语义状态（不堆重胶囊）
    let statusHtml: string;
    if (breachCount > 0) {
      statusHtml = `<span class="dlg-verdict is-needs-me"><span class="dlg-verdict-dot" aria-hidden="true"></span>只读越权</span>`;
    } else if (d.status === 'running' || d.status === 'queued') {
      statusHtml = `<span class="dlg-verdict is-running"><span class="dlg-verdict-dot" aria-hidden="true"></span>${esc(delegationStatusLabel(d.status))}</span>`;
    } else if (d.status === 'waiting_approval' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed') {
      statusHtml = `<span class="dlg-verdict is-needs-me"><span class="dlg-verdict-dot" aria-hidden="true"></span>${esc(delegationStatusLabel(d.status))}</span>`;
    } else if (d.status === 'failed') {
      statusHtml = `<span class="dlg-verdict is-failed"><span class="dlg-verdict-dot" aria-hidden="true"></span>失败</span>`;
    } else if (verdictInfo?.badge) {
      const iconHtml = verdictInfo.tone === 'is-ok' ? SVG_CHECK : '<span class="dlg-verdict-dot" aria-hidden="true"></span>';
      statusHtml = `<span class="dlg-verdict ${verdictInfo.tone ?? 'is-ended'}">${iconHtml}<span>${esc(verdictInfo.badge)}</span></span>`;
    } else if (d.status === 'completed') {
      statusHtml = `<span class="dlg-verdict is-ended">${SVG_CHECK}<span>已完成</span></span>`;
    } else {
      statusHtml = `<span class="dlg-verdict is-ended">${esc(delegationStatusLabel(d.status))}</span>`;
    }

    if (d.task && !breachCount) statusHtml = `<span class="dlg-verdict ${d.task.hold || d.startApprovalStatus === 'pending' ? 'is-needs-me' : tone}">${esc(taskStatus(d))}</span>`;
    const recheckHtml = d.continuedFromRun > 0
      ? `<span class="dlg-recheck-tag n" title="${esc(`第 ${d.continuedFromRun} 次复检 · ${d.title}`)}">复检 #${d.continuedFromRun}</span>`
      : '';

    let bodyHtml = executionHtml(d, info);
    if (d.task) bodyHtml += taskNote(d);
    if (d.triggerReason?.trim()) {
      bodyHtml += `<p class="dlg-card-reason" title="${esc(d.triggerReason)}">介入契机：${esc(singleLineExcerpt(d.triggerReason, 120))}</p>`;
    }
    if (breachCount > 0) {
      bodyHtml += `<div class="dlg-card-breach" role="alert">只读越权：修改了 ${breachCount} 个文件（${esc(d.readonlyBreachFiles!.slice(0, 3).join('、'))}${breachCount > 3 ? '…' : ''}）</div>`;
    }
    if (d.status === 'failed' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed') {
      if (d.error) bodyHtml += `<p class="dlg-card-error">${esc(singleLineExcerpt(d.error, 180))}</p>`;
    } else if (isActive) {
      bodyHtml += `<p class="dlg-card-preview" data-dlg-preview="${esc(d.id)}">${esc(stripMarkdownForExcerpt(d.livePreview, 150))}</p>`;
    } else if (d.conclusion) {
      const expanded = Boolean(opts.expandedConclusionIds?.has(d.id));
      const excerpt = verdictInfo?.summary || stripMarkdownForExcerpt(d.conclusion, 150);
      const needsToggle = d.conclusion.trim().length > 140 || d.conclusion.includes('\n');
      const fullContentHtml = opts.renderMarkdown
        ? `<div class="dlg-card-conclusion-md session-markdown">${opts.renderMarkdown(d.conclusion)}</div>`
        : `<pre class="dlg-card-conclusion-full">${esc(d.conclusion)}</pre>`;
      bodyHtml += needsToggle
        ? `<details class="dlg-card-conclusion" data-dlg-conclusion="${esc(d.id)}"${expanded ? ' open' : ''}><summary><span class="dlg-card-summary-text">${esc(excerpt)}</span></summary>${fullContentHtml}</details>`
        : `<p class="dlg-card-summary">${esc(excerpt)}</p>`;
    }

    const extraActions: string[] = [];
    const check = providerAction(d, busy);
    if (check) extraActions.push(check);
    if (hasDiff) {
      extraActions.push(`<button type="button" class="dlg-card-action" data-dlg-diff="${esc(d.id)}">查看改动（${d.changedFilesCount || breachCount}）›</button>`);
    }
    if (d.task) {
      const controls = inlineControls(d, busy);
      if (controls) extraActions.push(controls);
    } else if (isActive) {
      extraActions.push(`<button type="button" class="dlg-card-action is-danger" data-dlg-cancel="${esc(d.id)}"${busy ? ' disabled' : ''}>取消</button>`);
    }
    if (!d.task && canReassign && otherAgents.length > 0) {
      extraActions.push(
        `<span class="dlg-reassign-group">${otherAgents.slice(0, 2).map(a =>
          `<button type="button" class="dlg-card-action is-accent" data-dlg-reassign="${esc(d.id)}" data-dlg-target="${esc(a.id)}"${busy ? ' disabled' : ''}>改派 ${esc(a.name)}</button>`,
        ).join('')}</span>`,
      );
    }

    const inspect = `<button type="button" class="dlg-inspect-btn"  data-dlg-open="${esc(d.id)}" aria-expanded="${isSelected}" title="${isSelected ? '收起透视' : '在右侧透视子任务详情'}"><span>${isSelected ? '收起透视' : '透视'}</span>${SVG_CHEV_RIGHT}</button>`;
    const needsAttention = breachCount || d.startApprovalStatus === 'pending' || d.task?.hold || d.task?.stopping
      || d.status === 'failed' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed'
      || d.readonlyVerification === 'unverifiable' || verdictInfo?.tone === 'is-warn' || d.error;
    if (!needsAttention) {
      return `<div class="dlg-card dlg-activity ${tone}${inGroup ? ' is-in-group' : ''}${isSelected ? ' is-selected' : ''}" data-dlg-card="${esc(d.id)}" data-dlg-status="${esc(d.status)}">
        <details data-dlg-activity="${esc(d.id)}"${opts.expandedActivityIds?.has(d.id) ? ' open' : ''}>
          <summary title="${esc(d.title)}">
            <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
            <span class="dlg-activity-agent">${esc(info.name)}</span>
            <span class="dlg-activity-title">${esc(d.title)}</span>
            ${statusHtml}${SVG_CHEV_RIGHT}
          </summary>
          <div class="dlg-activity-detail"><span class="dlg-card-meta">${esc(modeText)} · <span data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span></span>${recheckHtml}
            ${bodyHtml}${extraActions.length ? `<div class="dlg-card-foot">${extraActions.join('')}</div>` : ''}
          </div>
        </details>${inspect}
      </div>`;
    }
    return `<div class="dlg-card ${tone}${inGroup ? ' is-in-group' : ''}${isSelected ? ' is-selected' : ''}" data-dlg-card="${esc(d.id)}" data-dlg-status="${esc(d.status)}">
      <div class="dlg-card-head">
        <div class="dlg-card-who" title="${esc(d.title)}">
          <strong class="dlg-card-title">${esc(d.title)}</strong>
          <span class="dlg-card-meta">${esc(modeText)}</span>
          ${recheckHtml}
        </div>
        <div class="dlg-card-right">
          ${statusHtml}
          <span class="dlg-card-elapsed n" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span>
          ${inspect}
        </div>
      </div>
      ${bodyHtml}
      ${extraActions.length ? `<div class="dlg-card-foot">${extraActions.join('')}</div>` : ''}
    </div>`;
  };

  const roundGroups: DelegationRecord[][] = [];
  const roundGroupIndex = new Map<string, number>();
  for (const d of delegations) {
    const groupKey = `${d.parentAttempt}:${d.parentRoundNumber}:${d.chainId}`;
    const existingIdx = roundGroupIndex.get(groupKey);
    if (existingIdx !== undefined) {
      roundGroups[existingIdx].push(d);
    } else {
      roundGroupIndex.set(groupKey, roundGroups.length);
      roundGroups.push([d]);
    }
  }
  return roundGroups.map(group => {
    if (group.length >= 2) {
      const doneCount = group.filter(d => !isActiveDelegationStatus(d.status)).length;
      return `<div class="dlg-parallel-group" data-dlg-parallel-group>
      <div class="dlg-parallel-head">
        <span class="dlg-parallel-title">并行协作 · ${doneCount}/${group.length} 已完成</span>
      </div>
      <div class="dlg-parallel-list">${group.map(d => renderSingleCard(d, true)).join('')}</div>
    </div>`;
    }
    return `<div class="dlg-single-wrap">${renderSingleCard(group[0], false)}</div>`;
  }).join('');
}

/**
 * CD-05：输入框上方轻量化协作停靠条（Collaboration Dock Bar）。
 * 仅在活跃运行 / 暂停续跑 / 阻塞 / 待生效提醒时显示，静止零占位；
 * 异常终止态提供真实闭环的「查看/改派」「放弃并继续 / 不再委派 / 停止复检」与「× 暂先收起至顶栏」，杜绝死按钮与注意力劫持。
 */
export function collaborationDockBarHtml(
  collab: SessionCollaborationState | undefined,
  agents: readonly CockpitAgent[],
  opts: { busy?: boolean; nowMs?: number; dismissedFingerprints?: ReadonlySet<string> } = {},
): string {
  if (!collab) return '';
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const undelivered = collab.delegations.filter(d => !d.deliveredToParent && !isActiveDelegationStatus(d.status) && !d.task?.waived);
  if (collab.policy.version === 3 && !collab.blockedReason && !collab.autoResumePaused && !collab.pendingRestartNotice) return '';
  const show = Boolean(
    active.length > 0
    || collab.waitingForDelegations
    || collab.autoResumePaused
    || collab.blockedReason
    || collab.pendingRestartNotice,
  );
  if (!show) return '';

  const fp = collaborationDockFingerprint(collab);
  if (fp && opts.dismissedFingerprints?.has(fp)) return '';

  const busy = Boolean(opts.busy);
  const nowMs = opts.nowMs ?? Date.now();
  const blockedIds = resolveBlockedDelegationIds(collab);
  const primaryBlockedId = blockedIds[0];
  const toneClass = collab.blockedReason
    ? (collab.blockedReason === 'stop_unconfirmed' || collab.blockedReason === 'loop_detected'
      ? 'is-needs-me'
      : collab.blockedReason === 'limit_reached'
        ? 'is-ended'
        : 'is-failed')
    : active.length > 0
      ? 'is-running'
      : 'is-ended';

  let summaryHtml = '';
  if (collab.blockedReason) {
    summaryHtml = esc(collab.blockedDetail || '协作已暂停，等待你的决定');
  } else if (collab.autoResumePaused) {
    summaryHtml = esc(
      undelivered.length > 0
        ? `自动续跑已暂停 · ${undelivered.length} 个子任务结果已就绪`
        : '自动续跑已暂停 · 子任务结束后不会自动唤醒主 Agent',
    );
  } else if (active.length > 0) {
    const names = active.map(d => {
      const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      return d.execution || d.targetModel ? `${info.name}（${delegationModelText(d)}）` : info.name;
    }).join('、');
    const firstElapsed = formatDelegationElapsed(active[0], nowMs);
    summaryHtml = `等待子任务 ${esc(names)}（${active.length} 个运行中 · <span class="n" data-collab-dock-elapsed="${esc(active[0].id)}">${esc(firstElapsed)}</span>）`;
  } else if (collab.pendingRestartNotice) {
    summaryHtml = esc(collab.pendingRestartNotice);
  } else {
    summaryHtml = '等待子任务结果回传…';
  }

  const quotaChip = `<span class="collab-dock-quota n" title="本次协作链已委派次数 / 上限">${collab.activeChainUsed}/${collab.activeChainLimit}</span>`;
  const dismissIdsAttr = blockedIds.length ? ` data-collab-dismiss-ids="${esc(blockedIds.join(','))}"` : '';
  const inspectAttr = primaryBlockedId ? `data-collab-dock-inspect="${esc(primaryBlockedId)}"` : 'data-collab-timeline-open';

  const actions: string[] = [];
  if (collab.blockedReason === 'stop_unconfirmed') {
    if (primaryBlockedId) {
      actions.push(`<button type="button" class="collab-dock-btn" data-dlg-open="${esc(primaryBlockedId)}"${busy ? ' disabled' : ''}>查看子任务</button>`);
      actions.push(`<button type="button" class="collab-dock-btn is-danger" data-dlg-cancel="${esc(primaryBlockedId)}"${busy ? ' disabled' : ''}>重试停止</button>`);
    } else if (active.length > 0) {
      actions.push(`<button type="button" class="collab-dock-btn is-danger" data-collab-cancel-all${busy ? ' disabled' : ''}>重试停止</button>`);
    }
  } else if (collab.blockedReason === 'rate_limited') {
    actions.push(`<button type="button" class="collab-dock-btn" ${inspectAttr}${busy ? ' disabled' : ''}>改派其他引擎</button>`);
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-dismiss="rate_limited"${dismissIdsAttr}${busy ? ' disabled' : ''}>放弃并继续</button>`);
  } else if (collab.blockedReason === 'consecutive_failures') {
    actions.push(`<button type="button" class="collab-dock-btn" ${inspectAttr}${busy ? ' disabled' : ''}>查看 / 改派</button>`);
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-dismiss="consecutive_failures"${dismissIdsAttr}${busy ? ' disabled' : ''}>放弃并继续</button>`);
  } else if (collab.blockedReason === 'limit_reached') {
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-extend="6"${busy ? ' disabled' : ''}>追加 6 次并继续</button>`);
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-dismiss="limit_reached"${busy ? ' disabled' : ''}>不再委派</button>`);
  } else if (collab.blockedReason === 'loop_detected') {
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-pause="false"${busy ? ' disabled' : ''}>解除循环熔断</button>`);
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-dismiss="loop_detected"${busy ? ' disabled' : ''}>停止复检</button>`);
  } else if (collab.autoResumePaused) {
    actions.push(`<button type="button" class="collab-dock-btn is-primary" data-collab-pause="false"${busy ? ' disabled' : ''}>${undelivered.length > 0 ? '交回主 Agent 继续' : '恢复自动续跑'}</button>`);
    if (active.length > 0) {
      actions.push(`<button type="button" class="collab-dock-btn is-danger" data-collab-cancel-all${busy ? ' disabled' : ''}>取消全部</button>`);
    }
  } else {
    if (active.length > 0 || collab.waitingForDelegations) {
      actions.push(`<button type="button" class="collab-dock-btn" data-collab-pause="true"${busy ? ' disabled' : ''}>暂停自动续跑</button>`);
    }
    if (active.length > 0) {
      actions.push(`<button type="button" class="collab-dock-btn is-danger" data-collab-cancel-all${busy ? ' disabled' : ''}>取消全部</button>`);
    }
  }

  if (fp) {
    actions.push(`<button type="button" class="collab-dock-close" data-collab-bar-hide="${esc(fp)}" aria-label="暂先收起至顶栏协作入口" title="暂先收起至顶栏协作入口">${SVG_CLOSE_18}</button>`);
  }

  return `<div class="collab-dock-bar ${toneClass}" data-collab-dock-bar${collab.blockedReason ? ` data-collab-blocked="${esc(collab.blockedReason)}"` : ''} role="status">
    <div class="collab-dock-main">
      <span class="collab-dock-icon" aria-hidden="true">${ICONS.collab}</span>
      <span class="collab-dock-text" title="${esc(collab.blockedDetail ?? '')}">${summaryHtml}</span>
      ${quotaChip}
    </div>
    ${actions.length ? `<div class="collab-dock-actions">${actions.join('')}</div>` : ''}
  </div>`;
}

/**
 * 输入框上方单槽协作状态条（P1 停靠条与 P2 交付缺口严格互斥）：
 * - 任一时刻最多显示 1 条，杜绝 `.cv-gap` 与 `.collab-dock-bar` 双层叠罗汉；
 * - 主 Agent 运行中自动隐藏静态交付缺口条，不与流式输出争夺注意力；
 * - 点 `×` 暂先收起 P1 停靠条后立即归零占位，不回退弹出冗余的 P2 缺口条；新异常指纹会自动重新浮现。
 */
export function collaborationComposerBarHtml(
  collab: SessionCollaborationState | undefined,
  agents: readonly CockpitAgent[],
  opts: {
    busy?: boolean;
    nowMs?: number;
    sessionRunning?: boolean;
    dismissedFingerprints?: ReadonlySet<string>;
  } = {},
): string {
  if (!collab) return '';
  const hasDockCandidate = Boolean(collaborationDockBarHtml(collab, agents, { busy: opts.busy, nowMs: opts.nowMs }));
  if (hasDockCandidate) {
    return collaborationDockBarHtml(collab, agents, opts);
  }
  if (opts.sessionRunning) return '';
  return deliveryGapBarHtml(collab, { busy: opts.busy, dismissedFingerprints: opts.dismissedFingerprints });
}

/**
 * CD-05：主对话输入框上方双向冒泡的子任务安全审批 / 结构化提问卡片。
 */
export function delegationApprovalCardsHtml(
  approvals: readonly DelegationPendingApproval[] | undefined,
  agents: readonly CockpitAgent[],
  opts: {
    busy?: boolean;
    questionDrafts?: ReadonlyMap<string, ReadonlyMap<string, QuestionDraft>>;
    rejectionDrafts?: ReadonlyMap<string, string>;
    decisionKeyFor?: (item: DelegationPendingApproval) => string;
    lockedKeys?: ReadonlySet<string>;
    worktree?: (item: DelegationPendingApproval) => string | undefined;
    startKey?: (item: DelegationPendingApproval) => string | undefined;
  } = {},
): string {
  if (!approvals || !approvals.length) return '';
  const globalBusy = Boolean(opts.busy);
  return approvals.map(item => {
    const dKey = opts.decisionKeyFor?.(item);
    const keyAttr = dKey ? ` data-decision-key="${esc(dKey)}"` : '';
    const busy = globalBusy || Boolean(dKey && opts.lockedKeys?.has(dKey));
    const disabledAttr = busy ? ' disabled' : '';
    const info = agentDisplay(agents, item.targetAgentId, item.targetEngine);
    const attempt = item.childAttempt ?? 1;
    const key = opts.startKey?.(item) ?? childRequestKey(item);
    const turn = turnPermission(item.targetEngine, item);
    if (item.questions && item.questions.length > 0) {
      const stageApproval: StageApproval = {
        id: item.approvalId,
        tool: item.tool,
        detail: item.detail ?? '',
        at: item.createdAt,
        status: 'pending',
        questions: item.questions,
      };
      const baseAttrs = `data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"`;
      return `<div class="dlg-bubble-approval is-question" data-dlg-bubble-approval="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}" data-dlg-id="${esc(item.delegationId)}"${keyAttr}>
        <div class="dlg-bubble-badge">
          <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
          <span>子任务 ${esc(info.name)} · ${esc(item.title)} 向你提问</span>
          <button type="button" class="dlg-bubble-inspect" data-dlg-open="${esc(item.delegationId)}">在右侧透视 ›</button>
        </div>
        ${questionCardHtml(stageApproval, info.name, opts.questionDrafts?.get(key) ?? new Map(), {
          disabledAttr, requestKey: key,
          submitAttrs: `data-dlg-approve="allow" ${baseAttrs}`,
          skipAttrs: `data-dlg-approve="deny" ${baseAttrs}`,
        })}
      </div>`;
    }
    const rejectionDraft = opts.rejectionDrafts?.get(key) ?? '';
    const safetyHits = item.safetyHits ?? [];
    const hasSafetyRedline = safetyHits.length > 0;
    const safetyTagsHtml = safetyReasons(safetyHits);
    if (item.kind === 'write_delegation' || item.kind === 'delegation_start') {
      return `<div class="dlg-bubble-approval is-safety-redline is-write-gate" data-request-key="${esc(key)}" data-approval-card="${esc(item.approvalId)}" data-dlg-bubble-approval="${esc(item.approvalId)}" data-dlg-write-gate="${esc(item.delegationId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}" data-dlg-id="${esc(item.delegationId)}"${keyAttr} role="alert">
        <div class="dlg-bubble-badge">
          <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
          <span>主 Agent 请求委派 ${esc(info.name)} 直接修改工作区代码 · ${esc(item.title)}</span>
        </div>
        ${safetyTagsHtml}
        ${item.detail ? `<div class="dlg-bubble-body"><code class="dlg-bubble-detail">${esc(item.detail)}</code></div>` : ''}
        ${approvalContext(opts.worktree?.(item), item.targetEngine, turn)}
      <label class="sr" for="dlg-approval-msg-${esc(key)}">拒绝说明</label>
        <textarea id="dlg-approval-msg-${esc(key)}" class="dlg-bubble-note" hidden data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因（如：请你自己修改或改用只读校验）"${disabledAttr}>${esc(rejectionDraft)}</textarea>
        <div class="dlg-bubble-actions">
          <button type="button" class="btn-grease" data-dlg-start-approve="allow" data-dlg-id="${esc(item.delegationId)}"${busy ? ' disabled' : ''}>批准并启动修改</button>
          <button type="button" class="btn-line" data-dlg-start-approve="deny" data-dlg-id="${esc(item.delegationId)}"${busy ? ' disabled' : ''}>拒绝并说明…</button>
        </div>
      </div>`;
    }
    return `<div class="dlg-bubble-approval${hasSafetyRedline ? ' is-safety-redline' : ''}" data-request-key="${esc(key)}" data-approval-card="${esc(item.approvalId)}" data-dlg-bubble-approval="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}" data-dlg-id="${esc(item.delegationId)}"${keyAttr} role="alert">
      <div class="dlg-bubble-badge">
        <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
        <span>子任务 ${esc(info.name)} 等你批准 · ${esc(item.title)}</span>
        <button type="button" class="dlg-bubble-inspect" data-dlg-open="${esc(item.delegationId)}">在右侧透视 ›</button>
      </div>
      ${safetyTagsHtml}
      <div class="dlg-bubble-body">
        <span class="dlg-bubble-tool">${esc(item.tool)}</span>
        ${item.detail ? `<code class="dlg-bubble-detail">${esc(item.detail)}</code>` : ''}
      </div>
      ${approvalContext(opts.worktree?.(item), item.targetEngine, turn)}
      <label class="sr" for="dlg-approval-msg-${esc(key)}">拒绝说明</label>
      <textarea id="dlg-approval-msg-${esc(key)}" class="dlg-bubble-note" hidden data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因"${disabledAttr}>${esc(rejectionDraft)}</textarea>
      <div class="dlg-bubble-actions">
        <button type="button" class="btn-grease" data-dlg-approve="allow" data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"${busy ? ' disabled' : ''}>${permissionLabel(item.targetEngine, item)}</button>
        <button type="button" class="btn-line" data-dlg-approve="deny" data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"${busy ? ' disabled' : ''}>拒绝并说明…</button>
      </div>
    </div>`;
  }).join('');
}

/**
 * CD-05：左侧会话列表的父子收拢条目（默认折叠，点开可直达右侧子会话透视）。
 */
export function sidebarChildDelegationsHtml(
  parentWorkItemId: string,
  collab: SessionCollaborationState | undefined,
  agents: readonly CockpitAgent[],
  expanded: boolean,
): string {
  if (!collab || !collab.delegations.length) return '';
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const needsMe = collab.delegations.filter(d => d.status === 'waiting_approval' || d.status === 'rate_limited' || d.status === 'stop_unconfirmed' || (Boolean(d.readonlyBreachFiles?.length) && !d.deliveredToParent));
  const latestDelegation = [...collab.delegations].sort(compareDelegationsByLatestActivity)[0]!;
  const summaryAgent = needsMe[0] ?? active[0] ?? latestDelegation;
  const info = agentDisplay(agents, summaryAgent.targetAgentId, summaryAgent.targetEngine);
  const needsMeLabel = needsMe[0]?.readonlyBreachFiles?.length
    ? '只读越权'
    : needsMe[0]
      ? delegationStatusLabel(needsMe[0].status)
      : '';
  const badgeText = needsMe.length > 0
    ? `↗ ${info.name} ${needsMeLabel}`
    : active.length > 0
      ? `↗ ${info.name} 运行中${active.length > 1 ? ` +${active.length - 1}` : ''}`
      : `↗ ${collab.delegations.length} 个子任务`;
  const tone = needsMe.length > 0 ? 'is-needs-me' : active.length > 0 ? 'is-running' : 'is-ended';

  const listHtml = expanded
    ? `<ul class="session-child-list" data-sidebar-child-list="${esc(parentWorkItemId)}">${collab.delegations.map(d => {
      const childInfo = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const childTone = statusToneClass(d);
      return `<li class="session-child-item"><button type="button" class="session-child-btn ${childTone}" data-sidebar-open-dlg="${esc(d.id)}" data-parent-id="${esc(parentWorkItemId)}" title="${esc(`${childInfo.name} · ${d.title}`)}"><span class="session-child-dot" aria-hidden="true"></span><span class="session-child-agent">${esc(childInfo.name)}</span><span class="session-child-title">${esc(d.title)}</span><span class="session-child-state">${esc(delegationStatusLabel(d.status))}</span></button></li>`;
    }).join('')}</ul>`
    : '';

  return `<div class="session-child-wrap" data-sidebar-children="${esc(parentWorkItemId)}">
    <button type="button" class="session-child-toggle ${tone}" data-sidebar-toggle-children="${esc(parentWorkItemId)}" aria-expanded="${expanded ? 'true' : 'false'}">
      <span class="session-child-caret" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
      <span class="session-child-badge">${esc(badgeText)}</span>
    </button>
    ${listHtml}
  </div>`;
}

export function reviewerAgentOptionsHtml(agents: readonly CockpitAgent[], selectedAgentId?: string): string {
  return agents.map(a => {
    const eng = engineLabel(a.engine);
    const label = eng !== a.name ? `${a.name}（${eng}）` : a.name;
    return `<option value="${esc(a.id)}"${a.id === selectedAgentId ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');
}

export function reviewerModelOptionsHtml(selectedAgent: CockpitAgent | undefined, currentModel: string): string {
  const models = selectedAgent?.models ?? [];
  const concreteModels = models.filter(m => m.value !== 'default');
  const hasCustomCurrent = Boolean(currentModel && !concreteModels.some(m => m.value === currentModel));
  const defaultLabel = selectedAgent?.defaultModel
    ? `默认（${shortModelLabel(models, selectedAgent.defaultModel)}）`
    : '跟随 Agent 默认';
  return [
    `<option value="default"${!currentModel ? ' selected' : ''}>${esc(defaultLabel)}</option>`,
    ...concreteModels.map(m =>
      `<option value="${esc(m.value)}"${m.value === currentModel ? ' selected' : ''}>${esc(m.label || m.value)}</option>`,
    ),
    ...(hasCustomCurrent ? [`<option value="${esc(currentModel)}" selected>${esc(currentModel)}</option>`] : []),
  ].join('');
}

export function reviewerEffortButtonsHtml(
  scope: 'new' | 'session',
  slotIndex: number,
  effortOpts: readonly string[],
  currentEffort: string,
  disabled: boolean,
): string {
  if (!effortOpts.length) return '';
  return `<button type="button" class="collab-effort-btn${!currentEffort ? ' is-selected' : ''}" data-collab-reviewer-effort="${scope}" data-reviewer-slot="${slotIndex}" data-effort-value="default"${disabled ? ' disabled' : ''}>默认</button>${effortOpts.map(ef =>
    `<button type="button" class="collab-effort-btn n${currentEffort === ef ? ' is-selected' : ''}" data-collab-reviewer-effort="${scope}" data-reviewer-slot="${slotIndex}" data-effort-value="${esc(ef)}"${disabled ? ' disabled' : ''}>${esc(ef)}</button>`,
  ).join('')}`;
}

export function collabAgentsListSig(agents: readonly CockpitAgent[]): string {
  return JSON.stringify(agents.map(a => [a.id, a.name, a.engine]));
}

export function collabAllowedAgentListHtml(
  scope: 'new' | 'session',
  agents: readonly CockpitAgent[],
  allowedSet: ReadonlySet<string> | undefined,
  checkedCount: number,
  disabled: boolean,
): string {
  return agents.map(a => {
    const checked = !allowedSet || allowedSet.has(a.id);
    const soleChecked = checked && checkedCount === 1 && agents.length > 1;
    const tierText = safetyTierLabel(a.safetyTier, a.engine);
    return `<label class="collab-agent-opt"${soleChecked ? ' title="至少保留一个可委派的 Agent"' : ''}><input type="checkbox" data-collab-agent-opt="${scope}" value="${esc(a.id)}"${checked ? ' checked' : ''}${disabled || soleChecked ? ' disabled' : ''}${soleChecked ? ' data-collab-sole="true"' : ''}><span class="agent-engine-mark ${agentEngineClass(a.engine)}" aria-hidden="true">${agentEngineIcon(a.iconKey || a.engine)}</span><span>${esc(a.name)}</span><span class="collab-safety-tag" data-collab-safety-tier="${esc(a.safetyTier ?? '')}">${esc(tierText)}</span><span class="collab-agent-eng">${esc(engineLabel(a.engine, a))}</span></label>`;
  }).join('');
}

function renderReviewerSlotEditor(opts: {
  scope: 'new' | 'session';
  slotIndex: number;
  spec: CollaborationReviewerSpec;
  strategy: CollaborationStrategy;
  agents: readonly CockpitAgent[];
  focused: boolean;
  disabled: boolean;
}): string {
  const { scope, slotIndex, spec, strategy, agents, focused, disabled } = opts;
  const selectedAgent = agents.find(a => a.id === spec.agentId) ?? agents[0];
  const currentModel = spec.model ?? '';
  const effortOpts = reviewerEffortOptions(selectedAgent, currentModel || 'default');
  const currentEffort = spec.effort ?? '';
  const slotHeading = strategy === 'dual_review'
    ? `${slotIndex + 1} · ${spec.focus || (slotIndex === 0 ? '边界与回归' : '架构与简洁性')}`
    : '兜底校验模型';

  const agentOptionsHtml = reviewerAgentOptionsHtml(agents, selectedAgent?.id);
  const modelOptionsHtml = reviewerModelOptionsHtml(selectedAgent, currentModel);
  const effortBtnsHtml = reviewerEffortButtonsHtml(scope, slotIndex, effortOpts, currentEffort, disabled);
  const slotSafety = selectedAgent ? safetyTierLabel(selectedAgent.safetyTier, selectedAgent.engine) : '';

  return `<div class="collab-reviewer-slot${focused ? ' is-focused' : ''}" data-collab-reviewer-slot="${slotIndex}" data-slot-agent="${esc(selectedAgent?.id ?? '')}" data-slot-model="${esc(currentModel || 'default')}">
    <div class="collab-reviewer-slot-head">
      <span class="collab-popover-label" data-slot-heading>${esc(slotHeading)}</span>
      ${slotSafety ? `<span class="collab-safety-tag" data-collab-slot-safety>${esc(slotSafety)}</span>` : ''}
    </div>
    <div class="collab-reviewer-selects">
      <select class="collab-select" aria-label="${esc(slotHeading)} 引擎" data-collab-reviewer-agent="${scope}" data-reviewer-slot="${slotIndex}"${disabled ? ' disabled' : ''}>${agentOptionsHtml}</select>
      <select class="collab-select is-model n" aria-label="${esc(slotHeading)} 模型" data-collab-reviewer-model="${scope}" data-reviewer-slot="${slotIndex}"${disabled ? ' disabled' : ''}>${modelOptionsHtml}</select>
    </div>
    <div class="collab-reviewer-efforts" data-collab-reviewer-efforts="${slotIndex}" data-effort-opts="${esc(effortOpts.join(','))}" role="group" aria-label="推理强度"${effortOpts.length ? '' : ' hidden'}>${effortBtnsHtml}</div>
  </div>`;
}

export interface CollaborationToggleMeta {
  label: string;
  title: string;
  iconHtml: string;
  active: boolean;
  isTurnScoped?: boolean;
}

export function collaborationScopeNoteText(
  policy: SessionCollaborationPolicyInput,
  legacyCollabMode = false,
): string {
  if (legacyCollabMode) {
    return '当前核心未升级，暂按持续每轮生效；点顶栏「重启核心」即可支持仅本轮';
  }
  const scope = normalizeCollaborationStrategyScopeUi(policy.strategyScope, 'turn');
  if (scope === 'session') {
    return '后续每轮实质改动都会触发；小范围修复与纯追问自动跳过';
  }
  return policy.returnAfterTurn?.enabled === false
    ? '仅对本轮生效，校验闭环完成后自动关闭协作'
    : '仅对本轮生效，校验闭环完成后自动恢复为按需自主';
}

/** 计算底部栏单枚协作触发胶囊的紧凑文案、图标与完整悬停说明（清晰区分关闭 / 按需自主 / 本轮单次 / 持续锁定） */
export function collaborationToggleMeta(opts: {
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  activeCount?: number;
  legacyCollabMode?: boolean;
}): CollaborationToggleMeta {
  const { policy, agents, parentAgentId, activeCount = 0, legacyCollabMode = false } = opts;
  const enabled = Boolean(policy.enabled);
  const strategy = normalizeCollaborationStrategyUi(policy.strategy);
  if (!enabled) {
    return {
      label: '协作',
      title: '自主协作编排与 SOTA 校验模型配置',
      iconHtml: ICONS.collab,
      active: false,
    };
  }
  if (activeCount > 0) {
    return {
      label: `协作中 · ${activeCount}`,
      title: `当前有 ${activeCount} 个协作子任务运行中（点击查看或调整策略）`,
      iconHtml: '<span class="collab-pill-dot is-running" aria-hidden="true"></span>',
      active: true,
    };
  }
  const effectiveReviewers = resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers);
  const scope = legacyCollabMode ? 'session' : normalizeCollaborationStrategyScopeUi(policy.strategyScope, 'turn');
  const isTurnScoped = !legacyCollabMode && scope === 'turn';
  const scopePrefix = isTurnScoped ? '本轮' : '持续';
  if (strategy === 'verify' && effectiveReviewers[0]) {
    const spec = effectiveReviewers[0];
    const info = agentDisplay(agents, spec.agentId, '');
    const compactModel = compactReviewerModelName(info.agent?.models ?? [], spec.model);
    const shortTarget = compactModel || info.name;
    return {
      label: `${scopePrefix}校验 · ${shortTarget}`,
      title: `${scopePrefix}兜底校验：${formatReviewerBadgeLabel(spec, agents)}（点击切换生效范围、策略与模型）`,
      iconHtml: `<span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>`,
      active: true,
      isTurnScoped,
    };
  }
  if (strategy === 'dual_review' && effectiveReviewers.length > 0) {
    const names = effectiveReviewers.map(r => agentDisplay(agents, r.agentId, '').name).join(' + ');
    const full = effectiveReviewers.map(r => formatReviewerBadgeLabel(r, agents)).join(' + ');
    return {
      label: `${scopePrefix}双核 · ${names}`,
      title: `${scopePrefix}双引擎复核：${full}（点击切换生效范围、策略与模型）`,
      iconHtml: ICONS.collab,
      active: true,
      isTurnScoped,
    };
  }
  return {
    label: '自主协作',
    title: '自主协作：按需自主委派（点击切换策略与模型）',
    iconHtml: ICONS.collab,
    active: true,
  };
}

/** 渲染协作气泡内的校验槽位列表（独立导出，支持零销毁原地补丁） */
export function collaborationReviewersHtml(opts: {
  scope: 'new' | 'session';
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  focusedReviewerSlot?: number | null;
  disabled?: boolean;
}): string {
  const { scope, policy, agents, parentAgentId, focusedReviewerSlot = null, disabled = false } = opts;
  const strategy = normalizeCollaborationStrategyUi(policy.strategy);
  if (!policy.enabled || (strategy !== 'verify' && strategy !== 'dual_review')) return '';
  const effectiveReviewers = resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers);
  if (!effectiveReviewers.length) return '';
  return effectiveReviewers.map((spec, idx) => renderReviewerSlotEditor({
    scope,
    slotIndex: idx,
    spec,
    strategy,
    agents,
    focused: strategy === 'dual_review' && focusedReviewerSlot === idx,
    disabled,
  })).join('');
}

/**
 * B+C 融合：输入框底部单枚协作胶囊与策略 + SOTA 校验模型配置气泡（零嵌套、零销毁原地更新）。
 */
export function collaborationComposerControlHtml(opts: {
  scope: 'new' | 'session';
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  popoverOpen: boolean;
  focusedReviewerSlot?: number | null;
  envReady?: boolean;
  pendingRestartNotice?: string;
  disabled?: boolean;
  activeCount?: number;
  legacyCollabMode?: boolean;
  presets?: readonly CollaborationPresetRecord[];
}): string {
  const {
    scope,
    policy,
    agents,
    parentAgentId,
    popoverOpen,
    focusedReviewerSlot = null,
    envReady,
    pendingRestartNotice,
    disabled = false,
    activeCount = 0,
    legacyCollabMode = false,
    presets = [],
  } = opts;
  const enabled = Boolean(policy.enabled);
  const strategy = normalizeCollaborationStrategyUi(policy.strategy);
  const maxPerChain = policy.maxDelegationsPerChain ?? 6;
  const allowedSet = policy.allowedAgentIds?.length ? new Set(policy.allowedAgentIds) : undefined;
  const checkedCount = agents.filter(a => !allowedSet || allowedSet.has(a.id)).length;
  const toggleMeta = collaborationToggleMeta({ policy, agents, parentAgentId, activeCount, legacyCollabMode });
  const parentAgent = parentAgentId ? agents.find(a => a.id === parentAgentId) : undefined;
  const channelText = parentAgent ? collabChannelLabel(parentAgent) : '';

  const readinessText = !enabled
    ? '未开启'
    : pendingRestartNotice || envReady === false
      ? '下轮生效'
      : '本轮已就绪';

  const reviewersHtml = collaborationReviewersHtml({
    scope,
    policy,
    agents,
    parentAgentId,
    focusedReviewerSlot,
    disabled,
  });
  const showReviewerEditors = Boolean(reviewersHtml);
  const showScopeBar = enabled && (strategy === 'verify' || strategy === 'dual_review');
  const strategyScope: CollaborationStrategyScope = legacyCollabMode
    ? 'session'
    : normalizeCollaborationStrategyScopeUi(policy.strategyScope, 'turn');
  const scopeNote = collaborationScopeNoteText(policy, legacyCollabMode);
  const scopeDisabledAttr = disabled || legacyCollabMode ? ' disabled' : '';
  const showClearTurnBtn = Boolean(toggleMeta.isTurnScoped && activeCount === 0);

  const strategyCards: Array<{ id: CollaborationStrategy; title: string }> = [
    { id: 'auto', title: '按需自主' },
    { id: 'verify', title: '兜底校验' },
    { id: 'dual_review', title: '双引擎复核' },
  ];

  const presetsHtml = presets.length
    ? `<div class="collab-presets-block" data-collab-presets>
        <div class="collab-popover-label">常用分工预设</div>
        <div class="collab-presets-row">
          ${presets.slice(0, 6).map(preset => `<button type="button" class="collab-preset-chip" data-collab-preset-pick="${esc(preset.id)}" data-collab-scope="${scope}" title="${esc(preset.description || preset.name)}"${disabled ? ' disabled' : ''}>${esc(preset.name)}</button>`).join('')}
        </div>
      </div>`
    : '';

  const popoverHtml = popoverOpen
    ? `<div class="collab-popover" data-collab-popover="${scope}" role="dialog" aria-label="自主协作编排">
        <div class="collab-popover-head">
          <div class="collab-popover-head-left">
            <strong>自主协作</strong>
            <span class="collab-ready-tag${enabled ? (pendingRestartNotice || envReady === false ? ' is-pending' : ' is-ready') : ''}" data-collab-ready-tag>${esc(readinessText)}</span>
            ${channelText ? `<span class="collab-channel-tag" data-collab-channel title="主会话协作委派通道">${esc(channelText)}</span>` : ''}
          </div>
          <label class="collab-switch">
            <input type="checkbox" data-collab-toggle-enabled="${scope}"${enabled ? ' checked' : ''}${disabled ? ' disabled' : ''}>
            <span data-collab-switch-text>${enabled ? '已开启' : '未开启'}</span>
          </label>
        </div>

        ${presetsHtml}

        <div class="collab-strategy-grid" role="radiogroup" aria-label="协作策略">
          ${strategyCards.map(card => {
            const selected = enabled && strategy === card.id;
            return `<button type="button" class="collab-strategy-card${selected ? ' is-selected' : ''}" role="radio" aria-checked="${selected ? 'true' : 'false'}" data-collab-strategy="${card.id}" data-collab-scope="${scope}"${disabled ? ' disabled' : ''}>
              <span class="collab-strategy-diagram">${strategyDiagramSvg(card.id)}</span>
              <span class="collab-strategy-title">${esc(card.title)}</span>
            </button>`;
          }).join('')}
        </div>

        <div class="collab-scope-bar" data-collab-scope-bar${showScopeBar ? '' : ' hidden'}>
          <div class="collab-scope-head">
            <span class="collab-popover-label">生效范围</span>
            <div class="collab-scope-seg" role="radiogroup" aria-label="协作生效范围">
              <button type="button" class="collab-scope-btn${strategyScope === 'turn' ? ' is-selected' : ''}" role="radio" aria-checked="${strategyScope === 'turn' ? 'true' : 'false'}" data-collab-scope-opt="turn" data-collab-scope="${scope}"${scopeDisabledAttr}>仅本轮</button>
              <button type="button" class="collab-scope-btn${strategyScope === 'session' ? ' is-selected' : ''}" role="radio" aria-checked="${strategyScope === 'session' ? 'true' : 'false'}" data-collab-scope-opt="session" data-collab-scope="${scope}"${scopeDisabledAttr}>持续每轮</button>
            </div>
          </div>
          <p class="collab-scope-note" data-collab-scope-note>${esc(scopeNote)}</p>
        </div>

        <div class="collab-reviewers-section" data-collab-reviewers-section data-strategy-tag="${showReviewerEditors ? strategy : ''}"${showReviewerEditors ? '' : ' hidden'}>${reviewersHtml}</div>

        <details class="collab-advanced-fold" data-collab-advanced-fold${!showReviewerEditors ? ' open' : ''}>
          <summary class="collab-advanced-summary">
            <span>委派范围与上限</span>
            <span class="n collab-advanced-meta" data-collab-advanced-meta>${checkedCount}/${agents.length} 引擎 · 上限 ${maxPerChain} 次</span>
          </summary>
          <div class="collab-advanced-body">
            <div class="collab-popover-section">
              <div class="collab-popover-label">允许委派的本机 Agent</div>
              <div class="collab-agent-list" data-collab-agent-list data-agents-sig="${esc(collabAgentsListSig(agents))}">${collabAllowedAgentListHtml(scope, agents, allowedSet, checkedCount, disabled)}</div>
            </div>
            <label class="collab-popover-limit">
              <span>单链委派上限</span>
              <input type="number" min="1" max="50" step="1" class="n" data-collab-limit-input="${scope}" value="${maxPerChain}"${disabled ? ' disabled' : ''}>
              <span>次</span>
            </label>
          </div>
        </details>
      </div>`
    : '';

  return `<div class="collab-control-wrap${showClearTurnBtn ? ' is-turn-scoped' : ''}" data-collab-control="${scope}">
    <button type="button" class="composer-pill-btn collab-toggle-btn${toggleMeta.active ? ' is-active' : ''}${toggleMeta.isTurnScoped ? ' is-turn' : ''}" data-collab-open-popover="${scope}" aria-expanded="${popoverOpen ? 'true' : 'false'}" aria-haspopup="dialog" title="${esc(toggleMeta.title)}"${disabled ? ' disabled' : ''}>
      <span class="composer-pill-icon" data-collab-toggle-icon aria-hidden="true">${toggleMeta.iconHtml}</span>
      <span class="collab-toggle-label" data-collab-toggle-label>${esc(toggleMeta.label)}</span>
    </button>
    <button type="button" class="collab-turn-clear-btn" data-collab-clear-turn="${scope}" aria-label="取消本轮指定" title="取消本轮指定，恢复默认状态"${showClearTurnBtn ? '' : ' hidden'}${disabled ? ' disabled' : ''}>${SVG_CLOSE_SM}</button>
    ${popoverHtml}
  </div>`;
}

/**
 * CD-05：409 ACTIVE_DELEGATIONS 行内确认条（禁止 window.confirm）。
 */
export function activeDelegationsConfirmHtml(pending: {
  actionLabel: string;
  activeDelegations: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
} | undefined, busy = false): string {
  if (!pending) return '';
  const names = pending.activeDelegations.map(d => `${d.targetAgentId}（${d.title}）`).join('、');
  return `<div class="collab-guard-confirm" data-collab-guard-confirm role="alert">
    <div class="collab-guard-text">当前有 ${pending.activeDelegations.length} 个协作子任务仍在运行（${esc(names)}）。是否先中止这些子任务并继续「${esc(pending.actionLabel)}」？</div>
    <div class="collab-guard-actions">
      <button type="button" class="btn-ink" data-collab-guard-proceed${busy ? ' disabled' : ''}>停止子任务并继续</button>
      <button type="button" class="btn-line" data-collab-guard-dismiss${busy ? ' disabled' : ''}>取消</button>
    </div>
  </div>`;
}
