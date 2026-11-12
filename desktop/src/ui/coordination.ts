import type { CoreClient } from '../api.js';
import { isFollowupMessage, LABEL_NAMES, planStatusLine, type CoordinationFollowup, type CoordinationIndex, type CoordinationLabel, type CoordinationMessage, type CoordinationProposal, type CoordinationSnapshot, type CoordinationStatus } from '../coordination.js';
import { callsign, esc } from './dom.js';

/**
 * 协调运行状态（PC-05）：是否暂停（暂停只停协调，不停任务中心与 Worker）、正在处理、排队数量、失败的跟进（可重试）。
 * 旧核心没有状态接口时返回空串。
 */
const clockOf = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

/** 回复对应较早的消息时（#151），在回复上标出回的是哪一条；核心只在中间隔着你的其他消息时给出 */
export function replyToHtml(m: Pick<CoordinationMessage, 'replyTo'>): string {
  return m.replyTo ? `<p class="coordination-reply-to">↳ 回复你 ${esc(clockOf(m.replyTo.createdAt))} 的消息「${esc(m.replyTo.excerpt)}」</p>` : '';
}

/** 失败消息之后已经有新的对话时，说明重试会怎么处理（#151） */
export function retryHintHtml(m: Pick<CoordinationMessage, 'seq'>, messages: Array<Pick<CoordinationMessage, 'seq'>>): string {
  return messages.some(other => other.seq > m.seq)
    ? '<p class="setup-note">之后已有新的对话。重试时协调 Agent 会一并看到之后的内容，以后来的决定为准；回复显示在对话末尾，并标明回复的是这条消息。</p>'
    : '';
}

/**
 * 关联区里的项目方案：按核心给出的实际状态逐条显示；旧核心不返回 plans 时沿用原来的提示。
 */
export function linkedPlansHtml(data: Pick<CoordinationSnapshot, 'actions' | 'plans'>): string {
  if (!data.plans) return data.actions.filter(a => a.result?.planId).map(() => '<p>已提交待审项目方案，请到「等你处理」审核。</p>').join('');
  return data.plans.map(plan => { const line = planStatusLine(plan); return `<p class="coordination-plan tone-${line.tone}">${esc(line.text)}</p>`; }).join('');
}

export function coordinationStatusHtml(status: CoordinationStatus | undefined): string {
  if (!status) return '';
  const processing = status.processing ? `正在处理：${status.processing.kind === 'message' ? '你的消息' : '后台跟进'}` : '空闲';
  const head = status.paused
    ? `<p class="coordination-state is-paused"><strong>协调已暂停</strong>${status.paused.reason ? `：${esc(status.paused.reason)}` : ''}。不调用协调模型、不往对话回流；你的消息照常排队，任务中心与 Worker 照常运行。</p>
       <button type="button" class="btn-ink" data-coordination-resume>恢复协调</button>`
    : `<p class="coordination-state"><strong>协调运行中</strong> · ${esc(processing)}</p>
       <button type="button" class="btn-ghost" data-coordination-pause>暂停协调</button>`;
  const queued = status.queued.messages || status.queued.followups ? `<p class="setup-note">排队：${status.queued.messages} 条消息 · ${status.queued.followups} 条后台跟进${status.paused ? '（恢复后处理）' : ''}</p>` : '';
  const failed = status.failed.followups.map(f => `<div class="coordination-failed"><span>后台跟进失败：${esc(f.error ?? '原因未知')}</span><button type="button" class="btn-ghost" data-coordination-followup-retry="${esc(f.id)}">重试</button></div>`).join('');
  const failedMessages = status.failed.messages.length ? `<p class="setup-note">${status.failed.messages.length} 条消息处理失败，在原对话里重试。</p>` : '';
  return `<section class="coordination-status" aria-label="协调状态">${head}${queued}${failed}${failedMessages}</section>`;
}

/**
 * 你发出的消息的介入标注：显示当前标签（自动推断的注明「自动」），可以改成其他标签或清除；不要求每句都标。
 */
