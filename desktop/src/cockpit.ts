import type { PermissionMode, StageApproval, StageTask, WorkItem } from './types.js';

export type SessionState = 'running' | 'question' | 'review' | 'waiting' | 'interrupted' | 'elsewhere' | 'accepted';
export interface SessionInput { seq: number; text: string; at: string; delivered: boolean }
export interface SessionStep {
  kind: 'text' | 'read' | 'search' | 'edit' | 'command' | 'other'; id: string; name: string;
  text?: string; input?: Record<string, unknown>; output?: string; status?: 'running' | 'ok' | 'failed';
}
export interface SessionRound { number: number; inputs: SessionInput[]; steps: SessionStep[]; state: SessionState; conclusion?: string; durationMs?: number; source?: 'terminal'; diff?: { attempt: number; index: number; files: number; additions: number; deletions: number; error?: string }; intervention?: { id: number; category: InterventionCategory; subtype: string; reason?: string } }
export interface SessionHistoryMeta { totalRounds: number; hasEarlier: boolean; nextBeforeRound?: number }
export interface Session {
  stageId: string; attempt: number; state: SessionState; rounds: SessionRound[]; pendingInputs: SessionInput[];
  sessionId?: string; worktree?: string; branch?: string; waitingSince?: string; permissionMode: PermissionMode; canAccept: boolean; approvals: StageApproval[];
  model?: { value: string; source: 'acp' };
  handoff?: { at: string; mode: 'now' | 'wait' | 'interrupt'; command: string };
  history?: SessionHistoryMeta;
  handoffReady?: { available: boolean; round?: number; reason?: string };
  changes?: { files: number; additions: number; deletions: number };
  resume?: { available: boolean; reason?: string };
}
export interface CockpitItem { workItem: WorkItem; stage: StageTask; session: Session }
export type InterventionCategory = 'called' | 'proactive' | 'acceptance' | 'handoff' | 'escape';
export interface InterventionCounts { called: number; proactive: number; acceptance: number; handoff: number; escape: number }
export interface CockpitSnapshot {
  available: boolean; reason?: string; project?: { id: string; name: string };
  agents: Array<{ id: string; name: string; engine: string; permissionMode?: PermissionMode }>; items: CockpitItem[];
  todayInterventions: InterventionCounts;
}
export interface SessionHistoryPage { stageId: string; attempt: number; rounds: SessionRound[]; totalRounds: number; hasEarlier: boolean; nextBeforeRound?: number }

export interface InterventionSummary {
  from?: string; to?: string; totals: InterventionCounts;
  averagePerTask: { called: number; proactive: number; northStarTotal: number; taskCount: number };
  byCategory: Array<{ category: InterventionCategory; count: number }>;
  bySubtype: Array<{ category: InterventionCategory; subtype: string; count: number }>;
  byPermissionMode: Array<{ mode: PermissionMode | 'unknown'; called: number; proactive: number; count: number }>;
  byAgent: Array<{ agentId: string; called: number; proactive: number; count: number }>;
  perWorkItem: Array<{ workItemId: string; title: string; agentId?: string; counts: InterventionCounts; northStarTotal: number }>;
}
export interface LocalDiffFile { status: string; path: string; additions: number; deletions: number; binary?: boolean }
export interface LocalRoundDiffSummary { attempt: number; round: number; base: string; head: string; tree?: string; files: LocalDiffFile[]; recordedAt: string; error?: string }
export interface LocalRoundDiff extends LocalRoundDiffSummary { scope: 'round' | 'total'; stat: string; patch: string; truncated?: boolean; selectedFile?: string }
export interface LocalDiffResponse { rounds: LocalRoundDiffSummary[]; current?: LocalRoundDiff; reason?: string }

export const permissionModeLabel: Record<PermissionMode, string> = {
  auto: 'auto', default: '逐项询问', dontAsk: '未允许时拒绝', 'accept-edits': '自动接受文件改动', plan: '规划模式',
  'on-request': 'Auto · 越界时询问', never: '沙箱外直接拒绝',
};
export const permissionModes = ['auto', 'default', 'dontAsk'] as const satisfies readonly PermissionMode[];
export const agyPermissionModes = ['default', 'accept-edits', 'plan'] as const satisfies readonly PermissionMode[];
export const codexPermissionModes = ['on-request', 'never'] as const satisfies readonly PermissionMode[];
export function permissionModesForEngine(engine: string): readonly PermissionMode[] { return engine === 'agy' ? agyPermissionModes : engine === 'codex' ? codexPermissionModes : permissionModes; }
export function defaultPermissionModeForEngine(engine: string): PermissionMode { return engine === 'agy' ? 'default' : engine === 'codex' ? 'on-request' : 'auto'; }
export function permissionGroupForEngine(engine: string): 'claude' | 'agy' | 'codex' | undefined { return engine === 'claude-code' ? 'claude' : engine === 'agy' || engine === 'codex' ? engine : undefined; }
export function engineLabel(engine: string): string { return engine === 'agy' ? 'agy' : engine === 'codex' ? 'Codex' : 'Claude'; }

export function sessionLabel(item: CockpitItem): string {
  const approval = item.session.approvals.find(request => request.status === 'pending');
  if (approval) return `想用 ${approval.tool}`;
  if (item.stage.status === 'ready') return '正在准备';
  return { running: '运行中', question: '问你', review: '待验收', waiting: '这一轮结束，等你', interrupted: '已中断', elsewhere: '在别处继续', accepted: '已验收' }[item.session.state];
}
export function sessionGroups(items: CockpitItem[]): Array<{ key: 'waiting' | 'running' | 'elsewhere' | 'ended'; title: string; items: CockpitItem[] }> {
  const waiting = items.filter(item => !['accepted', 'elsewhere'].includes(item.session.state) && (item.session.state !== 'running' || item.session.approvals.some(request => request.status === 'pending')));
  const waitingIds = new Set(waiting.map(item => item.workItem.id));
  waiting.sort((a, b) => Date.parse(a.session.waitingSince ?? a.stage.updatedAt) - Date.parse(b.session.waitingSince ?? b.stage.updatedAt) || a.workItem.id.localeCompare(b.workItem.id));
  return [
    { key: 'waiting', title: '等我', items: waiting },
    { key: 'running', title: '运行中', items: items.filter(item => item.session.state === 'running' && !waitingIds.has(item.workItem.id)) },
    { key: 'elsewhere', title: '在别处', items: items.filter(item => item.session.state === 'elsewhere') },
    { key: 'ended', title: '已结束', items: items.filter(item => item.session.state === 'accepted').sort((a, b) => Date.parse(b.workItem.updatedAt) - Date.parse(a.workItem.updatedAt)) },
  ];
}
export function sessionDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}
/** 连续只读操作才合并，不跨过说明、修改或命令。 */
export function groupSessionSteps(steps: SessionStep[]): SessionStep[][] {
  const groups: SessionStep[][] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (['read', 'search'].includes(step.kind) && last?.every(item => ['read', 'search'].includes(item.kind))) last.push(step);
    else groups.push([step]);
  }
  return groups;
}
