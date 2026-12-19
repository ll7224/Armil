/**
 * 偃师主界面 (App)：一个大厅。
 *
 * 一屏四块：顶栏（截至时刻、进行中 / 等你处理 / 今日完成 / 今日花费）、进度（各阶段上的任务）、
 * 等你处理（同类合成一行，可成组合并）、右侧常驻的总管。点任何任务、待办或配置项都从右侧滑出抽屉，Esc 返回；
 * 接入、机器、用量与任务归档收在「设置」页。设计见 docs/superpowers/specs/2026-11-12-lobby-design.md。
 *
 * 数据：实时看板（快照 + SSE）驱动大厅；看板一变就去刷新「等你处理」与抽屉里的任务详情。
 * 渲染按区域进行：顶栏、桌面（大厅或设置）、抽屉各自重画；抽屉里的决定区（放行板）只在它代表的决定或状态变化时才重画，
 * 正在填写的回答和说明不会被实时更新冲掉。
 */
import { CoordinationUi, historyHtml } from './coordination.js';
import { ConnectionDiagnosticsUi, readConnectionForm } from '../connection-diagnostics.js';
import { CoreClient, type PendingDecisions } from '../api.js';
import { restartAndWaitForCore } from '../core-sync.js';
import { isLocalHostContext } from '../hosts.js';
import { defaultPermissionModeForEngine, permissionGroupForEngine, type ProcessInventoryResponse, type WorktreeCleanupTarget, type WorktreeInventoryResponse } from '../cockpit.js';
import { formatWorktreeBytes, isBlockedInventoryItem, isDirtyInventoryItem, worktreesInventoryHtml, worktreesSettingsHtml, type WorktreePolicyDraft } from './worktrees-settings.js';
import { processesSettingsHtml, type ProcessPolicyDraft } from './processes-settings.js';
import { MobileSettingsController } from './mobile-settings.js';
import { invoke } from '@tauri-apps/api/core';
import type { Board } from '../board.js';
import { decisionWorkItem, toDecisions, type Decision } from '../decisions.js';
import { deleteToken, inTauri, rememberLastSeen, rememberTheme, savedLastSeen, savedTheme } from '../credentials.js';
import { AWAY_MIN_MS, awaySummary, batchId, lanes, mergeInOrder, orderGroups, startOfToday, topCounts, waitingCount, withAdviceOrder, withPlanApproval, type OrderGroup, type OrderKey } from '../lobby.js';
import type { CoordinationAdvice } from '../coordination.js';
import { LiveBoard, type ConnectionState } from '../live-board.js';
import { buildTimeline, hasMobileActor, type TimelineEntry } from '../timeline.js';
import type { BoardItem, Conversation, GateAction, LocalCli, TaskEvent, ModelProvider, Policies, StageActivity, ProgressSnapshot, ProjectSummary, ProjectUsage, PublishAgentOptions, UsageOverview, SetupAgent, SetupChange, SetupSnapshot, WorkItemDetail, JoinCode, Machines } from '../types.js';
import { buildGraph, mergeProgress } from '../progress.js';
import { progressGraph } from './progress-graph.js';
import { readAllQuestionDrafts, readQuestionAnswers } from './question-card.js';
import { agentChoiceHtml, readAgentChoice } from '../agent-choice.js';
import { blockedPlate, clearedPlate, instructionSection, intakePlate, looseSheet, plate, receiptPayload, relationSection, STATUS_NAMES, taskSheet, type InstructionFormState, type PlateState, type ReceiptDraft, type RelationFormState } from './detail.js';
import { relationRequest } from '../relations.js';
import { INSTRUCTION_STATUS_LABELS, newInstructionDraft } from '../instructions.js';
import { callsign, clock, esc } from './dom.js';
import { ICONS } from './icons.js';
import { usagePanel } from './usage.js';
import { ordersHtml, pendingPolicyHtml, progressHtml, rulesHtml, settingsHtml, taskRow, topBar, type BatchState, type SettingsRestartUiState, type SettingsTab, type Theme } from './lobby.js';
import { boundMachineLabel, machineChoiceHtml, machineList, machineSheet, readMachineForm } from './machines.js';
import { archivableIn, splitArchived } from '../archive.js';
import { isGitlabUrl, modelRefOptions, setupList, setupSheet, suggestProviderName, type SetupKind } from './setup.js';
import { ENGINE_PROVIDER, PROVIDER_ENGINE, SMALL_MODEL_ENGINES, type CliEngine } from '../engines.js';
import { discussionLog, discussionSection, talkEntry, talkSheet } from './discussion.js';
import { carryWatchFailure, watchableStage, watchApprovalsHtml, watchBannerHtml, watchEntry, watchInputNote, watchLogHtml, watchPlaceholder, watchSheet, type WatchControlState } from './activity.js';
import {projectPlans} from './project-plans.js';
import {inspectionForm,projectSuggestions} from './project-inspection.js';
import { ConversationEditors, mergeDiscussionSnapshot, replyState, upsertMessage } from '../discussion.js';
import { affectedAgents, agentDraftForConnection, engineDraft, localImport, modelsForConnection, recommendRoles, ROLE_PRESETS, smallModelChoice, uniqueId, type SetupDraft } from '../local-setup.js';

/** 桌面：大厅，或设置页 */
type View = 'lobby' | 'settings';
/** 抽屉里打开的东西；没有时抽屉收起 */
type Selection = { kind: 'task'; id: string } | { kind: 'decision'; key: string } | { kind: 'new' }
  /** 只读的历史协调对话 */
  | { kind: 'history'; id: string }
  /** 直接和它对话：任务的产品经理（大厅 L5） */
  | { kind: 'talk'; id: string }
  /** 看执行中的 Agent 在做什么（大厅 L6 的第一步：旁观） */
  | { kind: 'watch'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'setup'; section: SetupKind; id?: string; draft?: SetupDraft }
  /** 远端机器（D24）：id 为空表示添加机器 */
  | { kind: 'machine'; id?: string };

/** 提取错误文本：兼容 Error 实例与 Tauri invoke 抛出的纯字符串错误 */
function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error ?? '未知错误');
}

/** 归档页按状态分组：已结束的才能归档 */
const ARCHIVE_BAYS: Array<{ status: BoardItem['status']; title: string }> = [
  { status: 'completed', title: '已完成' },
  { status: 'failed', title: '已失败' },
];

/** 设置页里属于接入配置的分页 */
const SETUP_TABS = new Set<SettingsTab>(['connection', 'agent', 'project']);

/**
 * 读取澄清作答表单：每个问题自己填写的内容优先，其次取所选选项的文字（与飞书卡片的规则一致）。
 * 选项文字从选中按钮旁的标签读取，提交的仍是文字回答，回答来源由核心按内容判断。
 */
export function clarificationAnswers(form: HTMLFormElement): string[] {
  return [...form.querySelectorAll<HTMLElement>('[data-question]')].map(item => {
    const index = item.dataset.question!;
    const custom = item.querySelector<HTMLTextAreaElement>(`textarea[name="answer-${index}"]`)?.value.trim() ?? '';
    if (custom) return custom;
    const picked = item.querySelector<HTMLInputElement>(`input[name="choice-${index}"]:checked`);
    return picked?.parentElement?.querySelector('span')?.textContent?.trim() ?? '';
  });
}

export class App {
  private board: Board = { seq: 0, items: new Map() };
  private pending?: PendingDecisions;
  private decisions: Decision[] = [];
  private reviews: Awaited<ReturnType<CoreClient['projectReviews']>> = {plans:[],suggestions:[]};
  private reviewsError?: string;
  private projects: ProjectSummary[] = [];
  /** 用量总览（D21 只统计）：累计值在设置的「用量」里按项目展示 */
  private usage?: UsageOverview;
  /** 本机当天 0 点起的用量：顶栏的「今日花费」 */
  private todayUsage?: UsageOverview;
  private connection: ConnectionState = { kind: 'connecting' };
  /** 已经播过「驶向下一阶段」的变化（任务 + 新一段的起点）：大厅重画时不重播 */
  private departed = new Set<string>();
  /** 旁观视图的数据（按任务）与执行中的定时刷新 */
  private activity = new Map<string, { data?: StageActivity; error?: string }>();
  private watchTimer?: ReturnType<typeof setInterval>;
  /**
   * 旁观视图横幅上接管操作的界面状态（PC-07）：只对这一个阶段的这次执行有效，换了就不再显示。
   * failed：刚失败、还没重读执行；重读时执行已换成另一次的，失败原因带到新的那次横幅上（carryWatchFailure）
   */
  private watchControl?: WatchControlState & { stageId: string; attempt: number; failed?: boolean };
  /** 审批规则（L7）：规则表、各项目开关与最近的代办；旧核心没有时为空 */
  private policies?: Policies;
  private policiesError?: string;
  /** 正在保存的「项目:规则」 */
  private policyBusy?: string;
  /** 总管对每组待决定事项的处理建议（L4）；旧核心或没有协调 Agent 时为空 */
  private advice = new Map<string, CoordinationAdvice>();
  /** 你离开期间：从上次在场的时刻算起；看过（点「知道了」）后清空 */
  private awaySince?: string;
  /** 进度图的数据（最近 7 天）；核心没有进度接口（旧核心）时为空，进度退回阶段行 */
  private progress?: ProgressSnapshot;
  private view: View = 'lobby';
  private settingsTab: SettingsTab = 'connection';
  private theme: Theme = savedTheme();
  /** 「等你处理」里展开逐个看的组 */
  private expanded = new Set<OrderKey>();
  /** 正在进行或刚结束的成组合并；结束后的说明留在 batchNotice，直到下一次成组操作 */
  private batch?: BatchState;
  private batchNotice?: { message: string; error?: boolean };
  /**
   * 「全部归档」的界面内确认：点按钮后在分组标题里换成「确认 / 取消」，再点确认才发请求。
   * 偃师运行在 WKWebView 里，window.confirm / alert 不会弹出（confirm 直接视为取消），不能用。
   */
  private archiveConfirm?: BoardItem['status'];
  /** 归档的结果或失败原因，显示在任务归档页顶部；下一次操作或离开设置页时清除 */
  private archiveNotice?: { message: string; error?: boolean };
  /** 项目范围：进度与等你处理只看这个项目；没有表示全部项目 */
  private project?: string;
  private selection?: Selection;
  /** 抽屉不分窄屏宽屏都能操作；保留这个开关给详情渲染函数，始终为 false */
  private readonly compact = false;
  private details = new Map<string, { detail: WorkItemDetail; timeline?: { entries: TimelineEntry[]; truncated: boolean }; usage?: ProjectUsage }>();
  private plates = new Map<string, PlateState & { workItemId?: string }>();
  /** 各任务「追加执行要求」的草稿与提交状态；草稿带幂等键，发送失败重试沿用同一个键 */
  private instructionForms = new Map<string, InstructionFormState>();
  /** 各任务关联区的新建草稿与移除确认；草稿带幂等键，登记成功后才换新 */
  private relationForms = new Map<string, RelationFormState>();
  private drawnPlate = '';
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 每分钟重画一次顶栏与大厅：「已等多久」「截至」随时间变化 */
  private clockTimer?: ReturnType<typeof setInterval>;
  private live?: LiveBoard;
  private readonly root: HTMLElement;
  private setupData?: SetupSnapshot;
  /** 设置页「立即重启核心」按钮状态（CR-02） */
  private coreRestartUi?: SettingsRestartUiState;
  /** 各项目发布时可选的执行 Agent；进入新建任务时按需读取，配置在核心重启后才变化 */
  private readonly agentOptions = new Map<string, PublishAgentOptions['options']>();
  private setupError?: string;
  private localCli?: LocalCli[];
  /** 「机器」分页（D24）：列表、读取错误、刚生成的加入码（只显示这一次）与保存结果 */
  private machinesData?: Machines;
  private machinesError?: string;
  private joinCode?: JoinCode;
  private machineFeedback?: { message: string; error?: boolean };
  private machinesTimer?: ReturnType<typeof setInterval>;
  /** 移动端设备名缓存：时间线里出现 `mobile:<deviceId>` 时按需拉取映射设备名 */
  private mobileDeviceNames?: Map<string, string>;
  /** 「Worktrees」设置分页（WT-06）：跨项目策略、四类盘点与批量安全清理 */
  private worktreesData?: WorktreeInventoryResponse;
  private worktreesError?: string;
  private worktreesLoading = false;
  /** 「进程治理」设置分页：三引擎常驻进程盘点、单条/一键休眠与全局自动治理策略 */
  private processesData?: ProcessInventoryResponse;
  private processesError?: string;
  private processesLoading = false;
  private processesBusy = false;
  private processesParkingId?: string;
  private processesNotice?: { message: string; error?: boolean };
  private processesPolicyDraft?: ProcessPolicyDraft;
  private mobileSettingsCtrl?: MobileSettingsController;
  private processesLoadSeq = 0;
  private worktreesLoadSeq = 0;
  private worktreesBusy = false;
  private worktreesSelected = new Set<string>();
  private worktreesForceConfirm = false;
  private worktreesNotice?: { message: string; error?: boolean };
  private worktreesPolicyDraft?: WorktreePolicyDraft;
  /** 已打开过的任务的讨论区；data 缺省表示正在读取 */
  private discussions = new Map<string, { data?: Conversation; error?: string }>();
  private discussionLoads = new Map<string, { events: Conversation['messages']; generation: number }>();
  private discussionGeneration = 0;
  private readonly editors = new ConversationEditors();
  private discussionEventRevision = new Map<string, number>();
  /** 导入的连接保存后，「继续添加 Agent」要用的草稿 */
  private continueDraft?: SetupDraft;
  private connectionDiagnostics: ConnectionDiagnosticsUi;
  private coordination: CoordinationUi;

  private readonly lifetime = new AbortController();

  constructor(
    private readonly client: CoreClient,
    mount: HTMLElement,
    private readonly onSignOut: (message?: string) => void,
    private readonly onCockpit?: () => void,
    private readonly hostOptions?: {
      isLocalCore?: () => boolean;
      onAuthRevoked?: (code: string | undefined, reason: string) => void;
      onDisconnect?: () => Promise<void> | void;
      /** P0-01 Path C-3：工厂大厅与驾驶舱共享同一套 Sidecar 归属守卫与重启轮询 */
      verifySidecarBeforeConnect?: (isReconnect: boolean) => Promise<boolean>;
      onSidecarDisconnected?: (reason?: string) => void;
      onSidecarRestarting?: (previousPid?: number) => void;
      onSidecarRestartEnded?: () => void;
      verifySidecarOwner?: () => Promise<{ running: boolean; baseUrl?: string; pid?: number } | null>;
      onSidecarRebound?: (baseUrl: string) => void;
    },
  ) {
    this.root = mount;
    this.coordination = new CoordinationUi(client, id => this.focusTask(id), id => this.select({ kind: 'history', id }), id => this.projectName(id), id => this.select({ kind: 'project', id }));
    this.connectionDiagnostics = new ConnectionDiagnosticsUi(client, () => this.setupData?.pricing ?? []);
  }

  private isLocalCore(): boolean {
    return this.hostOptions?.isLocalCore ? this.hostOptions.isLocalCore() : isLocalHostContext(this.client.baseUrl);
  }

  // ───────────── 启动与数据 ─────────────

  async start(): Promise<void> {
    this.applyTheme();
    this.root.innerHTML = this.shell();
    this.bind();
    await this.loadProjects();
    if (this.lifetime.signal.aborted) return;
    void this.refreshUsage();
    void this.loadProgress();
    this.live = new LiveBoard(this.client, {
      onBoard: board => this.onBoard(board),
      onState: state => this.onConnection(state),
      onEvent: event => this.onEvent(event),
      ...(this.hostOptions?.verifySidecarBeforeConnect ? { verifyBeforeConnect: this.hostOptions.verifySidecarBeforeConnect } : {}),
      ...(this.hostOptions?.onSidecarDisconnected ? { onDisconnected: this.hostOptions.onSidecarDisconnected } : {}),
    });
    void this.live.start();
    const head = this.root.querySelector<HTMLElement>('.side-head');
    const body = this.root.querySelector<HTMLElement>('.side-body');
    if (head && body) { this.coordination.mount(head, body); void this.coordination.refresh(); }
    // 你离开期间：上次在场的时刻；之后在前台时每分钟记一次，切到后台时再记一次
    this.awaySince = savedLastSeen(this.client.baseUrl);
    this.markSeen();
    document.addEventListener('visibilitychange', this.onVisibility);
    this.clockTimer = setInterval(() => { this.renderTop(); if (this.view === 'lobby') this.renderDesk(); this.markSeen(); }, 60_000);
    this.renderAll();
  }

  /** 回到前台：从上次在场算「你离开期间」；切到后台：记下此刻 */
  private readonly onVisibility = () => {
    if (document.visibilityState === 'visible') { this.awaySince = savedLastSeen(this.client.baseUrl) ?? this.awaySince; this.renderAway(); }
    this.markSeen(true);
  };

  /** 在前台时记下「上次在场」；force 用于切到后台的那一刻 */
  private markSeen(force = false): void {
    if (force || document.visibilityState === 'visible') rememberLastSeen(this.client.baseUrl, new Date().toISOString());
  }

  stop(): void {
    this.lifetime.abort();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.connectionDiagnostics.cancelAll();
    this.coordination.detach();
    this.live?.stop();
    for (const timer of this.timers.values()) clearTimeout(timer);
    clearInterval(this.clockTimer);
    clearInterval(this.watchTimer);
    this.mobileSettingsCtrl?.destroy();
    this.mobileSettingsCtrl = undefined;
    this.leaveMachines();
  }

  /** 从驾驶舱跳来时直接打开设置的某个分页（如「管理项目」→ 项目） */
  openSettings(tab: SettingsTab): void {
    this.settingsTab = tab;
    this.setView('settings');
  }

  /** 深链接、⌘K 与外部跳转：在抽屉里打开某个任务 */
  focusTask(id: string, _delegationId?: string): void {
    this.select({ kind: 'task', id });
  }

  private async loadProjects(): Promise<void> {
    try {
      this.projects = (await this.client.projects()).projects;
    } catch {
      // 核心未启动时项目列表为空，连上后在 onConnection 里补拉
    }
  }

  private onBoard(board: Board): void {
    const selected = this.taskId();
    const before = selected ? this.board.items.get(selected)?.updatedAt : undefined;
    const stagesBefore = selected ? JSON.stringify(this.board.items.get(selected)?.stages) : '';
    this.board = board;
    this.renderTop();
    if (this.view === 'lobby' || (this.view === 'settings' && this.settingsTab === 'archive')) this.renderDesk();
    this.debounce('decisions', 200, () => void this.refreshDecisions());
    this.debounce('usage', 3_000, () => void this.refreshUsage());
    if (selected) {
      const item = board.items.get(selected);
      if (item && (item.updatedAt !== before || JSON.stringify(item.stages) !== stagesBefore)) this.debounce('detail', 300, () => void this.loadDetail(selected));
    }
  }