export function labelSelectHtml(message: Pick<CoordinationMessage, 'id' | 'role' | 'label' | 'labelSource'>): string {
  if (message.role !== 'admin') return '';
  const options = (Object.keys(LABEL_NAMES) as CoordinationLabel[]).map(label => `<option value="${label}"${message.label === label ? ' selected' : ''}>${LABEL_NAMES[label]}${message.label === label && message.labelSource === 'auto' ? '（自动）' : ''}</option>`).join('');
  return `<label class="coordination-label"><span>标注</span><select data-coordination-label="${esc(message.id)}"><option value=""${message.label ? '' : ' selected'}>未标注</option>${options}</select></label>`;
}

/** 后台跟进的计数说明：完成、合并与失败分开说 */
export function followupSummary(followups: CoordinationFollowup[]): string {
  if (!followups.length) return '';
  const count = (status: CoordinationFollowup['status']) => followups.filter(f => f.status === status).length;
  return `后台跟进 ${followups.length} 条：完成 ${count('done')}，合并 ${count('merged')}，失败 ${count('failed')}，排队 ${count('queued') + count('processing')}`;
}

/** 消息里的时刻 */
const timeOf = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

/**
 * 提议卡：总管要发布任务、追加要求或登记关系时写明会做什么，你点「建吧」才执行（大厅 L3）。
 * @param busy 正在提交的提议 id
 */
export function proposalCard(proposal: CoordinationProposal, busy?: string): string {
  const disabled = busy === proposal.id ? ' disabled' : '';
  const kind = { publish: '发布任务', instruct: '追加要求', relate: '登记关系' }[proposal.kind];
  const state = proposal.status === 'proposed'
    ? `<div class="proposal-acts"><button type="button" class="btn-ink" data-proposal="${esc(proposal.id)}" data-proposal-decision="confirm"${disabled}>建吧</button><button type="button" class="btn-line" data-proposal="${esc(proposal.id)}" data-proposal-decision="decline"${disabled}>先不</button></div>`
    : proposal.status === 'confirmed'
      ? `<p class="proposal-state">已执行${proposal.result?.workItemId ? ` · <button type="button" class="link" data-coordination-task="${esc(proposal.result.workItemId)}">${esc(callsign(proposal.result.workItemId))}</button>` : ''}</p>`
      : proposal.status === 'declined' ? '<p class="proposal-state">已作废</p>'
      : `<p class="proposal-state is-failed">没有执行：${esc(proposal.error ?? '情况已变化')}。可以让总管按现在的情况重新提议。</p>`;
  return `<section class="proposal is-${proposal.status}" aria-label="总管的提议"><p class="proposal-kind">提议 · ${esc(kind)}</p><p class="proposal-summary">${esc(proposal.summary)}</p>${state}</section>`;
}

/**
 * 一条对话的消息列表（总管与只读的历史对话共用）：消息、介入标注、失败重试，提议卡跟在它回复的那条后面。
 * @param options.readonly 历史对话：不给重试与标注
 * @param options.busy 正在提交的提议
 * @param options.projectName 范围项目的名称
 */
