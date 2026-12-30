import type { StewardDispatch, StewardControl, StewardMandate, StewardMessage, StewardPost, StewardSettings } from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { disambiguateProjectNames, type CockpitItem, type CockpitProject } from '../../cockpit.js';
import { isImeKeyEvent, markComposerCompositionEnd } from '../composer-editor.js';
import { clock, esc, patchHtml } from '../dom.js';
import { mark } from './marks.js';

interface Context {
  view: HTMLElement;
  client: CoreClient;
  signal: AbortSignal;
  messages?: boolean;
  mandates?: boolean;
  evidence?: boolean;
  dispatch?: boolean;
  scope: () => void;
  acknowledged: () => void;
  header: () => void;
  error: (message: string) => void;
  openEvidence?: (mandateId: string) => void;
  onEvidenceChanged?: () => void;
  onMandatesUpdated?: (activeIds: string[]) => void;
  tryDirectSampleFeedback?: (params: { text: string; targetProjectId?: string; askModel: boolean; directDispatch: boolean }) => Promise<{ handled: boolean; acknowledged?: boolean; notice?: string }>;
}
const kinds = { mixed:'分项目整理', discussion:'讨论', design:'设计与拆分', draft:'交付草稿', clarification:'待补充' };
const status = { local:'', pending:'正在等文字建议…', answered:'Claude 建议',
  unknown:'结果未知，已计入次数，不会自动重发。', revoked:'权限或约定已变更，未采用这次回复。',
  unavailable:'回复无法使用，不会自动重发。' };
const dispatchStates = { pending:'待入队', queued:'排队中', dispatched:'已派发', reused:'已复用',
  blocked:'已阻塞', cancelled:'已取消', failed:'派发失败' };
const controlNames = {pause:'暂停托管',resume:'恢复托管',release:'我来接手',revise:'修改约定'};
const errorText = (e: unknown) => e instanceof Error ? e.message : '未收到回执，请重新核对';

export class StewardDesk {
  private readonly form: HTMLFormElement;
  private readonly text: HTMLTextAreaElement;
  private readonly target: HTMLSelectElement;
  private readonly ask: HTMLInputElement;
  private readonly direct: HTMLInputElement;
  private readonly tracking: HTMLElement;
  private readonly history: HTMLElement;
  private settings?: StewardSettings;
  private active = false;
  private sending = false;
  private pending?: StewardPost;
  private generation = 0;
  private historyRevision = 0;
  private dispatchRevision = 0;
  private dispatchLog: HTMLElement;
  private dispatchIds = new Map<string,string>();
  private mandateRevision = 0;
  private before?: number;
  private busy = false;
  private names = new Map<string,string>();
  private messages: StewardMessage[] = [];
  private mandates: StewardMandate[] = [];
  private liveVerdicts = new Map<string, { verdict: string; oneLineSummary: string; checkedAt: string; epoch: number; revision: number }>();