  /** 讨论区不在看板里：按事件合并消息；阶段变化可能改变「能否在讨论中出方案」，重新读取 */
  private onEvent(event: TaskEvent): void {
    // 进度图只重取变化的那一个任务，不拉全量
    const changed = event.type === 'work_item.created' || event.type === 'work_item.updated' ? event.payload.workItem.id
      : event.type === 'work_item.deleted' ? event.payload.workItemId
      : event.type === 'stage_task.updated' ? event.payload.stageTask.workItemId
      : event.type === 'work_item.relation' ? event.payload.relation.targetWorkItemId : undefined;
    if (event.type === 'work_item.deleted' && this.selection && 'id' in this.selection && this.selection.id === event.payload.workItemId) {
      this.selection = undefined;
      this.renderPane();
      if (this.view === 'lobby' || (this.view === 'settings' && this.settingsTab === 'archive')) this.renderDesk();
    }
    if (changed && this.progress) this.debounce(`progress:${changed}`, 300, () => void this.refreshProgressItem(changed));
    if (changed && this.selection?.kind === 'watch' && this.selection.id === changed) this.debounce('watch', 500, () => void this.loadActivity(changed));
    if (event.type === 'work_item.relation') {
      const { relation } = event.payload;
      this.debounce('decisions', 200, () => void this.refreshDecisions());
      const selected = this.selection?.kind === 'task' ? this.selection.id : undefined;
      if (selected && (selected === relation.sourceWorkItemId || selected === relation.targetWorkItemId)) this.debounce('detail', 300, () => void this.loadDetail(selected));
      return;
    }
    if (event.type === 'work_item.instruction') {
      const { instruction } = event.payload;
      this.debounce('decisions', 200, () => void this.refreshDecisions());
      const selected = this.selection?.kind === 'task' ? this.selection.id : undefined;
      if (selected && (selected === instruction.workItemId || selected === instruction.targetWorkItemId)) this.debounce('detail', 300, () => void this.loadDetail(selected));
      return;
    }
    // 总管常驻在大厅右侧：对话或它关联的任务变化时刷新
    if (event.type === 'coordination.updated' || (event.type === 'work_item.updated' && this.coordination.links(event.payload.workItem.id)))
      this.debounce('coordination',100,()=>void this.coordination.refresh());
    if (event.type === 'policy_action.updated') this.debounce('policies', 300, () => void this.refreshPolicies());
    // 建议写好、或待决定事项变了（门禁、越界、澄清、方案）都可能改变建议
    if (event.type === 'coordination.updated' || event.type === 'gate.updated' || event.type === 'escalation.updated' || event.type === 'artifact.updated' || event.type === 'project_plan.updated')
      this.debounce('advice', 400, () => void this.refreshAdvice());
    if(event.type==='project_plan.updated' || event.type==='project_suggestion.updated') {
      const projectId=event.type==='project_plan.updated'?event.payload.plan.projectId:event.payload.suggestion.projectId;
      const id=`project:${projectId}`;
      this.debounce('decisions',200,()=>void this.refreshDecisions());
      if(this.discussions.has(id))void this.loadDiscussion(id);
      return;
    }
    if (event.type === 'discussion.updated' || event.type === 'project_discussion.updated') {
      const { message } = event.payload;
      const id = event.type === 'project_discussion.updated' ? `project:${message.projectId}` : 'workItemId' in message ? message.workItemId : '';
      this.discussionEventRevision.set(id, (this.discussionEventRevision.get(id) ?? 0) + 1);
      const loading = this.discussionLoads.get(id);
      if (loading) loading.events.push(message);
      const cached = this.discussions.get(id);
      if (!cached?.data) return;
      cached.data = { ...cached.data, messages: upsertMessage(cached.data.messages, message) };
      this.renderDiscussion(id);
      // 任务详情里只有对话入口（最近一条的摘要），跟着重画
      if (this.selection?.kind === 'task' && this.selection.id === id) this.debounce('talk-entry', 300, () => this.renderPane());
      if ('artifactId' in message && message.artifactId) this.debounce(`discussion:${id}`, 300, () => void this.loadDiscussion(id));
    } else if (event.type === 'stage_task.updated' && this.discussions.has(event.payload.stageTask.workItemId)) {
      const id = event.payload.stageTask.workItemId;
      this.debounce(`discussion:${id}`, 300, () => void this.loadDiscussion(id));
    }
  }

  private async loadDiscussion(id: string): Promise<void> {
    if (!this.discussions.has(id)) this.discussions.set(id, {});
    const prior = this.discussionLoads.get(id);
    const load = { generation: ++this.discussionGeneration, events: prior?.events ?? [] };
    this.discussionLoads.set(id, load);
    try {
      const data = id.startsWith('project:') ? await this.client.projectDiscussion(id.slice(8)) : await this.client.discussion(id);
      if (this.discussionLoads.get(id) !== load) return;
      this.discussions.set(id, { data: { ...data, messages: mergeDiscussionSnapshot(data.messages, load.events) } });
    } catch (error) {
      if (this.discussionLoads.get(id) !== load) return;
      this.discussions.set(id, { ...this.discussions.get(id), error: (error as Error).message });
    } finally {
      if (this.discussionLoads.get(id) === load) this.discussionLoads.delete(id);
    }
    this.renderDiscussion(id);
  }

  /** 只重画消息列表与发送按钮，不碰输入框里正在写的内容 */
  private renderDiscussion(id: string): void {
    const section = this.root.querySelector<HTMLElement>(`[data-discussion="${CSS.escape(id)}"]`);
    if (!section) return;
    const cached = this.discussions.get(id);
    const plans=this.root.querySelector<HTMLElement>('[data-project-plans]');
    if(plans && id.startsWith('project:')) {
      const content=JSON.stringify(cached?.data?.plans??[]);
      if(plans.dataset.content!==content){plans.innerHTML=projectPlans(cached?.data?.plans);plans.dataset.content=content;}
    }
    const suggestions=this.root.querySelector<HTMLElement>('[data-project-suggestions-slot]');
    if(suggestions && id.startsWith('project:')) {
      const content=JSON.stringify(cached?.data?.suggestions??[]);
      if(suggestions.dataset.content!==content){suggestions.innerHTML=projectSuggestions(cached?.data?.suggestions);suggestions.dataset.content=content;}
    }
    const log = section.querySelector<HTMLElement>('[data-discussion-log]');
    if (log) {
      // 原本就停在底部（或刚打开）时跟随新消息；往上翻看记录时不打断
      const list = log.querySelector<HTMLElement>('.discussion-log');
      const follow = !list || list.scrollTop + list.clientHeight >= list.scrollHeight - 40;
      log.innerHTML = discussionLog(cached?.data, cached?.error, id.startsWith('project:'), log.hasAttribute('data-talk-log'));
      const next = log.querySelector<HTMLElement>('.discussion-log');
      if (next) next.scrollTop = follow ? next.scrollHeight : list!.scrollTop;
    }
    const send = section.querySelector<HTMLButtonElement>('[data-discussion-form] button[type=submit]');
    if (send) send.disabled = !cached?.data || replyState(cached.data.messages).kind === 'replying';
    this.restoreEditor(id);
  }

  /** 输入与请求状态不绑 DOM，切项目、实时更新和宽度切换后仍可恢复。 */
  private rememberEditor():void {
    const section=this.root.querySelector<HTMLElement>('[data-discussion]');
    if(!section)return;
    const editor=this.editors.get(section.dataset.discussion!);
    editor.draft=section.querySelector<HTMLTextAreaElement>('[name=discussion]')?.value??editor.draft;
    const scope=this.root.querySelector<HTMLTextAreaElement>('[name=scope]');
    if(scope)editor.scope=scope.value;
    for(const plan of this.root.querySelectorAll<HTMLElement>('[data-project-plan]')) {
      const note=plan.querySelector<HTMLTextAreaElement>('[name=planNote]');
      if(note)editor.notes.set(plan.dataset.projectPlan!,note.value);
    }
    const suggestions=this.root.querySelector<HTMLElement>('[data-project-suggestions-slot]');
    if(suggestions)editor.selected=new Set([...suggestions.querySelectorAll<HTMLInputElement>('[name=suggestion]:checked')].map(input=>input.value));
    const inspection=this.root.querySelector<HTMLDetailsElement>('.project-inspection');
    if(inspection)editor.inspectionOpen=inspection.open;
  }

  private restoreEditor(id:string):void {
    const section=this.root.querySelector<HTMLElement>(`[data-discussion="${CSS.escape(id)}"]`);
    if(!section)return;
    const editor=this.editors.get(id),cached=this.discussions.get(id);
    const input=section.querySelector<HTMLTextAreaElement>('[name=discussion]');
    if(input && input.value!==editor.draft)input.value=editor.draft;
    const busy=['send','inspection','retry'].some(action=>editor.pending.has(action)) || !cached?.data || replyState(cached.data.messages).kind==='replying';
    const showError=(target:HTMLElement|null,action:string)=>{if(target){target.textContent=editor.errors.get(action)??'';target.hidden=!target.textContent;}};
    for(const button of section.querySelectorAll<HTMLButtonElement>('[data-discussion-form] button,[data-discussion-retry]'))button.disabled=busy;
    showError(section.querySelector('[data-discussion-form] .discussion-error'),'send');
    if(!id.startsWith('project:'))return;
    const scope=this.root.querySelector<HTMLTextAreaElement>('[name=scope]');
    if(scope && scope.value!==editor.scope)scope.value=editor.scope;
    const inspect=this.root.querySelector<HTMLButtonElement>('[data-inspection-form] button[type=submit]');if(inspect)inspect.disabled=busy;
    const inspection=this.root.querySelector<HTMLDetailsElement>('.project-inspection');if(inspection)inspection.open=editor.inspectionOpen;
    showError(this.root.querySelector('[data-inspection-form] .discussion-error'),'inspection');
    for(const plan of this.root.querySelectorAll<HTMLElement>('[data-project-plan]')) {
      const key=plan.dataset.projectPlan!,note=plan.querySelector<HTMLTextAreaElement>('[name=planNote]');
      if(note && note.value!==(editor.notes.get(key)??''))note.value=editor.notes.get(key)??'';
      for(const button of plan.querySelectorAll<HTMLButtonElement>('[data-plan-decision]'))button.disabled=editor.pending.has(`plan:${key}`);
      showError(plan.querySelector('[data-plan-error]'),`plan:${key}`);
    }
    for(const input of this.root.querySelectorAll<HTMLInputElement>('[name=suggestion]'))input.checked=editor.selected.has(input.value);
    for(const button of this.root.querySelectorAll<HTMLButtonElement>('[data-suggestions-decision]'))button.disabled=editor.pending.has('suggestions');
    showError(this.root.querySelector('[data-suggestions-error]'),'suggestions');
  }

  private async sendDiscussion(form:HTMLFormElement):Promise<void> {
    const id=form.closest<HTMLElement>('[data-discussion]')?.dataset.discussion;
    if(!id)return;
    this.rememberEditor();const editor=this.editors.get(id),body=editor.draft.trim();
    if(!body || !this.editors.begin(id,'send'))return;
    this.restoreEditor(id);
    const revision=this.discussionEventRevision.get(id)??0;
    try {
      const message=id.startsWith('project:')?await this.client.postProjectDiscussion(id.slice(8),body):await this.client.postDiscussion(id,body);
      if(editor.draft.trim()===body)editor.draft='';
      const cached=this.discussions.get(id);
      if(cached?.data && (this.discussionEventRevision.get(id)??0)===revision)cached.data={...cached.data,messages:upsertMessage(cached.data.messages,message)};
      this.editors.finish(id,'send');
    }catch(error){this.editors.finish(id,'send',`没有发出：${(error as Error).message}`);}
    this.renderDiscussion(id);
  }

  /** 旁观视图里给执行中的 Agent 补充一条消息（PC-07 第一片）：发出后清空输入框并重读活动，失败把原因写在输入框下 */
  private async sendStageInput(form:HTMLFormElement):Promise<void> {
    const stageId=form.dataset.watchInput,id=this.selection?.kind==='watch'?this.selection.id:undefined;
    const textarea=form.querySelector('textarea')!,body=textarea.value.trim();
    if(!stageId||!id||!body||form.dataset.sending)return;
    const button=form.querySelector<HTMLButtonElement>('button[type=submit]')!,error=form.querySelector<HTMLElement>('.discussion-error')!;
    form.dataset.sending='1';button.disabled=true;error.hidden=true;
    try{await this.client.sendStageInput(stageId,body);if(textarea.value.trim()===body)textarea.value='';}
    catch(failure){error.textContent=`没有发出：${(failure as Error).message}`;error.hidden=false;}
    delete form.dataset.sending;
    await this.loadActivity(id);
  }

  /**
   * 接管 / 打断这一步 / 交还总管（PC-07 第二片）：结果以重读的活动为准，失败把原因写在横幅上。
   * 偃师断线或关掉抽屉都不会交还：接管一直保持到你点「确认交还」。
   */
  /**
   * 接着这次会话重新执行（PC-07 第五片）：与「重试」同一个控制接口，沿用原来的 Agent，认领后即由你接管。
   * 结果以重读的活动为准（新尝试开始后旁观视图换到它），失败把原因写在横幅上。
   */
  private async resumeStage(): Promise<void> {
    const id = this.selection?.kind === 'watch' ? this.selection.id : undefined;
    const activity = id ? this.activity.get(id)?.data : undefined;
    if (!id || !activity || this.watchControl?.busy) return;
    this.watchControl = { stageId: activity.stageId, attempt: activity.attempt, busy: true };
    this.renderPane();
    try { await this.client.controlWorkItem(id, 'resume', { stageId: activity.stageId, attempt: activity.attempt }); this.watchControl = undefined; }
    catch (error) { this.watchControl = { stageId: activity.stageId, attempt: activity.attempt, failed: true, error: `没有接着会话：${(error as Error).message}` }; }
    await this.loadActivity(id);
  }

  /** 接管期间回答一次工具审批（PC-07 第三片）：结果以重读的活动为准，失败把原因写在横幅上 */
  private async decideApproval(stageId: string, requestId: string, decision: 'allow' | 'deny', attempt: number, answers?: Record<string, string[]>): Promise<void> {
    const id = this.selection?.kind === 'watch' ? this.selection.id : undefined;
    if (!id || !stageId || this.watchControl?.busy) return;
    this.watchControl = { stageId, attempt, busy: true };
    this.renderPane();
    try { await this.client.decideStageApproval(stageId, requestId, decision, attempt, undefined, answers); this.watchControl = undefined; }
    catch (error) { this.watchControl = { stageId, attempt, failed: true, error: `没有${decision === 'allow' ? '允许' : '拒绝'}：${(error as Error).message}` }; }
    await this.loadActivity(id);
  }

  private async controlStage(action: 'takeover' | 'interrupt' | 'handback', stageId: string, attempt: number): Promise<void> {
    const id = this.selection?.kind === 'watch' ? this.selection.id : undefined;
    if (!id || !stageId || this.watchControl?.busy) return;
    this.watchControl = { stageId, attempt, busy: true, confirmHandback: action === 'handback' };
    this.renderPane();
    try { await this.client.stageTakeover(stageId, action, attempt); this.watchControl = undefined; }
    catch (error) { this.watchControl = { stageId, attempt, failed: true, error: `没有${{ takeover: '接管', interrupt: '打断', handback: '交还' }[action]}：${(error as Error).message}` }; }
    await this.loadActivity(id);
  }

  private async inspectProject(form:HTMLFormElement):Promise<void> {
    const projectId=form.dataset.projectId!,id=`project:${projectId}`;
    this.rememberEditor();const scope=this.editors.get(id).scope.trim();
    if(!scope || !this.editors.begin(id,'inspection'))return;
    this.restoreEditor(id);
    try{await this.client.inspectProject(projectId,scope);await this.loadDiscussion(id);this.editors.finish(id,'inspection');}
    catch(error){this.editors.finish(id,'inspection',`未开始巡检：${(error as Error).message}`);}
    this.renderDiscussion(id);
  }

  private async retryDiscussion(id:string):Promise<void> {
    if(!this.editors.begin(id,'retry'))return;
    this.restoreEditor(id);
    try{
      if(id.startsWith('project:'))await this.client.retryProjectDiscussion(id.slice(8));else await this.client.retryDiscussion(id);
      await this.loadDiscussion(id);this.editors.finish(id,'retry');
    }catch(error){this.editors.finish(id,'retry');this.discussions.set(id,{...this.discussions.get(id),error:(error as Error).message});}
    this.renderDiscussion(id);
  }

  private onConnection(state: ConnectionState): void {
    this.connection = state;
    if (state.kind === 'live') { void this.coordination.refresh(); void this.loadProgress(); void this.refreshAdvice(); void this.refreshPolicies(); }
    const viewing = this.taskId();
    if (state.kind === 'live' && viewing && this.discussions.has(viewing)) void this.loadDiscussion(viewing);
    if (state.kind === 'live' && this.selection?.kind === 'project') void this.loadDiscussion(`project:${this.selection.id}`);
    if (state.kind === 'live' && this.projects.length === 0) {
      void this.loadProjects().then(() => { this.renderAll(); void this.refreshUsage(); });
    }
    if (state.kind === 'live' && this.view === 'settings' && SETUP_TABS.has(this.settingsTab)) void this.loadSetup();
    if (state.kind === 'live' && this.view === 'settings' && this.settingsTab === 'worktrees') void this.loadWorktrees(true);
    if (state.kind === 'live' && this.view === 'settings' && this.settingsTab === 'processes') void this.loadProcesses(true);
    if (state.kind === 'unauthorized') {
      this.stop();
      if (this.hostOptions?.onAuthRevoked) {
        this.hostOptions.onAuthRevoked(state.code, state.reason);
      } else {
        void deleteToken(this.client.baseUrl).then(() => this.onSignOut('令牌已失效，请重新输入'));
      }
      return;
    }
    this.renderTop();
  }

  private async refreshDecisions(): Promise<void> {
    try {
      const [pending, reviews] = await Promise.allSettled([this.client.pendingDecisions(this.projects.filter(p => p.issues).map(p => p.id)),this.client.projectReviews()]);
      if (pending.status === 'rejected') throw pending.reason;
      this.pending = pending.value;
      if (reviews.status === 'fulfilled') { this.reviews = reviews.value; this.reviewsError = undefined; }
      else this.reviewsError = `项目方案与巡检待审事项未能读取：${(reviews.reason as Error).message}。请确认核心已更新；原任务审批仍可使用。`;
      this.decisions = toDecisions(this.pending, this.board, id => this.projectName(id));
      this.renderTop();
      this.renderAway();
      if (this.view === 'lobby') this.renderDesk();
      if (this.selection?.kind === 'decision') this.renderPane();
      this.renderPlate();
    } catch {
      // 连接问题由实时看板的状态展示；这里静默等待下一次刷新
    }
  }

  /** 累计用量（设置里的「用量」）与今日用量（顶栏）；只是参考信息，取不到时不显示 */
  private async refreshUsage(): Promise<void> {
    const [all, today] = await Promise.allSettled([this.client.usageOverview(), this.client.usageOverview(startOfToday())]);
    if (all.status === 'fulfilled') this.usage = all.value;
    if (today.status === 'fulfilled') this.todayUsage = today.value;
    this.renderTop();
    if (this.view === 'settings' && this.settingsTab === 'usage') this.renderDesk();
  }

  /** 读取最近 7 天的进度；断线重连后整份重读。取不到（旧核心）时进度退回阶段行 */
  private async loadProgress(): Promise<void> {
    try {
      this.progress = await this.client.progress({ since: new Date(Date.now() - 7 * 86_400_000).toISOString() });
    } catch {
      this.progress = undefined;
    }
    if (this.view === 'lobby') this.renderDesk();
  }

  /** 按事件重取一个任务的进度并合并 */
  private async refreshProgressItem(id: string): Promise<void> {
    try {
      const update = await this.client.progress({ workItemId: id });
      if (!this.progress) return;
      this.progress = mergeProgress(this.progress, update, id);
      if (this.view === 'lobby') this.renderDesk();
    } catch {
      // 下一次事件或重连时再取
    }
  }

  private async loadDetail(id: string): Promise<void> {
    try {
      const [detail, history] = await Promise.all([this.client.workItem(id), this.client.workItemEvents(id)]);
      const usage = await this.client.usage(detail.projectId).catch(() => undefined);
      // 绑定了机器的任务显示机器名与状态：还没读过机器列表时读一次，取不到就显示 id
      if (detail.machineId && !this.machinesData) this.machinesData = await this.client.machines().catch(() => undefined);
      if (hasMobileActor(history.events) && !this.mobileDeviceNames) {
        const mobileRes = await this.client.mobileDevices().catch(() => undefined);
        if (mobileRes) {
          this.mobileDeviceNames = new Map(mobileRes.devices.map(d => [d.deviceId, d.deviceName]));
        }
      }
      this.details.set(id, { detail, timeline: { entries: buildTimeline(history.events, { deviceNames: this.mobileDeviceNames }), truncated: history.truncated }, ...(usage ? { usage } : {}) });
    } catch (error) {
      if (!this.details.has(id)) return this.renderPaneMessage('打不开这个任务', (error as Error).message);
    }
    if (this.taskId() === id) this.renderPane();
  }