export function conversationLog(data: CoordinationSnapshot, followups: CoordinationFollowup[], options: { readonly?: boolean; busy?: string; projectName?: (id: string) => string } = {}): string {
  const status = { queued: '已收到 · 排队中', processing: '正在处理', replied: '已处理', failed: '处理失败' };
  const proposals = data.proposals ?? [];
  const replied = new Set(data.messages.flatMap(m => m.clientKey?.startsWith('reply:') ? [m.clientKey.slice(6)] : []));
  const cardsAfter = (m: CoordinationMessage) => proposals.filter(p => m.role === 'agent' ? m.clientKey === `reply:${p.messageId}` : m.id === p.messageId && !replied.has(p.messageId))
    .map(p => proposalCard(p, options.busy)).join('');
  const who = (m: CoordinationMessage) => m.role === 'admin' ? '你' : m.role === 'system' ? '任务中心' : isFollowupMessage(m) ? '总管 · 跟进' : '总管';
  const rows = data.messages.map(m => `<article class="coordination-message role-${m.role}${isFollowupMessage(m) ? ' is-followup' : ''}">
      <div class="coordination-meta"><time class="n">${esc(timeOf(m.createdAt))}</time><strong>${who(m)}</strong>${m.scope ? `<span class="coordination-scope-tag">${esc(options.projectName?.(m.scope) ?? m.scope)}</span>` : ''}${m.role === 'admin' && m.status !== 'replied' ? `<span>${status[m.status]}</span>` : ''}</div>
      ${replyToHtml(m)}<div class="coordination-body">${esc(isFollowupMessage(m) ? m.body.slice('【跟进】'.length) : m.body)}</div>
      ${options.readonly ? '' : labelSelectHtml(m)}
      ${m.status === 'failed' && m.error ? `<p class="form-error">${esc(m.error)}</p>${options.readonly ? '' : `${retryHintHtml(m, data.messages)}<button type="button" class="btn-ghost" data-coordination-retry="${esc(m.id)}">重试本条消息</button>`}` : ''}
    </article>${cardsAfter(m)}`).join('');
  const linked = data.workItems.length || data.plans?.length
    ? `<details class="coordination-linked"><summary>关联的任务与方案 ${data.workItems.length + (data.plans?.length ?? 0)}</summary>${data.workItems.map(w => `<button type="button" class="setup-row" data-coordination-task="${esc(w.id)}"><span class="setup-row-name">${esc(w.title)}</span><span class="setup-row-detail">${({ pending: '待开始', running: '执行中', needs_attention: '等你处理', completed: '已完成', failed: '已失败' } as Record<string, string>)[w.status]}</span></button>`).join('')}${linkedPlansHtml(data)}</details>`
    : '';
  return `${data.nextBefore ? '<button type="button" class="btn-ghost" data-coordination-older>加载更早消息</button>' : ''}${followupSummary(followups) ? `<p class="setup-note">${esc(followupSummary(followups))}</p>` : ''}${rows || `<p class="empty-text">${options.readonly ? '这条对话没有消息。' : '说说要做什么，或者问问进度。要新建任务、追加要求时，总管会先给你一张提议卡，你点「建吧」才执行。'}</p>`}${linked}`;
}

/**
 * 大厅右侧常驻的总管（大厅 L3）：唯一的对话对象，覆盖协调 Agent 获准的全部项目。
 * 上方是协调状态与范围（全部项目 / 各项目，只作为这条消息的上下文与读取、提议范围），中间是对话，底部是输入框。
 * 写动作以提议卡出现，点「建吧」才执行。以前建的协调对话在「历史对话」里只读查看。
 * 草稿、范围与输入状态不绑 DOM：实时刷新不会冲掉正在写的内容。
 */
export class CoordinationUi {
  private index?: CoordinationIndex;
  private data?: CoordinationSnapshot;
  private status?: CoordinationStatus;
  private followups: CoordinationFollowup[] = [];
  /** 总管对话 id；没有可用的协调 Agent 或旧核心时为空，error 写明原因 */
  private id?: string;
  private list?: HTMLElement;
  private pane?: HTMLElement;
  private error = '';
  private generation = 0;
  /** 输入框里的草稿与发送键：发送失败重试沿用同一个键 */
  private draft = { body: '', key: undefined as string | undefined };
  /** 这条消息的范围：项目 id，空为全部项目 */
  private scope = '';
  private sending = false;
  /** 正在确认或作废的提议 */
  private busy?: string;
  constructor(private client: CoreClient, private openTask: (id: string) => void, private openHistory: (id: string) => void,
    private projectName: (id: string) => string = id => id, private openProject?: (id: string) => void) {}
  detach() { this.save(); this.list = undefined; this.pane = undefined; this.generation++; }
  /** 总管关联了该任务：任务状态变化时据此刷新关联列表 */
  links(workItemId: string) { return !!this.data?.workItems.some(w => w.id === workItemId); }
  mount(list: HTMLElement, pane: HTMLElement) {
    this.list = list; this.pane = pane;
    if (!pane.querySelector('[data-coordination]')) { this.renderList(); this.renderPane(); }
  }
  /** 面板上方的内容变了（例如「你离开期间」出现或收起）：对话停在最新处 */
  scrollToEnd() {
    const box = this.pane?.querySelector<HTMLElement>('.coordination-content');
    if (box) box.scrollTop = box.scrollHeight;
  }
  /** 只读的历史对话（不含总管） */
  history(): CoordinationIndex['conversations'] {
    return this.index?.conversations.filter(c => c.id !== this.id) ?? [];
  }

