import { CoordinationUi } from './coordination.js';
/**
 * 偃师主界面 (App)
 *
 * 三栏：左栏导航与项目、中栏进程单架（待我决定 / 任务）、右栏展开的进程单（任务详情与放行板）。
 * 窗口窄于 760px 时进入紧凑模式：单栏，点开条目后整栏展示详情，放行板只读。
 *
 * 数据：实时看板（快照 + SSE）驱动列表与导航；看板一变就去刷新「待我决定」与选中任务的详情。
 * 渲染按区域进行：导航、列表、详情各自重画；放行板只在它代表的决定或状态变化时才重画，
 * 正在填写的回答和说明不会被实时更新冲掉。列表重画时用 FLIP 让进程单滑到新槽位。
 */
import { ConnectionDiagnosticsUi, readConnectionForm } from '../connection-diagnostics.js';
import { CoreClient, type PendingDecisions } from '../api.js';
import { invoke } from '@tauri-apps/api/core';
import { STAGE_LABELS, type Board } from '../board.js';
import { toDecisions, type Decision } from '../decisions.js';
import { deleteToken, inTauri } from '../credentials.js';
import { buildInbox, decisionWorkItem, urgentCount } from '../inbox.js';
import { LiveBoard, type ConnectionState } from '../live-board.js';
import { buildTimeline, type TimelineEntry } from '../timeline.js';
import type { BoardItem, Conversation, GateAction, LocalCli, TaskEvent, ModelProvider, ProjectSummary, ProjectUsage, PublishAgentOptions, UsageOverview, SetupAgent, SetupChange, SetupSnapshot, WorkItemDetail, JoinCode, Machines } from '../types.js';
import { agentChoiceHtml, readAgentChoice } from '../agent-choice.js';
import { blockedPlate, clearedPlate, instructionSection, intakePlate, looseSheet, plate, relationSection, STATUS_NAMES, taskSheet, type InstructionFormState, type PlateState, type RelationFormState } from './detail.js';
import { relationRequest } from '../relations.js';
import { INSTRUCTION_STATUS_LABELS, newInstructionDraft } from '../instructions.js';
import { callsign, esc } from './dom.js';
import { ICONS } from './icons.js';
import { navCost, usagePanel } from './usage.js';
import { inboxStrip, miniStrip, taskStrip } from './strips.js';
import { boundMachineLabel, machineChoiceHtml, machineList, machineSheet, readMachineForm } from './machines.js';
import { archivableIn, splitArchived } from '../archive.js';
import { isGitlabUrl, modelRefOptions, setupList, setupSheet, suggestProviderName, type SetupKind } from './setup.js';
import { ENGINE_PROVIDER, PROVIDER_ENGINE, SMALL_MODEL_ENGINES, type CliEngine } from '../engines.js';
import { discussionLog, discussionSection } from './discussion.js';
import {projectPlans} from './project-plans.js';
import {inspectionForm,projectSuggestions} from './project-inspection.js';
import { ConversationEditors, mergeDiscussionSnapshot, replyState, upsertMessage } from '../discussion.js';
import { affectedAgents, agentDraftForConnection, engineDraft, localImport, modelsForConnection, recommendRoles, ROLE_PRESETS, smallModelChoice, uniqueId, type SetupDraft } from '../local-setup.js';

type View = 'coordination' | 'inbox' | 'tasks' | 'setup' | 'project' | 'machines';
type Selection = { kind:'coordination' } | { kind: 'task'; id: string } | { kind: 'decision'; key: string } | { kind: 'new' }
  | { kind: 'project'; id: string }
  | { kind: 'setup'; section: SetupKind; id?: string; draft?: SetupDraft }
  /** 远端机器（D24）：id 为空表示添加机器 */
  | { kind: 'machine'; id?: string };

/** 任务列表的槽位：按状态分组，待人处理的排最前 */
const TASK_BAYS: Array<{ status: BoardItem['status']; title: string }> = [
  { status: 'needs_attention', title: '待人处理' },
  { status: 'running', title: '进行中' },
  { status: 'pending', title: '待开始' },
  { status: 'failed', title: '已失败' },
  { status: 'completed', title: '已完成' },
];

/** 流转视图的列：模板里出现过的阶段，按流程顺序 */
const FLOW_ORDER = ['classify', 'product', 'develop', 'deliver', 'ci', 'test', 'merge', 'release', 'report'];

