import { choices, groupRoutes, handled, faultNames, resolveGroupActiveRoute, routeGroupKey, type AttemptRecord, type ChainExecutionSummary, type CollaborationUsageSummary, type Route, type TaskCommand } from '../../../src/task-center/collaboration-v3.js';
import { delegationStatusLabel, permissionModeLabel, formatContextTokens, isActiveDelegationStatus, RUNNING_SILENCE_HINT_MS, runningSilenceMs, sessionDuration, type DelegationRecord } from '../cockpit.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import type { SessionCollaborationPolicyInput } from '../types.js';
import { clock, esc } from './dom.js';
import { collabCaliperHtml, relayLabel, routeGroupText, routeText } from './collaboration-settings.js';

const cmdLabels: Record<TaskCommand['action'], string> = { takeover: '接管', handback: '交还继续', return: '回传结果',
  'stop-relay': '停止接力', approve: '批准本次', deny: '拒绝', cancel: '终止任务', reassign: '确认改派', waive: '撤销要求', process: '记录处理结果' };
const authors = { user: '用户点名', manual: '手动补派', auto: '主 Agent 自主发起', review: '交付复核' };
const layers = ['', '沙箱', '主机拦截', '事后核验'];
export function taskStatus(d: DelegationRecord) {
  const t = d.task!;
  if (t.waived) return '要求已撤销';
  if (d.status === 'stop_unconfirmed') return '停止未确认';
  if (t.owner === 'user') return '由你接管';
  if (t.stopping) return '正在停止';
  if (t.hold || d.startApprovalStatus === 'pending') return '等你确认';
  if (d.status === 'completed') return !d.deliveredToParent ? '待回传' : handled(t) ? '已处理' : '已返回 · 待处理';
  if (d.status === 'running' && t.stopped) return '接力中';
  return delegationStatusLabel(d.status);
}
function command(d: DelegationRecord, action: TaskCommand['action'], busy: boolean, inline = false) {
  const t = d.task!;
  return `<button type="button" class="${inline ? 'dlg-card-action' : 'btn-line'}" data-cv-command="${action}" data-dlg-id="${esc(d.id)}" data-cv-version="${t.revision}:${t.runNo}:${t.attemptNo}"${busy ? ' disabled' : ''}>${cmdLabels[action]}</button>`;
}
export function inlineControls(d: DelegationRecord, busy: boolean) {
  const t = d.task!;
  const ask = d.startApprovalStatus === 'pending';
  if (t.waived || (d.deliveredToParent && (d.status === 'completed' || t.origin === 'auto')) || (d.status === 'cancelled' && t.origin === 'auto')) return '';
  const open = `<button type="button" class="dlg-card-action is-accent" data-dlg-open="${esc(d.id)}" data-cv-intervene>${ask ? '改选' : '干预'} ›</button>`;
  if (ask) return command(d,'approve',busy,true) + command(d,'deny',busy,true) + open;
  return (t.owner === 'agent' && d.status === 'running' ? command(d,'takeover',busy,true) : '') + open;
}
export function taskNote(d: DelegationRecord) {
  const t = d.task!;
  const lines = [t.owner === 'user' ? '由你接管，自动接力和回传已暂停' : t.hold || t.lastAction,
    t.relayStopped && isActiveDelegationStatus(d.status) ? '后续接力已停止' : '',
    d.startApprovalStatus === 'pending' ? `${t.intent} · ${t.expected} · L${t.route.tier} ${layers[t.route.tier]} · 尚未启动` : ''];
  return lines.filter(Boolean).map(line => `<p class="dlg-card-reason">${esc(line)}</p>`).join('');
}
function formatDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
function formatTokenPair(inputTokens?: number, outputTokens?: number): string {
  const parts: string[] = [];
  if (typeof inputTokens === 'number' && Number.isFinite(inputTokens) && inputTokens > 0) parts.push(`输入 ${formatContextTokens(inputTokens)}`);
  if (typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens > 0) parts.push(`输出 ${formatContextTokens(outputTokens)}`);
  return parts.length ? `${parts.join(' · ')} tokens` : '';
}
export function formatChainUsage(summary: Pick<ChainExecutionSummary, 'startedCount' | 'usage'>): string {
  if (summary.startedCount <= 0) return '尚未启动';
  const { inputTokens, outputTokens, measuredAttempts, unknownAttempts } = summary.usage;
  const tok = formatTokenPair(inputTokens, outputTokens);
  if (measuredAttempts <= 0 || !tok) return '未知';
  return unknownAttempts > 0 ? `${tok}（另有 ${unknownAttempts} 次未知）` : tok;
}
function formatAttemptUsage(a: AttemptRecord): string {
  const e = a.execution;
  if (!e) return a.status === 'cancelled' || a.status === 'failed' ? '未启动（不计执行）' : '尚未启动';
  const tok = formatTokenPair(e.inputTokens, e.outputTokens);
  const dur = formatDuration(e.durationMs);
  if (tok) return dur ? `用量 ${tok} · 耗时 ${dur}` : `用量 ${tok}`;
  return dur ? `用量 未知 · 耗时 ${dur}` : '用量 未知';
}
function callDetails(a: AttemptRecord) {
  const e = a.execution;
  const r = a.task.route;
  const requested = e ? [e.requestedModel ?? '未记录',e.requestedEffort].filter(Boolean).join(' · ') : '';
  const actual = e?.reportedModel ? [e.reportedModel,e.reportedEffort].filter(Boolean).join(' · ') : '未确认';
  return `<div class="cv-fact"><strong>第 ${a.task.runNo} 轮 · 尝试 ${a.task.attemptNo}　${esc(r.name)}</strong>
    <span>拟用 ${esc([r.model,r.effort].filter(Boolean).join(' · '))}</span>
    <span>请求 ${esc(requested || '未记录')} · 实际 ${esc(actual)}</span>
    <span>${esc(e?.accountLabel ?? r.accountLabel)} · ${esc(e?.routeLabel ?? r.routeLabel)}（上游未确认）</span>
    <span class="cv-usage">${esc(formatAttemptUsage(a))}</span>
    ${e ? `<small>阶段尝试 ${e.stageAttempt} · 输入 ${e.inputSeq}</small>` : ''}</div>`;
}
function perRunRecoverySummary(records: readonly AttemptRecord[], maxRecoveries: number): string {
  const byRun = new Map<number, number>();
  for (const a of records) {
    const prev = byRun.get(a.task.runNo) ?? 0;
    if (a.task.recoveries >= prev) byRun.set(a.task.runNo, a.task.recoveries);
  }
  const runs = [...byRun.entries()].sort((a, b) => a[0] - b[0]);
  return runs.map(([runNo, rec]) => {
    if (runNo === 1) return `首次自动恢复 ${rec} / ${maxRecoveries}`;
    if (runs.length === 2 && runNo === 2 && runs[0][0] === 1) return `复检自动恢复 ${rec} / ${maxRecoveries}`;
    return runs[0][0] === 1 ? `复检 #${runNo - 1} 自动恢复 ${rec} / ${maxRecoveries}` : `第 ${runNo} 轮自动恢复 ${rec} / ${maxRecoveries}`;
  }).join(' · ');
}
function resolveChainSummary(tab: WorkbenchDelegationTab, d: DelegationRecord, options: InspectorOptions): ChainExecutionSummary | undefined {
  const fromTab = tab.chainSummary?.chainId === d.chainId ? tab.chainSummary : undefined;
  const fromLive = options.chainSummary?.chainId === d.chainId ? options.chainSummary : undefined;
  if (fromTab && fromLive) {
    return fromLive.startedCount > fromTab.startedCount || fromLive.used > fromTab.used ? fromLive : fromTab;
  }
  return fromLive ?? fromTab;
}
function summarizeTaskUsage(records: readonly AttemptRecord[], startedCount: number): CollaborationUsageSummary {
  let inputSum = 0; let outputSum = 0; let hasIn = false; let hasOut = false;
  let measuredAttempts = 0; let unknownAttempts = 0;
  for (const a of records) {
    if (!a.execution) continue;
    const i = a.execution.inputTokens;
    const o = a.execution.outputTokens;
    const okIn = typeof i === 'number' && Number.isFinite(i) && i > 0;
    const okOut = typeof o === 'number' && Number.isFinite(o) && o > 0;
    if (okIn) { inputSum += Math.round(i); hasIn = true; }
    if (okOut) { outputSum += Math.round(o); hasOut = true; }
    if (okIn || okOut) measuredAttempts += 1;
    else unknownAttempts += 1;
  }
  const extra = Math.max(0, startedCount - (measuredAttempts + unknownAttempts));
  return {
    ...(hasIn ? { inputTokens: inputSum } : {}),
    ...(hasOut ? { outputTokens: outputSum } : {}),
    measuredAttempts,
    unknownAttempts: unknownAttempts + extra,
  };
}
function history(tab: WorkbenchDelegationTab, d: DelegationRecord, options: InspectorOptions) {
  const t = d.task!;
  const records = [...(tab.attempts ?? []).filter(a => a.task.runNo < t.runNo || a.task.runNo === t.runNo && a.task.attemptNo < t.attemptNo), d as AttemptRecord];
  const steps = records.map(a => {
    const fault = a.faultKind ? faultNames[a.faultKind] : undefined;
    const stopping = a.task.stopped && a.faultKind ? ' · 已确认停止' : '';
    const receipt = (a.task.findings ?? []).map(f => `<div class="cv-finding"><strong>${({ adopted:'已采用',rejected:'未采用',pending:'待处理' })[f.decision]} · ${esc(f.evidence)}</strong><p>${esc(f.reason)}</p>${f.verification ? `<p>验证：${esc(f.verification)}</p>` : f.decision === 'adopted' ? '<small>尚未验证</small>' : ''}</div>`).join('');
    const at = a.startedAt ?? a.finishedAt;
    return `<li><div class="cv-line"><strong>${esc(fault ?? (a === records.at(-1) ? taskStatus(d) : delegationStatusLabel(a.status as DelegationRecord['status'])))}${stopping}</strong><time>${at ? esc(clock(at)) : ''}</time></div>
      ${a.task.lastAction ? `<p>${esc(a.task.lastAction)}</p>` : ''}${callDetails(a)}${a.error ? `<p>${esc(a.error)}</p>` : ''}${a.conclusion ? `<p class="cv-conclusion">${esc(a.conclusion)}</p>` : ''}${receipt}</li>`;
  }).join('');
  const maxRecoveries = options.policy.maxRecoveries ?? 2;
  const recoveryText = perRunRecoverySummary(records, maxRecoveries);
  const chain = resolveChainSummary(tab, d, options);
  const summaryLines = chain
    ? [
        `委派 ${chain.used} / ${chain.limit} · ${recoveryText} · 全链共启动 ${chain.startedCount} 次${chain.startedCount > t.startedCount ? `（本任务 ${t.startedCount} 次）` : ''}`,
        `全链用量 ${formatChainUsage(chain)}`,
      ]
    : [
        `${recoveryText} · 本任务共启动 ${t.startedCount} 次`,
        `本任务用量 ${formatChainUsage({ startedCount: t.startedCount, usage: summarizeTaskUsage(records, t.startedCount) })}`,
      ];
  const summaryHtml = `<div class="cv-summary" data-cv-chain-summary>${summaryLines.map(line => `<span>${esc(line)}</span>`).join('')}</div>`;
  const compare = records.length > 1 ? `<details data-cv-compare><summary>对比首次与当前调用</summary><div class="cv-compare">${callDetails(records[0])}${callDetails(records.at(-1)!)}</div></details>` : '';
  return `<div class="cv-story"><strong>${esc(d.title)}</strong><p>${esc(authors[t.origin])} · ${esc(t.intent)}</p>${summaryHtml}${compare}<ol>${steps}</ol>${d.livePreview ? `<p>${esc(d.livePreview)}</p>` : ''}</div>`;
}
function basis(tab: WorkbenchDelegationTab, d: DelegationRecord, policy: SessionCollaborationPolicyInput) {
  const t = d.task!;
  const reason = d.triggerReason || d.instruction;
  const locked = Object.entries(t.locks).filter(([,v]) => !!v).map(([k,v]) => k === 'accountId' ? t.route.accountLabel : v);
  const items = [['为什么协作',reason],['结束条件',t.expected],['选择依据',`${authors[t.origin]} · ${routeText(t.route)}`],
    ['权限',`${d.mode === 'write' ? '可写' : '只读'} · 跟随主会话（${permissionModeLabel[d.effectivePermissionMode]}） · L${t.route.tier} ${layers[t.route.tier]}`],
    ['本次锁定',locked.join(' · ') || '未点名，在授权范围内选择'],['故障接力',t.relayStopped ? '已手动停止' : relayLabel(policy)]];
  const log = (tab.controls ?? []).map(({ actor, at, command }) => `<p>${esc(clock(at))}　${esc(actor === 'core' ? '核心' : actor === 'steward' ? '管家（自动）' : actor.startsWith('agent:') ? '主 Agent' : actor.startsWith('mobile:') ? '你（移动端）' : actor.startsWith('desktop:') ? '你（远端桌面）' : '你')} · ${esc(cmdLabels[command.action])}${command.reason ? ' · '+esc(command.reason) : ''}${command.findings?.map(f => ` · ${esc(f.evidence)}：${esc(f.reason)}`).join('') ?? ''}</p>`).join('');
  return `<div class="cv-story">${items.map(([label,detail])=>`<strong>${label}</strong><p>${esc(detail)}</p>`).join('')}${log ? `<strong>操作记录</strong>${log}` : ''}</div>`;
}
export interface InspectorOptions {
  policy: SessionCollaborationPolicyInput;
  routes: Route[];
  error?: string;
  loading?: boolean;
  intervening?: boolean;
  selected?: string;
  chainSummary?: ChainExecutionSummary;
}
function tools(d: DelegationRecord, options: InspectorOptions, busy: boolean) {
  const t = d.task!;
  const pending = d.startApprovalStatus === 'pending';
  const terminal = !isActiveDelegationStatus(d.status);
  const user = t.owner === 'user';
  const btn = (action: TaskCommand['action']) => command(d,action,busy);
  if (t.waived || d.deliveredToParent && (d.status === 'completed' || t.origin === 'auto')) return '';
  const canReturn = d.status === 'completed' && d.conclusion?.trim() && d.execution && !t.hold && (d.mode === 'write' || d.readonlyVerification === 'clean');
  const candidates = choices(options.policy, options.routes, t.slot === undefined ? {} : t.locks).filter(r => r.tier <= t.minProtection);
  const candidateGroups = groupRoutes(candidates);
  const selected = candidates.find(r => r.id === options.selected) ?? candidates.find(r => r.id !== t.route.id) ?? candidates[0];
  const selectedGroup = selected ? candidateGroups.find(g => g.key === routeGroupKey(selected)) : undefined;
  const replaceCaliper = selectedGroup && selected && selectedGroup.routes.filter(r => Boolean(r.effort)).length > 1
    ? `<div class="cv-slot-caliper">${collabCaliperHtml({ editKey: 'replace-effort', routes: selectedGroup.routes, active: selected, disabled: busy })}</div>`
    : '';
  const change = !t.stopping && d.status !== 'cancelled' && d.status !== 'completed' && !d.deliveredToParent;
  const canWaive = terminal && (t.origin !== 'auto' || t.hold);
  const intervention = options.intervening ? `<section class="cv-intervene">
    ${change ? options.loading ? '<p>正在读取授权组合…</p>' : `<div class="cv-slot"><label class="cv-slot-label">本次改派<select data-cv-replace="${esc(d.id)}">${candidateGroups.map(g => {
      const picked = selectedGroup === g && selected ? selected : resolveGroupActiveRoute(options.policy, g);
      return `<option value="${esc(picked.id)}"${selectedGroup === g ? ' selected' : ''}>${esc(routeGroupText(g))}</option>`;
    }).join('')}</select></label>${replaceCaliper}</div>
      ${selected ? `<p>${esc(routeText(selected))} · L${selected.tier} ${layers[selected.tier]}。${pending ? '原请求未启动。' : '先停原执行，再以摘要接续。'}${d.mode === 'write' ? '写入按主会话当前权限和授权范围重新检查。' : ''}</p>${btn('reassign')}` : '<p>暂无符合授权与保护等级的组合。</p>'}` : ''}
    ${options.error ? `<p role="alert">${esc(options.error)}</p>` : ''}
    ${!terminal && !t.relayStopped ? btn('stop-relay') : ''}${!terminal && !t.stopping ? btn('cancel') : ''}
    ${canWaive ? `<label class="cv-slot">撤销原因<input data-cv-reason maxlength="500" required placeholder="撤销不代表通过"></label>${btn('waive')}` : ''}
    ${user && canReturn ? `<details><summary>回传结果</summary><p class="cv-conclusion">${esc(d.conclusion)}</p>${btn('return')}</details>` : ''}</section>` : '';
  return `<div class="cv-tools">${intervention}<div class="cv-line">${pending ? btn('approve')+btn('deny') : user ? btn('handback') : d.status !== 'cancelled' && !d.deliveredToParent ? btn('takeover') : ''}
    <button class="btn-line" type="button" data-cv-tools="${esc(d.id)}" aria-expanded="${!!options.intervening}">${options.intervening ? '收起干预' : '干预'}</button></div></div>`;
}
export function inspector(tab: WorkbenchDelegationTab, options: InspectorOptions, busy: boolean, conversation: string, input: string) {
  const d = tab.delegation!;
  const t = d.task!;
  const page = tab.page ?? 'history';
  const pages = { history: '执行历史', basis: '决策依据', conversation: '子会话' };
  const childSession = tab.item?.session;
  const silenceMs = d.status === 'running' && childSession ? runningSilenceMs(childSession) : undefined;
  const lastRoundSteps = childSession?.rounds.at(-1)?.steps ?? [];
  const hasRunningTool = lastRoundSteps.some(s => s.status === 'running' && s.kind !== 'reasoning' && s.kind !== 'text');
  const showSilenceHint = silenceMs !== undefined && silenceMs >= RUNNING_SILENCE_HINT_MS;
  const isUpstreamSilent = showSilenceHint && !hasRunningTool;
  const silenceNotice = showSilenceHint
    ? (hasRunningTool
      ? `已 ${sessionDuration(silenceMs)} 无新输出 · 后台命令或工具执行中`
      : `已 ${sessionDuration(silenceMs)} 无上游新输出 · 持续无响应将自动断开重连重试，也可点「干预」改派或终止`)
    : '';
  const headHtml = `<div class="wb-dlg-head"><div class="cv-line"><strong>${esc(t.route.name)} · ${d.mode === 'write' ? '可写' : '只读'}</strong><span>${esc(taskStatus(d))}</span></div>
    <div class="cv-nav">${Object.entries(pages).map(([k,v])=>`<button type="button" data-cv-tab="${k}" aria-pressed="${page===k}">${v}</button>`).join('')}</div>
    ${t.owner === 'user' ? '<small>由你接管 · 已暂停自动接力与回传，原权限和审批不变</small>' : t.hold ? `<small>${esc(t.hold)}</small>` : ''}
    ${silenceNotice ? `<small data-cv-silence-hint>${esc(silenceNotice)}</small>` : ''}
    ${tab.error ? `<p role="alert">${esc(tab.error)}</p>` : ''}</div>`;
  const scrollBodyHtml = page === 'history' ? history(tab,d,options) : page === 'basis' ? basis(tab,d,options.policy) : conversation;
  const supplements = t.supplements ?? [];
  const latest = supplements.at(-1);
  const sent = latest && tab.item?.session.rounds.some(r=>r.inputs.some(i=>i.clientMessageId === latest.id && i.delivered));
  const sendLabel = sent
    ? (isUpstreamSilent ? '已入队当前轮次（上游流静默中，待重连后生效）' : '已送达')
    : '已提交';
  const note = latest ? `<small class="cv-send-state">${sendLabel} · ${esc(latest.text.slice(0,80))}</small>` : '';
  const canReply = !t.stopping && !t.stopped && !t.hold && !d.deliveredToParent
    && (d.status === 'running' || (t.owner === 'user' && (d.status === 'completed' || d.status === 'needs_clarification')));
  const footerHtml = `${note}${canReply ? input : ''}${tools(d,options,busy)}`;
  return { headHtml, scrollBodyHtml, footerHtml };
}