  // ───────────── 选择与导航 ─────────────

  /** 在抽屉里打开一样东西 */
  private select(selection: Selection): void {
    this.connectionDiagnostics.cancelAll();
    this.selection = selection;
    if (selection.kind === 'project') void this.loadDiscussion(`project:${selection.id}`);
    if (selection.kind === 'talk') { void this.loadDiscussion(selection.id); if (!this.details.has(selection.id)) void this.loadDetail(selection.id); }
    clearInterval(this.watchTimer); this.watchTimer = undefined;
    if (selection.kind === 'watch') void this.loadActivity(selection.id);
    if (selection.kind === 'task') {
      const item = this.board.items.get(selection.id);
      if (item && !this.details.has(selection.id)) {
        // 先用看板里的字段立刻画出页头，时间线到了再补上
        this.details.set(selection.id, { detail: { ...item, gates: [], escalations: [], artifacts: [] } });
      }
      void this.loadDetail(selection.id);
    }
    if (selection.kind === 'machine') this.joinCode = undefined;
    const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
    if (slot) slot.innerHTML = '';
    this.drawnPlate = '';
    this.renderPane();
    const scroller = this.root.querySelector<HTMLElement>('.pane-scroll');
    if (scroller) scroller.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.pane')?.focus({ preventScroll: true });
  }

  /** 抽屉里正在看的任务：任务详情、与它直接对话或旁观它执行 */
  private taskId(): string | undefined {
    return this.selection?.kind === 'task' || this.selection?.kind === 'talk' || this.selection?.kind === 'watch' ? this.selection.id : undefined;
  }

  /** 读取任务最近一个由 Agent 执行的阶段的活动；执行中时每 4 秒再读一次，离开旁观视图就停 */
  private async loadActivity(id: string): Promise<void> {
    const item = this.board.items.get(id) ?? this.details.get(id)?.detail;
    const stage = item && watchableStage(item.stages);
    if (!stage) { this.activity.set(id, { error: '这个任务还没有由 Agent 执行过的阶段' }); return this.renderPane(); }
    try { this.activity.set(id, { data: await this.client.stageActivity(stage.id) }); }
    catch (error) { this.activity.set(id, { ...this.activity.get(id), error: (error as Error).message }); }
    // 刚失败的操作：执行已换成另一次（409 过期的尝试号）时把原因带到新的这次横幅上，只带一次
    const data = this.activity.get(id)?.data;
    if (this.watchControl?.failed && data) { const { stageId, attempt, error } = this.watchControl; this.watchControl = carryWatchFailure({ stageId, attempt, error }, data); }
    if (this.selection?.kind !== 'watch' || this.selection.id !== id) return;
    clearInterval(this.watchTimer);
    this.watchTimer = this.activity.get(id)?.data?.running ? setInterval(() => void this.loadActivity(id), 4_000) : undefined;
    this.renderPane();
  }

  /** 收起抽屉，焦点回到大厅 */
  private closeDrawer(): void {
    if (!this.selection) return;
    this.connectionDiagnostics.cancelAll();
    this.rememberEditor();
    this.selection = undefined;
    this.joinCode = undefined;
    clearInterval(this.watchTimer); this.watchTimer = undefined;
    this.drawnPlate = '';
    this.renderPane();
    this.root.querySelector<HTMLElement>('.desk')?.focus({ preventScroll: true });
  }

  private setView(view: View): void {
    this.connectionDiagnostics.cancelAll();
    this.archiveConfirm = undefined;
    this.archiveNotice = undefined;
    if (view !== 'settings') this.worktreesPolicyDraft = undefined;
    this.leaveMachines();
    this.view = view;
    if (view === 'settings') this.enterSettingsTab();
    this.renderTop();
    this.renderDesk();
  }

  /** 进入设置的某个分页：按需读取它的数据；机器的在线状态随心跳变化，停留时定时刷新 */
  private enterSettingsTab(): void {
    this.leaveMachines();
    if (SETUP_TABS.has(this.settingsTab)) void this.loadSetup();
    if (this.settingsTab === 'machines') {
      void this.loadMachines();
      this.machinesTimer = setInterval(() => void this.loadMachines(), 10_000);
    }
    if (this.settingsTab === 'usage') void this.refreshUsage();
    if (this.settingsTab === 'rules') void this.refreshPolicies();
    if (this.settingsTab === 'worktrees') void this.loadWorktrees();
    if (this.settingsTab === 'processes') void this.loadProcesses();
  }

  private projectName(id: string): string {
    return this.projects.find(project => project.id === id)?.name ?? id;
  }

  /** 某个任务正在等你决定的事项，先到先办 */
  private decisionsFor(workItemId: string): Decision[] {
    return this.decisions.filter(decision => decisionWorkItem(decision) === workItemId);
  }

  /** 当前项目范围内「等你处理」的各组；总管的建议给了顺序时按建议排 */
  private groups(): OrderGroup[] {
    return orderGroups(this.decisions, this.board, this.reviews, { callsign, projectName: id => this.projectName(id) }, this.project)
      .map(group => withPlanApproval(withAdviceOrder(group, this.advice.get(group.key)), this.advice.get(group.key)));
  }

  /** 读取审批规则与代办；旧核心没有时不显示 */
  private async refreshPolicies(): Promise<void> {
    try {
      this.policies = await this.client.policies();
      this.policiesError = undefined;
    } catch (error) {
      this.policies = undefined;
      this.policiesError = errorMessage(error);
    }
    if (this.view === 'lobby' || (this.view === 'settings' && this.settingsTab === 'rules')) this.renderDesk();
  }

  private rememberProcessPolicyDraft(form: HTMLFormElement): void {
    const idleTimeoutMinutes = form.querySelector<HTMLSelectElement>('select[name="idleTimeoutMinutes"]')?.value
      ?? this.processesPolicyDraft?.idleTimeoutMinutes
      ?? String(Math.round((this.processesData?.settings.idleTimeoutMs ?? 0) / 60_000));
    const maxIdleHotProcesses = form.querySelector<HTMLInputElement>('input[name="maxIdleHotProcesses"]')?.value
      ?? this.processesPolicyDraft?.maxIdleHotProcesses
      ?? String(this.processesData?.settings.maxIdleHotProcesses ?? 3);
    const autoRetireOutdatedCodex = form.querySelector<HTMLInputElement>('input[name="autoRetireOutdatedCodex"]')?.checked
      ?? this.processesPolicyDraft?.autoRetireOutdatedCodex
      ?? this.processesData?.settings.autoRetireOutdatedCodex
      ?? true;
    const goalLongRunRemindMinutes = form.querySelector<HTMLSelectElement>('select[name="goalLongRunRemindMinutes"]')?.value
      ?? this.processesPolicyDraft?.goalLongRunRemindMinutes
      ?? String(this.processesData?.settings.goalLongRunRemindMinutes ?? 60);
    const delegationLongRunRemindMinutes = form.querySelector<HTMLSelectElement>('select[name="delegationLongRunRemindMinutes"]')?.value
      ?? this.processesPolicyDraft?.delegationLongRunRemindMinutes
      ?? String(this.processesData?.settings.delegationLongRunRemindMinutes ?? 30);
    this.processesPolicyDraft = { idleTimeoutMinutes, maxIdleHotProcesses, autoRetireOutdatedCodex, goalLongRunRemindMinutes, delegationLongRunRemindMinutes };
  }

  private processesViewState() {
    return {
      data: this.processesData,
      loading: this.processesLoading,
      busy: this.processesBusy,
      parkingId: this.processesParkingId,
      error: this.processesError,
      notice: this.processesNotice,
      policyDraft: this.processesPolicyDraft,
    };
  }

  private async loadProcesses(preserveNotice = false): Promise<void> {
    const seq = ++this.processesLoadSeq;
    this.processesLoading = true;
    if (!preserveNotice) this.processesNotice = undefined;
    if (this.view === 'settings' && this.settingsTab === 'processes') this.renderDesk();
    try {
      const data = await this.client.cockpitProcesses();
      if (seq !== this.processesLoadSeq || this.lifetime.signal.aborted) return;
      this.processesData = data;
      this.processesError = undefined;
    } catch (error) {
      if (seq !== this.processesLoadSeq || this.lifetime.signal.aborted) return;
      this.processesError = errorMessage(error);
    } finally {
      if (seq === this.processesLoadSeq) {
        this.processesLoading = false;
        if (this.view === 'settings' && this.settingsTab === 'processes') this.renderDesk();
      }
    }
  }