  /**
   * 交给总管：把范围切到这个项目，输入框预填「关于 <编号>：」并聚焦（任务详情里的按钮）。
   */
  handOff(projectId: string, workItemId: string) {
    this.save();
    this.scope = this.data?.conversation.projectIds.includes(projectId) ? projectId : '';
    const prefix = `关于 ${callsign(workItemId)}：`;
    if (!this.draft.body.startsWith(prefix)) this.draft = { body: `${prefix}${this.draft.body}`, key: undefined };
    this.renderList();
    // 直接写进现有的输入框（重画会先把旧输入框的内容存回草稿）
    const input = this.pane?.querySelector<HTMLTextAreaElement>('textarea[name=body]');
    if (!input) return;
    input.value = this.draft.body;
    this.renderCompose();
    input.focus(); input.setSelectionRange(input.value.length, input.value.length);
  }

  async refresh() {
    const version = ++this.generation;
    try {
      if (!this.id) {
        try { this.id = (await this.client.coordinationMain()).id; }
        catch (e) { if (version !== this.generation) return; this.error = (e as Error).message; this.renderList(); this.renderPane(); return; }
      }
      const index = await this.client.coordinationIndex();
      // 状态与跟进是 PC-05 的接口；旧核心没有时不显示
      const status = await Promise.resolve().then(() => this.client.coordinationStatus()).catch(() => undefined);
      const id = this.id;
      const followups = await Promise.resolve().then(() => this.client.coordinationFollowups(id)).then(r => r.followups, () => []);
      let data = await this.client.coordinationHistory(id);
      const oldest = this.data?.conversation.id === id ? this.data?.messages[0]?.seq : undefined;
      // 重连后补齐已加载的整段范围：可能插入了不止一页，较早的排队消息也可能有了回复；不跨缺口拼接
      if (oldest !== undefined) {
        while (data.nextBefore !== null && data.messages[0]?.seq > oldest) {
          const page = await this.client.coordinationHistory(id, data.nextBefore);
          if (version !== this.generation) return;
          data = { ...data, messages: [...page.messages, ...data.messages], nextBefore: page.nextBefore };
        }
      }
      if (version !== this.generation) return;
      this.index = index; this.error = ''; this.status = status; this.followups = followups; this.data = data;
      if (this.scope && !data.conversation.projectIds.includes(this.scope)) this.scope = '';
      this.renderList();
      if (this.pane?.querySelector('[data-coordination-log]')) this.renderLog(); else this.renderPane();
    } catch (e) { if (version !== this.generation) return; this.error = (e as Error).message; this.renderList(); }
  }

  private save() {
    const input = this.pane?.querySelector<HTMLTextAreaElement>('textarea[name=body]');
    if (input && input.value !== this.draft.body) this.draft = { body: input.value, key: undefined };
  }

