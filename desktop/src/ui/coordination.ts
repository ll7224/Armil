import type { CoreClient } from '../api.js';
import type { CoordinationIndex, CoordinationSnapshot } from '../coordination.js';
import { esc } from './dom.js';

/** Separate editor lifetime from SSE refreshes so an incoming result cannot erase a draft. */
export class CoordinationUi {
  private index?: CoordinationIndex;
  private data?: CoordinationSnapshot;
  private id?:string;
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
      const selectedId=this.id;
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
      this.index=index;this.error='';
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
    this.list.innerHTML=`<button type="button" class="btn-ink" data-coordination-new>新建协调对话</button>${this.error?`<p class="form-error" role="alert">${esc(this.error)}</p>`:''}<div class="coordination-list">${this.index?.conversations.map(c=>`<button type="button" class="setup-row${c.id===this.id?' is-active':''}" data-coordination-open="${esc(c.id)}"><span class="setup-row-name">${esc(c.title)}</span><span class="setup-row-detail">${c.projectIds.length} 个项目 · ${esc(c.agentId)}</span></button>`).join('')??'<p class="empty-text">正在读取对话…</p>'}</div>`;
    this.list.querySelector('[data-coordination-new]')?.addEventListener('click',()=>{this.save();this.generation++;this.id=undefined;this.data=undefined;this.renderPane();this.selected();});
    this.list.querySelectorAll<HTMLElement>('[data-coordination-open]').forEach(el=>el.addEventListener('click',()=>{this.save();this.id=el.dataset.coordinationOpen;this.data=undefined;this.renderPane();this.selected();void this.refresh();}));
  }
  private renderPane() {
    if(!this.pane)return;
    this.save();
    if(!this.id) {
      const agents=this.index?.agents??[];
      this.pane.innerHTML=`<section class="sheet" data-coordination><header class="sheet-head paper-buff"><button type="button" class="btn-ghost coordination-back" data-back>返回对话列表</button><h1 class="sheet-title">总协调</h1><p>把几个项目放进同一个对话，讨论安排、委托任务、接收结果。</p></header><div class="coordination-content">${!agents.length?'<p>请在「接入」中添加一个使用独立连接的 direct Agent，能力填写 coordinate，重启核心后即可使用。</p>':`<form data-coordination-create><label>对话名称<input name="title" required maxlength="200" placeholder="例如：本周研发安排"></label><label>协调 Agent<select name="agentId">${agents.map(a=>`<option value="${esc(a.id)}">${esc(a.role)} · ${esc(a.id)}</option>`).join('')}</select></label><fieldset><legend>参与项目</legend><div data-coordination-projects></div></fieldset><p class="form-error" data-coordination-error role="alert"></p><button class="btn-ink" type="submit">创建对话</button></form>`}</div></section>`;
      const form=this.pane.querySelector<HTMLFormElement>('[data-coordination-create]');if(!form)return;
      const projects=()=>{const a=agents.find(a=>a.id===new FormData(form).get('agentId'));form.querySelector('[data-coordination-projects]')!.innerHTML=(a?.projects??[]).map(p=>`<label class="coordination-check"><input type="checkbox" name="projectId" value="${esc(p.id)}" checked> ${esc(p.name)}</label>`).join('');form.querySelector('[data-coordination-error]')!.textContent=a?.unavailable??'';};
      form.querySelector('select')!.addEventListener('change',projects);projects();
      form.addEventListener('submit',async e=>{e.preventDefault();const d=new FormData(form);const button=form.querySelector<HTMLButtonElement>('button[type=submit]')!;button.disabled=true;try{const c=await this.client.coordinationCreate({title:String(d.get('title')),agentId:String(d.get('agentId')),projectIds:d.getAll('projectId').map(String),workItemIds:[]});this.id=c.id;this.data=undefined;await this.refresh();}catch(e){form.querySelector('[data-coordination-error]')!.textContent=(e as Error).message;}finally{button.disabled=false;}});
      return;
    }
    if(!this.data) {this.pane.innerHTML='<section class="sheet" data-coordination><div class="coordination-content">正在读取对话…</div></section>';return;}
    const d=this.drafts.get(this.id)??{body:'',intent:'discuss'};
    this.pane.innerHTML=`<section class="sheet" data-coordination><header class="sheet-head paper-buff"><button type="button" class="btn-ghost coordination-back" data-back>返回对话列表</button><h1 class="sheet-title">${esc(this.data.conversation.title)}</h1><p>${esc(this.data.conversation.projectIds.map(id=>this.index?.agents.find(a=>a.id===this.data!.conversation.agentId)?.projects.find(p=>p.id===id)?.name??id).join(' · '))}</p></header><div class="coordination-content"><div data-coordination-log aria-live="polite"></div><form data-coordination-compose data-conversation-id="${esc(this.id)}"><label for="coordination-body">补充要求或询问进展</label><textarea id="coordination-body" name="body" rows="4" required maxlength="20000" placeholder="例如：在网站项目修复登录失败，并补充回归测试">${esc(d.body)}</textarea><div class="coordination-send"><select name="intent" aria-label="发送方式"><option value="discuss"${d.intent==='discuss'?' selected':''}>讨论 / 查进度</option><option value="delegate"${d.intent==='delegate'?' selected':''}>委托任务</option></select><button type="submit" class="btn-ink">发送</button></div><p class="setup-note">“委托任务”允许发布一项明确工作，方案、合并和发布仍需原有审批。</p><p class="form-error" data-coordination-error role="alert"></p></form></div></section>`;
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
    log.innerHTML=`${this.data.nextBefore?'<button type="button" class="btn-ghost" data-coordination-older>加载更早消息</button>':''}${this.data.messages.map(m=>`<article class="coordination-message"><div class="coordination-meta"><strong>${m.role==='admin'?'你':m.role==='system'?'任务中心':'协调 Agent'}</strong><span>${m.role==='admin'?status[m.status]:new Date(m.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</span></div><div class="coordination-body">${esc(m.body)}</div>${m.status==='failed'&&m.error?`<p class="form-error">${esc(m.error)}</p><button type="button" class="btn-ghost" data-coordination-retry="${esc(m.id)}">重试本条消息</button>`:''}</article>`).join('')||'<p class="empty-text">对话已就绪。可以先讨论安排，或选择“委托任务”开始一件工作。</p>'}<div class="coordination-linked">${this.data.workItems.map(w=>`<button type="button" class="setup-row" data-coordination-task="${esc(w.id)}"><span class="setup-row-name">${esc(w.title)}</span><span class="setup-row-detail">${({pending:'待开始',running:'执行中',needs_attention:'待我决定',completed:'已完成',failed:'已失败'} as Record<string,string>)[w.status]}</span></button>`).join('')}${this.data.actions.filter(a=>a.result?.planId).map(a=>'<p>已提交待审项目方案，请到「待我决定」审核。</p>').join('')}</div>`;
    log.querySelectorAll<HTMLElement>('[data-coordination-task]').forEach(b=>b.addEventListener('click',()=>this.openTask(b.dataset.coordinationTask!)));
    log.querySelectorAll<HTMLElement>('[data-coordination-retry]').forEach(b=>b.addEventListener('click',async()=>{try{await this.client.coordinationRetry(this.id!,b.dataset.coordinationRetry!);await this.refresh();}catch(e){this.error=(e as Error).message;this.renderList();}}));
    log.querySelector('[data-coordination-older]')?.addEventListener('click',async()=>{const id=this.id;try{const old=await this.client.coordinationHistory(id!,this.data!.nextBefore!);if(this.id!==id)return;const ids=new Set(this.data!.messages.map(m=>m.id));this.data={...this.data!,messages:[...old.messages.filter(m=>!ids.has(m.id)),...this.data!.messages],nextBefore:old.nextBefore};this.renderLog();}catch(e){this.error=(e as Error).message;this.renderList();}});
  }
}