  constructor(private ctx: Context) {
    this.form = ctx.view.querySelector('.steward-compose')!;
    this.text = this.form.querySelector('textarea')!;
    this.target = this.form.querySelector('select')!;
    this.ask = this.form.querySelector('[name=askModel]')!;
    this.direct = this.form.querySelector('[name=directDispatch]')!;
    this.tracking = ctx.view.querySelector('[data-tracking]')!;
    this.dispatchLog = ctx.view.querySelector('[data-dispatch-log]')!;
    this.history = ctx.view.querySelector('[data-history]')!;
    this.ask.onchange = () => { if (this.ask.checked) this.direct.checked = false; this.validate(); };
    this.direct.onchange = () => { if (this.direct.checked) this.ask.checked = false; this.validate(); };
    this.form.oninput = () => this.validate();
    this.target.onchange = () => { this.ask.checked = false; this.direct.checked = false; this.validate(); };
    this.text.addEventListener('compositionend', () => markComposerCompositionEnd(this.text));
    this.text.onkeydown = e => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || isImeKeyEvent(e)) return;
      e.preventDefault();
      void this.send();
    };
    this.form.onsubmit = e => { e.preventDefault(); e.stopPropagation(); void this.send(); };
    this.history.addEventListener('toggle',e => {
      const el=e.target as HTMLDetailsElement;
      if (el.open && this.active) el.scrollIntoView?.({block:'nearest'});
    },true);
    this.history.onclick = e => {
      const button = (e.target as Element).closest<HTMLButtonElement>('[data-dispatch-project]');
      if (button) void this.dispatch(button);
      if ((e.target as Element).closest('[data-earlier]')) void this.refresh('messages',true);
    };
    this.tracking.onclick = e => {
      const evBtn = (e.target as Element).closest<HTMLButtonElement>('[data-open-evidence]');
      if (evBtn?.dataset.openEvidence) {
        this.ctx.openEvidence?.(evBtn.dataset.openEvidence);
        return;
      }
      const button=(e.target as Element).closest<HTMLButtonElement>('[data-control]');
      const m = this.mandates.find(m=>m.id===button?.dataset.id);
      if (!m || !button) return;
      const action = button.dataset.control as StewardControl['action'];
      const original = action === 'revise' ? button.closest('details')!.querySelector('textarea')!.value.trim() : undefined;
      void this.change(m,action,original);
    };
  }

  snapshotComposer() {
    return {
      text: this.text.value,
      selectionStart: this.text.selectionStart ?? this.text.value.length,
      selectionEnd: this.text.selectionEnd ?? this.text.value.length,
      target: this.target.value,
      askModel: this.ask.checked,
      directDispatch: this.direct.checked,
    };
  }

  restoreComposer(snap: { text: string; selectionStart: number; selectionEnd: number; target: string; askModel: boolean; directDispatch: boolean }) {
    this.text.value = snap.text;
    this.target.value = snap.target;
    this.ask.checked = snap.askModel;
    this.direct.checked = snap.directDispatch;
    this.validate();
    this.text.focus({ preventScroll: true });
    try { this.text.setSelectionRange(snap.selectionStart, snap.selectionEnd); } catch {}
  }

  sync(s: StewardSettings | undefined, active: boolean, projects: CockpitProject[]) {
    const changed = this.settings?.version !== s?.version;
    const entered = active && !this.active;
    if (changed || active !== this.active) {
      this.historyRevision++;
      if (!active || changed) {
        this.liveVerdicts.clear();
        this.dispatchRevision++;
        this.dispatchLog.hidden = true;
        this.dispatchLog.replaceChildren();
        this.history.hidden = this.tracking.hidden = true;
        this.history.replaceChildren();
        this.messages = [];
        this.before = undefined;
        this.ask.checked = false;
        this.direct.checked = false;
      }
    }
    if (changed) {
      this.generation++;
      this.mandates = [];
      this.liveVerdicts.clear();
      this.tracking.replaceChildren();
    }
    this.active = active;
    this.settings = s;
    this.form.hidden = !active || !s?.enabled || !this.ctx.messages;
    if (!s?.enabled) {
      this.target.replaceChildren();
      return;
    }
    this.names = disambiguateProjectNames(projects);
    if (changed || entered) {
      const previous = this.target.value;
      this.target.innerHTML = '<option value="">自动识别项目</option>' + s.projectIds.map(id =>
        '<option value="'+esc(id)+'">'+esc(this.names.get(id) ?? id)+'</option>').join('');
      if (s.projectIds.includes(previous)) this.target.value = previous;
      this.validate();
      void this.refresh('mandates');
      if (active) void this.refresh(this.ctx.dispatch ? 'dispatches' : 'messages');
    }
  }

  private warn(message: string) { this.form.querySelector('[data-steward-warning]')!.textContent = message; }

  private validate() {
    const canAsk = this.settings?.outboundProjectIds?.includes(this.target.value) && this.settings.route;
    const canDirect = !!(this.ctx.dispatch && this.settings?.dispatchProjectIds?.some(id => !this.target.value || this.target.value === id));
    this.form.querySelector<HTMLElement>('[data-ask]')!.hidden = !canAsk;
    if (!canAsk) this.ask.checked = false;
    this.form.querySelector<HTMLElement>('[data-direct-dispatch]')!.hidden = !canDirect || this.ask.checked;
    if (!canDirect || this.ask.checked) this.direct.checked = false;
    this.form.querySelector('[data-route-hint]')!.textContent = this.ask.checked ? '仅发本条 · 可能计费 · 不派发'
      : this.direct.checked ? '本次将直接派发到已授权项目'
      : canDirect ? '默认先整理草稿，点「派发」或以「派发：」开头直接开工' : '本机整理 · 不会派发';
    this.form.querySelector('button')!.disabled = this.sending || !this.text.value.trim();
    this.text.style.height = 'auto';
    this.text.style.height = Math.max(48,Math.min(152,this.text.scrollHeight))+'px';
  }

  private async send() {
    const s=this.settings, text=this.text.value.trim();
    if (!s?.enabled || this.form.hidden || this.sending || !text) return;
    const projectId = this.target.value || undefined;
    const askModel = this.ask.checked;
    const directDispatch = this.ctx.dispatch && !askModel && this.direct.checked ? true : undefined;
    const old = this.pending;
    const p = this.pending = old && old.projectId===projectId && old.text===text && old.askModel===askModel && old.directDispatch===directDispatch ? old
      : {clientMessageId:crypto.randomUUID(),text,version:s.version,projectId,askModel,...(directDispatch ? {directDispatch} : {})};
    this.warn('');
    this.sending = true;
    this.validate();
    try {
      if (this.ctx.tryDirectSampleFeedback && !askModel && !directDispatch) {
        const directRes = await this.ctx.tryDirectSampleFeedback({
          text,
          targetProjectId: projectId,
          askModel,
          directDispatch: false,
        });
        if (this.ctx.signal.aborted) return;
        if (directRes.handled) {
          this.pending = undefined;
          if (this.text.value.trim() === text) this.text.value = '';
          if (directRes.acknowledged) this.ctx.acknowledged();
          return;
        }
      }
      const result = await this.ctx.client.postStewardMessage(p,this.ctx.signal);
      if (this.ctx.signal.aborted) return;
      this.pending = undefined;
      if (this.text.value.trim() === text) this.text.value='';
      if (this.active && this.settings?.version===s.version) {
        this.historyRevision++;
        if (result.acknowledged === true) this.ctx.acknowledged();
        this.messages = [...this.messages.filter(m=>m.seq!==result.seq),result].sort((a,b)=>a.seq-b.seq);
        this.renderMessages();
        if (result.dispatches?.length) {
          void this.refreshLog();
          void this.refresh('mandates');
        }
        const reader = this.history.parentElement!;
        reader.scrollTop = reader.scrollHeight;
      }
    } catch (e) {
      const status=(e as {status?: number}).status;
      if (status && status<500) this.pending = undefined;
      if (!this.ctx.signal.aborted) this.warn(errorText(e));
    } finally {
      this.sending = false;
      this.ask.checked = false;
      this.direct.checked = false;
      this.validate();
    }
  }

  private async dispatch(button: HTMLButtonElement) {
    const s = this.settings;
    if (!this.active || !s || !this.ctx.dispatch || button.disabled) return;
    const projectId = button.dataset.dispatchProject!, clientMessageId = button.dataset.message!;
    const forceNew = button.hasAttribute('data-repeat');
    const identity = JSON.stringify([clientMessageId,projectId,s.version,forceNew]);
    const requestId = this.dispatchIds.get(identity) ?? crypto.randomUUID();
    this.dispatchIds.set(identity,requestId);
    button.disabled = true;
    this.warn('');
    try {
      const result = await this.ctx.client.dispatchSteward({requestId,version:s.version,projectId,clientMessageId,forceNew},this.ctx.signal);
      this.dispatchIds.delete(identity);
      if (this.ctx.signal.aborted || this.settings?.version !== s.version || !this.active) return;
      const msg = this.messages.find(m => m.clientMessageId === clientMessageId);
      if (msg) msg.dispatches = [result,...(msg.dispatches ?? []).filter(d => d.actionKey !== result.actionKey)];
      this.renderMessages();
      if (result.acknowledged === true) this.ctx.acknowledged();
      await this.refresh('dispatches');
      await this.refresh('mandates');
    } catch (e) {
      if (!this.ctx.signal.aborted && this.settings?.version === s.version) this.warn(errorText(e));
    } finally {
      button.disabled = false;
    }
  }

  private async refreshLog() {
    if (!this.ctx.dispatch || !this.active || !this.settings?.enabled) return;
    const rev = ++this.dispatchRevision;
    try {
      const {items} = await this.ctx.client.stewardDispatches(this.ctx.signal);
      if (rev !== this.dispatchRevision || this.ctx.signal.aborted) return;
      const waiting = items.filter(d => d.state==='queued' || d.state==='pending');
      this.dispatchLog.hidden = !waiting.length;
      patchHtml(this.dispatchLog, waiting.length ? '<h3>等待派发</h3>'+waiting.map(d =>
        `<div class="steward-dispatch" data-patch-key="${esc(d.actionKey)}">${esc(this.names.get(d.projectId))} · ${esc(d.title)} · ${dispatchStates[d.state]}</div>`).join('') : '');
      // Keep previously paged-in turns current, not just the latest page.
      for (const m of this.messages) {
        const recent = items.filter(d => d.clientMessageId === m.clientMessageId);
        if (recent.length) m.dispatches = [...recent,...(m.dispatches ?? []).filter(d => !recent.some(r => r.actionKey === d.actionKey))];
      }
      this.renderMessages();
    } catch (e) {
      if (rev === this.dispatchRevision && !this.ctx.signal.aborted) this.warn(errorText(e));
    }
  }

  async refresh(area:'messages'|'mandates'|'evidence'|'dispatches', earlier = false) {
    if (!this.settings?.enabled || this.ctx.signal.aborted) return;
    if (area === 'dispatches') {
      if (this.ctx.dispatch) await Promise.all([this.refreshLog(),this.refresh('messages')]);
      return;
    }
    const {client, signal} = this.ctx;
    const gen = this.generation;
    try {
      if (area==='messages' && this.ctx.messages && this.active) {
        const rev=++this.historyRevision;
        const page=await client.stewardMessages(signal,earlier ? this.before : undefined);
        if (signal.aborted || gen!==this.generation || rev!==this.historyRevision) return;
        const reader=this.history.parentElement!;
        const distance=reader.scrollHeight-reader.scrollTop;
        const merged=new Map(this.messages.map(m=>[m.seq,m]));
        for (const m of page.items) merged.set(m.seq,m);
        this.messages = [...merged.values()].sort((a,b)=>a.seq-b.seq);
        if (earlier || this.messages.length<=page.items.length) this.before = page.before;
        this.renderMessages();
        if (earlier) reader.scrollTop=reader.scrollHeight-distance;
      }
      if ((area==='mandates' || area==='evidence') && this.ctx.mandates) {
        if (area==='evidence') {
          this.liveVerdicts.clear();
          this.ctx.onEvidenceChanged?.();
        }
        const rev=++this.mandateRevision;
        const page = this.settings.manageProjectIds?.length ? await client.stewardMandates(signal) : {items:[]};
        if (signal.aborted || gen!==this.generation || rev!==this.mandateRevision) return;
        const worseServerVerdicts = new Set(['failed', 'stale', 'check_changed', 'cannot_auto_accept', 'running']);
        const mergedItems = page.items.map(m => {
          const live = this.liveVerdicts.get(m.id);
          const serverVerdict = m.verification?.verdict;
          // 仅在抽屉当前保持打开、且服务端未报告更差结论时，才沿用本轮抽屉的实时核对结论；
          // 抽屉收起、离开管家或收到证据变更后一律以服务端真实列表为准，绝不把旧「实测通过」盖在变更后的状态上。
          if (live && live.epoch === m.epoch && live.revision === m.revision
            && !m.verification?.running && (!serverVerdict || !worseServerVerdicts.has(serverVerdict))) {
            return { ...m, verification: { verdict: live.verdict, oneLineSummary: live.oneLineSummary, checkedAt: live.checkedAt } };
          }
          if (live) this.liveVerdicts.delete(m.id);
          return m;
        });
        const metaKey = (list: StewardMandate[]) => JSON.stringify(list.map(({ verification: _v, rework: _r, ...rest }) => rest));
        const metaChanged = metaKey(this.mandates) !== metaKey(mergedItems);
        const fullChanged = JSON.stringify(this.mandates) !== JSON.stringify(mergedItems);
        this.mandates = mergedItems;
        this.ctx.onMandatesUpdated?.(mergedItems.map(m => m.id));
        this.tracking.hidden = !this.active || !mergedItems.length;
        if (metaChanged || !this.tracking.childElementCount) {
          this.renderMandates();
        } else if (fullChanged) {
          // 仅核验或返工结论变化时就地更新文字，避免重建 DOM 折叠正在编辑的约定 <details>。
          for (const m of mergedItems) {
            const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(m.id) : m.id.replace(/["\\]/g, '\\$&');
            const line = this.tracking.querySelector<HTMLElement>(`[data-patch-key="${escaped}"] [data-verdict-line]`);
            if (line) {
              line.textContent = m.verification?.oneLineSummary ?? '尚未核验 · 点「验收依据」核对当前版本';
              line.dataset.verdict = m.verification?.verdict ?? 'unverified';
            }
            const rwLine = this.tracking.querySelector<HTMLElement>(`[data-patch-key="${escaped}"] [data-rework-line]`);
            if (rwLine) {
              const text = this.formatReworkLine(m);
              rwLine.hidden = !text;
              rwLine.textContent = text;
            }
          }
        }
        if (metaChanged) this.ctx.header();
      }
    } catch (e) {
      if (!signal.aborted && gen===this.generation && this.active) this.warn(errorText(e));
    }
  }

  private dispatchLine(m: StewardMessage, part: StewardMessage['draft']['parts'][number]): string {
    if (!this.ctx.dispatch || part.kind !== 'draft') return '';
    const id = part.projectId;
    const d: StewardDispatch | undefined = m.dispatches?.find(x => x.projectId === id);
    const allowed = this.settings?.dispatchProjectIds?.includes(id);
    const state = d?.reusedState ?? d?.state;
    const maySend = m.state !== 'pending' && allowed && (part.manualDispatch || part.dispatchable)
      && (!d || d.completed || ['failed','cancelled','blocked'].includes(state!));
    const action = maySend ? `<button type="button" data-dispatch-project="${esc(id)}" data-message="${esc(m.clientMessageId)}"
      ${d?.completed ? 'data-repeat' : ''}>${d?.completed ? '再派一次' : '派发'}</button>` : '';
    const link = d?.workItemId ? ` · <button type="button" data-steward-source="${esc(d.workItemId)}">到原会话</button>` : '';
    const reused = d?.reusedState && d.reusedState !== 'dispatched' ? ' · '+dispatchStates[d.reusedState] : '';
    const label = d ? dispatchStates[d.state]+reused+(d.reason ? ' · '+d.reason : '')
      : !allowed ? '未授权派发'
      : part.dispatchBlockReason ?? (!part.dispatchable ? '历史草稿 · 请重新交代' : '待确认');
    return `<div class="steward-dispatch" data-state="${d?.state ?? 'draft'}">${esc(this.names.get(id) ?? id)} · ${esc(label)}${link}${action}</div>`;
  }

  private renderMessages() {
    this.history.hidden=!this.messages.length;
    const older=this.before ? '<button data-earlier type="button">查看更早的对话</button>' : '';
    patchHtml(this.history,older+this.messages.map(m=>{
      const {draft:d}=m;
      const dispatch = d.parts.map(p=>this.dispatchLine(m,p)).join('');
      const parts=d.parts.map(p=>'<li>'+esc(this.names.get(p.projectId) ?? p.projectId)+' · '+(m.dispatches?.some(r=>r.projectId===p.projectId) ? '委托原话' : kinds[p.kind])+'<p>'+esc(p.source)+'</p></li>').join('');
      const common = d.shared.length ? '<div class="steward-line">共同约束</div><p>'+esc(d.shared.join(''))+'</p>' : '';
      const unresolved = d.unassigned?.length ? '<div class="steward-line">未分配给项目</div><p>'+esc(d.unassigned.join(''))+'</p>' : '';
      const split = parts || common || unresolved
        ? '<details><summary>按项目查看原话</summary>'+(parts ? '<ul>'+parts+'</ul>' : '')+common+unresolved+'</details>' : '';
      return '<div class="steward-turn" data-patch-key="msg-'+m.seq+'"><div class="steward-line">你 · '+esc(clock(m.createdAt))+'</div><p>'+esc(m.text)
        +'</p><div class="steward-line">'+esc(this.settings?.displayName)+(m.dispatches?.length ? '</div>'
          : ' · '+kinds[d.kind]+'（推断）</div><p>'+esc(d.inference)+'</p>')+dispatch+split
        +(status[m.state] ? '<div class="steward-line">'+status[m.state]+'</div>' : '')+(m.reply ? '<p>'+esc(m.reply)+'</p>' : '')+'</div>';
    }).join(''));
  }

  clearLiveVerdict(mandateId: string) {
    if (!this.liveVerdicts.delete(mandateId)) return;
    const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(mandateId) : mandateId.replace(/["\\]/g, '\\$&');
    const line = this.tracking.querySelector<HTMLElement>(`[data-patch-key="${escaped}"] [data-verdict-line]`);
    if (line && line.dataset.verdict === 'verified') {
      line.textContent = '上次核验（当前版本未核对，点「验收依据」实时核对）';
      line.dataset.verdict = 'unverified';
    }
    if (this.active && this.settings?.enabled) void this.refresh('mandates');
  }

  syncVerdict(mandateId: string, verdict: string, oneLineSummary: string, checkedAt: string) {
    const idx = this.mandates.findIndex(m => m.id === mandateId);
    if (idx >= 0) {
      const m = this.mandates[idx]!;
      this.liveVerdicts.set(mandateId, { verdict, oneLineSummary, checkedAt, epoch: m.epoch, revision: m.revision });
      this.mandates[idx] = {
        ...m,
        verification: { verdict, oneLineSummary, checkedAt, ...(verdict === 'running' ? { running: true } : {}) },
      };
    }
    const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(mandateId) : mandateId.replace(/["\\]/g, '\\$&');
    const line = this.tracking.querySelector<HTMLElement>(`[data-patch-key="${escaped}"] [data-verdict-line]`);
    if (line) {
      line.textContent = oneLineSummary;
      line.dataset.verdict = verdict;
    }
  }

  private formatReworkLine(m: StewardMandate): string {
    const rw = m.rework;
    if (!rw) return '';
    if (rw.status === 'reworking') return `定向返工进行中（${rw.usedAttempts}/${rw.maxAttempts}）`;
    if (rw.status === 'stopped_same_failure' || rw.status === 'stopped_max_attempts') {
      return rw.recommendation;
    }
    return '';
  }

  private renderMandates() {
    patchHtml(this.tracking,'<h3>正在托管</h3>'+this.mandates.map(m=>{
      const button=(action:StewardControl['action'])=>'<button type="button" data-id="'+esc(m.id)+'" data-control="'+action+'">'+controlNames[action]+'</button>';
      const evidenceBtn = this.ctx.evidence
        ? '<button type="button" data-open-evidence="'+esc(m.id)+'">验收依据</button>' : '';
      const verdictLine = this.ctx.evidence
        ? '<div class="steward-verdict-line" data-verdict-line data-verdict="'+esc(m.verification?.verdict ?? 'unverified')+'">'+esc(m.verification?.oneLineSummary ?? '尚未核验 · 点「验收依据」核对当前版本')+'</div>' : '';
      const rwText = this.formatReworkLine(m);
      const reworkLine = this.ctx.evidence
        ? '<div class="steward-rework-line" data-rework-line'+(rwText?'':' hidden')+'>'+esc(rwText)+'</div>' : '';
      return '<div class="steward-contract" data-patch-key="'+esc(m.id)+'"><div><button data-steward-source="'+esc(m.workItemId)+'">'+esc(this.names.get(m.projectId))+' · '+esc(m.title)+'</button>'
        +'<span>'+(m.state==='tracking'?(m.dispatchKey?'已派发':'仅跟踪'):esc(m.reason)+' · 已暂停')+'</span></div><div>'
        +evidenceBtn+button(m.state==='tracking'?'pause':'resume')+button('release')+'</div>'
        +verdictLine+reworkLine
        +'<details><summary>跟踪约定 · 第 '+m.revision+' 版</summary><textarea maxlength="10000" aria-label="跟踪要求">'+esc(m.original)+'</textarea>'+button('revise')+'</details></div>';
    }).join(''));
  }

  menu(item: CockpitItem): string {
    const s = this.settings;
    if (!s || !this.ctx.mandates || item.workItem.parentWorkItemId || item.workItem.archivedAt
      || item.stage.status==='completed' || item.session.state==='accepted') return '';
    const m=this.mandates.find(m=>m.workItemId===item.workItem.id);
    if (!m && (item.session.state==='elsewhere' || !item.stage.attempts)) return '';
    const action = (name: string, label: string) => '<button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-steward-action="'+name+'"'
      +(this.busy?' disabled':'')+'>'+mark(s.iconId)+'<span>'+esc(label)+'</span></button>';
    if (!m) return action('bind','交给'+s.displayName+' · 仅跟踪');
    return action(m.state==='tracking'?'pause':'resume',m.state==='tracking'?'暂停托管':'恢复托管')+action('release','我来接手');
  }

  badge(id: string) {
    return this.mandates.find(m=>m.workItemId===id)?.state ?? '';
  }

  async act(item: CockpitItem, action: string) {
    const s=this.settings;
    if (this.busy || !s || !this.ctx.mandates) return;
    const m=this.mandates.find(m=>m.workItemId===item.workItem.id);
    if (action==='bind') {
      if (m) return;
      if (!s.manageProjectIds?.includes(item.workItem.projectId)) return this.ctx.scope();
      const { sessionSource, goal, title } = item.workItem;
      // The core-generated handoff brief is context, not the user's instruction.
      const original = (sessionSource ? sessionSource.instruction : goal)?.trim() || title;
      await this.apply(()=>this.ctx.client.bindSteward({requestId:crypto.randomUUID(),version:s.version,
        workItemId:item.workItem.id,stageId:item.stage.id,attempt:item.stage.attempts,original},this.ctx.signal));
    } else if (m && (action==='pause' || action==='resume' || action==='release')) await this.change(m,action);
  }

  private async change(m: StewardMandate, action: StewardControl['action'], original?:string) {
    await this.apply(()=>this.ctx.client.controlSteward(m.id,{action,requestId:crypto.randomUUID(),epoch:m.epoch,
      revision:m.revision,original},this.ctx.signal));
  }

  private async apply(work:()=>Promise<StewardMandate>) {
    if (this.busy) return;
    this.busy=true;
    this.warn('');
    try {
      const saved = await work();
      if (this.active && !this.ctx.signal.aborted && saved.acknowledged === true) this.ctx.acknowledged();
    } catch (e) {
      if (!this.ctx.signal.aborted) this.active ? this.warn(errorText(e)) : this.ctx.error(errorText(e));
    } finally {
      this.busy=false;
      await this.refresh('mandates');
      if (!this.ctx.signal.aborted) this.ctx.header();
    }
  }
}