  /** 上方：协调状态、范围按钮、项目对话与历史对话入口 */
  private renderList() {
    if (!this.list) return;
    if (!this.id || !this.data) {
      this.list.innerHTML = this.error ? `<p class="form-error" role="alert">${esc(this.error)}</p>` : '<p class="setup-note">正在连接总管…</p>';
      return;
    }
    const projects = this.data.conversation.projectIds;
    const chip = (id: string, name: string) => `<button type="button" data-coordination-scope="${esc(id)}" aria-pressed="${this.scope === id}">${esc(name)}</button>`;
    const history = this.history();
    this.list.innerHTML = `${coordinationStatusHtml(this.status)}
      ${projects.length > 1 ? `<div class="scope" role="group" aria-label="这条消息的范围">${chip('', '全部项目')}${projects.map(id => chip(id, this.projectName(id))).join('')}</div>` : ''}
      <div class="coordination-links">${this.scope && this.openProject ? `<button type="button" class="link" data-coordination-project="${esc(this.scope)}">${esc(this.projectName(this.scope))} 的项目对话与巡检</button>` : ''}${history.length ? `<label class="coordination-history">历史对话（只读）<select data-coordination-history><option value="">选择…</option>${history.map(c => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('')}</select></label>` : ''}</div>
      ${this.error ? `<p class="form-error" role="alert">${esc(this.error)}</p>` : ''}`;
    // 暂停 / 恢复走确定性接口，不经过协调模型排队
    this.list.querySelector('[data-coordination-pause]')?.addEventListener('click', async () => { try { this.status = await this.client.coordinationPause(); this.renderList(); } catch (e) { this.error = (e as Error).message; this.renderList(); } });
    this.list.querySelector('[data-coordination-resume]')?.addEventListener('click', async () => { try { this.status = await this.client.coordinationResume(); await this.refresh(); } catch (e) { this.error = (e as Error).message; this.renderList(); } });
    this.list.querySelectorAll<HTMLElement>('[data-coordination-followup-retry]').forEach(b => b.addEventListener('click', async () => { try { await this.client.coordinationRetryFollowup(b.dataset.coordinationFollowupRetry!); await this.refresh(); } catch (e) { this.error = (e as Error).message; this.renderList(); } }));
    this.list.querySelectorAll<HTMLElement>('[data-coordination-scope]').forEach(b => b.addEventListener('click', () => { this.save(); this.scope = b.dataset.coordinationScope!; this.renderList(); this.renderCompose(); }));
    this.list.querySelector<HTMLElement>('[data-coordination-project]')?.addEventListener('click', event => this.openProject?.((event.currentTarget as HTMLElement).dataset.coordinationProject!));
    this.list.querySelector<HTMLSelectElement>('[data-coordination-history]')?.addEventListener('change', event => { const id = (event.target as HTMLSelectElement).value; if (id) this.openHistory(id); (event.target as HTMLSelectElement).value = ''; });
  }

  /** 中间的对话与底部的输入框 */
  private renderPane() {
    if (!this.pane) return;
    this.save();
    if (!this.id || !this.data) {
      this.pane.innerHTML = `<section class="coordination" data-coordination><div class="coordination-content"><p class="setup-note">${this.error ? '总管暂时不可用；任务中心与「等你处理」照常工作。' : '正在读取对话…'}</p></div></section>`;
      return;
    }
    this.pane.innerHTML = `<section class="coordination" data-coordination>
      <div class="coordination-content"><div data-coordination-log aria-live="polite"></div></div>
      <form data-coordination-compose><label for="coordination-body" data-compose-label></label>
        <textarea id="coordination-body" name="body" rows="3" required maxlength="20000"></textarea>
        <div class="coordination-send"><span class="setup-note">要新建任务、追加要求时，总管会先问你</span><button type="submit" class="btn-ink">发送</button></div>
        <p class="form-error" data-coordination-error role="alert"></p></form>
    </section>`;
    this.renderLog();
    this.renderCompose();
    const form = this.pane.querySelector<HTMLFormElement>('[data-coordination-compose]')!;
    const input = form.querySelector<HTMLTextAreaElement>('textarea')!;
    input.value = this.draft.body;
    input.addEventListener('input', () => { this.draft = { body: input.value, key: undefined }; });
    // ⌘ + 回车发送
    input.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); form.requestSubmit(); } });
    form.addEventListener('submit', event => { event.preventDefault(); void this.send(form); });
  }

  /** 输入框上方的说明随范围变化 */
  private renderCompose() {
    const label = this.pane?.querySelector<HTMLElement>('[data-compose-label]');
    const input = this.pane?.querySelector<HTMLTextAreaElement>('textarea[name=body]');
    const scope = this.scope ? this.projectName(this.scope) : '全部项目';
    if (label) label.textContent = `对总管说 · ${scope}`;
    if (input) input.placeholder = this.scope ? `关于 ${scope}：例如「/echo 合并后，补一个 HEAD 请求的支持」` : '例如：这两个项目现在卡在哪？';
  }

  private async send(form: HTMLFormElement) {
    if (!this.id || this.sending) return;
    this.save();
    const body = this.draft.body.trim();
    if (!body) return;
    this.draft.key ??= crypto.randomUUID();
    const error = form.querySelector<HTMLElement>('[data-coordination-error]')!;
    const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    this.sending = true; button.disabled = true; error.textContent = '';
    try {
      await this.client.coordinationPost(this.id, { body, clientKey: this.draft.key, scope: this.scope || null });
      this.draft = { body: '', key: undefined };
      const input = form.querySelector<HTMLTextAreaElement>('textarea');
      if (input) input.value = '';
      await this.refresh();
    } catch (e) { error.textContent = `没有发出：${(e as Error).message}`; }
    finally { this.sending = false; button.disabled = false; }
  }

  private renderLog() {
    const log = this.pane?.querySelector<HTMLElement>('[data-coordination-log]'); if (!log || !this.data) return;
    // 原本就停在底部（或刚打开）时跟随新消息；往上翻看记录时不打断
    const box = this.pane?.querySelector<HTMLElement>('.coordination-content');
    const follow = !box || box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
    log.innerHTML = conversationLog(this.data, this.followups, { busy: this.busy, projectName: this.projectName });
    if (box && follow) box.scrollTop = box.scrollHeight;
    log.querySelectorAll<HTMLElement>('[data-coordination-task]').forEach(b => b.addEventListener('click', () => this.openTask(b.dataset.coordinationTask!)));
    log.querySelectorAll<HTMLButtonElement>('[data-proposal]').forEach(b => b.addEventListener('click', () => void this.decide(b.dataset.proposal!, b.dataset.proposalDecision as 'confirm' | 'decline')));
    log.querySelectorAll<HTMLSelectElement>('[data-coordination-label]').forEach(select => select.addEventListener('change', async () => {
      try { await this.client.coordinationLabel(this.id!, select.dataset.coordinationLabel!, (select.value || null) as CoordinationLabel | null); await this.refresh(); }
      catch (e) { this.error = (e as Error).message; this.renderList(); }
    }));
    log.querySelectorAll<HTMLElement>('[data-coordination-retry]').forEach(b => b.addEventListener('click', async () => { try { await this.client.coordinationRetry(this.id!, b.dataset.coordinationRetry!); await this.refresh(); } catch (e) { this.error = (e as Error).message; this.renderList(); } }));
    log.querySelector('[data-coordination-older]')?.addEventListener('click', async () => {
      const id = this.id;
      try {
        const old = await this.client.coordinationHistory(id!, this.data!.nextBefore!);
        if (this.id !== id) return;
        const ids = new Set(this.data!.messages.map(m => m.id));
        this.data = { ...this.data!, messages: [...old.messages.filter(m => !ids.has(m.id)), ...this.data!.messages], nextBefore: old.nextBefore };
        this.renderLog();
      } catch (e) { this.error = (e as Error).message; this.renderList(); }
    });
  }

  /** 「建吧」「先不」：结果写回卡片；失败的原因由核心记在提议上，刷新后显示 */
  private async decide(id: string, decision: 'confirm' | 'decline') {
    if (this.busy) return;
    this.busy = id; this.renderLog();
    try { await this.client.coordinationProposal(id, decision); this.error = ''; }
    catch (e) { this.error = `${decision === 'confirm' ? '没有执行' : '没有作废'}：${(e as Error).message}`; }
    this.busy = undefined;
    await this.refresh();
  }
}

/** 历史对话（只读）：在抽屉里查看以前的协调对话 */
export async function historyHtml(client: CoreClient, id: string, projectName: (id: string) => string): Promise<string> {
  const [data, followups] = await Promise.all([client.coordinationHistory(id), client.coordinationFollowups(id).then(r => r.followups, () => [])]);
  return `<article class="sheet"><header class="sheet-head"><h1 class="sheet-title">${esc(data.conversation.title)}</h1><p class="setup-note">历史对话，只读。${esc(data.conversation.projectIds.map(projectName).join(' · '))}；结果与跟进照常回到这里，新的安排请对总管说。</p></header>
    <div class="coordination-content is-history">${conversationLog(data, followups, { readonly: true, projectName })}</div></article>`;
}
