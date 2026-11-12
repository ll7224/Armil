import type { CoreClient } from '../api.js';
import { isFollowupMessage, LABEL_NAMES, planStatusLine, type CoordinationFollowup, type CoordinationIndex, type CoordinationLabel, type CoordinationMessage, type CoordinationSnapshot, type CoordinationStatus } from '../coordination.js';
import { esc } from './dom.js';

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

/**
 * 大厅右侧常驻的总管（L1 先接现有的总协调对话；单一对话、提议卡见设计第 6 节，属 L3）。
 * 上方是协调状态与对话切换，下方是当前对话；没有选过对话时自动打开最新的一个。
 * Separate editor lifetime from SSE refreshes so an incoming result cannot erase a draft.
 */
export class CoordinationUi {
  private index?: CoordinationIndex;
  private data?: CoordinationSnapshot;
  private status?: CoordinationStatus;
  private followups: CoordinationFollowup[] = [];
  private id?:string;
  /** 正在填写「新建对话」表单：此时不自动打开最新的对话 */
  private creating=false;
  private list?:HTMLElement;
  private pane?:HTMLElement;
  private error='';
  private generation=0;
  private drafts=new Map<string,{body:string;intent:string;key?:string}>();
  constructor(private client:CoreClient, private openTask:(id:string)=>void, private selected:()=>void) {}
  detach() { this.save(); this.list=undefined;this.pane=undefined;this.generation++; }
  /** 当前打开的对话是否关联了该任务：任务状态变化时据此刷新关联任务列表 */
  links(workItemId:string) { return !!this.data?.workItems.some(w=>w.id===workItemId); }
  mount(list:HTMLElement,pane:HTMLElement) {
    this.list=list;this.pane=pane;
    if (!pane.querySelector('[data-coordination]')) { this.renderList();this.renderPane(); }
  }
  async refresh() {
    const version=++this.generation;
    try {
      const index=await this.client.coordinationIndex();
      // 常驻在大厅里：还没选过对话时打开最新的一个（核心按创建时间倒序返回）
      if(!this.id && !this.creating && index.conversations[0]) this.id=index.conversations[0].id;
      // 状态与跟进是 PC-05 的接口；旧核心没有时不显示
      const status=await Promise.resolve().then(()=>this.client.coordinationStatus()).catch(()=>undefined);
      const selectedId=this.id;
      const followups=selectedId ? await Promise.resolve().then(()=>this.client.coordinationFollowups(selectedId)).then(r=>r.followups,()=>[]) : [];
      let data=selectedId ? await this.client.coordinationHistory(selectedId) : undefined;
      const oldest=this.data?.conversation.id===selectedId ? this.data?.messages[0]?.seq : undefined;
      // Re-fetch the loaded range: reconnect may have inserted more than one page,
      // and an older pending message may now have a reply. Never splice across a gap.
      if(data && oldest!==undefined) {
        while(data.nextBefore!==null && data.messages[0]?.seq>oldest) {
          const page=await this.client.coordinationHistory(selectedId!,data.nextBefore);
          if(version!==this.generation)return;
          data={...data,messages:[...page.messages,...data.messages],nextBefore:page.nextBefore};
        }
      }
      if(version!==this.generation)return;
      this.index=index;this.error='';this.status=status;this.followups=followups;
      if(data)this.data=data;
      this.renderList();
      if(this.pane?.querySelector('[data-coordination-log]')&&this.data) this.renderLog();
      else if(!this.pane?.querySelector('[data-coordination-create]'))this.renderPane();
    } catch(e) { if(version!==this.generation)return;this.error=(e as Error).message;this.renderList(); }
  }
  private save() {
    const form=this.pane?.querySelector<HTMLFormElement>('[data-coordination-compose]');
    if(form?.dataset.conversationId) {const id=form.dataset.conversationId;const d=new FormData(form);const old=this.drafts.get(id);this.drafts.set(id,{body:String(d.get('body')??''),intent:String(d.get('intent')??'discuss'),key:old?.key});}
  }
  private renderList() {
    if(!this.list)return;
    const conversations=this.index?.conversations;
    // 读不到对话（例如核心没有启用总协调）时只说原因，不再显示「正在读取」与新建入口
    if(!this.index && this.error){this.list.innerHTML=`<p class="form-error" role="alert">${esc(this.error)}</p>`;if(this.pane&&!this.pane.querySelector('[data-coordination-create]'))this.pane.innerHTML='';return;}
    const picker=conversations?.length
      ? `<select data-coordination-pick aria-label="切换对话">${conversations.map(c=>`<option value="${esc(c.id)}"${c.id===this.id?' selected':''}>${esc(c.title)}</option>`).join('')}${this.creating?'<option value="" selected>新对话</option>':''}</select>`
      : `<span class="setup-note">${conversations?'还没有对话':'正在读取对话…'}</span>`;
    this.list.innerHTML=`${coordinationStatusHtml(this.status)}<div class="coordination-pick">${picker}<button type="button" class="btn-ghost" data-coordination-new>新建对话</button></div>${this.error?`<p class="form-error" role="alert">${esc(this.error)}</p>`:''}`;
    // 暂停 / 恢复走确定性接口，不经过协调模型排队
    this.list.querySelector('[data-coordination-pause]')?.addEventListener('click',async()=>{try{this.status=await this.client.coordinationPause();this.renderList();}catch(e){this.error=(e as Error).message;this.renderList();}});
    this.list.querySelector('[data-coordination-resume]')?.addEventListener('click',async()=>{try{this.status=await this.client.coordinationResume();await this.refresh();}catch(e){this.error=(e as Error).message;this.renderList();}});
    this.list.querySelectorAll<HTMLElement>('[data-coordination-followup-retry]').forEach(b=>b.addEventListener('click',async()=>{try{await this.client.coordinationRetryFollowup(b.dataset.coordinationFollowupRetry!);await this.refresh();}catch(e){this.error=(e as Error).message;this.renderList();}}));
    this.list.querySelector('[data-coordination-new]')?.addEventListener('click',()=>{this.save();this.generation++;this.id=undefined;this.data=undefined;this.creating=true;this.renderList();this.renderPane();this.selected();});
    this.list.querySelector<HTMLSelectElement>('[data-coordination-pick]')?.addEventListener('change',event=>{const id=(event.target as HTMLSelectElement).value;if(!id)return;this.save();this.creating=false;this.id=id;this.data=undefined;this.renderList();this.renderPane();this.selected();void this.refresh();});
  }
  private renderPane() {
    if(!this.pane)return;
    this.save();
    if(!this.id) {
      const agents=this.index?.agents??[];
      this.pane.innerHTML=`<section class="coordination" data-coordination><p class="coordination-scope">把几个项目放进同一个对话，讨论安排、委托任务、接收结果。</p><div class="coordination-content">${!agents.length?'<p>请在「设置 → Agent」中添加一个使用独立连接的 direct Agent，能力填写 coordinate，重启核心后即可使用。</p>':`<form data-coordination-create><label>对话名称<input name="title" required maxlength="200" placeholder="例如：本周研发安排"></label><label>协调 Agent<select name="agentId">${agents.map(a=>`<option value="${esc(a.id)}">${esc(a.role)} · ${esc(a.id)}</option>`).join('')}</select></label><fieldset><legend>参与项目</legend><div data-coordination-projects></div></fieldset><p class="form-error" data-coordination-error role="alert"></p><button class="btn-ink" type="submit">创建对话</button></form>`}</div></section>`;
      const form=this.pane.querySelector<HTMLFormElement>('[data-coordination-create]');if(!form)return;
      const projects=()=>{const a=agents.find(a=>a.id===new FormData(form).get('agentId'));form.querySelector('[data-coordination-projects]')!.innerHTML=(a?.projects??[]).map(p=>`<label class="coordination-check"><input type="checkbox" name="projectId" value="${esc(p.id)}" checked> ${esc(p.name)}</label>`).join('');form.querySelector('[data-coordination-error]')!.textContent=a?.unavailable??'';};
      form.querySelector('select')!.addEventListener('change',projects);projects();
      form.addEventListener('submit',async e=>{e.preventDefault();const d=new FormData(form);const button=form.querySelector<HTMLButtonElement>('button[type=submit]')!;button.disabled=true;try{const c=await this.client.coordinationCreate({title:String(d.get('title')),agentId:String(d.get('agentId')),projectIds:d.getAll('projectId').map(String),workItemIds:[]});this.id=c.id;this.creating=false;this.data=undefined;await this.refresh();}catch(e){form.querySelector('[data-coordination-error]')!.textContent=(e as Error).message;}finally{button.disabled=false;}});
      return;
    }
    if(!this.data) {this.pane.innerHTML=`<section class="coordination" data-coordination><div class="coordination-content"><p class="setup-note">${this.id?'正在读取对话…':'还没有协调对话。点「新建对话」，选一个协调 Agent 和它负责的项目。'}</p></div></section>`;return;}
    const d=this.drafts.get(this.id)??{body:'',intent:'discuss'};
    this.pane.innerHTML=`<section class="coordination" data-coordination><p class="coordination-scope">${esc(this.data.conversation.projectIds.map(id=>this.index?.agents.find(a=>a.id===this.data!.conversation.agentId)?.projects.find(p=>p.id===id)?.name??id).join(' · '))}</p><div class="coordination-content"><div data-coordination-log aria-live="polite"></div><form data-coordination-compose data-conversation-id="${esc(this.id)}"><label for="coordination-body">对总管说</label><textarea id="coordination-body" name="body" rows="3" required maxlength="20000" placeholder="例如：在网站项目修复登录失败，并补充回归测试">${esc(d.body)}</textarea><div class="coordination-send"><select name="intent" aria-label="发送方式"><option value="discuss"${d.intent==='discuss'?' selected':''}>讨论 / 查进度</option><option value="delegate"${d.intent==='delegate'?' selected':''}>委托任务</option></select><button type="submit" class="btn-ink">发送</button></div><p class="setup-note">“委托任务”允许发布一项明确工作，方案、合并和发布仍需原有审批。</p><p class="form-error" data-coordination-error role="alert"></p></form></div></section>`;
    this.renderLog();
    const form=this.pane.querySelector<HTMLFormElement>('[data-coordination-compose]')!;
    form.addEventListener('input',()=>{this.save();const d=this.drafts.get(this.id!)!;d.key=undefined;});
    form.addEventListener('submit',async e=>{
      e.preventDefault();this.save();const id=this.id!;const d=this.drafts.get(id)!;d.key??=crypto.randomUUID();
      const button=form.querySelector<HTMLButtonElement>('button[type=submit]')!;button.disabled=true;
      const textarea=form.querySelector<HTMLTextAreaElement>('textarea')!;textarea.readOnly=true;
      try {await this.client.coordinationPost(id,{body:d.body,intent:d.intent as 'discuss'|'delegate',clientKey:d.key});this.drafts.set(id,{body:'',intent:d.intent});form.querySelector<HTMLTextAreaElement>('textarea')!.value='';form.querySelector('[data-coordination-error]')!.textContent='';await this.refresh();}
      catch(e){form.querySelector('[data-coordination-error]')!.textContent=(e as Error).message;}
      finally{button.disabled=false;textarea.readOnly=false;}
    });
  }
  private renderLog() {
    const log=this.pane?.querySelector<HTMLElement>('[data-coordination-log]');if(!log||!this.data)return;
    const status={queued:'已收到 · 排队中',processing:'正在处理',replied:'已处理',failed:'处理失败'};
    log.innerHTML=`${this.data.nextBefore?'<button type="button" class="btn-ghost" data-coordination-older>加载更早消息</button>':''}${followupSummary(this.followups)?`<p class="setup-note">${esc(followupSummary(this.followups))}</p>`:''}${this.data.messages.map(m=>`<article class="coordination-message${isFollowupMessage(m)?' is-followup':''}"><div class="coordination-meta"><strong>${m.role==='admin'?'你':m.role==='system'?'任务中心':isFollowupMessage(m)?'总管 · 跟进':'总管'}</strong><span>${m.role==='admin'?status[m.status]:new Date(m.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</span></div>${replyToHtml(m)}<div class="coordination-body">${esc(isFollowupMessage(m)?m.body.slice('【跟进】'.length):m.body)}</div>${labelSelectHtml(m)}${m.status==='failed'&&m.error?`<p class="form-error">${esc(m.error)}</p>${retryHintHtml(m,this.data?.messages??[])}<button type="button" class="btn-ghost" data-coordination-retry="${esc(m.id)}">重试本条消息</button>`:''}</article>`).join('')||'<p class="empty-text">对话已就绪。可以先讨论安排，或选择“委托任务”开始一件工作。</p>'}<div class="coordination-linked">${this.data.workItems.map(w=>`<button type="button" class="setup-row" data-coordination-task="${esc(w.id)}"><span class="setup-row-name">${esc(w.title)}</span><span class="setup-row-detail">${({pending:'待开始',running:'执行中',needs_attention:'等你处理',completed:'已完成',failed:'已失败'} as Record<string,string>)[w.status]}</span></button>`).join('')}${linkedPlansHtml(this.data)}</div>`;
    log.querySelectorAll<HTMLElement>('[data-coordination-task]').forEach(b=>b.addEventListener('click',()=>this.openTask(b.dataset.coordinationTask!)));
    log.querySelectorAll<HTMLSelectElement>('[data-coordination-label]').forEach(select=>select.addEventListener('change',async()=>{
      try{await this.client.coordinationLabel(this.id!,select.dataset.coordinationLabel!,(select.value||null) as CoordinationLabel|null);await this.refresh();}
      catch(e){this.error=(e as Error).message;this.renderList();}
    }));
    log.querySelectorAll<HTMLElement>('[data-coordination-retry]').forEach(b=>b.addEventListener('click',async()=>{try{await this.client.coordinationRetry(this.id!,b.dataset.coordinationRetry!);await this.refresh();}catch(e){this.error=(e as Error).message;this.renderList();}}));
    log.querySelector('[data-coordination-older]')?.addEventListener('click',async()=>{const id=this.id;try{const old=await this.client.coordinationHistory(id!,this.data!.nextBefore!);if(this.id!==id)return;const ids=new Set(this.data!.messages.map(m=>m.id));this.data={...this.data!,messages:[...old.messages.filter(m=>!ids.has(m.id)),...this.data!.messages],nextBefore:old.nextBefore};this.renderLog();}catch(e){this.error=(e as Error).message;this.renderList();}});
  }
}