  private async saveProcessSettings(form: HTMLFormElement): Promise<void> {
    if (this.processesBusy) return;
    this.rememberProcessPolicyDraft(form);
    const data = new FormData(form);
    const rawMins = String(data.get('idleTimeoutMinutes') ?? '0').trim();
    const mins = Number(rawMins);
    const rawMax = String(data.get('maxIdleHotProcesses') ?? '').trim();
    const maxHot = rawMax === '' ? Number.NaN : Number(rawMax);
    const autoRetireOutdatedCodex = data.has('autoRetireOutdatedCodex');
    const rawGoalRemind = String(data.get('goalLongRunRemindMinutes') ?? '60').trim();
    const goalRemindMins = Number(rawGoalRemind);
    const rawDelegationRemind = String(data.get('delegationLongRunRemindMinutes') ?? '30').trim();
    const delegationRemindMins = Number(rawDelegationRemind);
    if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
      this.processesNotice = { message: '空闲自动休眠时长无效', error: true };
      this.renderDesk();
      return;
    }
    if (!rawMax || !/^\d+$/.test(rawMax) || !Number.isInteger(maxHot) || maxHot < 0 || maxHot > 50) {
      this.processesNotice = { message: '请填写 0 至 50 的整数作为热进程上限（0 表示不限）', error: true };
      this.renderDesk();
      return;
    }
    if (!Number.isFinite(goalRemindMins) || !Number.isInteger(goalRemindMins) || goalRemindMins < 0 || goalRemindMins > 1440) {
      this.processesNotice = { message: '目标长时提醒时长无效', error: true };
      this.renderDesk();
      return;
    }
    if (!Number.isFinite(delegationRemindMins) || !Number.isInteger(delegationRemindMins) || delegationRemindMins < 0 || delegationRemindMins > 1440) {
      this.processesNotice = { message: '协作子任务长时提醒时长无效', error: true };
      this.renderDesk();
      return;
    }
    this.processesBusy = true;
    this.processesNotice = undefined;
    this.renderDesk();
    try {
      const updated = await this.client.updateProcessSettings({
        idleTimeoutMs: Math.round(mins) * 60_000,
        maxIdleHotProcesses: maxHot,
        autoRetireOutdatedCodex,
        goalLongRunRemindMinutes: goalRemindMins,
        delegationLongRunRemindMinutes: delegationRemindMins,
      });
      this.processesPolicyDraft = undefined;
      const parts = ['策略已保存并立即生效'];
      if (updated.evicted.length > 0) parts.push(`已休眠 ${updated.evicted.length} 个超限空闲进程`);
      if (updated.retiredOutdated > 0) parts.push(`已通知回收 ${updated.retiredOutdated} 个旧版 Codex 进程`);
      this.processesNotice = { message: `${parts.join('，')}。` };
      await this.loadProcesses(true);
    } catch (error) {
      this.processesNotice = { message: `保存失败：${errorMessage(error)}`, error: true };
    } finally {
      this.processesBusy = false;
      if (this.view === 'settings' && this.settingsTab === 'processes') this.renderDesk();
    }
  }

  private async parkSingleProcess(workItemId: string): Promise<void> {
    if (this.processesBusy) return;
    this.processesBusy = true;
    this.processesParkingId = workItemId;
    this.processesNotice = undefined;
    this.renderDesk();
    try {
      const result = await this.client.parkSession(workItemId, { deferIfBusy: false });
      this.processesNotice = {
        message: result.alreadyParked ? '该会话进程已处于休眠状态。' : '已休眠释放该会话进程，下次发消息将自动恢复。',
      };
      await this.loadProcesses(true);
    } catch (error) {
      this.processesNotice = { message: `休眠失败：${errorMessage(error)}`, error: true };
    } finally {
      this.processesBusy = false;
      this.processesParkingId = undefined;
      if (this.view === 'settings' && this.settingsTab === 'processes') this.renderDesk();
    }
  }

  private async parkAllIdleProcesses(): Promise<void> {
    if (this.processesBusy) return;
    this.processesBusy = true;
    this.processesNotice = undefined;
    this.renderDesk();
    try {
      const result = await this.client.parkIdleProcesses();
      this.processesNotice = {
        message: result.parked.length > 0
          ? `已休眠释放 ${result.parked.length} 个空闲进程${result.skipped.length ? `，跳过 ${result.skipped.length} 个运行中或受保护会话` : ''}。`
          : '当前没有可安全休眠的空闲进程。',
      };
      await this.loadProcesses(true);
    } catch (error) {
      this.processesNotice = { message: `批量休眠失败：${errorMessage(error)}`, error: true };
    } finally {
      this.processesBusy = false;
      if (this.view === 'settings' && this.settingsTab === 'processes') this.renderDesk();
    }
  }

  private rememberWorktreePolicyDraft(form: HTMLFormElement): void {
    const autoCleanup = form.querySelector<HTMLInputElement>('input[name="autoCleanup"]')?.checked
      ?? this.worktreesPolicyDraft?.autoCleanup
      ?? this.worktreesData?.settings.autoCleanup
      ?? true;
    const maxRetained = form.querySelector<HTMLInputElement>('input[name="maxRetained"]')?.value
      ?? this.worktreesPolicyDraft?.maxRetained
      ?? String(this.worktreesData?.settings.maxRetained ?? 0);
    this.worktreesPolicyDraft = { autoCleanup, maxRetained };
  }

  private worktreesViewState() {
    return {
      data: this.worktreesData,
      loading: this.worktreesLoading,
      busy: this.worktreesBusy,
      error: this.worktreesError,
      notice: this.worktreesNotice,
      selectedIds: this.worktreesSelected,
      forceConfirm: this.worktreesForceConfirm,
      canRevealInFinder: inTauri() && this.isLocalCore(),
      policyDraft: this.worktreesPolicyDraft,
    };
  }

  private renderWorktreesInventoryOnly(focusTarget?: { kind: 'select'; id: string } | { kind: 'force' }): void {
    const form = this.root.querySelector<HTMLFormElement>('[data-wt-settings-form]');
    if (form) this.rememberWorktreePolicyDraft(form);
    const inv = this.root.querySelector<HTMLElement>('[data-wt-inventory]');
    if (!inv || !this.worktreesData) {
      this.renderDesk();
      return;
    }
    inv.outerHTML = worktreesInventoryHtml(this.worktreesViewState());
    if (focusTarget?.kind === 'select') {
      [...this.root.querySelectorAll<HTMLInputElement>('[data-wt-select]')]
        .find(el => el.dataset.wtSelect === focusTarget.id)?.focus({ preventScroll: true });
    } else if (focusTarget?.kind === 'force') {
      this.root.querySelector<HTMLElement>('[data-wt-force-confirm]')?.focus({ preventScroll: true });
    }
  }

  private async loadWorktrees(preserveNotice = false): Promise<void> {
    const seq = ++this.worktreesLoadSeq;
    this.worktreesLoading = true;
    if (!preserveNotice) this.worktreesNotice = undefined;
    if (this.view === 'settings' && this.settingsTab === 'worktrees') this.renderDesk();
    try {
      const data = await this.client.cockpitWorktrees();
      if (seq !== this.worktreesLoadSeq || this.lifetime.signal.aborted) return;
      this.worktreesData = data;
      this.worktreesError = undefined;
      this.worktreesSelected = new Set(data.items.filter(item => item.safeDefault && !isBlockedInventoryItem(item)).map(item => item.id));
      this.worktreesForceConfirm = false;
    } catch (error) {
      if (seq !== this.worktreesLoadSeq || this.lifetime.signal.aborted) return;
      // 刷新失败时保留已加载的盘点列表，避免丢失当前上下文
      this.worktreesError = errorMessage(error);
    } finally {
      if (seq === this.worktreesLoadSeq) {
        this.worktreesLoading = false;
        if (this.view === 'settings' && this.settingsTab === 'worktrees') this.renderDesk();
      }
    }
  }

  private async saveWorktreeSettings(form: HTMLFormElement): Promise<void> {
    if (this.worktreesBusy) return;
    this.rememberWorktreePolicyDraft(form);
    const data = new FormData(form);
    const autoCleanup = data.has('autoCleanup');
    const rawMax = String(data.get('maxRetained') ?? '').trim();
    const maxRetained = rawMax === '' ? Number.NaN : Number(rawMax);
    if (!rawMax || !/^\d+$/.test(rawMax) || !Number.isInteger(maxRetained) || maxRetained < 0 || maxRetained > 200) {
      this.worktreesNotice = { message: '请填写 0 至 200 的整数作为保留上限（留空不可保存；设为 0 表示关闭上限淘汰）', error: true };
      this.renderDesk();
      return;
    }
    this.worktreesBusy = true;
    this.worktreesNotice = undefined;
    this.renderDesk();
    try {
      const updated = await this.client.updateWorktreeSettings({ autoCleanup, maxRetained });
      this.worktreesPolicyDraft = undefined;
      const evictedCount = updated.evicted?.length ?? 0;
      this.worktreesNotice = {
        message: evictedCount > 0
          ? `策略已保存并立即生效，已自动快照卸载 ${evictedCount} 个超限空闲 Worktree。`
          : '策略已保存并立即生效。',
      };
      await this.loadWorktrees(true);
    } catch (error) {
      this.worktreesNotice = { message: `保存失败：${errorMessage(error)}`, error: true };
    } finally {
      this.worktreesBusy = false;
      this.renderDesk();
    }
  }

  private async runWorktreeCleanup(mode: 'safe' | 'selected'): Promise<void> {
    if (this.worktreesBusy || !this.worktreesData) return;
    const chosen = mode === 'safe'
      ? this.worktreesData.items.filter(item => item.safeDefault && !isBlockedInventoryItem(item))
      : this.worktreesData.items.filter(item => this.worktreesSelected.has(item.id) && !isBlockedInventoryItem(item));
    if (!chosen.length) return;
    const hasDirty = chosen.some(isDirtyInventoryItem);
    if (hasDirty && !this.worktreesForceConfirm) {
      this.worktreesNotice = { message: '已勾选含未提交或未合并改动的条目，请先勾选下方红框确认后再清理。', error: true };
      this.renderDesk();
      return;
    }
    const targets: WorktreeCleanupTarget[] = chosen.map(item => ({
      kind: item.kind,
      ...(item.projectId ? { projectId: item.projectId } : {}),
      ...(item.path ? { path: item.path } : {}),
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.workItemId ? { workItemId: item.workItemId } : {}),
    }));
    this.worktreesBusy = true;
    this.worktreesNotice = undefined;
    this.renderDesk();
    try {
      const result = await this.client.cleanupCockpitWorktrees(targets, hasDirty);
      const bits: string[] = [];
      if (result.cleaned.length) bits.push(`已清理 ${result.cleaned.length} 项（释放 ${formatWorktreeBytes(result.freedBytes)}）`);
      if (result.skipped.length) bits.push(`跳过 ${result.skipped.length} 项（${result.skipped[0].reason}）`);
      this.worktreesNotice = {
        message: bits.join('；') || '没有可清理的条目。',
        error: result.cleaned.length === 0 && result.skipped.length > 0,
      };
      await this.loadWorktrees(true);
    } catch (error) {
      this.worktreesNotice = { message: `清理失败：${errorMessage(error)}`, error: true };
    } finally {
      this.worktreesBusy = false;
      this.renderDesk();
    }
  }

  private async revealWorktreeRoot(): Promise<void> {
    const dir = this.worktreesData?.settings.worktreeDir;
    if (!dir) return;
    if (!inTauri() || !this.isLocalCore()) {
      this.worktreesNotice = {
        message: `当前连接的是远端核心，无法直接打开本机 Finder：${dir}`,
        error: true,
      };
      this.renderDesk();
      return;
    }
    try {
      await invoke('open_worktree_path', { worktree: dir, path: '.', reveal: true });
    } catch (error) {
      const raw = errorMessage(error);
      const message = raw.includes('目录尚未创建') || raw.includes('找不到会话的 worktree') || raw.includes('找不到该目录')
        ? `托管根目录尚未在本机创建（首次创建 Worktree 会话后会自动生成；若连接的是远程核心，则无法直接打开本机 Finder）：${dir}`
        : `无法在 Finder 中打开：${raw}`;
      this.worktreesNotice = { message, error: true };
      this.renderDesk();
    }
  }

  /** 打开或关闭一条规则；失败原因写在规则页 */
  private async togglePolicy(key: string, enabled: boolean): Promise<void> {
    const [projectId, rule] = key.split(':');
    this.policyBusy = key;
    this.renderDesk();
    try { await this.client.setPolicy(projectId, rule, enabled); this.policiesError = undefined; }
    catch (error) { this.policiesError = `没有保存：${(error as Error).message}`; }
    this.policyBusy = undefined;
    await this.refreshPolicies();
  }

  /** 读取总管的处理建议；取不到（旧核心、没有协调 Agent）时不显示 */
  private async refreshAdvice(): Promise<void> {
    try {
      this.advice = new Map((await this.client.coordinationAdvice()).advice.map(item => [item.group, item]));
    } catch {
      this.advice = new Map();
    }
    if (this.view === 'lobby') this.renderDesk();
  }

  /** 明暗：跟随系统时不设 data-theme，由 prefers-color-scheme 决定 */
  private applyTheme(): void {
    if (this.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = this.theme;
  }

  // ───────────── 渲染 ─────────────

  private shell(): string {
    return `<div class="lobby">
      <header class="top"></header>
      <main class="main">
        <section class="desk" tabindex="-1" aria-label="大厅"></section>
        <aside class="side" aria-label="总管">
          <header class="side-title"><h2>总管</h2><span class="side-note">统筹全部项目，分发工作、汇总进展</span></header>
          <div class="side-away" hidden></div>
          <div class="side-head"></div>
          <div class="side-body"></div>
        </aside>
      </main>
    </div>
    <div class="scrim" data-close hidden></div>
    <section class="pane" tabindex="-1" aria-label="详情" hidden>
      <header class="drawer-head"><span class="drawer-label"></span><button type="button" class="btn-ghost" data-close title="关闭（Esc）">${ICONS.close}<span>关闭</span></button></header>
      <div class="pane-scroll">
        <div class="sheet-slot"></div>
        <div class="plate-slot"></div>
      </div>
    </section>
    <dialog class="palette" aria-label="跳转"></dialog>`;
  }

  private renderAll(): void {
    this.renderTop();
    this.renderDesk();
    this.renderPane();
  }

  /** 顶栏：计数随看板与「等你处理」变化；连接异常时整条加一道提醒色 */
  private renderTop(): void {
    const top = this.root.querySelector<HTMLElement>('.top');
    if (!top) return;
    const state = this.connection;
    const text = state.kind === 'live' ? '核心已连接'
      : state.kind === 'connecting' ? '连接中…'
      : state.kind === 'reconnecting' ? `已断开，${Math.ceil(state.retryInMs / 1000)} 秒后重连`
      : '需要重新连接';
    const counts = topCounts(this.board);
    top.innerHTML = topBar({
      now: new Date(), running: counts.running, waiting: this.pending ? waitingCount(orderGroups(this.decisions, this.board, this.reviews, { callsign, projectName: id => this.projectName(id) })) : undefined,
      doneToday: counts.doneToday, today: this.todayUsage, inSettings: this.view === 'settings', theme: this.theme,
      connection: { kind: state.kind, text, title: state.kind === 'reconnecting' ? state.reason : this.client.baseUrl },
    });
    if (this.onCockpit) {
      const back = document.createElement('button');
      back.className = 'btn-ghost'; back.textContent = '驾驶舱';
      back.addEventListener('click', this.onCockpit);
      top.querySelector('.tools')?.prepend(back);
    }
    this.root.querySelector('.lobby')?.classList.toggle('is-offline', state.kind === 'reconnecting');
  }

  /** 你离开期间：离开超过 10 分钟且有变化时，在总管上方列出；确定性的列表，不经过模型 */
  private renderAway(): void {
    const slot = this.root.querySelector<HTMLElement>('.side-away');
    if (!slot) return;
    const since = this.awaySince;
    const lines = since && Date.now() - Date.parse(since) >= AWAY_MIN_MS ? awaySummary(this.board, this.decisions, this.reviews, since, callsign) : [];
    const changed = slot.hidden !== !lines.length;
    slot.hidden = !lines.length;
    slot.innerHTML = lines.length ? `<div class="handover"><div class="handover-head"><b>你离开期间</b><span class="setup-note">${esc(clock(since!))} 起</span><button type="button" class="btn-ghost" data-away-dismiss>知道了</button></div><ol>${lines.map(line => `<li>${esc(line)}</li>`).join('')}</ol></div>` : '';
    if (changed) this.coordination.scrollToEnd();
  }

  /** 桌面：大厅（进度 + 等你处理）或设置页 */
  private renderDesk(): void {
    const desk = this.root.querySelector<HTMLElement>('.desk');
    if (!desk) return;
    if (this.view === 'settings') {
      let wtFocusedName: string | undefined;
      let wtCaret: [number | null, number | null] | undefined;
      if (this.settingsTab === 'worktrees') {
        const wtForm = desk.querySelector<HTMLFormElement>('[data-wt-settings-form]');
        if (wtForm) {
          this.rememberWorktreePolicyDraft(wtForm);
          const active = document.activeElement as HTMLInputElement | null;
          if (active && wtForm.contains(active) && active.name) {
            wtFocusedName = active.name;
            if (active.type !== 'checkbox') wtCaret = [active.selectionStart, active.selectionEnd];
          }
        }
      }
      if (this.settingsTab === 'mobile') {
        const existingHost = desk.querySelector<HTMLElement>('[data-mob-tab-host]');
        if (existingHost && this.mobileSettingsCtrl) return;
        this.mobileSettingsCtrl?.destroy();
        this.mobileSettingsCtrl = undefined;
        desk.innerHTML = settingsHtml(this.settingsTab, '<div data-mob-tab-host></div>', Boolean(this.setupData?.restartRequired), this.coreRestartUi);
        const host = desk.querySelector<HTMLElement>('[data-mob-tab-host]');
        if (host) {
          this.mobileSettingsCtrl = new MobileSettingsController({
            container: host,
            client: this.client,
            mode: 'tab',
          });
        }
        return;
      }
      if (this.mobileSettingsCtrl) {
        this.mobileSettingsCtrl.destroy();
        this.mobileSettingsCtrl = undefined;
      }
      desk.innerHTML = settingsHtml(this.settingsTab, this.settingsContent(), Boolean(this.setupData?.restartRequired), this.coreRestartUi);
      if (wtFocusedName) {
        const restored = [...desk.querySelectorAll<HTMLInputElement>('[data-wt-settings-form] [name]')]
          .find(el => el.name === wtFocusedName);
        if (restored && !restored.disabled) {
          restored.focus({ preventScroll: true });
          if (wtCaret && wtCaret[0] !== null && wtCaret[1] !== null) {
            try { restored.setSelectionRange(wtCaret[0], wtCaret[1]); } catch {}
          }
        }
      }
      return;
    }
    if (this.mobileSettingsCtrl) {
      this.mobileSettingsCtrl.destroy();
      this.mobileSettingsCtrl = undefined;
    }
    const now = Date.now();
    const running = [...this.board.items.values()].filter(item => item.status === 'running' && (!this.project || item.projectId === this.project)).length;
    // 重画前记下进度图的横向滚动：停在「现在」的保持在「现在」，往回翻看的不打断
    const scroller = desk.querySelector<HTMLElement>('[data-graph-scroll]');
    const atNow = !scroller || scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 8;
    const left = scroller?.scrollLeft ?? 0;
    const focused = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('.train')?.dataset.task;
    let graph: string | undefined;
    if (this.progress) {
      const model = buildGraph(this.progress, now, this.project);
      for (const train of model.trains) {
        if (!train.depart) continue;
        const key = `${train.item.id}:${train.item.segments.at(-1)?.startedAt}`;
        if (this.departed.has(key)) delete train.depart; else this.departed.add(key);
      }
      graph = progressGraph(model);
    }
    desk.innerHTML = progressHtml(lanes(this.board, this.decisions, now, this.project), this.projects, this.project, graph)
      + pendingPolicyHtml(this.policies?.actions.filter(action => !this.project || action.projectId === this.project) ?? [], id => callsign(id), now)
      // 待决定事项读回来之前不分组：否则所有待人处理的任务会先被算成「执行受阻」
      + ordersHtml(this.pending ? this.groups() : undefined, this.expanded, this.batch, this.batchNotice, running, now, this.reviewsError, this.advice);
    const next = desk.querySelector<HTMLElement>('[data-graph-scroll]');
    if (next) next.scrollLeft = atNow ? next.scrollWidth : left;
    if (focused) desk.querySelector<SVGGElement>(`.train[data-task="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  /** 设置页各分页的内容 */
  private settingsContent(): string {
    if (SETUP_TABS.has(this.settingsTab)) return setupList(this.setupData, this.localCli, this.setupError, this.settingsTab as Exclude<SetupKind, 'overview'>);
    if (this.settingsTab === 'worktrees') {
      return worktreesSettingsHtml(this.worktreesViewState());
    }
    if (this.settingsTab === 'processes') {
      return processesSettingsHtml(this.processesViewState());
    }
    if (this.settingsTab === 'mobile') {
      return '<div data-mob-tab-host></div>';
    }
    if (this.settingsTab === 'machines') return machineList(this.machinesData, this.projects, this.machinesError);
    if (this.settingsTab === 'rules') return rulesHtml(this.policies, this.projects, id => callsign(id), Date.now(), this.policyBusy, this.policiesError);
    if (this.settingsTab === 'usage') {
      return `<p class="setup-note">按官方价格表折算，只统计、不设上限；费用未知的调用另计。</p><div class="usage-grid">${[
        usagePanel(this.usage, undefined, '全部项目'), ...this.projects.map(project => usagePanel(this.usage, project.id, project.name)),
      ].join('')}</div>`;
    }
    return this.archiveHtml();
  }

  /** 任务归档：已结束、未归档的可以一次收起；已归档的可以打开后取消归档 */
  private archiveHtml(): string {
    const { active, archived } = splitArchived([...this.board.items.values()]);
    const row = (item: BoardItem) => taskRow(item, this.projectName(item.projectId));
    const bays = ARCHIVE_BAYS.map(bay => {
      const items = active.filter(item => item.status === bay.status).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (items.length === 0) return '';
      const bulk = this.archiveConfirm === bay.status
        ? `<span class="slot-confirm" role="group" aria-label="确认归档">归档这 ${items.length} 个？<button type="button" class="btn-ghost" data-archive-confirm="${bay.status}">确认归档</button><button type="button" class="btn-ghost" data-archive-cancel>取消</button></span>`
        : `<button type="button" class="btn-ghost slot-action" data-archive-bay="${bay.status}" title="把这一栏的任务全部归档；归档只是收起，可随时恢复">全部归档</button>`;
      return `<section class="slot"><h3 class="slot-title">${bay.title}<span class="count">${items.length}</span>${bulk}</h3>${items.map(row).join('')}</section>`;
    }).join('');
    const notice = this.archiveNotice ? `<p class="archive-notice${this.archiveNotice.error ? ' is-error' : ''}" role="status">${esc(this.archiveNotice.message)}</p>` : '';
    return `${notice}<p class="setup-note">归档只是从大厅收起，不改变状态与清理计时；⌘K 仍能搜到。</p>${bays}<section class="slot"><h3 class="slot-title">已归档<span class="count">${archived.length}</span></h3>${archived.map(row).join('') || '<p class="setup-empty">还没有归档的任务</p>'}</section>`;
  }

  /** 抽屉：有选中的东西才展开 */
  private syncDrawer(): void {
    const open = Boolean(this.selection);
    const pane = this.root.querySelector<HTMLElement>('.pane');
    const scrim = this.root.querySelector<HTMLElement>('.scrim');
    if (!pane || !scrim) return;
    pane.hidden = !open;
    scrim.hidden = !open;
    const selection = this.selection;
    const label = !selection ? '' : selection.kind === 'task' ? '任务详情' : selection.kind === 'new' ? '新建任务' : selection.kind === 'project' ? '项目对话' : selection.kind === 'history' ? '历史对话' : selection.kind === 'talk' ? '直接对话' : selection.kind === 'watch' ? '旁观执行'
      : selection.kind === 'setup' ? '接入配置' : selection.kind === 'machine' ? '远端机器' : '待处理事项';
    const head = pane.querySelector<HTMLElement>('.drawer-label');
    if (head) head.textContent = label;
    pane.classList.toggle('is-wide', selection?.kind === 'project' || selection?.kind === 'history' || selection?.kind === 'talk' || selection?.kind === 'watch');
  }

  private renderPane(): void {
    this.rememberEditor();
    this.syncDrawer();
    const scroll = this.root.querySelector<HTMLElement>('.sheet-slot');
    const scroller = this.root.querySelector<HTMLElement>('.pane-scroll');
    if (!scroll || !scroller) return;
    const selection = this.selection;
    this.root.querySelector('.pane')?.classList.toggle('is-loose', selection?.kind === 'decision');
    if (!selection) {
      scroll.innerHTML = '';
      this.renderPlate();
      return;
    }
    if (selection.kind === 'watch') {
      const id = selection.id;
      const title = this.board.items.get(id)?.title ?? this.details.get(id)?.detail.title ?? '';
      const cached = this.activity.get(id);
      // 执行中刷新时保留滚动位置；原本停在底部时跟到最新一步
      const follow = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 40;
      const keep = scroller.scrollTop;
      const same = scroll.querySelector<HTMLElement>('[data-watch-sheet]')?.dataset.watchSheet === id;
      const form = scroll.querySelector<HTMLFormElement>('[data-watch-input]');
      const control = this.watchControl && this.watchControl.stageId === cached?.data?.stageId && this.watchControl.attempt === cached.data.attempt ? this.watchControl : undefined;
      // 已经画过且仍是同一次执行：只换横幅、过程与说明，保留输入框里正在写的内容
      if (same && form && form.dataset.watchInput === (cached?.data?.stageId ?? '')) {
        scroll.querySelector<HTMLElement>('[data-watch-banner]')!.outerHTML = watchBannerHtml(id, cached?.data, control);
        scroll.querySelector<HTMLElement>('[data-watch-log]')!.innerHTML = watchLogHtml(cached?.data, cached?.error);
        // 每 4 秒刷新一次：内容没变就不重画，免得冲掉正在填的提问回答；变了也先读出草稿再画
        const approvalsBox = scroll.querySelector<HTMLElement>('[data-watch-approvals]')!;
        const approvalsKey = watchApprovalsHtml(cached?.data, control);
        if (approvalsBox.dataset.renderKey !== approvalsKey) {
          approvalsBox.innerHTML = watchApprovalsHtml(cached?.data, control, readAllQuestionDrafts(approvalsBox));
          approvalsBox.dataset.renderKey = approvalsKey;
        }
        scroll.querySelector<HTMLElement>('[data-watch-note]')!.innerHTML = watchInputNote(cached?.data);
        const open = Boolean(cached?.data?.input?.available);
        const textarea = form.querySelector('textarea')!;
        textarea.disabled = !open;
        textarea.placeholder = watchPlaceholder(cached?.data);
        if (!form.dataset.sending) form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled = !open;
      } else scroll.innerHTML = watchSheet(id, title, cached?.data, cached?.error, control);
      scroller.scrollTop = same && !follow ? keep : scroller.scrollHeight;
      this.renderPlate(); return;
    }
    if (selection.kind === 'talk') {
      const id = selection.id;
      const title = this.board.items.get(id)?.title ?? this.details.get(id)?.detail.title ?? '';
      // 已经画过就只重画消息，不冲掉输入框里正在写的内容
      if (scroll.querySelector(`.talk [data-discussion="${CSS.escape(id)}"]`)) this.renderDiscussion(id);
      else {
        const talk = this.discussions.get(id);
        scroll.innerHTML = talkSheet(id, title, talk?.data, talk?.error);
        this.restoreEditor(id);
        const log = scroll.querySelector<HTMLElement>('.discussion-log');
        if (log) log.scrollTop = log.scrollHeight;
        scroll.querySelector<HTMLTextAreaElement>('textarea[name=discussion]')?.focus({ preventScroll: true });
      }
      this.renderPlate(); return;
    }
    if (selection.kind === 'history') {
      const id = selection.id;
      if (!scroll.querySelector(`[data-history="${CSS.escape(id)}"]`)) {
        scroll.innerHTML = `<div data-history="${esc(id)}"><div class="empty"><p class="empty-title">正在读取…</p></div></div>`;
        void historyHtml(this.client, id, projectId => this.projectName(projectId))
          .then(html => html, error => `<div class="empty"><p class="empty-title">打不开这条对话</p><p class="empty-text">${esc((error as Error).message)}</p></div>`)
          .then(html => { const box = scroll.querySelector<HTMLElement>(`[data-history="${CSS.escape(id)}"]`); if (box && this.selection?.kind === 'history' && this.selection.id === id) box.innerHTML = html; });
      }
      this.renderPlate(); return;
    }
    if (selection.kind === 'project') {
      const id = `project:${selection.id}`;
      const cached = this.discussions.get(id);
      scroll.innerHTML = `<div class="sheet"><header class="sheet-head"><h1 class="sheet-title">${esc(this.projectName(selection.id))}</h1><p class="setup-note">与产品经理讨论项目；回复的用量计入项目统计，代码查看只读。</p></header>${discussionSection(id, cached?.data, cached?.error, true)}${inspectionForm(selection.id, !cached?.data || replyState(cached.data.messages).kind==='replying')}<div data-project-suggestions-slot>${projectSuggestions(cached?.data?.suggestions)}</div><div data-project-plans>${projectPlans(cached?.data?.plans)}</div></div>`;
      this.restoreEditor(id);
      this.renderPlate(); return;
    }
    if (selection.kind === 'machine') {
      if (!scroll.querySelector('[data-machine-form]') || this.joinCode || this.machineFeedback) {
        // 正在填写的表单不被定时刷新冲掉；生成加入码或保存后才重画
        const machine = selection.id ? this.machinesData?.machines.find(item => item.id === selection.id) : undefined;
        scroll.innerHTML = machineSheet(machine, this.projects, '', this.joinCode, this.machineFeedback, !selection.id);
        this.machineFeedback = undefined;
      }
      this.renderPlate();
      return;
    }
    if (selection.kind === 'setup') {
      if (!this.setupData) {
        scroll.innerHTML = this.setupError ? looseSheet('无法打开接入配置', this.setupError, false) : '';
      } else if (!scroll.querySelector('[data-setup-form]')) {
        scroll.innerHTML = setupSheet(selection.section, this.setupData, selection.id, selection.draft);
      }
      this.renderPlate();
      return;
    }
    if (selection.kind === 'new') {
      if (!scroll.querySelector('[data-compose]')) {
        scroll.innerHTML = this.newTaskHtml();
        scroll.querySelector<HTMLInputElement>('input[name=title]')?.focus();
        const compose = scroll.querySelector<HTMLFormElement>('[data-compose]');
        if (compose) { void this.refreshAgentChoice(compose); void this.refreshMachineChoice(compose); }
      }
      this.renderPlate();
      return;
    }
    if (selection.kind === 'task') {
      const cached = this.details.get(selection.id);
      if (!cached) {
        scroll.innerHTML = '<div class="empty"><p class="empty-title">正在打开…</p></div>';
      } else {
        // 实时刷新时保留滚动位置与已展开的记录
        const keep = scroller.scrollTop;
        const sameTask = scroll.querySelector<HTMLElement>('[data-sheet]')?.dataset.sheet === selection.id;
        const open = new Set([...scroll.querySelectorAll<HTMLDetailsElement>('details[open][data-key]')].map(d => d.dataset.key!));
        // 讨论区输入框里正在写的内容、光标与焦点在重画后原样放回
        const draft = sameTask ? scroll.querySelector<HTMLTextAreaElement>('textarea[name=discussion]') : null;
        const kept = draft ? { value: draft.value, start: draft.selectionStart, end: draft.selectionEnd, focused: document.activeElement === draft } : undefined;
        // 追加要求的草稿在状态里，重画时由 instructionSection 放回；这里只放回光标与焦点
        const instructionInput = sameTask ? scroll.querySelector<HTMLTextAreaElement>('textarea[name=instruction]') : null;
        const instructionCaret = instructionInput && document.activeElement === instructionInput ? { start: instructionInput.selectionStart, end: instructionInput.selectionEnd } : undefined;
        if (!this.discussions.has(selection.id)) void this.loadDiscussion(selection.id);
        const talk = this.discussions.get(selection.id);
        scroll.innerHTML = taskSheet(cached.detail, cached.timeline, this.projectName(cached.detail.projectId), { compact: this.compact, back: false,
          discussion: talkEntry(selection.id, talk?.data) + watchEntry(cached.detail), usage: cached.usage,
          instructions: instructionSection(cached.detail, this.instructionForm(selection.id), this.compact),
          relations: relationSection(cached.detail, this.board.items, this.relationForm(selection.id), this.compact),
          ...(cached.detail.machineId ? { machine: boundMachineLabel(this.machinesData, cached.detail.machineId) } : {}) });
        const instructionAgain = scroll.querySelector<HTMLTextAreaElement>('textarea[name=instruction]');
        if (instructionAgain && instructionCaret) { instructionAgain.focus({ preventScroll: true }); instructionAgain.setSelectionRange(instructionCaret.start, instructionCaret.end); }
        for (const details of scroll.querySelectorAll<HTMLDetailsElement>('details[data-key]')) details.open = open.has(details.dataset.key!);
        const messages = scroll.querySelector<HTMLElement>('.discussion-log');
        if (messages) messages.scrollTop = messages.scrollHeight;
        const input = scroll.querySelector<HTMLTextAreaElement>('textarea[name=discussion]');
        if (input && kept) {
          input.value = kept.value;
          input.setSelectionRange(kept.start, kept.end);
          if (kept.focused) input.focus({ preventScroll: true });
        }
        this.restoreEditor(selection.id);
        scroller.scrollTop = sameTask ? keep : 0;
      }
      this.renderPlate();
      return;
    }
    const decision = this.decisions.find(d => `${d.kind}:${d.id}` === selection.key);
    if (!decision) {
      scroll.innerHTML = looseSheet('这件事已经处理完了', '可能在别处被处理，或者刚刚完成。', false);
    } else if (decision.kind === 'candidate') {
      scroll.innerHTML = looseSheet(decision.title.replace(/^建议区：/, ''), `${this.projectName(decision.projectId)} · 建议区`, false);
    } else if (decision.kind === 'intake') {
      scroll.innerHTML = looseSheet(decision.title, '影子模式只评分、不自动准入。确认阈值后开启自动准入。', false);
    }
    this.renderPlate();
  }

  /** 放行板：选中的任务或条目当前等你决定的那件事 */
  private renderPlate(): void {
    const slot = this.root.querySelector<HTMLElement>('.plate-slot');
    if (!slot) return;
    // 直接对话时决定区照常跟着这个任务（产品经理在对话里出了方案，审核就在下面）
    const selection: Selection | undefined = this.selection?.kind === 'talk' || this.selection?.kind === 'watch' ? { kind: 'task', id: this.selection.id } : this.selection;
    let decision: Decision | undefined;
    let more = 0;
    let blocked: string | undefined;
    let controls: WorkItemDetail['controls'];
    let receipt: WorkItemDetail['missingReleaseReceipt'];
    if (selection?.kind === 'task') {
      const queue = this.decisionsFor(selection.id);
      decision = queue[0];
      more = queue.length - 1;
      const item = this.board.items.get(selection.id);
      const itemControls = () => this.details.get(selection.id)?.detail.controls;
      // 待人处理的任务总要显示；失败任务已结束，只有核心确认还能重试时才占用放行板
      const blockedItem = item && !item.stoppedAt && (item.status === 'needs_attention' || (item.status === 'failed' && itemControls()?.retry));
      if (!decision && blockedItem) {
        const stage = item.stages.find(s => s.status === 'needs_attention' || s.status === 'failed');
        const detail = stage && this.details.get(selection.id)?.detail.stages?.find(s => s.id === stage.id && s.attempts === stage.attempts && s.status === stage.status);
        blocked = detail?.attentionReason ?? stage?.attentionReason ?? stage?.error ?? '这个任务在等人处理。';
      }
      // 有待定决定时也取核心给的控制：决定下方可直接停止任务
      if (decision || blocked) controls = itemControls();
      if (blocked && controls) {
        const missing = this.details.get(selection.id)?.detail.missingReleaseReceipt;
        if (missing && missing.stageId === controls.stageId && missing.attempt === controls.attempt) receipt = missing;
      }
    } else if (selection?.kind === 'decision') {
      decision = this.decisions.find(d => `${d.kind}:${d.id}` === selection.key);
    }
    const key = decision ? `${decision.kind}:${decision.id}` : blocked && selection?.kind === 'task' ? `control:${selection.id}` : '';
    // 决定已从待办消失时仍播放落笔，但只显示属于当前任务或条目的反馈。
    const cleared = [...this.plates.entries()].find(([plateKey, state]) => state.cleared && (
      selection?.kind === 'task' ? state.workItemId === selection.id
        : selection?.kind === 'decision' && plateKey === selection.key
    ));
    const drawKey = cleared ? `cleared:${cleared[0]}` : key;
    const state = this.plates.get(key) ?? {};
    // 决定下方停止区的状态按受阻控制的键记，与决定本身的状态分开；
    // 决定的放行板只看「能否停止」，不随 Agent 可用性等其他控制变化重画，以免冲掉正在填写的说明
    const stopState = decision && selection?.kind === 'task' ? this.plates.get(`control:${selection.id}`) ?? {} : undefined;
    const signature = `${drawKey}|${state.busy ? 1 : 0}|${state.error ?? ''}|${this.compact ? 1 : 0}|${more}|${blocked ?? ''}|${decision ? (controls?.stop ? 'stop' : '') : JSON.stringify(controls)}|${state.confirmStop ? 1 : 0}|${receipt?.operationKey ?? ''}:${receipt?.attempt ?? ''}:${state.receipt?.busy ? 1 : 0}${state.receipt?.confirmNone ? 1 : 0}${state.receipt?.error ?? ''}|${stopState ? `${stopState.busy ? 1 : 0}${stopState.confirmStop ? 1 : 0}${stopState.error ?? ''}` : ''}`;
    if (signature === this.drawnPlate) return;
    this.drawnPlate = signature;
    this.root.querySelector('.pane')?.classList.toggle('has-plate', Boolean(cleared || decision || blocked));
    if (cleared) {
      slot.innerHTML = clearedPlate(cleared[1].cleared!);
      return;
    }
    if (!decision) {
      slot.innerHTML = blocked ? blockedPlate(blocked, controls, state, this.compact, receipt) : '';
      return;
    }
    slot.innerHTML = decision.kind === 'intake' ? intakePlate(decision, state, this.compact)
      : plate(decision, state, this.compact, more, stopState && { controls, state: stopState });
  }

  private renderPaneMessage(title: string, text: string): void {
    const scroll = this.root.querySelector<HTMLElement>('.sheet-slot');
    if (scroll) scroll.innerHTML = `<div class="empty"><p class="empty-title">${esc(title)}</p><p class="empty-text">${esc(text)}</p></div>`;
  }

  private newTaskHtml(): string {
    const options = this.projects.map(project => `<option value="${esc(project.id)}"${project.id === this.project ? ' selected' : ''}>${esc(project.name)}</option>`).join('');
    return `<form class="sheet compose" data-compose>
      <header class="sheet-head">
        <h1 class="sheet-title">新建任务</h1>
      </header>
      <div class="compose-body">
        <label class="input"><span>项目</span><select name="projectId" required>${options}</select></label>
        <label class="input"><span>标题</span><input name="title" required maxlength="200" placeholder="一句话说清要做什么"></label>
        <label class="input"><span>目标</span><textarea name="goal" required rows="4" placeholder="做完之后应该是什么样；验收标准写得越具体，Agent 越少走弯路"></textarea></label>
        <label class="input"><span>背景（可选）</span><textarea name="background" rows="3"></textarea></label>
        <label class="input"><span>类型</span><select name="template">
          <option value="">自动判断：明确的直接研发，含糊的先产品拆解</option>
          <option value="development">开发</option>
          <option value="product-analysis">产品分析</option>
          <option value="standalone-test">独立测试</option>
        </select></label>
        <div data-agent-choice></div>
        <div data-machine-choice></div>
        <p class="plate-error" role="alert" hidden></p>
        <div class="compose-actions"><button type="submit" class="btn-ink">派发</button></div>
      </div>
    </form>`;
  }

  /** 按所选项目与类型重画「执行 Agent」选择；取不到选项时不显示，派发照常按自动规则 */
  private async refreshAgentChoice(form: HTMLFormElement): Promise<void> {
    const slot = form.querySelector<HTMLElement>('[data-agent-choice]');
    const projectId = form.querySelector<HTMLSelectElement>('[name=projectId]')?.value;
    if (!slot || !projectId) return;
    const template = form.querySelector<HTMLSelectElement>('[name=template]')?.value ?? '';
    const chosen = readAgentChoice(new FormData(form), template);
    let options = this.agentOptions.get(projectId);
    if (!options) {
      try { options = (await this.client.agentOptions(projectId)).options; this.agentOptions.set(projectId, options); }
      catch { options = []; }
    }
    // 请求期间表单可能已切换项目或被关闭，只按最新状态渲染
    if (!form.isConnected || form.querySelector<HTMLSelectElement>('[name=projectId]')?.value !== projectId) return;
    slot.innerHTML = agentChoiceHtml(options, form.querySelector<HTMLSelectElement>('[name=template]')?.value ?? '', chosen);
  }

  /** 按所选项目重画「执行机器」；取不到机器列表时不显示，派发照常按现有规则放置 */
  private async refreshMachineChoice(form: HTMLFormElement): Promise<void> {
    const slot = form.querySelector<HTMLElement>('[data-machine-choice]');
    const projectId = form.querySelector<HTMLSelectElement>('[name=projectId]')?.value;
    if (!slot || !projectId) return;
    const chosen = form.querySelector<HTMLSelectElement>('[name=machineId]')?.value ?? '';
    if (!this.machinesData) { try { this.machinesData = await this.client.machines(); } catch { return; } }
    if (!form.isConnected || form.querySelector<HTMLSelectElement>('[name=projectId]')?.value !== projectId) return;
    slot.innerHTML = machineChoiceHtml(this.machinesData, projectId, chosen);
  }

  /**
   * 成组合并：按总管建议的顺序（没有或已过期时按等待时间，最久的先）逐个批准合并门禁。每个门禁绑定了自己的头提交，
   * 任何一个在你看到之后变了，核心只拒绝它，其余照常；结果逐项写在这一组下面。
   */
  private async mergeGroup(key: OrderKey): Promise<void> {
    if (this.batch?.running) return;
    const group = this.groups().find(item => item.key === key);
    // 方案组只批准总管建议的那几份，按建议的先后；合并组是整组
    const entries = (group?.approve ? group.approve.map(id => group.entries.find(entry => batchId(entry) === id)!) : group?.entries.filter(entry => entry.gateId)) ?? [];
    if (!entries.length || !group) return;
    this.batchNotice = undefined;
    this.batch = { key, running: true, results: new Map(), labels: new Map(entries.map(entry => [batchId(entry)!, entry.label])) };
    this.expanded.add(key);
    this.renderDesk();
    const approve = (id: string) => {
      const entry = entries.find(item => batchId(item) === id)!;
      return entry.plan ? this.client.decideProjectPlan(entry.plan.projectId, entry.plan.id, entry.plan.version, 'approved') : this.client.decideGate(id, 'approve');
    };
    const results = await mergeInOrder(entries.map(entry => batchId(entry)!), approve, result => {
      this.batch?.results.set(result.gateId, result);
      this.renderDesk();
    });
    const failed = results.filter(result => !result.ok);
    const labels = this.batch.labels;
    this.batchNotice = failed.length
      ? { message: `批准了 ${results.length - failed.length} 个；${failed.length} 个没有批准：${failed.map(result => `${labels.get(result.gateId)}（${result.error}）`).join('；')}`, error: true }
      : { message: key === 'plan' ? `按总管的建议批准了 ${results.length} 份方案，其余的仍在这里等你逐个看。` : `批准了 ${results.length} 个合并，核心按顺序合并；平台拒绝合并的会回到这里并写明原因。` };
    this.batch = { ...this.batch, running: false };
    this.renderDesk();
    await this.refreshDecisions();
  }

  // ───────────── 交互 ─────────────

  private bind(): void {
    const options = { signal: this.lifetime.signal };
    this.root.addEventListener('click', event => void this.onClick(event), options);
    this.root.addEventListener('submit', event => void this.onSubmit(event), options);
    this.root.addEventListener('input', event => {
      const target = event.target as HTMLInputElement;
      const connectionForm = target.closest<HTMLFormElement>('form[data-setup-form=connection]');
      if (connectionForm && target.name === 'name') connectionForm.dataset.nameTouched = 'true';
      if (connectionForm && target.name !== 'confirmImpact') { this.connectionDiagnostics.changed(connectionForm, target); this.updateProviderImpact(connectionForm); }
      if (target.name === 'repositoryUrl') {
        const result = target.closest('form')?.querySelector<HTMLElement>('[data-repo-result]');
        if (result) result.textContent = '';
        // GitLab 地址时展开令牌与实例字段
        const gitlab = target.closest('form')?.querySelector<HTMLElement>('[data-gitlab-fields]');
        if (gitlab) gitlab.hidden = !isGitlabUrl(target.value);
      }
      const wtForm = target.closest<HTMLFormElement>('[data-wt-settings-form]');
      if (wtForm) { this.rememberWorktreePolicyDraft(wtForm); return; }
      const procForm = target.closest<HTMLFormElement>('[data-proc-settings-form]');
      if (procForm) { this.rememberProcessPolicyDraft(procForm); return; }
      this.rememberNote(event.target as HTMLTextAreaElement);
      this.rememberReceipt(target);
      this.rememberInstruction(target);
      this.rememberRelation(target);
      this.rememberEditor();
    }, options);
    this.root.addEventListener('keydown', event => {
      const input = event.target as HTMLInputElement;
      if (event.key === 'Enter' && ['manualModel', 'modelSearch'].includes(input.name)) { event.preventDefault(); if (input.name === 'manualModel') this.connectionDiagnostics.addModel(input.closest<HTMLFormElement>('form')!); }
    }, options);
    this.root.addEventListener('change', event => {
      const target = event.target as HTMLInputElement;
      const viewingTask = this.taskId();
      if (target.name === 'retryAgentId' && target.closest('[data-recovery]') && viewingTask) {
        const key = `control:${viewingTask}`;
        this.plates.set(key, { ...this.plates.get(key), retryAgentId: target.value || undefined });
      }
      const compose = target.closest<HTMLFormElement>('[data-compose]');
      if (compose && (target.name === 'projectId' || target.name === 'template')) void this.refreshAgentChoice(compose);
      if (compose && target.name === 'projectId') void this.refreshMachineChoice(compose);
      if (target.dataset.policyToggle) { void this.togglePolicy(target.dataset.policyToggle, target.checked); return; }
      if (target.closest('[data-wt-settings-form]')) {
        this.rememberWorktreePolicyDraft(target.closest<HTMLFormElement>('[data-wt-settings-form]')!);
        return;
      }
      if (target.closest('[data-proc-settings-form]')) {
        this.rememberProcessPolicyDraft(target.closest<HTMLFormElement>('[data-proc-settings-form]')!);
        return;
      }
      if (target.dataset.wtSelect) {
        const id = target.dataset.wtSelect;
        if (target.checked) this.worktreesSelected.add(id);
        else this.worktreesSelected.delete(id);
        this.worktreesForceConfirm = false;
        this.renderWorktreesInventoryOnly({ kind: 'select', id });
        return;
      }
      if (target.hasAttribute('data-wt-force-confirm')) {
        this.worktreesForceConfirm = target.checked;
        this.renderWorktreesInventoryOnly({ kind: 'force' });
        return;
      }
      this.rememberEditor();this.onSetupChange(target);
    }, options);
    this.root.addEventListener('toggle',event=>{this.rememberEditor();this.rememberReceipt(event.target as HTMLElement);},{ ...options, capture: true });
    window.addEventListener('keydown', event => this.onKey(event), options);
    // 窗口变窄时进度图横向滚动，默认停在「现在」
    window.addEventListener('resize', () => this.debounce('graph-scroll', 120, () => {
      const scroller = this.root.querySelector<HTMLElement>('[data-graph-scroll]');
      if (scroller) scroller.scrollLeft = scroller.scrollWidth;
    }), options);
  }

  private onSetupChange(target: HTMLInputElement | HTMLSelectElement): void {
    const providerForm = target.closest<HTMLFormElement>('form[data-setup-form="connection"]');
    if (providerForm) {
      if (target.name === 'baseUrl') suggestProviderName(providerForm);
      if (target.name === 'confirmImpact') return;
      if (target.name === 'upgradeCatalog') {
        const box = target as HTMLInputElement;
        const selected = providerForm.querySelector<HTMLInputElement>('[name=selectedModels]')!;
        if (box.checked) {
          providerForm.dataset.legacySelection = selected.value;
          selected.value = JSON.stringify([...new Set([...JSON.parse(selected.value), ...JSON.parse(box.dataset.upgradeModels ?? '[]')])]);
        } else if (providerForm.dataset.legacySelection !== undefined) selected.value = providerForm.dataset.legacySelection;
        this.connectionDiagnostics.changed(providerForm, { name: 'modelSearch' } as HTMLInputElement);
      }
      this.updateProviderImpact(providerForm);
      return;
    }
    const form = target.closest<HTMLFormElement>('form[data-setup-form="agent"]');
    if (!form || !this.setupData) return;
    const provider = form.querySelector<HTMLSelectElement>('select[name=provider]')!;
    const connection = form.querySelector<HTMLSelectElement>('select[name=connectionId]')!;
    const engine = form.querySelector<HTMLSelectElement>('select[name=engine]')!;
    const modelRef = form.querySelector<HTMLSelectElement>('select[name=modelRef]')!;
    if (target.name === 'rolePreset') {
      const preset = ROLE_PRESETS.find(item => item.id === target.value);
      if (preset) {
        if (form.dataset.mode === 'create') form.querySelector<HTMLInputElement>('input[name=id]')!.value = uniqueId(preset.id, this.setupData.agents.map(agent => agent.id));
        form.querySelector<HTMLInputElement>('input[name=role]')!.value = preset.role;
        form.querySelector<HTMLInputElement>('input[name=capabilities]')!.value = preset.capabilities.join(', ');
        engine.value = (preset.id === 'classifier' || preset.id === 'coordinator') ? 'direct' : PROVIDER_ENGINE[provider.value as ModelProvider];
        if (!SMALL_MODEL_ENGINES.has(engine.value as SetupAgent['engine'])) form.querySelector<HTMLInputElement>('input[name=smallModel]')!.value = '';
      }
    }
    if (target.name === 'provider') {
      if (engine.value !== 'direct') engine.value = PROVIDER_ENGINE[provider.value as ModelProvider];
      if (!SMALL_MODEL_ENGINES.has(engine.value as SetupAgent['engine'])) form.querySelector<HTMLInputElement>('input[name=smallModel]')!.value = '';
      for (const option of connection.options) {
        if (!option.value) continue;
        const incompatible = option.dataset.provider !== provider.value;
        option.disabled = incompatible; option.hidden = incompatible;
      }
      if (connection.selectedOptions[0]?.disabled) connection.value = '';
    }
    if (target.name === 'provider' || target.name === 'connectionId') {
      const list = form.querySelector<HTMLDataListElement>('#setup-models')!;
      list.replaceChildren(...modelsForConnection(this.setupData, provider.value as ModelProvider, connection.value).map(model => {
        const option = document.createElement('option'); option.value = model; return option;
      }));
    }
    if (target.name === 'engine' || target.name === 'rolePreset') {
      const previous = modelRef.value;
      modelRef.innerHTML = modelRefOptions(this.setupData, engine.value as SetupAgent['engine']);
      modelRef.value = previous;
      const incompatibleLegacy = previous === 'legacy' && engine.value !== 'direct' &&
        ENGINE_PROVIDER[engine.value as CliEngine] !== provider.value;
      if (incompatibleLegacy || modelRef.selectedOptions[0]?.disabled || modelRef.selectedIndex < 0) {
        modelRef.value = '';
        form.querySelector<HTMLElement>('[data-model-ref-status]')!.textContent = '执行引擎已更改，请重新选择兼容的供应商和模型。';
      }
    }
    const permission = form.querySelector<HTMLElement>('[data-engine-permission]');
    if (permission) {
      const group = permissionGroupForEngine(engine.value);
      const supported = group !== undefined;
      permission.hidden = !supported;
      for (const modes of permission.querySelectorAll<HTMLElement>('[data-permission-modes]')) modes.hidden = modes.dataset.permissionModes !== group;
      if (target.name === 'engine') {
        const activeMode = permission.querySelector<HTMLSelectElement>(`[data-permission-mode="${group}"]`);
        if (activeMode && ![...activeMode.options].some(option => option.value === activeMode.value)) activeMode.value = defaultPermissionModeForEngine(engine.value);
      }
    }
    if (['modelRef', 'engine', 'rolePreset', 'catalogSmallModel'].includes(target.name)) {
      const legacy = modelRef.value === 'legacy';
      form.querySelector<HTMLElement>('[data-legacy-model]')!.hidden = !legacy;
      const smallSection = form.querySelector<HTMLElement>('[data-catalog-small]')!;
      smallSection.hidden = legacy || !modelRef.value || !SMALL_MODEL_ENGINES.has(engine.value as SetupAgent['engine']);
      const small = form.querySelector<HTMLSelectElement>('select[name=catalogSmallModel]')!;
      const oldSmall = small.value;
      let selectedConnection;
      if (modelRef.value && !legacy) {
        const [connectionId] = JSON.parse(modelRef.value) as [string, string];
        selectedConnection = this.setupData.connections.find(item => item.id === connectionId);
      }
      if (selectedConnection) {
        provider.value = selectedConnection.provider;
        const choice = smallModelChoice(oldSmall, selectedConnection.enabledModels ?? []);
        small.replaceChildren(new Option('沿用主模型', ''), ...choice.models.map(model => new Option(`${model}${choice.unavailable && model === oldSmall ? '（未在当前供应商启用，请重新选择）' : ''}`, model)));
        small.value = oldSmall;
        const status = form.querySelector<HTMLElement>('[data-model-ref-status]')!;
        status.textContent = [choice.unavailable ? '原小模型未在当前供应商启用，请重新选择小模型或选择沿用主模型。' : '',
          selectedConnection.keyConfigured ? '' : '供应商尚未配置 Key；配置保存后不能执行。'].filter(Boolean).join(' ');
      } else if (legacy) {
        form.querySelector<HTMLElement>('[data-model-ref-status]')!.textContent = '旧版目录继续使用原有规则。';
      }
    }
  }

  private updateProviderImpact(form: HTMLFormElement): void {
    const status = form.querySelector<HTMLElement>('[data-provider-impact]');
    const confirmation = form.querySelector<HTMLElement>('[data-confirm-impact]');
    if (!status || !confirmation || !this.setupData) return;
    const input = new FormData(form);
    const rule = form.dataset.catalogRule === 'enabled' || input.has('upgradeCatalog');
    const models = rule ? JSON.parse(String(input.get('selectedModels') ?? '[]')) as string[] : undefined;
    const affected = affectedAgents(this.setupData, form.dataset.expectedId ?? '', input.get('providerEnabled') !== 'false', models);
    status.textContent = affected.length ? `保存后受影响的 Agent：${affected.map(agent => `${agent.role}（${agent.id}）`).join('、')}。重启后新尝试不可执行，已有绑定和在途尝试保留。` : '';
    confirmation.hidden = affected.length === 0;
    const checkbox = confirmation.querySelector<HTMLInputElement>('input');
    if (checkbox) checkbox.checked = false;
  }

  private async restartCoreFromSettings(force: boolean): Promise<void> {
    if (this.coreRestartUi?.restarting || this.lifetime.signal.aborted) return;
    this.coreRestartUi = { restarting: true };
    this.renderDesk();
    const previousHealth = typeof this.client.healthInfo === 'function' ? await this.client.healthInfo() : null;
    if (this.lifetime.signal.aborted) return;
    const result = await restartAndWaitForCore({
      client: this.client,
      force,
      reason: 'DESKTOP_SETTINGS_RESTART',
      previousHealth,
      isLocalCore: () => this.isLocalCore(),
      signal: this.lifetime.signal,
      ...(this.hostOptions?.verifySidecarOwner ? { verifySidecarOwner: this.hostOptions.verifySidecarOwner } : {}),
      onPhase: (phase, meta) => {
        if (phase === 'polling') {
          this.hostOptions?.onSidecarRestarting?.(meta?.previousPid ?? previousHealth?.runtime?.pid);
        }
      },
    });
    if (this.lifetime.signal.aborted) return;
    if (result.outcome === 'rebound') {
      this.coreRestartUi = undefined;
      this.hostOptions?.onSidecarRebound?.(result.baseUrl);
      return;
    }
    if (result.outcome === 'restarted') {
      if (this.hostOptions?.verifySidecarBeforeConnect) {
        const verified = await this.hostOptions.verifySidecarBeforeConnect(true).catch(() => false);
        if (!verified || this.lifetime.signal.aborted) {
          this.coreRestartUi = { notice: { tone: 'error', message: '内置核心重启后未能核验归属，已暂停刷新。' } };
          this.renderDesk();
          return;
        }
      }
      this.coreRestartUi = { notice: { tone: 'ok', message: '核心已重启并就绪' } };
      this.renderDesk();
      await this.loadSetup().catch(() => undefined);
      this.renderDesk();
      return;
    }
    if (result.outcome === 'active_sessions') {
      this.coreRestartUi = { confirmMessage: result.message };
    } else if (result.outcome === 'manual_managed') {
      this.coreRestartUi = { notice: { tone: 'warn', message: result.message, command: result.command } };
    } else if (result.outcome === 'remote_legacy') {
      this.coreRestartUi = { notice: { tone: 'warn', message: result.message } };
    } else if (result.outcome === 'timeout' || result.outcome === 'error') {
      this.hostOptions?.onSidecarRestartEnded?.();
      this.coreRestartUi = { notice: { tone: 'error', message: result.message } };
    } else {
      if (result.outcome === 'aborted') this.hostOptions?.onSidecarRestartEnded?.();
      this.coreRestartUi = undefined;
    }
    this.renderDesk();
  }

  private async onClick(event: Event): Promise<void> {
    const target = event.target as HTMLElement;
    const hit = <T extends HTMLElement>(selector: string) => target.closest<T>(selector);
    if (hit('[data-switch-core]')) return this.onSignOut();
    if (hit('[data-restart-core]')) return this.restartCoreFromSettings(false);
    if (hit('[data-core-restart-confirm-force]')) return this.restartCoreFromSettings(true);
    if (hit('[data-core-restart-cancel]')) {
      this.coreRestartUi = undefined;
      return this.renderDesk();
    }
    if (hit('[data-close]')) return this.closeDrawer();
    if (hit('[data-open-rules]')) { this.settingsTab = 'rules'; return this.setView('settings'); }
    const revokePolicy = hit<HTMLButtonElement>('[data-policy-revoke]');
    if (revokePolicy) {
      revokePolicy.disabled = true;
      await this.client.revokePolicyAction(revokePolicy.dataset.policyRevoke!).catch(error => { this.policiesError = `没有撤销：${(error as Error).message}`; });
      return this.refreshPolicies();
    }
    if (hit('[data-away-dismiss]')) { this.awaySince = undefined; return this.renderAway(); }
    const handOff = hit('[data-hand-off]');
    if (handOff) {
      const item = this.board.items.get(handOff.dataset.handOff!) ?? this.details.get(handOff.dataset.handOff!)?.detail;
      if (!item) return;
      this.closeDrawer();
      this.root.querySelector('.side')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
      return this.coordination.handOff(item.projectId, item.id);
    }
    // 历史对话（抽屉里）里的关联任务；总管面板里的由 CoordinationUi 自己处理
    const historyTask = hit('.pane [data-coordination-task]');
    if (historyTask) return this.select({ kind: 'task', id: historyTask.dataset.coordinationTask! });
    if (hit('[data-scroll-orders]')) {
      if (this.view !== 'lobby') this.setView('lobby');
      this.root.querySelector('#orders')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
      return;
    }
    const view = hit('[data-view]');
    if (view) return this.setView(view.dataset.view as View);
    const tab = hit('[data-settings-tab]');
    if (tab) {
      const nextTab = tab.dataset.settingsTab as SettingsTab;
      if (this.settingsTab === 'worktrees' && nextTab !== 'worktrees') this.worktreesPolicyDraft = undefined;
      if (this.settingsTab === 'processes' && nextTab !== 'processes') this.processesPolicyDraft = undefined;
      this.settingsTab = nextTab;
      this.archiveConfirm = undefined;
      this.archiveNotice = undefined;
      this.enterSettingsTab();
      return this.renderDesk();
    }
    const theme = hit('[data-theme-pick]');
    if (theme) {
      this.theme = theme.dataset.themePick as Theme;
      rememberTheme(this.theme);
      this.applyTheme();
      return this.renderTop();
    }
    const toggle = hit('[data-order-toggle]');
    if (toggle) {
      const key = toggle.dataset.orderToggle as OrderKey;
      // 收起刚成组处理过的那一组时，一并清掉逐项结果
      if (this.expanded.has(key) || (this.batch?.key === key && !this.batch.running)) { this.expanded.delete(key); if (this.batch?.key === key) this.batch = undefined; }
      else this.expanded.add(key);
      return this.renderDesk();
    }
    const adviceRetry = hit('[data-advice-retry]');
    if (adviceRetry) { await this.client.coordinationRetryAdvice(adviceRetry.dataset.adviceRetry!).catch(() => undefined); return this.refreshAdvice(); }
    const mergeAll = hit('[data-merge-all]');
    if (mergeAll) return this.mergeGroup(mergeAll.dataset.mergeAll as OrderKey);
    const opened = hit('[data-open]');
    if (opened) {
      const [kind, ...rest] = opened.dataset.open!.split(':');
      const id = rest.join(':');
      if (kind === 'task') return this.select({ kind: 'task', id });
      if (kind === 'project') return this.select({ kind: 'project', id });
      if (kind === 'decision') return this.select({ kind: 'decision', key: id });
    }
    const machineOpen = hit('[data-machine-open]');
    if (machineOpen) return this.select({ kind: 'machine', ...(machineOpen.dataset.machineOpen ? { id: machineOpen.dataset.machineOpen } : {}) });
    if (hit('[data-machines-refresh]')) return this.loadMachines();
    if (hit('[data-wt-refresh]')) return this.loadWorktrees();
    if (hit('[data-wt-clean-safe]')) return this.runWorktreeCleanup('safe');
    if (hit('[data-wt-clean-selected]')) return this.runWorktreeCleanup('selected');
    if (hit('[data-wt-reveal-root]')) return this.revealWorktreeRoot();
    if (hit('[data-proc-refresh]')) return this.loadProcesses();
    if (hit('[data-proc-park-idle]')) return this.parkAllIdleProcesses();
    const procPark = hit<HTMLButtonElement>('[data-proc-park]');
    if (procPark?.dataset.procPark) return this.parkSingleProcess(procPark.dataset.procPark);
    if (hit('[data-machine-copy]')) {
      const command = this.root.querySelector<HTMLElement>('[data-machine-command]')?.textContent ?? '';
      await navigator.clipboard?.writeText(command).catch(() => undefined);
      return;
    }
    const revoke = hit<HTMLButtonElement>('[data-machine-revoke]');
    if (revoke) return this.revokeMachine(revoke);
    const archiveBay = hit<HTMLButtonElement>('[data-archive-bay]');
    if (archiveBay) { this.archiveConfirm = archiveBay.dataset.archiveBay as BoardItem['status']; this.archiveNotice = undefined; return this.renderDesk(); }
    if (hit('[data-archive-cancel]')) { this.archiveConfirm = undefined; return this.renderDesk(); }
    const archiveConfirm = hit<HTMLButtonElement>('[data-archive-confirm]');
    if (archiveConfirm) return this.archiveBay(archiveConfirm.dataset.archiveConfirm as BoardItem['status'], archiveConfirm);
    const archiveOne = hit<HTMLButtonElement>('[data-archive]');
    if (archiveOne) return this.archiveFromSheet(archiveOne);
    const suggestionDecision=hit<HTMLButtonElement>('[data-suggestions-decision]');
    if(suggestionDecision && this.selection?.kind==='project') {
      this.rememberEditor();const projectId=this.selection.id,id=`project:${projectId}`,editor=this.editors.get(id),ids=[...editor.selected];
      if(!ids.length){editor.errors.set('suggestions','请先选择建议。');this.restoreEditor(id);return;}
      if(!this.editors.begin(id,'suggestions'))return;
      this.restoreEditor(id);
      try{await this.client.decideSuggestions(projectId,ids,suggestionDecision.dataset.suggestionsDecision as 'accepted'|'rejected');this.editors.finish(id,'suggestions');await this.loadDiscussion(id);}
      catch(error){this.editors.finish(id,'suggestions',(error as Error).message);}
      this.renderDiscussion(id);return;
    }
    const planDecision=hit<HTMLButtonElement>('[data-plan-decision]');
    if(planDecision) {
      this.rememberEditor();const section=planDecision.closest<HTMLElement>('[data-project-plan]')!,projectId=section.dataset.projectId!,key=section.dataset.projectPlan!,id=`project:${projectId}`,editor=this.editors.get(id),action=`plan:${key}`;
      const decision=planDecision.dataset.planDecision as 'approved'|'rejected'|'changes_requested',note=editor.notes.get(key)?.trim();
      if(decision==='changes_requested'&&!note){editor.errors.set(action,'请填写需要修改的内容。');this.restoreEditor(id);return;}
      if(!this.editors.begin(id,action))return;
      this.restoreEditor(id);
      try{await this.client.decideProjectPlan(projectId,key,Number(section.dataset.version),decision,note);this.editors.finish(id,action);await this.loadDiscussion(id);}
      catch(error){this.editors.finish(id,action,(error as Error).message);}
      this.renderDiscussion(id);return;
    }
    const retry = hit('[data-discussion-retry]');
    if (retry) {
      const id = retry.closest<HTMLElement>('[data-discussion]')?.dataset.discussion;
      if (id) return this.retryDiscussion(id);
    }
    // 直接和它对话（大厅 L5）：进入、回到任务详情、交还总管、打断这一步
    const watchOpen = hit('[data-watch]');
    if (watchOpen) return this.select({ kind: 'watch', id: watchOpen.dataset.watch! });
    // 直接接管（PC-07 第二片）：接管、打断这一步、交还总管（先在界面里确认一次）
    const stageAction = hit('[data-watch-takeover], [data-watch-interrupt], [data-watch-handback-confirm]');
    if (stageAction) return this.controlStage(stageAction.hasAttribute('data-watch-takeover') ? 'takeover' : stageAction.hasAttribute('data-watch-interrupt') ? 'interrupt' : 'handback', stageAction.dataset.stageId!, Number(stageAction.dataset.attempt));
    if (hit('[data-watch-resume]')) return this.resumeStage();
    // 工具审批（PC-07 第三片）：允许这一次或拒绝；Codex 的结构化提问「提交回答」时带上表单里的回答
    const approve = hit('[data-watch-approve]'), deny = hit('[data-watch-deny]');
    if (approve || deny) {
      const button = (approve ?? deny)!;
      const requestId = approve ? approve.dataset.watchApprove! : deny!.dataset.watchDeny!;
      const card = button.closest<HTMLElement>('[data-question-card]');
      const activity = this.selection?.kind === 'watch' ? this.activity.get(this.selection.id)?.data : undefined;
      const questions = card ? activity?.approvals?.find(request => request.id === requestId)?.questions : undefined;
      let answers: Record<string, string[]> | undefined;
      if (approve && card && questions?.length) {
        const read = readQuestionAnswers(card, questions);
        if (read.missing.length) {
          this.watchControl = { stageId: button.dataset.stageId!, attempt: Number(button.dataset.attempt), error: `请回答「${read.missing[0]}」` };
          return this.renderPane();
        }
        answers = read.answers;
      }
      return this.decideApproval(button.dataset.stageId!, requestId, approve ? 'allow' : 'deny', Number(button.dataset.attempt), answers);
    }
    const handback = hit('[data-watch-handback]'), cancelHandback = hit('[data-watch-handback-cancel]');
    if (handback || cancelHandback) {
      const activity = this.selection?.kind === 'watch' ? this.activity.get(this.selection.id)?.data : undefined;
      if (activity) this.watchControl = { stageId: activity.stageId, attempt: activity.attempt, confirmHandback: Boolean(handback) };
      return this.renderPane();
    }
    const talkOpen = hit('[data-talk]');
    if (talkOpen) return this.select({ kind: 'talk', id: talkOpen.dataset.talk! });
    if (hit('[data-open-discussion]')) { const id = this.taskId(); if (id) return this.select({ kind: 'talk', id }); return; }
    const talkClose = hit('[data-talk-close]');
    if (talkClose) return this.select({ kind: 'task', id: talkClose.dataset.talkClose! });
    const talkReturn = hit('[data-talk-return]');
    if (talkReturn) {
      const item = this.board.items.get(talkReturn.dataset.talkReturn!) ?? this.details.get(talkReturn.dataset.talkReturn!)?.detail;
      this.closeDrawer();
      if (item) this.coordination.handOff(item.projectId, item.id);
      return;
    }
    const interrupt = hit<HTMLButtonElement>('[data-discussion-interrupt]');
    if (interrupt) {
      const id = interrupt.closest<HTMLElement>('[data-discussion]')?.dataset.discussion;
      if (!id) return;
      interrupt.disabled = true;
      await this.client.interruptDiscussion(id).catch(() => undefined);
      return this.loadDiscussion(id);
    }
    const diagnostic = hit('[data-diagnostic-action]');
    if (diagnostic) {
      const action = diagnostic.dataset.diagnosticAction as 'check' | 'models' | 'probe';
      await this.connectionDiagnostics.run(diagnostic.closest<HTMLFormElement>('form')!, action);
      if (action === 'probe') await this.refreshUsage();
      return;
    }
    const addModel = hit('[data-diagnostic-add]');
    if (addModel) { const form = addModel.closest<HTMLFormElement>('form')!; this.connectionDiagnostics.addModel(form); this.updateProviderImpact(form); return; }
    const setup = hit('[data-setup-open]');
    if (setup && this.setupData) return this.openSetup(setup.dataset.setupOpen as SetupKind, setup.dataset.setupId);
    const imported = hit('[data-setup-import]');
    if (imported && this.setupData) {
      const cli = this.localCli?.find(item => item.engine === imported.dataset.setupImport);
      const draft = cli && localImport(cli, this.setupData)?.draft;
      if (draft) return this.openSetup('connection', undefined, draft);
    }
    const engine = hit('[data-setup-engine]');
    if (engine && this.setupData) return this.openSetup('agent', undefined, engineDraft(engine.dataset.setupEngine as CliEngine, this.setupData));
    const recommended = hit('[data-setup-recommend]');
    if (recommended && this.setupData) {
      const draft = recommendRoles(this.setupData)[Number(recommended.dataset.setupRecommend)]?.draft;
      if (draft) return this.openSetup('agent', undefined, draft);
    }
    if (hit('[data-setup-continue]') && this.continueDraft) return this.openSetup('agent', undefined, this.continueDraft);
    if (hit('[data-setup-refresh]')) return this.loadSetup();
    const reconcile = hit<HTMLButtonElement>('[data-setup-reconcile]');
    if (reconcile) return this.reconcileConnectionCreation(reconcile.closest<HTMLFormElement>('form')!);
    if (hit('[data-setup-detect]')) return this.detectLocalCli();
    if (hit('[data-setup-check-repo]')) return this.checkSetupRepository(hit('[data-setup-check-repo]')!.closest<HTMLFormElement>('form')!);
    const project = hit('[data-project]');
    if (project) {
      this.project = project.dataset.project || undefined;
      return this.renderDesk();
    }
    const task = hit('[data-task]');
    if (task) return this.select({ kind: 'task', id: task.dataset.task! });
    const loose = hit('[data-decision]');
    if (loose) return this.select({ kind: 'decision', key: loose.dataset.decision! });
    if (hit('[data-new]')) return this.select({ kind: 'new' });
    if (hit('[data-palette]')) return this.openPalette();
    if (hit('[data-back]')) return this.closeDrawer();
    if (hit('[data-signout]')) {
      this.stop();
      if (this.hostOptions?.onDisconnect) {
        await this.hostOptions.onDisconnect();
        return;
      }
      await deleteToken(this.client.baseUrl);
      return this.onSignOut();
    }
    const removeRelation = hit<HTMLButtonElement>('[data-relation-remove]');
    if (removeRelation && this.selection?.kind === 'task') {
      // 第一次点击只展开确认（偃师不弹系统对话框）
      this.relationForms.set(this.selection.id, { ...this.relationForm(this.selection.id), confirmRemove: removeRelation.dataset.relationRemove, removeReason: '', error: undefined });
      return this.renderPane();
    }
    if (hit('[data-relation-remove-cancel]') && this.selection?.kind === 'task') {
      this.relationForms.set(this.selection.id, { ...this.relationForm(this.selection.id), confirmRemove: undefined, removeReason: undefined });
      return this.renderPane();
    }
    const confirmRemove = hit<HTMLButtonElement>('[data-relation-remove-confirm]');
    if (confirmRemove && this.selection?.kind === 'task') return this.removeRelation(this.selection.id, confirmRemove.dataset.relationRemoveConfirm!);
    // 未收到发布回执：「确认没有派发」先说明后果，再点一次才提交
    const receiptAction = hit<HTMLButtonElement>('[data-receipt-none], [data-receipt-none-confirm], [data-receipt-none-cancel]');
    if (receiptAction) {
      const form = receiptAction.closest<HTMLFormElement>('form[data-release-receipt]')!;
      if (receiptAction.hasAttribute('data-receipt-none-confirm')) return this.attachReleaseReceipt(form, true);
      return this.confirmNoRun(form, receiptAction.hasAttribute('data-receipt-none'));
    }
    const control = hit<HTMLButtonElement>('[data-control]');
    if (control) return this.controlTask(control.dataset.control!, control.closest<HTMLElement>('[data-recovery]')!);
    const act = hit<HTMLButtonElement>('[data-act]');
    if (act) {
      const form = act.closest<HTMLFormElement>('[data-plate]')!;
      return this.decide(form.dataset.plate!, act.dataset.act!, form);
    }
    const jump = hit('[data-jump]');
    if (jump) {
      this.root.querySelector<HTMLDialogElement>('.palette')?.close();
      const [kind, id] = jump.dataset.jump!.split(':');
      if (kind === 'task') return this.select({ kind: 'task', id });
      if (kind === 'view') return this.setView(id as View);
    }
  }

  private async onSubmit(event: Event): Promise<void> {
    const form = event.target as HTMLFormElement;
    event.preventDefault();
    if (form.matches('[data-setup-form]')) return this.saveSetup(form);
    if (form.matches('[data-wt-settings-form]')) return this.saveWorktreeSettings(form);
    if (form.matches('[data-proc-settings-form]')) return this.saveProcessSettings(form);
    if (form.matches('[data-machine-form]')) return this.saveMachine(form);
    if (form.matches('[data-release-receipt]')) return this.attachReleaseReceipt(form, false);
    if (form.matches('[data-compose]')) return this.publish(form);
    if (form.matches('[data-inspection-form]')) return this.inspectProject(form);
    if (form.matches('[data-discussion-form]')) return this.sendDiscussion(form);
    if (form.matches('[data-watch-input]')) return this.sendStageInput(form);
    if (form.matches('[data-instruction-form]')) return this.sendInstruction(form);
    if (form.matches('[data-relation-form]')) return this.sendRelation(form);
    if (form.matches('[data-plate]') && form.dataset.plate!.startsWith('clarification:')) return this.decide(form.dataset.plate!, 'answer', form);
  }

  /**
   * 「关联原发布运行」表单当前的草稿：先取已记下的，再以表单里的值为准。
   * @returns 放行板状态的键、草稿；不在看任务时为空
   */
  private receiptDraft(form: HTMLFormElement): { key: string; draft: ReceiptDraft } | undefined {
    const id = this.taskId();
    if (!id) return;
    const key = `control:${id}`;
    const owner = `${form.dataset.releaseReceipt}:${form.dataset.attempt}`;
    const kept = this.plates.get(key)?.receipt;
    const draft: ReceiptDraft = { ...(kept?.for === owner ? kept : {}), for: owner, open: true };
    const runId = form.querySelector<HTMLInputElement>('input[name=runId]')?.value;
    const note = form.querySelector<HTMLTextAreaElement>('textarea[name=receiptNote]')?.value;
    if (runId !== undefined) draft.runId = runId;
    if (note !== undefined) draft.note = note;
    return { key, draft };
  }

  /** 回执表单的输入与展开状态随时记下：放行板重画时不冲掉正在填写的内容 */
  private rememberReceipt(target: HTMLElement): void {
    const details = target.matches?.('details[data-receipt-details]') ? target as HTMLDetailsElement : undefined;
    const form = details ? details.querySelector<HTMLFormElement>('form[data-release-receipt]')
      : (target as HTMLInputElement).name === 'runId' || (target as HTMLInputElement).name === 'receiptNote' ? target.closest?.<HTMLFormElement>('form[data-release-receipt]') : null;
    const current = form && this.receiptDraft(form);
    if (!current) return;
    this.plates.set(current.key, { ...this.plates.get(current.key), receipt: { ...current.draft, open: details ? details.open : true } });
  }

  /** 「确认没有派发」的第一步（说明后果）与返回；核对说明是必填的 */
  private confirmNoRun(form: HTMLFormElement, confirm: boolean): void {
    const current = this.receiptDraft(form);
    if (!current || current.draft.busy) return;
    const checked = confirm ? receiptPayload(current.draft, true) : undefined;
    const error = checked && 'error' in checked ? checked.error : undefined;
    this.plates.set(current.key, { ...this.plates.get(current.key), receipt: { ...current.draft, confirmNone: confirm && !error, error } });
    this.renderPlate();
  }

  /**
   * 未收到发布回执时提交管理员的核对：关联原运行（none 为 false），或确认这次派发没有产生运行（runId 为 null）。
   * 成功后清掉草稿，失败把原因写在表单里、保留已填的内容。
   */
  private async attachReleaseReceipt(form: HTMLFormElement, none: boolean): Promise<void> {
    const id = this.taskId();
    const current = this.receiptDraft(form);
    if (!id || !current || current.draft.busy) return;
    // 「确认没有派发」等第二次确认时，回车提交不当作关联运行
    if (!none && current.draft.confirmNone) return;
    const { key, draft } = current;
    const payload = receiptPayload(draft, none);
    if ('error' in payload) {
      this.plates.set(key, { ...this.plates.get(key), receipt: { ...draft, error: payload.error } });
      return this.renderPlate();
    }
    this.plates.set(key, { ...this.plates.get(key), receipt: { ...draft, busy: true, error: undefined } });
    this.renderPlate();
    try {
      const detail = await this.client.attachReleaseReceipt(id, { stageId: form.dataset.stageId!, attempt: Number(form.dataset.attempt),
        operationKey: form.dataset.releaseReceipt!, runId: payload.runId, note: payload.note });
      this.details.set(id, { ...this.details.get(id), detail });
      this.plates.set(key, { ...this.plates.get(key), receipt: undefined });
    } catch (failure) {
      this.plates.set(key, { ...this.plates.get(key), receipt: { ...draft, busy: false, error: `${none ? '没有记下' : '无法关联'}：${(failure as Error).message}` } });
    }
    if (this.taskId() === id) this.renderPlate();
  }

  /**
   * 归档或取消归档；看板随 SSE 的 work_item.updated 更新，这里只给出结果说明。
   * @param button 操作期间禁用
   * @returns 结果说明（失败或部分没有变化时 error 为 true）
   */
  private async archive(ids: string[], archived: boolean, button?: HTMLButtonElement): Promise<{ message: string; error?: boolean }> {
    const verb = archived ? '归档' : '取消归档';
    if (button) button.disabled = true;
    try {
      const { changed, skipped } = await this.client.archiveWorkItems(ids, archived);
      if (skipped.length) return { message: `已${verb} ${changed.length} 个；${skipped.length} 个没有变化：${skipped[0].reason}`, error: changed.length === 0 };
      return { message: `已${verb} ${changed.length} 个任务${archived ? '，可在底部「已归档」里恢复' : ''}` };
    } catch (error) {
      return { message: `${verb}失败：${(error as Error).message}`, error: true };
    } finally {
      if (button) button.disabled = false;
    }
  }

  /** 「全部归档」确认后：归档这一栏未归档的任务，结果显示在任务归档页顶部 */
  private async archiveBay(status: BoardItem['status'], button: HTMLButtonElement): Promise<void> {
    const targets = archivableIn([...this.board.items.values()], status);
    this.archiveConfirm = undefined;
    this.archiveNotice = targets.length ? await this.archive(targets.map(item => item.id), true, button) : { message: '这一栏没有可以归档的任务' };
    this.renderDesk();
  }

  /** 任务详情里的「归档 / 取消归档」：失败原因写在按钮旁边 */
  private async archiveFromSheet(button: HTMLButtonElement): Promise<void> {
    const result = await this.archive([button.dataset.archive!], button.dataset.archived === 'true', button);
    const note = button.parentElement?.querySelector<HTMLElement>('.sheet-tools-note');
    if (note) { note.hidden = !result.error; note.textContent = result.error ? result.message : ''; }
  }

  /** 读取远端机器；停在「机器」分页时重画列表，抽屉开着机器时重画表单（正在填写的不被冲掉） */
  private async loadMachines(): Promise<void> {
    try {
      this.machinesData = await this.client.machines();
      this.machinesError = undefined;
    } catch (error) {
      this.machinesError = (error as Error).message;
    }
    if (this.view === 'settings' && this.settingsTab === 'machines') this.renderDesk();
    if (this.selection?.kind === 'machine') this.renderPane();
  }

  /** 离开「机器」页：停止刷新，丢弃只显示一次的加入码 */
  private leaveMachines(): void {
    clearInterval(this.machinesTimer);
    this.machinesTimer = undefined;
    this.joinCode = undefined;
  }

  /** 添加机器（生成加入码）或保存机器设置；机器设置立即生效 */
  private async saveMachine(form: HTMLFormElement): Promise<void> {
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]');
    const settings = readMachineForm(form);
    if (submit) submit.disabled = true;
    try {
      if (form.dataset.machineForm === 'create') {
        this.joinCode = await this.client.createJoinCode(settings);
      } else {
        await this.client.updateMachine(form.dataset.machineId!, settings);
        this.machineFeedback = { message: '已保存，立即生效' };
      }
      await this.loadMachines();
    } catch (error) {
      const feedback = form.querySelector<HTMLElement>('.setup-feedback');
      if (feedback) { feedback.hidden = false; feedback.classList.add('is-error'); feedback.textContent = (error as Error).message; }
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  /**
   * 吊销机器：第一次点击只把按钮换成「确认吊销」并说明后果，再点一次才吊销（不用 window.confirm，原因见 archiveConfirm）。
   */
  private async revokeMachine(button: HTMLButtonElement): Promise<void> {
    const id = button.dataset.machineRevoke!;
    if (button.dataset.armed !== 'true') {
      button.dataset.armed = 'true';
      button.textContent = '确认吊销';
      const feedback = button.closest('form')?.querySelector<HTMLElement>('.setup-feedback');
      if (feedback) { feedback.hidden = false; feedback.classList.add('is-error'); feedback.textContent = '再点一次「确认吊销」：凭证立即失效，正在执行的尝试作废并重新指派；已吊销的机器不能恢复。'; }
      return;
    }
    button.disabled = true;
    try {
      await this.client.revokeMachine(id);
      this.machineFeedback = { message: '已吊销' };
      await this.loadMachines();
    } catch (error) {
      this.machineFeedback = { message: (error as Error).message, error: true };
      this.renderPane();
    }
  }

  /** 接入配置只保存到核心，不改变当前运行中的调度器。 */
  private async loadSetup(): Promise<void> {
    try {
      this.setupData = await this.client.setup();
      this.setupError = undefined;
    } catch (error) {
      this.setupError = (error as Error).message;
    }
    if (this.view === 'settings' && SETUP_TABS.has(this.settingsTab)) this.renderDesk();
    if (this.selection?.kind === 'setup') this.renderPane();
  }

  private openSetup(section: SetupKind, id?: string, draft?: SetupDraft): void {
    if (!this.setupData) return;
    this.connectionDiagnostics.cancelAll();
    this.selection = { kind: 'setup', section, id, draft };
    this.syncDrawer();
    const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
    if (slot) slot.innerHTML = setupSheet(section, this.setupData, id, draft);
    const scroller = this.root.querySelector<HTMLElement>('.pane-scroll');
    if (scroller) scroller.scrollTop = 0;
    this.renderDesk();
    this.renderPlate();
    this.root.querySelector<HTMLElement>('.pane')?.focus({ preventScroll: true });
  }

  private async detectLocalCli(): Promise<void> {
    if (!inTauri() || !this.isLocalCore()) {
      this.setupError = inTauri()
        ? '当前连接的是远端核心，不能在本机检测远端 CLI。'
        : '请在 Armil 桌面应用中检测本机 CLI；浏览器不读取本机程序。';
      this.localCli = undefined;
      this.renderDesk();
      return;
    }
    try { this.localCli = await invoke<LocalCli[]>('detect_local_cli'); this.setupError = undefined; }
    catch (error) { this.setupError = `检测失败：${errorMessage(error)}`; }
    this.renderDesk();
  }

  private async checkSetupRepository(form: HTMLFormElement): Promise<void> {
    const result = form.querySelector<HTMLElement>('[data-repo-result]');
    const button = form.querySelector<HTMLButtonElement>('[data-setup-check-repo]');
    if (!result || !button) return;
    button.disabled = true; result.textContent = '正在检查…';
    const input = form.querySelector<HTMLInputElement>('input[name=repositoryUrl]')!;
    const url = input.value.trim();
    const field = (name: string) => form.querySelector<HTMLInputElement>(`[name=${name}]`)?.value.trim() || undefined;
    const gitlab = isGitlabUrl(url) ? {
      token: field('gitlabToken'), tokenEnv: field('gitlabTokenEnv'), apiBaseUrl: field('gitlabApiBaseUrl') ?? null, caFile: field('gitlabCaFile') ?? null,
      baseBranch: field('baseBranch'), projectId: field('id'),
    } : {};
    try {
      const check = await this.client.checkRepository(url, Object.fromEntries(Object.entries(gitlab).filter(([, value]) => value !== undefined)));
      if (input.value.trim() !== url) return;
      result.textContent = check.message;
      // 读到令牌到期日时填进表单，保存后到期提醒与剩余天数按它计算
      const expires = form.querySelector<HTMLInputElement>('[name=gitlabTokenExpiresAt]');
      if (check.expiresAt && expires) expires.value = check.expiresAt;
    } catch (error) { if (input.value.trim() === url) result.textContent = `检查失败：${(error as Error).message}`; }
    finally { button.disabled = false; }
  }

  private async saveSetup(form: HTMLFormElement): Promise<void> {
    if (!this.setupData || form.dataset.saving === 'true') return;
    const data = new FormData(form);
    const value = (key: string) => String(data.get(key) ?? '').trim();
    const kind = form.dataset.setupForm;
    const revision = form.dataset.revision!;
    const mode = form.dataset.mode as 'create' | 'edit';
    const identity = { mode, ...(form.dataset.expectedId ? { expectedId: form.dataset.expectedId } : {}) };
    const feedback = form.querySelector<HTMLElement>('.setup-feedback')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    feedback.hidden = true;
    try {
      let change: SetupChange;
      if (kind === 'connection') {
        change = readConnectionForm(form);
        const affected = affectedAgents(this.setupData, form.dataset.expectedId ?? '', change.connection.enabled !== false, change.connection.enabledModels);
        if (affected.length && !data.has('confirmImpact')) throw new Error('请确认受影响的 Agent 后保存。');
        if (affected.length) change.confirmImpact = true;
        if (mode === 'create') {
          form.dataset.idempotencyKey ??= crypto.randomUUID();
          change.idempotencyKey = form.dataset.idempotencyKey;
        }
      } else if (kind === 'agent') {
        const scope = data.getAll('projectScope').map(String);
        const all = data.has('allProjects');
        if (!all && scope.length === 0) throw new Error('请选择至少一个项目，或选择全部项目。');
        const modelRef = value('modelRef');
        if (!modelRef) throw new Error('请选择供应商和模型，或选择沿用旧版配置。');
        let selected = { provider: value('provider') as ModelProvider, model: value('model'), connectionId: value('connectionId') || null,
          smallModel: value('smallModel') || null };
        if (modelRef !== 'legacy') {
          const [connectionId, model] = JSON.parse(modelRef) as [string, string];
          const provider = this.setupData.connections.find(item => item.id === connectionId);
          if (!provider) throw new Error('供应商不存在，请刷新后重试。');
          selected = { provider: provider.provider, model, connectionId, smallModel: SMALL_MODEL_ENGINES.has(value('engine') as SetupAgent['engine']) ? value('catalogSmallModel') || null : null };
        }
        if (!selected.model) throw new Error('请填写模型 ID。');
        change = { kind, revision, ...identity, catalogSelection: true, agent: { id: value('id'), role: value('role'), capabilities: value('capabilities').split(/[,，]/).map(s => s.trim()).filter(Boolean),
          engine: value('engine') as SetupAgent['engine'], ...selected, projects: all ? null : scope,
          ...(permissionGroupForEngine(value('engine'))
            ? { permissionMode: form.querySelector<HTMLSelectElement>(`[data-permission-mode="${permissionGroupForEngine(value('engine'))}"]`)?.value as SetupAgent['permissionMode'] }
            : {}),
          maxConcurrency: Number(value('maxConcurrency')) } };
      } else if (kind === 'project') {
        // GitLab 字段只在 GitLab 地址时提交；令牌留空表示沿用，可选字段留空表示清除
        const gitlab = isGitlabUrl(value('repositoryUrl')) ? {
          ...(value('gitlabToken') ? { gitlabToken: String(data.get('gitlabToken')) } : {}),
          ...(value('gitlabTokenEnv') ? { gitlabTokenEnv: value('gitlabTokenEnv') } : {}),
          gitlabApiBaseUrl: value('gitlabApiBaseUrl') || null, gitlabCaFile: value('gitlabCaFile') || null, gitlabTokenExpiresAt: value('gitlabTokenExpiresAt') || null,
        } : {};
        change = { kind, revision, ...identity, project: { id: value('id'), name: value('name'), workspaceDir: value('workspaceDir'),
          repositoryUrl: value('repositoryUrl'), baseBranch: value('baseBranch'), issuesEnabled: data.has('issuesEnabled'),
          worktreeSetupCommand: value('worktreeSetupCommand') || null,
          worktreeCleanupCommand: value('worktreeCleanupCommand') || null,
          ...gitlab } };
      } else return;
      submit.disabled = true;
      form.dataset.saving = 'true';
      const fields = form.querySelector<HTMLFieldSetElement>('[data-setup-edit-fields]');
      if (fields) fields.disabled = true;
      const updated = await this.client.saveSetup(change);
      this.setupData = updated;
      this.renderDesk();
      if (form.isConnected) {
        const id = change.kind === 'connection' ? change.connection.id ?? updated.createdConnectionId : change.kind === 'agent' ? change.agent.id : change.project.id;
        if (!id) throw new Error('供应商已保存，但核心没有返回其标识；请刷新配置后查看。');
        // 从本机导入的连接：保存后可接着用导入的模型添加 Agent（连接 ID 以实际保存的为准）
        const imported = change.kind === 'connection' && change.mode === 'create' && this.selection?.kind === 'setup' ? this.selection.draft?.agent : undefined;
        this.continueDraft = change.kind === 'connection' && change.mode === 'create'
          ? imported && imported.provider === change.connection.provider
            ? { agent: { ...imported, connectionId: id }, notes: [] } : agentDraftForConnection(updated, id) : undefined;
        if (imported && this.continueDraft?.agent && change.kind === 'connection') {
          const enabled = change.connection.enabled === false ? [] : change.connection.enabledModels ?? [];
          if (!enabled.includes(imported.model)) { this.continueDraft.agent.model = ''; this.continueDraft.notes.push('导入的主模型未在供应商目录启用，请重新选择模型。'); }
          if (imported.smallModel && !enabled.includes(imported.smallModel)) { this.continueDraft.agent.smallModel = undefined; this.continueDraft.notes.push('导入的小模型未在供应商目录启用，请重新选择小模型或沿用主模型。'); }
        }
        const preferred = change.kind === 'connection' ? this.connectionDiagnostics.preferredModel(form) : undefined;
        if (this.connectionDiagnostics.hasProbeResults(form) && this.continueDraft?.agent) {
          this.continueDraft.agent.model = preferred ?? '';
          this.continueDraft.notes = preferred ? ['已预填本次测试通过的模型；测试仅验证非流式文本与计量。'] : ['本次没有已通过测试的模型，请先修复连接或选择其他模型。'];
        }
        this.selection = { kind: 'setup', section: kind as SetupKind, id };
        const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
        if (slot) {
          slot.innerHTML = setupSheet(kind as SetupKind, updated, id, undefined, { message: '已保存。重启核心后生效；当前任务不受影响。', continueAgent: Boolean(this.continueDraft) });
          const next = slot.querySelector<HTMLFormElement>('form');
          if (change.kind === 'connection' && next) this.connectionDiagnostics.afterSave(form, next);
        }
      }
    } catch (error) {
      feedback.textContent = `未能保存：${(error as Error).message}`;
      feedback.classList.add('is-error'); feedback.hidden = false;
      const reconcile = form.querySelector<HTMLButtonElement>('[data-setup-reconcile]');
      if (reconcile && form.dataset.idempotencyKey) { reconcile.hidden = false; feedback.textContent += ' 如保存结果不确定，可检查上次保存结果，再继续编辑。'; }
    } finally { delete form.dataset.saving; submit.disabled = false; const fields = form.querySelector<HTMLFieldSetElement>('[data-setup-edit-fields]'); if (fields) fields.disabled = false; }
  }

  private async reconcileConnectionCreation(form: HTMLFormElement): Promise<void> {
    const key = form.dataset.idempotencyKey;
    if (!key || form.dataset.saving === 'true') return;
    const feedback = form.querySelector<HTMLElement>('.setup-feedback')!;
    const button = form.querySelector<HTMLButtonElement>('[data-setup-reconcile]')!;
    button.disabled = true;
    try {
      const snapshot = await this.client.connectionCreation(key);
      if (!form.isConnected) return;
      if (!snapshot.createdConnectionId) {
        feedback.textContent = snapshot.revision === form.dataset.revision ? '核心未记录此创建请求；当前表单保留，可继续重试保存。'
          : '核心未记录此创建请求，但配置已在别处更改；请刷新配置后重新创建。';
      } else {
        this.setupData = snapshot;
        form.dataset.mode = 'edit'; form.dataset.expectedId = snapshot.createdConnectionId; form.dataset.revision = snapshot.revision;
        this.selection = { kind: 'setup', section: 'connection', id: snapshot.createdConnectionId };
        const heading = form.querySelector<HTMLElement>('.sheet-title'); if (heading) heading.textContent = '编辑供应商';
        this.renderDesk(); button.hidden = true;
        feedback.textContent = '供应商已保存；当前表单内容保留，可继续修改并保存。';
      }
      feedback.classList.remove('is-error'); feedback.hidden = false;
    } catch (error) {
      feedback.textContent = `无法检查保存结果：${(error as Error).message}`; feedback.classList.add('is-error'); feedback.hidden = false;
    } finally { button.disabled = false; }
  }

  private async publish(form: HTMLFormElement): Promise<void> {
    const data = new FormData(form);
    const error = form.querySelector<HTMLElement>('.plate-error')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    error.hidden = true;
    try {
      const template = String(data.get('template'));
      const background = String(data.get('background') ?? '').trim();
      const agents = readAgentChoice(data, template);
      const machineId = String(data.get('machineId') ?? '');
      const created = await this.client.publish({
        projectId: String(data.get('projectId')),
        title: String(data.get('title')).trim(),
        goal: String(data.get('goal')).trim(),
        ...(background ? { background } : {}),
        ...(template ? { template: template as 'development' } : {}),
        ...(Object.keys(agents).length ? { agents } : {}),
        ...(machineId ? { machineId } : {}),
      });
      this.select({ kind: 'task', id: created.id });
    } catch (failure) {
      error.textContent = `没能派发：${(failure as Error).message}`;
      error.hidden = false;
      submit.disabled = false;
    }
  }

  /** 在放行板上作决定；成功后播一次红笔落笔，再刷新 */
  private async decide(key: string, action: string, form: HTMLFormElement): Promise<void> {
    // 请求期间 SSE 可能移除决定、用户也可能切换任务；提前保存实际决定的归属。
    const decision = this.decisions.find(item => `${item.kind}:${item.id}` === key);
    const workItemId = decision ? decisionWorkItem(decision) : undefined;
    const [kind, ...rest] = key.split(':');
    const id = rest.join(':');
    const note = form.querySelector<HTMLTextAreaElement>('textarea[name=note]')?.value.trim() || undefined;
    if ((action === 'request-changes' || action === 'dismiss-loopback') && !note) {
      this.plates.set(key, { error: action === 'dismiss-loopback' ? '请填写误报原因。' : '要求修改时请写明修改意见，它会交给 Agent。' });
      return this.renderPlate();
    }
    this.plates.set(key, { busy: true });
    this.renderPlate();
    try {
      let done = '';
      if (kind === 'gate') {
        await this.client.decideGate(id, action as GateAction, note);
        done = { approve: '已放行', reject: '已拒绝', 'request-changes': '已退回修改', stop: '已停止任务' }[action as GateAction];
      } else if (kind === 'relation') {
        await this.client.decideRelation(id, action === 'approve' ? 'approved' : 'rejected', note);
        done = action === 'approve' ? '已批准，关系生效' : '已拒绝，不登记这条关系';
      } else if (kind === 'instruction') {
        if (!workItemId) throw new Error('这件事已经处理完了，请刷新。');
        await this.client.decideInstruction(workItemId, id, action === 'approve' ? 'approved' : 'rejected', note);
        done = action === 'approve' ? '已批准，按新方案重新执行' : '已拒绝，按原要求继续';
      } else if (kind === 'escalation') {
        await this.client.decideEscalation(id, action as 'approve' | 'reject' | 'dismiss-loopback', note);
        done = action === 'approve' ? '已批准越界请求' : action === 'dismiss-loopback' ? '已标记误报并重试' : '已拒绝越界请求';
      } else if (kind === 'candidate') {
        await this.client.decideCandidate(id, action as 'approve' | 'reject' | 'rescore', note);
        done = { approve: '已批准开发', reject: '已拒绝', rescore: '已要求重评' }[action as 'approve'];
      } else if (kind === 'clarification') {
        const answers = clarificationAnswers(form);
        if (answers.some(answer => !answer)) throw new Error('每个问题都需要回答。');
        await this.client.answerClarification(id, answers);
        done = '已回答，产品经理会接着推进';
      } else if (kind === 'intake') {
        const threshold = Number(form.querySelector<HTMLInputElement>('input[name=threshold]')!.value);
        await (action === 'skip' ? this.client.skipShadow(id) : this.client.confirmThreshold(id, threshold));
        done = '已开启自动准入';
      }
      this.plates.delete(key);
      this.plates.set(key, { cleared: done, workItemId });
      this.renderPlate();
      await new Promise(resolve => setTimeout(resolve, 900));
      this.plates.delete(key);
      await this.refreshDecisions();
      const viewing = this.taskId();
      if (viewing) void this.loadDetail(viewing);
      this.renderPlate();
    } catch (failure) {
      this.plates.set(key, { error: `没能提交：${(failure as Error).message}` });
      this.renderPlate();
    }
  }

  private relationForm(id: string): RelationFormState {
    let state = this.relationForms.get(id);
    if (!state) this.relationForms.set(id, state = { choice: 'wait-for', other: '', reason: '', affects: false, clientKey: crypto.randomUUID() });
    return state;
  }

  /** 关联区的输入随输入记下：后台事件让详情重画时不冲掉 */
  private rememberRelation(target: HTMLInputElement): void {
    if (this.selection?.kind !== 'task' || !target.closest?.('.sheet-relations')) return;
    const state = this.relationForm(this.selection.id);
    if (target.name === 'relationChoice') state.choice = target.value;
    if (target.name === 'relationOther') state.other = target.value;
    if (target.name === 'relationReason') state.reason = target.value;
    if (target.name === 'relationAffects') state.affects = target.checked;
    if (target.name === 'relationRemoveReason') state.removeReason = target.value;
    state.sent = undefined;
  }

  /** 登记关系：会成环、重复、目标已完成等由核心拒绝并说明原因，草稿与幂等键保留 */
  private async sendRelation(form: HTMLFormElement): Promise<void> {
    const id = form.dataset.relationForm!;
    const state = this.relationForm(id);
    const request = relationRequest(state.choice, id, state.other);
    if (!request || !state.reason.trim() || state.busy) return;
    this.relationForms.set(id, { ...state, busy: true, error: undefined, sent: undefined });
    this.renderPane();
    try {
      const relation = await this.client.createRelation({ ...request, reason: state.reason.trim(), affectsCommitments: state.affects, clientKey: state.clientKey });
      this.relationForms.set(id, { choice: state.choice, other: '', reason: '', affects: false, clientKey: crypto.randomUUID(),
        sent: relation.status === 'awaiting_decision' ? '已登记，等批准后生效' : '已登记' });
    } catch (error) {
      this.relationForms.set(id, { ...this.relationForm(id), busy: false, error: `没有登记：${(error as Error).message}` });
    }
    await this.loadDetail(id);
  }

  private async removeRelation(viewing: string, relationId: string): Promise<void> {
    const state = this.relationForm(viewing);
    const reason = state.removeReason?.trim();
    if (!reason) { this.relationForms.set(viewing, { ...state, error: '请写明移除原因。' }); return this.renderPane(); }
    this.relationForms.set(viewing, { ...state, busy: true, error: undefined });
    this.renderPane();
    try {
      await this.client.removeRelation(relationId, reason);
      this.relationForms.set(viewing, { ...this.relationForm(viewing), busy: false, confirmRemove: undefined, removeReason: undefined, sent: '已移除' });
    } catch (error) {
      this.relationForms.set(viewing, { ...this.relationForm(viewing), busy: false, error: `没有移除：${(error as Error).message}` });
    }
    await this.loadDetail(viewing);
  }

  private instructionForm(id: string): InstructionFormState {
    let state = this.instructionForms.get(id);
    if (!state) this.instructionForms.set(id, state = { draft: newInstructionDraft() });
    return state;
  }

  /** 追加要求的内容与方式随输入记下：后台事件让详情重画时不冲掉；改了内容就清掉上次的结果说明 */
  private rememberInstruction(target: HTMLInputElement): void {
    const form = target.closest?.<HTMLFormElement>('[data-instruction-form]');
    if (!form) return;
    const state = this.instructionForm(form.dataset.instructionForm!);
    if (target.name === 'instruction') state.draft.body = target.value;
    if (target.name === 'mode') state.draft.mode = target.value === 'replan' ? 'replan' : 'constraint';
    state.sent = undefined;
  }

  /**
   * 发送追加要求：带上详情里的控制版本，他人刚改过时核心返回冲突，草稿与幂等键保留，刷新后可重发。
   * 返回 202 只代表已收到并建立阻挡，进展以要求的状态为准。
   */
  private async sendInstruction(form: HTMLFormElement): Promise<void> {
    const id = form.dataset.instructionForm!;
    const state = this.instructionForm(id);
    const body = state.draft.body.trim();
    if (!body || state.busy) return;
    const expectedControlVersion = this.details.get(id)?.detail.controlVersion ?? 1;
    this.instructionForms.set(id, { ...state, busy: true, error: undefined, sent: undefined });
    this.renderPane();
    try {
      const { instruction, workItem } = await this.client.instructWorkItem(id, { clientKey: state.draft.clientKey, expectedControlVersion, body, mode: state.draft.mode });
      this.instructionForms.set(id, { draft: newInstructionDraft(), sent: `已收到：${INSTRUCTION_STATUS_LABELS[instruction.status]}。生效进展见上方。` });
      this.details.set(id, { ...this.details.get(id), detail: workItem });
      await this.loadDetail(id);
    } catch (error) {
      this.instructionForms.set(id, { ...this.instructionForm(id), busy: false, error: `没有发出：${(error as Error).message}` });
      await this.loadDetail(id);
    }
    this.renderPane();
  }

  /** 受阻放行板的处理说明随输入记下：后台事件让放行板重画时，不冲掉正在填写的内容 */
  private rememberNote(target: HTMLTextAreaElement): void {
    const viewing = this.taskId();
    if (target.name !== 'note' || !target.closest?.('[data-recovery]') || !viewing) return;
    const key = `control:${viewing}`;
    this.plates.set(key, { ...this.plates.get(key), note: target.value });
  }

  private async controlTask(action: string, form: HTMLElement): Promise<void> {
    const id = this.taskId();
    if (!id) return;
    const key = `control:${id}`;
    if (this.plates.get(key)?.busy) return;
    if (action === 'refresh') { await this.loadDetail(id); return; }
    const controls = this.details.get(id)?.detail.controls;
    if (!controls) return;
    const note = form.querySelector<HTMLTextAreaElement>('textarea[name=note]')?.value.trim() || undefined;
    const agentId = form.querySelector<HTMLSelectElement>('select[name=retryAgentId]')?.value || undefined;
    if (action === 'confirm-stop' || action === 'cancel-stop') {
      this.plates.set(key, { confirmStop: action === 'confirm-stop', note, receipt: this.plates.get(key)?.receipt });
      this.renderPlate();
      return;
    }
    if (action !== 'retry' && action !== 'stop') return;
    if ((action === 'retry' && !controls.retry) || (action === 'stop' && (!controls.stop || !this.plates.get(key)?.confirmStop))) return;
    this.plates.set(key, { busy: true, note, retryAgentId: agentId, receipt: this.plates.get(key)?.receipt });
    this.renderPlate();
    try {
      const detail = await this.client.controlWorkItem(id, action, { stageId: controls.stageId, attempt: controls.attempt, note, ...(action === 'retry' && agentId ? { agentId } : {}) });
      // 保留已加载的时间线，等 loadDetail 换成新的，避免详情里的时间线闪一下
      this.details.set(id, { ...this.details.get(id), detail });
      this.plates.set(key, { cleared: action === 'retry' ? '已重新排队，保留原任务历史' : '已停止工作项', workItemId: id });
      this.renderPlate();
      await this.loadDetail(id);
      await new Promise(resolve => setTimeout(resolve, 900));
      this.plates.delete(key);
      await this.refreshDecisions();
      this.renderPlate();
    } catch (error) {
      this.plates.set(key, { error: (error as Error).message, note, retryAgentId: agentId, receipt: this.plates.get(key)?.receipt });
      await this.loadDetail(id);
      this.renderPlate();
    }
  }

  private onKey(event: KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey;
    // 进度图上聚焦的任务线：回车或空格打开详情
    const train = (event.target as Element | null)?.closest?.<SVGGElement>('.train[data-task]');
    if (train && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      return this.select({ kind: 'task', id: train.dataset.task! });
    }
    if (mod && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      this.select({ kind: 'new' });
    } else if (mod && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.openPalette();
    } else if (event.key === 'Escape' && this.selection && !this.root.querySelector<HTMLDialogElement>('.palette')?.open) {
      // 抽屉里的下拉框、输入法候选会自己处理 Esc；只在没被拦下时收起抽屉
      if (event.defaultPrevented) return;
      event.preventDefault();
      this.closeDrawer();
    }
  }

  // ───────────── 跳转面板 ─────────────

  private openPalette(): void {
    const dialog = this.root.querySelector<HTMLDialogElement>('.palette');
    if (!dialog) return;
    dialog.innerHTML = `<div class="palette-box">
      <label class="palette-input">${ICONS.search}<input type="search" placeholder="输入任务标题、呼号或项目" aria-label="跳转到"></label>
      <ul class="palette-list" role="listbox"></ul>
    </div>`;
    const input = dialog.querySelector('input')!;
    const list = dialog.querySelector('ul')!;
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      const views = [{ key: 'view:lobby', label: '大厅', hint: '页面' }, { key: 'view:settings', label: '设置', hint: '页面' }];
      const tasks = [...this.board.items.values()]
        .filter(item => !q || item.title.toLowerCase().includes(q) || callsign(item.id).toLowerCase().includes(q) || this.projectName(item.projectId).toLowerCase().includes(q))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 12)
        .map(item => ({ key: `task:${item.id}`, label: item.title, hint: `${callsign(item.id)} · ${STATUS_NAMES[item.status]}${item.archivedAt ? ' · 已归档' : ''}` }));
      const rows = [...views.filter(v => !q || v.label.includes(q)), ...tasks];
      list.innerHTML = rows.length
        ? rows.map((row, i) => `<li><button type="button" class="palette-row${i === 0 ? ' is-first' : ''}" data-jump="${esc(row.key)}"><span>${esc(row.label)}</span><span class="hint">${esc(row.hint)}</span></button></li>`).join('')
        : '<li class="palette-empty">没有匹配的任务</li>';
    };
    input.addEventListener('input', draw);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') dialog.querySelector<HTMLButtonElement>('.palette-row')?.click();
      // 搜索框默认按 Esc 只清空内容，这里直接关闭面板
      if (event.key === 'Escape') {
        event.preventDefault();
        dialog.close();
      }
    });
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }, { once: true });
    draw();
    dialog.showModal();
    input.focus();
  }

  // ───────────── 工具 ─────────────

  private debounce(key: string, ms: number, fn: () => void): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(fn, ms));
  }
}