/** 紧凑模式的宽度阈值 */
const COMPACT_QUERY = '(max-width: 760px)';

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
  /** 全局用量（D21 只统计）：按官方价折算的费用与费用未知的调用次数分开展示，不混算 */
  /** 用量总览（所有项目合计 + 各项目合计），侧栏底部按所选项目展示 */
  private usage?: UsageOverview;
  private connection: ConnectionState = { kind: 'connecting' };
  private view: View = 'inbox';
  private tasksMode: 'list' | 'flow' = 'list';
  /** 任务列表底部的「已归档」区是否展开 */
  private showArchived = false;
  /**
   * 「全部归档」的界面内确认：点按钮后在槽位标题里换成「确认 / 取消」，再点确认才发请求。
   * 偃师运行在 WKWebView 里，window.confirm / alert 不会弹出（confirm 直接视为取消），不能用。
   */
  private archiveConfirm?: BoardItem['status'];
  /** 归档的结果或失败原因，显示在任务列表顶部；下一次操作或离开任务页时清除 */
  private archiveNotice?: { message: string; error?: boolean };
  private project?: string;
  private selection?: Selection;
  /** 紧凑模式下是否正在看详情（单栏时列表与详情二选一） */
  private stacked = false;
  private compact = matchMedia(COMPACT_QUERY).matches;
  private details = new Map<string, { detail: WorkItemDetail; timeline?: { entries: TimelineEntry[]; truncated: boolean }; usage?: ProjectUsage }>();
  private plates = new Map<string, PlateState & { workItemId?: string }>();
  /** 各任务「追加执行要求」的草稿与提交状态；草稿带幂等键，发送失败重试沿用同一个键 */
  private instructionForms = new Map<string, InstructionFormState>();
  /** 各任务关联区的新建草稿与移除确认；草稿带幂等键，登记成功后才换新 */
  private relationForms = new Map<string, RelationFormState>();
  private drawnPlate = '';
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private live?: LiveBoard;
  /** 首次拿到待决定事项时自动打开第一项，只做一次 */
  private landed = false;
  private readonly root: HTMLElement;
  private setupData?: SetupSnapshot;
  /** 各项目发布时可选的执行 Agent；进入新建任务时按需读取，配置在核心重启后才变化 */
  private readonly agentOptions = new Map<string, PublishAgentOptions['options']>();
  private setupCategory: Exclude<SetupKind, 'overview'> = 'connection';
  private setupError?: string;
  private localCli?: LocalCli[];
  /** 「机器」页（D24）：列表、读取错误、刚生成的加入码（只显示这一次）与保存结果 */
  private machinesData?: Machines;
  private machinesError?: string;
  private joinCode?: JoinCode;
  private machineFeedback?: { message: string; error?: boolean };
  private machinesTimer?: ReturnType<typeof setInterval>;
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

  constructor(private readonly client: CoreClient, mount: HTMLElement, private readonly onSignOut: (message?: string) => void) {
    this.root = mount;
    this.coordination = new CoordinationUi(client,id=>this.focusTask(id),()=>{this.selection={kind:'coordination'};this.stacked=true;this.renderList();});
    this.connectionDiagnostics = new ConnectionDiagnosticsUi(client, () => this.setupData?.pricing ?? []);
  }

  // ───────────── 启动与数据 ─────────────

  async start(): Promise<void> {
    this.root.innerHTML = this.shell();
    this.bind();
    matchMedia(COMPACT_QUERY).addEventListener('change', event => {
      this.compact = event.matches;
      this.drawnPlate = '';
      this.renderAll();
    });
    await this.loadProjects();
    void this.refreshUsage();
    this.live = new LiveBoard(this.client, {
      onBoard: board => this.onBoard(board),
      onState: state => this.onConnection(state),
      onEvent: event => this.onEvent(event),
    });
    void this.live.start();
    this.renderAll();
  }

  stop(): void {
    this.connectionDiagnostics.cancelAll();
    this.coordination.detach();
    this.live?.stop();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.leaveMachines();
  }

  /** 深链接与外部跳转：打开某个任务并让放行板可见 */
  focusTask(id: string): void {
    if (this.view === 'coordination' || this.view === 'setup' || this.view === 'project' || this.view === 'machines') { this.coordination.detach(); this.leaveMachines(); this.view = 'inbox'; this.renderNav(); }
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
    const selected = this.selection?.kind === 'task' ? this.selection.id : undefined;
    const before = selected ? this.board.items.get(selected)?.updatedAt : undefined;
    const stagesBefore = selected ? JSON.stringify(this.board.items.get(selected)?.stages) : '';
    this.board = board;
    this.renderNav();
    this.renderList();
    this.debounce('decisions', 200, () => void this.refreshDecisions());
    this.debounce('usage', 3_000, () => void this.refreshUsage());
    if (selected) {
      const item = board.items.get(selected);
      if (item && (item.updatedAt !== before || JSON.stringify(item.stages) !== stagesBefore)) this.debounce('detail', 300, () => void this.loadDetail(selected));
    }
  }

  /** 讨论区不在看板里：按事件合并消息；阶段变化可能改变「能否在讨论中出方案」，重新读取 */
  private onEvent(event: TaskEvent): void {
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
    if (this.view === 'coordination' && (event.type === 'coordination.updated' || (event.type === 'work_item.updated' && this.coordination.links(event.payload.workItem.id))))
      this.debounce('coordination',100,()=>void this.coordination.refresh());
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
    const editor=this.editors.get(id);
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
      log.innerHTML = discussionLog(cached?.data, cached?.error, id.startsWith('project:'));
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
    if(state.kind==='live' && this.view==='coordination')void this.coordination.refresh();
    if (state.kind === 'live' && this.selection?.kind === 'task' && this.discussions.has(this.selection.id)) void this.loadDiscussion(this.selection.id);
    if (state.kind === 'live' && this.selection?.kind === 'project') void this.loadDiscussion(`project:${this.selection.id}`);
    if (state.kind === 'live' && this.projects.length === 0) {
      void this.loadProjects().then(() => { this.renderNav(); this.renderList(); void this.refreshUsage(); });
    }
    if (state.kind === 'live' && this.view === 'setup') void this.loadSetup();
    if (state.kind === 'unauthorized') {
      this.stop();
      void deleteToken(this.client.baseUrl).then(() => this.onSignOut('令牌已失效，请重新输入'));
      return;
    }
    this.renderStatus();
  }

  private async refreshDecisions(): Promise<void> {
    try {
      const [pending, reviews] = await Promise.allSettled([this.client.pendingDecisions(this.projects.filter(p => p.issues).map(p => p.id)),this.client.projectReviews()]);
      if (pending.status === 'rejected') throw pending.reason;
      this.pending = pending.value;
      if (reviews.status === 'fulfilled') { this.reviews = reviews.value; this.reviewsError = undefined; }
      else this.reviewsError = `项目方案与巡检待审事项未能读取：${(reviews.reason as Error).message}。请确认核心已更新；原任务审批仍可使用。`;
      this.decisions = toDecisions(this.pending, this.board, id => this.projectName(id));
      if (!this.landed && !this.selection && this.view === 'inbox' && !this.compact) {
        this.landed = true;
        const first = buildInbox(this.decisions, this.board)[0]?.entries[0];
        if (first) {
          if (first.kind === 'blocked') {
            this.selection = { kind: 'task', id: first.item.id };
          } else {
            const id = decisionWorkItem(first.decision);
            this.selection = id ? { kind: 'task', id } : { kind: 'decision', key: `${first.decision.kind}:${first.decision.id}` };
          }
          if (this.selection.kind === 'task') {
            const item = this.board.items.get(this.selection.id);
            if (item) this.details.set(item.id, { detail: { ...item, gates: [], escalations: [], artifacts: [] } });
            void this.loadDetail(this.selection.id);
          }
          this.renderPane();
        }
      }
      this.renderNav();
      this.renderList();
      if (!this.selection || this.selection.kind === 'decision') this.renderPane();
      this.renderPlate();
    } catch {
      // 连接问题由实时看板的状态展示；这里静默等待下一次刷新
    }
  }

  private async refreshUsage(): Promise<void> {
    try {
      this.usage = await this.client.usageOverview();
      this.renderNav();
    } catch {
      // 用量只是参考信息，取不到时不显示
    }
  }

  private async loadDetail(id: string): Promise<void> {
    try {
      const [detail, history] = await Promise.all([this.client.workItem(id), this.client.workItemEvents(id)]);
      const usage = await this.client.usage(detail.projectId).catch(() => undefined);
      // 绑定了机器的任务显示机器名与状态：还没读过机器列表时读一次，取不到就显示 id
      if (detail.machineId && !this.machinesData) this.machinesData = await this.client.machines().catch(() => undefined);
      this.details.set(id, { detail, timeline: { entries: buildTimeline(history.events), truncated: history.truncated }, ...(usage ? { usage } : {}) });
    } catch (error) {
      if (!this.details.has(id)) return this.renderPaneMessage('打不开这个任务', (error as Error).message);
    }
    if (this.selection?.kind === 'task' && this.selection.id === id) this.renderPane();
  }

  // ───────────── 选择与导航 ─────────────

  private select(selection: Selection): void {
    this.connectionDiagnostics.cancelAll();
    if (this.view === 'project' && selection.kind !== 'project') this.view = 'tasks';
    this.selection = selection;
    this.stacked = true;
    if (selection.kind === 'project') { this.view='project'; this.project = selection.id; void this.loadDiscussion(`project:${selection.id}`); }
    this.renderNav();
    if (selection.kind === 'task') {
      const item = this.board.items.get(selection.id);
      if (item && !this.details.has(selection.id)) {
        // 先用看板里的字段立刻画出页头，时间线到了再补上
        this.details.set(selection.id, { detail: { ...item, gates: [], escalations: [], artifacts: [] } });
      }
      void this.loadDetail(selection.id);
    }
    this.drawnPlate = '';
    this.renderList();
    this.renderPane();
    this.root.querySelector<HTMLElement>('.pane')?.focus({ preventScroll: true });
  }

  private setView(view: View): void {
    if(this.view==='coordination')this.coordination.detach();
    this.connectionDiagnostics.cancelAll();
    this.archiveConfirm = undefined;
    this.archiveNotice = undefined;
    this.view = view;
    this.stacked = false;
    this.leaveMachines();
    if (view === 'coordination') {
      this.selection = {kind:'coordination'};
      const slot=this.root.querySelector<HTMLElement>('.sheet-slot');if(slot)slot.innerHTML='';
      void this.coordination.refresh();
    } else if (view === 'setup') {
      this.selection = { kind: 'setup', section: 'overview' };
      const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
      if (slot) slot.innerHTML = '';
      void this.loadSetup();
    } else if (view === 'machines') {
      this.selection = undefined;
      void this.loadMachines();
      // 在线状态随心跳变化，停留在本页时定时刷新
      this.machinesTimer = setInterval(() => void this.loadMachines(), 10_000);
    } else if (view === 'project') {
      const id = this.project ?? this.projects[0]?.id;
      this.selection = id ? { kind:'project',id } : undefined;
      if (id) void this.loadDiscussion(`project:${id}`);
    } else if (this.selection?.kind === 'setup' || this.selection?.kind === 'project' || this.selection?.kind === 'machine' || this.selection?.kind === 'coordination') this.selection = undefined;
    this.renderNav();
    this.renderList();
    this.renderPane();
  }

  private projectName(id: string): string {
    return this.projects.find(project => project.id === id)?.name ?? id;
  }

  /** 某个任务正在等你决定的事项，先到先办 */
  private decisionsFor(workItemId: string): Decision[] {
    return this.decisions.filter(decision => decisionWorkItem(decision) === workItemId);
  }

  // ───────────── 渲染 ─────────────

  private shell(): string {
    return `<div class="shell">
      <aside class="nav" aria-label="导航"></aside>
      <section class="bay" aria-label="进程单架">
        <header class="bay-head"></header>
        <div class="bay-body" tabindex="-1"></div>
      </section>
      <section class="pane" tabindex="-1" aria-label="详情">
        <div class="pane-scroll">
          <div class="sheet-slot"></div>
          <div class="plate-slot"></div>
        </div>
      </section>
    </div>
    <dialog class="palette" aria-label="跳转"></dialog>`;
  }

  private renderAll(): void {
    this.renderNav();
    this.renderList();
    this.renderPane();
  }

  private renderNav(): void {
    const nav = this.root.querySelector<HTMLElement>('.nav');
    if (!nav) return;
    const urgent = urgentCount(buildInbox(this.decisions, this.board)) + this.reviews.plans.length;
    const counts = (projectId: string) => {
      const items = [...this.board.items.values()].filter(item => item.projectId === projectId);
      return { running: items.filter(item => item.status === 'running').length, attention: items.filter(item => item.status === 'needs_attention').length };
    };
    nav.innerHTML = `
      <div class="brand"><span class="brand-name">偃师</span><span class="brand-sub">Agent OS</span></div>
      <nav class="nav-main">
        <button type="button" class="nav-item${this.view === 'inbox' ? ' is-active' : ''}" data-view="inbox">${ICONS.inbox}<span>待我决定</span>${urgent ? `<span class="badge">${urgent}</span>` : ''}</button>
        <button type="button" class="nav-item${this.view === 'coordination' ? ' is-active' : ''}" data-view="coordination">${ICONS.strips}<span>总协调</span></button>
        <button type="button" class="nav-item${this.view === 'tasks' ? ' is-active' : ''}" data-view="tasks">${ICONS.strips}<span>任务</span></button>
        <button type="button" class="nav-item${this.view === 'project' ? ' is-active' : ''}" data-view="project">${ICONS.strips}<span>项目对话</span></button>
        <button type="button" class="nav-item${this.view === 'setup' && this.setupCategory === 'connection' ? ' is-active' : ''}" data-setup-category="connection">${ICONS.settings}<span>供应商</span></button>
        <button type="button" class="nav-item${this.view === 'setup' && this.setupCategory === 'agent' ? ' is-active' : ''}" data-setup-category="agent">${ICONS.settings}<span>Agent</span></button>
        <button type="button" class="nav-item${this.view === 'setup' && this.setupCategory === 'project' ? ' is-active' : ''}" data-setup-category="project">${ICONS.settings}<span>项目配置</span></button>
        <button type="button" class="nav-item${this.view === 'machines' ? ' is-active' : ''}" data-view="machines">${ICONS.settings}<span>机器</span></button>
      </nav>
      <div class="nav-section">
        <h2 class="nav-label">项目</h2>
        <button type="button" class="nav-project${!this.project ? ' is-active' : ''}" data-project=""><span class="nav-project-name">全部项目</span>${navCost(this.usage)}</button>
        ${this.projects.map(project => {
          const c = counts(project.id);
          return `<button type="button" class="nav-project${this.project === project.id ? ' is-active' : ''}" data-project="${esc(project.id)}">
            <span class="nav-project-name">${esc(project.name)}</span>
            ${navCost(this.usage, project.id)}
            ${c.attention ? `<span class="pip pip-attention" title="${c.attention} 个待人处理">${c.attention}</span>` : ''}
            ${c.running ? `<span class="pip pip-live" title="${c.running} 个进行中">${c.running}</span>` : ''}
          </button>`;
        }).join('')}
      </div>
      <div class="nav-foot"></div>`;
    this.renderStatus();
  }

  /** 左栏底部：连接状态与所选项目的用量（费用、Token、缓存率）；连接异常时同时在顶部显示一条状态带 */
  private renderStatus(): void {
    const foot = this.root.querySelector<HTMLElement>('.nav-foot');
    if (!foot) return;
    const state = this.connection;
    const text = state.kind === 'live' ? '核心已连接'
      : state.kind === 'connecting' ? '连接中…'
      : state.kind === 'reconnecting' ? `已断开，${Math.ceil(state.retryInMs / 1000)} 秒后重连`
      : '需要重新连接';
    foot.innerHTML = `
      <div class="conn conn-${state.kind}" title="${esc(state.kind === 'reconnecting' ? state.reason : this.client.baseUrl)}"><i class="conn-dot"></i><span>${esc(text)}</span></div>
      ${usagePanel(this.usage, this.project, this.project ? this.projectName(this.project) : '全部项目')}
      <button type="button" class="btn-ghost signout" data-signout title="从钥匙串删除令牌并断开">${ICONS.logout}<span>断开</span></button>`;
    const shell = this.root.querySelector<HTMLElement>('.shell');
    shell?.classList.toggle('is-offline', state.kind === 'reconnecting');
  }

  private renderList(): void {
    const head = this.root.querySelector<HTMLElement>('.bay-head');
    const body = this.root.querySelector<HTMLElement>('.bay-body');
    if (!head || !body) return;
    const shell = this.root.querySelector<HTMLElement>('.shell')!;
    shell.classList.toggle('is-stacked', this.compact && this.stacked && Boolean(this.selection));
    shell.classList.toggle('is-flow', this.view === 'tasks' && this.tasksMode === 'flow');
    if (this.view === 'coordination') {
      head.innerHTML='<h1 class="bay-title">总协调</h1>';
      const pane=this.root.querySelector<HTMLElement>('.sheet-slot');if(pane)this.coordination.mount(body,pane);
      return;
    }
    if (this.view === 'project') {
      head.innerHTML = '<h1 class="bay-title">项目对话</h1>';
      body.innerHTML = this.projects.map(project => `<button type="button" class="setup-row" data-project-chat="${esc(project.id)}"><span class="setup-row-name">${esc(project.name)}</span><span class="setup-row-detail">讨论目标与下一步工作</span></button>`).join('') || '<p class="empty-text">请先在接入中添加项目。</p>';
      return;
    }
    if (this.view === 'machines') {
      head.innerHTML = '<h1 class="bay-title">机器</h1>';
      body.classList.remove('is-flow');
      body.innerHTML = machineList(this.machinesData, this.projects, this.machinesError);
      return;
    }
    if (this.view === 'setup') {
      const title = this.setupCategory === 'connection' ? '供应商' : this.setupCategory === 'agent' ? 'Agent' : '项目配置';
      head.innerHTML = `<h1 class="bay-title">${title}</h1><div class="bay-tools">${this.setupData?.restartRequired ? '<span class="setup-pending">待重启生效</span>' : ''}</div>`;
      body.classList.remove('is-flow');
      body.innerHTML = setupList(this.setupData, this.localCli, this.setupError, this.setupCategory);
      return;
    }
    const projectLabel = this.project ? ` · ${this.projectName(this.project)}` : '';
    const flowToggle = this.view === 'tasks'
      ? `<div class="seg" role="group" aria-label="显示方式">
          <button type="button" class="seg-item${this.tasksMode === 'list' ? ' is-active' : ''}" data-mode="list" title="按状态分槽">${ICONS.strips}<span class="sr">列表</span></button>
          <button type="button" class="seg-item${this.tasksMode === 'flow' ? ' is-active' : ''}" data-mode="flow" title="按阶段分列">${ICONS.columns}<span class="sr">流转</span></button>
        </div>` : '';
    head.innerHTML = `
      <h1 class="bay-title">${this.view === 'inbox' ? '待我决定' : '任务'}<span class="bay-scope">${esc(projectLabel)}</span></h1>
      <div class="bay-tools">
        ${flowToggle}
        <button type="button" class="btn-ghost" data-palette title="跳转（⌘K）">${ICONS.search}<span class="sr">跳转</span></button>
        <button type="button" class="btn-ink" data-new title="新建任务（⌘N）">${ICONS.plus}<span>新建</span></button>
      </div>`;
    const positions = this.capturePositions(body);
    body.classList.toggle('is-flow', this.view === 'tasks' && this.tasksMode === 'flow');
    body.innerHTML = this.view === 'inbox' ? this.inboxHtml() : this.tasksMode === 'flow' ? this.flowHtml() : this.tasksHtml();
    this.playFlip(body, positions);
  }

  private selectedKey(): string | undefined {
    if (!this.selection) return undefined;
    return this.selection.kind === 'task' ? `task:${this.selection.id}` : this.selection.kind === 'decision' ? this.selection.key : undefined;
  }

  private inboxHtml(): string {
    const groups = buildInbox(this.decisions, this.board, this.project);
    const projects = this.projects.filter(project=>(!this.project || project.id===this.project) && (this.reviews.plans.some(p=>p.projectId===project.id) || this.reviews.suggestions.some(s=>s.projectId===project.id)));
    const reviews = (this.reviewsError ? `<p class="empty-text" role="status">${esc(this.reviewsError)}</p>` : '') + (projects.length ? `<section class="slot"><h2 class="slot-title">项目方案与巡检</h2>${projects.map(project=>`<button type="button" class="setup-row" data-project-chat="${esc(project.id)}"><span class="setup-row-name">${esc(project.name)}</span><span class="setup-row-detail">${this.reviews.plans.filter(p=>p.projectId===project.id).length} 个待审方案 · ${this.reviews.suggestions.filter(s=>s.projectId===project.id).length} 条巡检建议</span></button>`).join('')}</section>` : '');
    if (groups.length === 0 && !reviews) {
      const running = [...this.board.items.values()].filter(item => item.status === 'running' && (!this.project || item.projectId === this.project));
      return `<div class="empty">
        <p class="empty-title">没有需要你决定的事</p>
        <p class="empty-text">${running.length ? `${running.length} 个任务正在推进，有需要你放行的事会出现在这里，飞书也会通知你。` : '任务需要你审批、作答或处理越界时，会出现在这里。'}</p>
      </div>${running.length ? `<section class="slot"><h2 class="slot-title">进行中<span class="count">${running.length}</span></h2>${running.map(item => taskStrip(item, this.projectName(item.projectId), { selected: this.selectedKey() === `task:${item.id}` })).join('')}</section>` : ''}`;
    }
    const seen = new Set<string>();
    return reviews + groups.map(group => {
      const strips = group.entries.map(entry => {
        const workItemId = entry.kind === 'blocked' ? entry.item.id : decisionWorkItem(entry.decision);
        // 同一任务的多项决定只出一张进程单，其余在放行板里排队
        if (workItemId) {
          if (seen.has(workItemId)) return '';
          seen.add(workItemId);
        }
        return inboxStrip(entry, workItemId ? this.board.items.get(workItemId) : undefined, id => this.projectName(id), this.selectedKey());
      }).join('');
      if (!strips) return '';
      return `<section class="slot slot-${group.key}"><h2 class="slot-title">${esc(group.title)}<span class="count">${group.entries.length}</span></h2>${strips}</section>`;
    }).join('');
  }

  /** 当前项目范围内的任务，按归档拆开；看板与流转视图只显示 active */
  private scopedItems(): { active: BoardItem[]; archived: BoardItem[] } {
    return splitArchived([...this.board.items.values()].filter(item => !this.project || item.projectId === this.project));
  }

  private visibleItems(): BoardItem[] {
    return this.scopedItems().active;
  }

  private tasksHtml(): string {
    const { active: items, archived } = this.scopedItems();
    if (items.length === 0 && archived.length === 0) return this.emptyTasks();
    const strip = (item: BoardItem) => taskStrip(item, this.projectName(item.projectId), { selected: this.selectedKey() === `task:${item.id}` });
    const bays = TASK_BAYS.map(bay => {
      const strips = items.filter(item => item.status === bay.status).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (strips.length === 0) return '';
      // 已结束的槽位可以一次收起；先在标题里确认数量
      const ended = bay.status === 'completed' || bay.status === 'failed';
      const bulk = !ended ? ''
        : this.archiveConfirm === bay.status
          ? `<span class="slot-confirm" role="group" aria-label="确认归档">归档这 ${strips.length} 个？<button type="button" class="btn-ghost" data-archive-confirm="${bay.status}">确认归档</button><button type="button" class="btn-ghost" data-archive-cancel>取消</button></span>`
          : `<button type="button" class="btn-ghost slot-action" data-archive-bay="${bay.status}" title="把这一栏的任务全部归档；归档只是收起，可随时恢复">全部归档</button>`;
      return `<section class="slot slot-${bay.status}"><h2 class="slot-title">${bay.title}<span class="count">${strips.length}</span>${bulk}</h2>${strips.map(strip).join('')}</section>`;
    }).join('');
    const shelf = archived.length
      ? `<section class="slot slot-archived"><h2 class="slot-title"><button type="button" class="slot-toggle" data-archived-toggle aria-expanded="${this.showArchived}">${this.showArchived ? '收起已归档' : '已归档'}<span class="count">${archived.length}</span></button></h2>${this.showArchived ? archived.map(strip).join('') : ''}</section>`
      : '';
    const notice = this.archiveNotice ? `<p class="archive-notice${this.archiveNotice.error ? ' is-error' : ''}" role="status">${esc(this.archiveNotice.message)}</p>` : '';
    return notice + (bays || `<p class="empty-text">${this.project ? '这个项目' : ''}没有未归档的任务。</p>`) + shelf;
  }

  /** 流转视图：每个阶段一列（空列也保留，看得出流程的全貌），未结束的任务停在当前阶段；最后一列是最近结束的 */
  private flowHtml(): string {
    const all = this.visibleItems();
    if (all.length === 0) return this.emptyTasks();
    const active = all.filter(item => item.status !== 'completed' && item.status !== 'failed');
    const ended = all.filter(item => item.status === 'completed' || item.status === 'failed')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8);
    const stageOf = (item: BoardItem) => (item.stages.find(stage => stage.status !== 'completed') ?? item.stages.at(-1))?.stageKey ?? 'classify';
    const keys = FLOW_ORDER.filter(key => all.some(item => item.stages.some(stage => stage.stageKey === key)));
    const lane = (title: string, items: BoardItem[], extra = '') => `<section class="lane${extra}"><h2 class="lane-title">${esc(title)}<span class="count">${items.length || ''}</span></h2>${
      items.map(item => miniStrip(item, this.selectedKey() === `task:${item.id}`)).join('')
    }</section>`;
    return keys.map(key => lane(STAGE_LABELS[key] ?? key, active.filter(item => stageOf(item) === key))).join('')
      + lane('最近结束', ended, ' lane-end');
  }

  private emptyTasks(): string {
    return `<div class="empty">
      <p class="empty-title">${this.project ? '这个项目还没有任务' : '还没有任务'}</p>
      <p class="empty-text">新建一个任务，或者等 GitHub Issue 收录进来。明确的小需求会直接派给研发 Agent。</p>
      <button type="button" class="btn-ink" data-new>${ICONS.plus}<span>新建任务</span></button>
    </div>`;
  }

  private renderPane(): void {
    this.rememberEditor();
    const scroll = this.root.querySelector<HTMLElement>('.sheet-slot');
    const scroller = this.root.querySelector<HTMLElement>('.pane-scroll');
    if (!scroll || !scroller) return;
    const selection = this.selection;
    const back = this.compact;
    if(this.view==='coordination') {
      const list=this.root.querySelector<HTMLElement>('.bay-body');if(list)this.coordination.mount(list,scroll);
      this.renderPlate();return;
    }
    this.root.querySelector('.pane')?.classList.toggle('is-loose', selection?.kind === 'decision');
    if (this.view === 'project') {
      if (selection?.kind !== 'project') { scroll.innerHTML = looseSheet('选择一个项目', '项目对话与每个工作项的讨论分别保存。', back); this.renderPlate(); return; }
      const id = `project:${selection.id}`;
      const cached = this.discussions.get(id);
      scroll.innerHTML = `<div class="sheet"><header class="sheet-head paper-buff"><h1 class="sheet-title">${esc(this.projectName(selection.id))}</h1><p class="setup-note">与产品经理讨论项目；回复的用量计入项目统计，代码查看只读。</p></header>${discussionSection(id, cached?.data, cached?.error, true)}${inspectionForm(selection.id, !cached?.data || replyState(cached.data.messages).kind==='replying')}<div data-project-suggestions-slot>${projectSuggestions(cached?.data?.suggestions)}</div><div data-project-plans>${projectPlans(cached?.data?.plans)}</div></div>`;
      this.restoreEditor(id);
      this.renderPlate(); return;
    }
    if (this.view === 'machines') {
      if (selection?.kind !== 'machine') {
        scroll.innerHTML = looseSheet('选择一台机器', '远端机器执行研发等 CLI 阶段；添加后在那台机器上运行加入命令。', back);
      } else if (!scroll.querySelector('[data-machine-form]') || this.joinCode || this.machineFeedback) {
        // 正在填写的表单不被定时刷新冲掉；生成加入码或保存后才重画
        const machine = selection.id ? this.machinesData?.machines.find(item => item.id === selection.id) : undefined;
        const backButton = back ? `<button type="button" class="btn-ghost back" data-back>${ICONS.back}<span>返回</span></button>` : '';
        scroll.innerHTML = machineSheet(machine, this.projects, backButton, this.joinCode, this.machineFeedback, !selection.id);
        this.machineFeedback = undefined;
      }
      this.renderPlate();
      return;
    }
    if (this.view === 'setup') {
      const chosen = selection?.kind === 'setup' ? selection : { kind: 'setup' as const, section: 'overview' as const };
      if (!this.setupData) {
        scroll.innerHTML = this.setupError ? looseSheet('无法打开接入配置', this.setupError, back) : '';
      } else if (!scroll.querySelector('[data-setup-form]')) {
        scroll.innerHTML = setupSheet(chosen.section, this.setupData, chosen.id, chosen.draft);
      }
      this.renderPlate();
      return;
    }
    if (!selection) {
      scroll.innerHTML = this.paneIdle();
      this.renderPlate();
      return;
    }
    if (selection.kind === 'new') {
      scroll.innerHTML = this.newTaskHtml(back);
      this.renderPlate();
      scroll.querySelector<HTMLInputElement>('input[name=title]')?.focus();
      const compose = scroll.querySelector<HTMLFormElement>('[data-compose]');
      if (compose) { void this.refreshAgentChoice(compose); void this.refreshMachineChoice(compose); }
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
        scroll.innerHTML = taskSheet(cached.detail, cached.timeline, this.projectName(cached.detail.projectId), { compact: this.compact, back,
          discussion: discussionSection(selection.id, talk?.data, talk?.error), usage: cached.usage,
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
    if (selection.kind !== 'decision') return;
    const decision = this.decisions.find(d => `${d.kind}:${d.id}` === selection.key);
    if (!decision) {
      scroll.innerHTML = looseSheet('这件事已经处理完了', '可能在别处被处理，或者刚刚完成。', back);
    } else if (decision.kind === 'candidate') {
      scroll.innerHTML = looseSheet(decision.title.replace(/^建议区：/, ''), `${this.projectName(decision.projectId)} · 建议区`, back);
    } else if (decision.kind === 'intake') {
      scroll.innerHTML = looseSheet(decision.title, '影子模式只评分、不自动准入。确认阈值后开启自动准入。', back);
    }
    this.renderPlate();
  }

  /** 放行板：选中的任务或条目当前等你决定的那件事 */
  private renderPlate(): void {
    const slot = this.root.querySelector<HTMLElement>('.plate-slot');
    if (!slot) return;
    const selection = this.selection;
    let decision: Decision | undefined;
    let more = 0;
    let blocked: string | undefined;
    let controls: WorkItemDetail['controls'];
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
        blocked = stage?.attentionReason ?? stage?.error ?? '这个任务在等人处理。';
      }
      // 有待定决定时也取核心给的控制：决定下方可直接停止任务
      if (decision || blocked) controls = itemControls();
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
    const signature = `${drawKey}|${state.busy ? 1 : 0}|${state.error ?? ''}|${this.compact ? 1 : 0}|${more}|${blocked ?? ''}|${decision ? (controls?.stop ? 'stop' : '') : JSON.stringify(controls)}|${state.confirmStop ? 1 : 0}|${stopState ? `${stopState.busy ? 1 : 0}${stopState.confirmStop ? 1 : 0}${stopState.error ?? ''}` : ''}`;
    if (signature === this.drawnPlate) return;
    this.drawnPlate = signature;
    this.root.querySelector('.pane')?.classList.toggle('has-plate', Boolean(cleared || decision || blocked));
    if (cleared) {
      slot.innerHTML = clearedPlate(cleared[1].cleared!);
      return;
    }
    if (!decision) {
      slot.innerHTML = blocked ? blockedPlate(blocked, controls, state, this.compact) : '';
      return;
    }
    slot.innerHTML = decision.kind === 'intake' ? intakePlate(decision, state, this.compact)
      : plate(decision, state, this.compact, more, stopState && { controls, state: stopState });
  }

  private paneIdle(): string {
    const groups = buildInbox(this.decisions, this.board, this.project);
    const urgent = urgentCount(groups)+this.reviews.plans.filter(plan=>!this.project||plan.projectId===this.project).length;
    const suggestions = (groups.find(group => group.key === 'candidate')?.entries.length ?? 0)+this.reviews.suggestions.filter(s=>!this.project||s.projectId===this.project).length;
    const running = this.visibleItems().filter(item => item.status === 'running').length;
    const title = urgent ? `${urgent} 件事等你处理` : suggestions ? `没有紧急的事，建议区有 ${suggestions} 条待看` : '没有等你处理的事';
    return `<div class="idle">
      <p class="idle-title">${title}</p>
      <p class="idle-text">${running ? `${running} 个任务正在推进。` : ''}从左边选一张进程单查看，或按 <kbd>⌘</kbd><kbd>N</kbd> 新建任务、<kbd>⌘</kbd><kbd>K</kbd> 跳转。</p>
    </div>`;
  }

  private renderPaneMessage(title: string, text: string): void {
    const scroll = this.root.querySelector<HTMLElement>('.sheet-slot');
    if (scroll) scroll.innerHTML = `<div class="empty"><p class="empty-title">${esc(title)}</p><p class="empty-text">${esc(text)}</p></div>`;
  }

  private newTaskHtml(back: boolean): string {
    const options = this.projects.map(project => `<option value="${esc(project.id)}"${project.id === this.project ? ' selected' : ''}>${esc(project.name)}</option>`).join('');
    return `<form class="sheet compose" data-compose>
      <header class="sheet-head paper-buff">
        ${back ? `<button type="button" class="btn-ghost back" data-back>${ICONS.back}<span>返回</span></button>` : ''}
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

  // ───────────── 动效 ─────────────

  private capturePositions(container: HTMLElement): Map<string, DOMRect> {
    const positions = new Map<string, DOMRect>();
    for (const el of container.querySelectorAll<HTMLElement>('[data-flip]')) positions.set(el.dataset.flip!, el.getBoundingClientRect());
    return positions;
  }

  /** 进程单换槽：从旧位置滑到新位置；新出现的从左侧推入 */
  private playFlip(container: HTMLElement, before: Map<string, DOMRect>): void {
    if (before.size === 0 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const el of container.querySelectorAll<HTMLElement>('[data-flip]')) {
      const old = before.get(el.dataset.flip!);
      const now = el.getBoundingClientRect();
      if (!old) {
        el.animate([{ transform: 'translateX(-28px)' }, { transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
        continue;
      }
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }

  // ───────────── 交互 ─────────────

  private bind(): void {
    this.root.addEventListener('click', event => void this.onClick(event));
    this.root.addEventListener('submit', event => void this.onSubmit(event));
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
      this.rememberNote(event.target as HTMLTextAreaElement);
      this.rememberInstruction(target);
      this.rememberRelation(target);
      this.rememberEditor();
    });
    this.root.addEventListener('keydown', event => {
      const input = event.target as HTMLInputElement;
      if (event.key === 'Enter' && ['manualModel', 'modelSearch'].includes(input.name)) { event.preventDefault(); if (input.name === 'manualModel') this.connectionDiagnostics.addModel(input.closest<HTMLFormElement>('form')!); }
    });
    this.root.addEventListener('change', event => {
      const target = event.target as HTMLInputElement;
      if (target.name === 'retryAgentId' && target.closest('[data-recovery]') && this.selection?.kind === 'task') {
        const key = `control:${this.selection.id}`;
        this.plates.set(key, { ...this.plates.get(key), retryAgentId: target.value || undefined });
      }
      const compose = target.closest<HTMLFormElement>('[data-compose]');
      if (compose && (target.name === 'projectId' || target.name === 'template')) void this.refreshAgentChoice(compose);
      if (compose && target.name === 'projectId') void this.refreshMachineChoice(compose);
      this.rememberEditor();this.onSetupChange(target);
    });
    this.root.addEventListener('toggle',()=>this.rememberEditor(),true);
    window.addEventListener('keydown', event => this.onKey(event));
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

  private async onClick(event: Event): Promise<void> {
    const target = event.target as HTMLElement;
    const hit = <T extends HTMLElement>(selector: string) => target.closest<T>(selector);
    const category = hit('[data-setup-category]');
    if (category) { this.setupCategory = category.dataset.setupCategory as Exclude<SetupKind, 'overview'>; return this.setView('setup'); }
    const view = hit('[data-view]');
    if (view) return this.setView(view.dataset.view as View);
    const machineOpen = hit('[data-machine-open]');
    if (machineOpen) {
      this.joinCode = undefined;
      this.selection = { kind: 'machine', ...(machineOpen.dataset.machineOpen ? { id: machineOpen.dataset.machineOpen } : {}) };
      this.stacked = true;
      const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
      if (slot) slot.innerHTML = '';
      this.renderList();
      return this.renderPane();
    }
    if (hit('[data-machines-refresh]')) return this.loadMachines();
    if (hit('[data-machine-copy]')) {
      const command = this.root.querySelector<HTMLElement>('[data-machine-command]')?.textContent ?? '';
      await navigator.clipboard?.writeText(command).catch(() => undefined);
      return;
    }
    const revoke = hit<HTMLButtonElement>('[data-machine-revoke]');
    if (revoke) return this.revokeMachine(revoke);
    if (hit('[data-archived-toggle]')) { this.showArchived = !this.showArchived; return this.renderList(); }
    const archiveBay = hit<HTMLButtonElement>('[data-archive-bay]');
    if (archiveBay) { this.archiveConfirm = archiveBay.dataset.archiveBay as BoardItem['status']; this.archiveNotice = undefined; return this.renderList(); }
    if (hit('[data-archive-cancel]')) { this.archiveConfirm = undefined; return this.renderList(); }
    const archiveConfirm = hit<HTMLButtonElement>('[data-archive-confirm]');
    if (archiveConfirm) return this.archiveBay(archiveConfirm.dataset.archiveConfirm as BoardItem['status'], archiveConfirm);
    const archiveOne = hit<HTMLButtonElement>('[data-archive]');
    if (archiveOne) return this.archiveFromSheet(archiveOne);
    const projectChat = hit('[data-project-chat]');
    if (projectChat) return this.select({kind:'project',id:projectChat.dataset.projectChat!});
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
    const talk = hit('[data-open-discussion]');
    if (talk) {
      const field = this.root.querySelector<HTMLTextAreaElement>('textarea[name=discussion]');
      field?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      field?.focus({ preventScroll: true });
      return;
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
      if (this.view === 'project') {
        const id = this.project ?? this.projects[0]?.id;
        if (id) return this.select({kind:'project',id});
      }
      this.renderNav();
      this.renderList();
      if (!this.selection) this.renderPane();
      return;
    }
    const mode = hit('[data-mode]');
    if (mode) {
      this.tasksMode = mode.dataset.mode as 'list' | 'flow';
      return this.renderList();
    }
    const task = hit('[data-task]');
    if (task) return this.select({ kind: 'task', id: task.dataset.task! });
    const loose = hit('[data-decision]');
    if (loose) return this.select({ kind: 'decision', key: loose.dataset.decision! });
    if (hit('[data-new]')) return this.select({ kind: 'new' });
    if (hit('[data-palette]')) return this.openPalette();
    if (hit('[data-back]')) {
      this.connectionDiagnostics.cancelAll();
      this.stacked = false;
      if (this.view === 'setup') {
        this.selection = { kind: 'setup', section: 'overview' };
        const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
        if (slot && this.setupData) slot.innerHTML = setupSheet('overview', this.setupData);
      }
      this.renderList();
      return;
    }
    if (hit('[data-signout]')) {
      this.stop();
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
    if (form.matches('[data-machine-form]')) return this.saveMachine(form);
    if (form.matches('[data-compose]')) return this.publish(form);
    if (form.matches('[data-inspection-form]')) return this.inspectProject(form);
    if (form.matches('[data-discussion-form]')) return this.sendDiscussion(form);
    if (form.matches('[data-instruction-form]')) return this.sendInstruction(form);
    if (form.matches('[data-relation-form]')) return this.sendRelation(form);
    if (form.matches('[data-plate]') && form.dataset.plate!.startsWith('clarification:')) return this.decide(form.dataset.plate!, 'answer', form);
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

  /** 「全部归档」确认后：归档该槽位（当前项目范围内）未归档的任务，结果显示在列表顶部 */
  private async archiveBay(status: BoardItem['status'], button: HTMLButtonElement): Promise<void> {
    const targets = archivableIn(this.visibleItems(), status);
    this.archiveConfirm = undefined;
    this.archiveNotice = targets.length ? await this.archive(targets.map(item => item.id), true, button) : { message: '这一栏没有可以归档的任务' };
    this.renderList();
  }

  /** 任务详情里的「归档 / 取消归档」：失败原因写在按钮旁边 */
  private async archiveFromSheet(button: HTMLButtonElement): Promise<void> {
    const result = await this.archive([button.dataset.archive!], button.dataset.archived === 'true', button);
    const note = button.parentElement?.querySelector<HTMLElement>('.sheet-tools-note');
    if (note) { note.hidden = !result.error; note.textContent = result.error ? result.message : ''; }
  }

  /** 读取远端机器；只在「机器」页时重画 */
  private async loadMachines(): Promise<void> {
    try {
      this.machinesData = await this.client.machines();
      this.machinesError = undefined;
    } catch (error) {
      this.machinesError = (error as Error).message;
    }
    if (this.view === 'machines') { this.renderList(); this.renderPane(); }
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
    if (this.view === 'setup') { this.renderList(); this.renderPane(); }
  }

  private openSetup(section: SetupKind, id?: string, draft?: SetupDraft): void {
    if (!this.setupData) return;
    this.connectionDiagnostics.cancelAll();
    this.selection = { kind: 'setup', section, id, draft };
    this.stacked = true;
    const slot = this.root.querySelector<HTMLElement>('.sheet-slot');
    if (slot) slot.innerHTML = setupSheet(section, this.setupData, id, draft);
    const scroller = this.root.querySelector<HTMLElement>('.pane-scroll');
    if (scroller) scroller.scrollTop = 0;
    this.renderList();
    this.renderPlate();
    this.root.querySelector<HTMLElement>('.pane')?.focus({ preventScroll: true });
  }

  private async detectLocalCli(): Promise<void> {
    if (!inTauri()) {
      this.setupError = '请在偃师桌面应用中检测本机 CLI；浏览器不读取本机程序。';
      this.localCli = undefined;
      this.renderList();
      return;
    }
    try { this.localCli = await invoke<LocalCli[]>('detect_local_cli'); this.setupError = undefined; }
    catch (error) { this.setupError = `检测失败：${(error as Error).message}`; }
    this.renderList();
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
      token: field('gitlabToken'), tokenEnv: field('gitlabTokenEnv'), apiBaseUrl: field('gitlabApiBaseUrl'), caFile: field('gitlabCaFile'),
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
          maxConcurrency: Number(value('maxConcurrency')) } };
      } else if (kind === 'project') {
        // GitLab 字段只在 GitLab 地址时提交；令牌留空表示沿用，可选字段留空表示清除
        const gitlab = isGitlabUrl(value('repositoryUrl')) ? {
          ...(value('gitlabToken') ? { gitlabToken: String(data.get('gitlabToken')) } : {}),
          ...(value('gitlabTokenEnv') ? { gitlabTokenEnv: value('gitlabTokenEnv') } : {}),
          gitlabApiBaseUrl: value('gitlabApiBaseUrl') || null, gitlabCaFile: value('gitlabCaFile') || null, gitlabTokenExpiresAt: value('gitlabTokenExpiresAt') || null,
        } : {};
        change = { kind, revision, ...identity, project: { id: value('id'), name: value('name'), workspaceDir: value('workspaceDir'),
          repositoryUrl: value('repositoryUrl'), baseBranch: value('baseBranch'), issuesEnabled: data.has('issuesEnabled'), ...gitlab } };
      } else return;
      submit.disabled = true;
      form.dataset.saving = 'true';
      const fields = form.querySelector<HTMLFieldSetElement>('[data-setup-edit-fields]');
      if (fields) fields.disabled = true;
      const updated = await this.client.saveSetup(change);
      this.setupData = updated;
      this.renderList();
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
        this.renderList(); button.hidden = true;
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
      this.view = 'tasks';
      this.renderNav();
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
      if (this.selection?.kind === 'task') void this.loadDetail(this.selection.id);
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
    if (target.name !== 'note' || !target.closest?.('[data-recovery]') || this.selection?.kind !== 'task') return;
    const key = `control:${this.selection.id}`;
    this.plates.set(key, { ...this.plates.get(key), note: target.value });
  }

  private async controlTask(action: string, form: HTMLElement): Promise<void> {
    if (this.compact || this.selection?.kind !== 'task') return;
    const id = this.selection.id;
    const key = `control:${id}`;
    if (this.plates.get(key)?.busy) return;
    if (action === 'refresh') { await this.loadDetail(id); return; }
    const controls = this.details.get(id)?.detail.controls;
    if (!controls) return;
    const note = form.querySelector<HTMLTextAreaElement>('textarea[name=note]')?.value.trim() || undefined;
    const agentId = form.querySelector<HTMLSelectElement>('select[name=retryAgentId]')?.value || undefined;
    if (action === 'confirm-stop' || action === 'cancel-stop') {
      this.plates.set(key, { confirmStop: action === 'confirm-stop', note });
      this.renderPlate();
      return;
    }
    if (action !== 'retry' && action !== 'stop') return;
    if ((action === 'retry' && !controls.retry) || (action === 'stop' && (!controls.stop || !this.plates.get(key)?.confirmStop))) return;
    this.plates.set(key, { busy: true, note, retryAgentId: agentId });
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
      this.plates.set(key, { error: (error as Error).message, note, retryAgentId: agentId });
      await this.loadDetail(id);
      this.renderPlate();
    }
  }

  private onKey(event: KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      if (this.view === 'setup') this.setView('tasks');
      this.select({ kind: 'new' });
    } else if (mod && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.openPalette();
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
      const views = [{ key: 'view:inbox', label: '待我决定', hint: '视图' }, { key: 'view:tasks', label: '任务', hint: '视图' }];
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
