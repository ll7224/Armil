import type { StewardAcceptanceView, StewardEvidenceRefContent, StewardEvidenceReport, StewardReworkView } from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { loadWorkbenchWidthPct } from '../../workbench.js';
import { clock, esc, patchHtml } from '../dom.js';

interface EvidenceContext {
  pane: HTMLElement;
  shell: HTMLElement;
  client: CoreClient;
  reworkEnabled?: boolean;
  acceptEnabled?: boolean;
  signal: AbortSignal;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus?: (mandateId: string) => void;
  onJumpRound: (workItemId: string, roundNumber?: number) => void;
  onRefreshed: () => void;
  onReportLoaded?: (report: StewardEvidenceReport) => void;
  onReportCleared?: (mandateId: string) => void;
}

const verdictLabels: Record<string, string> = {
  verified: '实测通过 · 待你验收',
  passed_in_process: '实测通过 · 同进程不可代验',
  failed: '实测失败',
  incomplete: '证据不完整',
  check_changed: '检查文件已变化',
  stale: '旧证据已过期',
  unverified: '未验证',
  cannot_auto_accept: '不能自动验收',
  running: '检查运行中',
};

const reqStatusLabels: Record<string, string> = {
  verified: '实测通过',
  passed_in_process: '同进程通过',
  failed: '失败',
  check_changed: '检查已变化',
  stale: '已过期',
  unverified: '未验证',
  cannot_auto_accept: '需人工确认',
};

const shortHash = (h?: string) => !h ? '不可得' : h.startsWith('fs:') ? h.slice(0, 11) : h.slice(0, 8);

export class StewardEvidenceDrawer {
  private openMandateId?: string;
  private report?: StewardEvidenceReport;
  private reworkView?: StewardReworkView;
  private reworkError = '';
  private acceptView?: StewardAcceptanceView;
  private acceptError = '';
  private loading = false;
  private verifying = false;
  private reworking = false;
  private accepting = false;
  private error = '';
  private fetchAbort?: AbortController;
  private verifyAbort?: AbortController;
  private reworkAbort?: AbortController;
  private acceptAbort?: AbortController;
  private refAbort?: AbortController;
  private refContent?: StewardEvidenceRefContent;
  private refLoadingId?: string;
  private lastHtml = '';

  constructor(private readonly ctx: EvidenceContext) {
    ctx.shell.style.setProperty('--workbench-w', `${loadWorkbenchWidthPct()}%`);
    ctx.pane.addEventListener('click', e => {
      e.stopPropagation();
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn) return;
      if (btn.hasAttribute('data-evidence-close')) {
        this.close(true);
      } else if (btn.hasAttribute('data-evidence-refresh') && this.openMandateId) {
        void this.load(this.openMandateId, true);
      } else if (btn.hasAttribute('data-evidence-run') && this.report) {
        void this.runVerify(btn.dataset.checkId || undefined);
      } else if (btn.hasAttribute('data-evidence-rework') && this.report) {
        void this.runRework();
      } else if (btn.hasAttribute('data-evidence-accept') && this.report) {
        void this.runAccept();
      } else if (btn.hasAttribute('data-evidence-jump') && this.report) {
        const round = Number(btn.dataset.round || 0);
        this.ctx.onJumpRound(this.report.delivery.workItemId, round > 0 ? round : undefined);
      } else if (btn.dataset.openRef) {
        void this.loadRef(btn.dataset.openRef);
      } else if (btn.hasAttribute('data-ref-close')) {
        this.refContent = undefined;
        this.refLoadingId = undefined;
        this.render();
      }
    }, { signal: ctx.signal });
  }

  isOpen(): boolean {
    return Boolean(this.openMandateId);
  }

  currentMandateId(): string | undefined {
    return this.openMandateId;
  }

  open(mandateId: string): void {
    const prev = this.openMandateId;
    const wasOpen = this.isOpen();
    this.fetchAbort?.abort();
    this.verifyAbort?.abort();
    this.reworkAbort?.abort();
    this.acceptAbort?.abort();
    this.refAbort?.abort();
    this.openMandateId = mandateId;
    this.report = undefined;
    this.reworkView = undefined;
    this.reworkError = '';
    this.acceptView = undefined;
    this.acceptError = '';
    this.verifying = false;
    this.reworking = false;
    this.accepting = false;
    this.error = '';
    this.refContent = undefined;
    this.refLoadingId = undefined;
    if (prev && prev !== mandateId) this.ctx.onReportCleared?.(prev);
    this.ctx.pane.hidden = false;
    this.ctx.shell.classList.add('is-evidence-open');
    if (!wasOpen) this.ctx.onOpenChange(true);
    this.render();
    void this.load(mandateId);
  }

  close(restoreFocus = false): string | undefined {
    const prev = this.openMandateId;
    if (!prev) return undefined;
    this.openMandateId = undefined;
    this.report = undefined;
    this.reworkView = undefined;
    this.reworkError = '';
    this.acceptView = undefined;
    this.acceptError = '';
    this.error = '';
    this.loading = false;
    this.verifying = false;
    this.reworking = false;
    this.accepting = false;
    this.refContent = undefined;
    this.refLoadingId = undefined;
    this.fetchAbort?.abort();
    this.verifyAbort?.abort();
    this.reworkAbort?.abort();
    this.acceptAbort?.abort();
    this.refAbort?.abort();
    this.ctx.pane.hidden = true;
    this.ctx.shell.classList.remove('is-evidence-open');
    this.ctx.pane.replaceChildren();
    this.lastHtml = '';
    this.ctx.onReportCleared?.(prev);
    this.ctx.onOpenChange(false);
    if (restoreFocus) this.ctx.onRestoreFocus?.(prev);
    return restoreFocus ? prev : undefined;
  }

  refreshIfOpen(): void {
    if (this.openMandateId) void this.load(this.openMandateId);
  }

  private async load(mandateId: string, fresh = false, retried = false): Promise<void> {
    this.fetchAbort?.abort();
    const abort = this.fetchAbort = new AbortController();
    this.loading = true;
    this.error = '';
    this.reworkError = '';
    this.acceptError = '';
    this.render();
    try {
      let rwErr = '';
      let accErr = '';
      const [data, rw, acc] = await Promise.all([
        this.ctx.client.stewardEvidence(mandateId, abort.signal, fresh),
        this.ctx.reworkEnabled
          ? this.ctx.client.stewardRework(mandateId, abort.signal).catch(err => {
            rwErr = err instanceof Error ? err.message : '无法读取定向返工状态';
            return undefined;
          })
          : Promise.resolve(undefined),
        this.ctx.acceptEnabled
          ? this.ctx.client.stewardMandateAcceptance(mandateId, abort.signal).catch(err => {
            accErr = err instanceof Error ? err.message : '无法读取自主验收状态';
            return undefined;
          })
          : Promise.resolve(undefined),
      ]);
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== mandateId) return;
      // 严禁把不同代次/版本的报告与返工/代验区混显：发现代次不一致时仅重拉一次对齐，仍不一致则丢弃旧视图并提示
      const rwMismatch = Boolean(rw && (rw.mandateEpoch !== data.mandate.epoch || rw.mandateRevision !== data.mandate.revision));
      const accMismatch = Boolean(acc && (acc.mandateEpoch !== data.mandate.epoch || acc.mandateRevision !== data.mandate.revision));
      if (rwMismatch || accMismatch) {
        if (!retried) {
          void this.load(mandateId, true, true);
          return;
        }
        if (rwMismatch) {
          this.reworkView = undefined;
          this.reworkError = '托管代次或约定版本刚刚发生变化，请点击「重新核对」同步最新返工状态';
        } else {
          this.reworkView = rw;
          this.reworkError = rwErr;
        }
        if (accMismatch) {
          this.acceptView = undefined;
          this.acceptError = '托管代次或约定版本刚刚发生变化，请点击「重新核对」同步最新代验状态';
        } else {
          this.acceptView = acc;
          this.acceptError = accErr;
        }
      } else {
        this.reworkView = rw;
        this.reworkError = rwErr;
        this.acceptView = acc;
        this.acceptError = accErr;
      }
      this.report = data;
      this.loading = false;
      this.ctx.onReportLoaded?.(data);
      if (fresh) this.ctx.onRefreshed();
      this.render();
    } catch (e) {
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== mandateId) return;
      this.report = undefined;
      this.reworkView = undefined;
      this.reworkError = '';
      this.acceptView = undefined;
      this.acceptError = '';
      this.loading = false;
      this.error = e instanceof Error ? e.message : '无法获取验收依据，请重试';
      this.ctx.onReportCleared?.(mandateId);
      this.render();
    }
  }

  private async runVerify(checkId?: string): Promise<void> {
    const r = this.report;
    if (!r || this.verifying || this.openMandateId !== r.mandate.id) return;
    this.verifying = true;
    this.error = '';
    this.verifyAbort?.abort();
    const abort = this.verifyAbort = new AbortController();
    this.render();
    try {
      await this.ctx.client.verifyStewardMandate(r.mandate.id, {
        requestId: crypto.randomUUID(),
        epoch: r.mandate.epoch,
        revision: r.mandate.revision,
        ...(checkId ? { checkId } : {}),
      }, abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.ctx.onRefreshed();
      await this.load(r.mandate.id);
    } catch (e) {
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.error = e instanceof Error ? e.message : '无法启动受信检查';
      this.render();
    } finally {
      if (this.verifyAbort === abort) {
        this.verifyAbort = undefined;
        this.verifying = false;
        if (!this.ctx.signal.aborted && this.openMandateId) this.render();
      }
    }
  }

  private async runRework(): Promise<void> {
    const r = this.report;
    if (!r || !this.ctx.reworkEnabled || this.reworking || this.openMandateId !== r.mandate.id) return;
    this.reworking = true;
    this.error = '';
    this.reworkAbort?.abort();
    const abort = this.reworkAbort = new AbortController();
    this.render();
    try {
      const res = await this.ctx.client.triggerStewardRework(r.mandate.id, {
        requestId: crypto.randomUUID(),
        epoch: r.mandate.epoch,
        revision: r.mandate.revision,
      }, abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.reworkView = res.view;
      const cancelledMsg = !res.dispatched && res.rework?.state === 'cancelled'
        ? (res.rework.error || '本次返工已被取消，请核对最新状态后重试')
        : '';
      this.ctx.onRefreshed();
      await this.load(r.mandate.id);
      if (cancelledMsg && !abort.signal.aborted && !this.ctx.signal.aborted && this.openMandateId === r.mandate.id) {
        this.error = cancelledMsg;
        this.render();
      }
    } catch (e) {
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.error = e instanceof Error ? e.message : '无法触发定向返工';
      this.render();
    } finally {
      if (this.reworkAbort === abort) {
        this.reworkAbort = undefined;
        this.reworking = false;
        if (!this.ctx.signal.aborted && this.openMandateId) this.render();
      }
    }
  }

  private async runAccept(): Promise<void> {
    const r = this.report;
    if (!r || !this.ctx.acceptEnabled || this.accepting || this.openMandateId !== r.mandate.id) return;
    this.accepting = true;
    this.error = '';
    this.acceptAbort?.abort();
    const abort = this.acceptAbort = new AbortController();
    this.render();
    try {
      const res = await this.ctx.client.acceptStewardMandate(r.mandate.id, {
        requestId: crypto.randomUUID(),
        epoch: r.mandate.epoch,
        revision: r.mandate.revision,
      }, abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.acceptView = res.view;
      this.ctx.onRefreshed();
      await this.load(r.mandate.id, true);
    } catch (e) {
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== r.mandate.id) return;
      this.error = e instanceof Error ? e.message : '无法执行管家代验';
      this.render();
    } finally {
      if (this.acceptAbort === abort) {
        this.acceptAbort = undefined;
        this.accepting = false;
        if (!this.ctx.signal.aborted && this.openMandateId) this.render();
      }
    }
  }

  private async loadRef(refId: string): Promise<void> {
    const targetMandateId = this.openMandateId;
    if (!targetMandateId) return;
    this.refAbort?.abort();
    const abort = this.refAbort = new AbortController();
    this.refLoadingId = refId;
    this.render();
    try {
      const content = await this.ctx.client.stewardEvidenceRef(refId, abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== targetMandateId) return;
      this.refLoadingId = undefined;
      this.refContent = content;
      this.render();
    } catch (e) {
      if (abort.signal.aborted || this.ctx.signal.aborted || this.openMandateId !== targetMandateId) return;
      this.refLoadingId = undefined;
      this.refContent = {
        refId, kind: 'receipt', label: '证据引用', artifactVersion: '',
        available: false, reason: e instanceof Error ? e.message : '无法读取该证据引用',
      };
      this.render();
    }
  }

  private render(): void {
    if (!this.openMandateId) return;
    const r = this.report;
    const header = `<header class="steward-ev-head">
      <span class="steward-ev-title">验收依据</span>
      <button type="button" data-evidence-refresh${this.loading ? ' disabled' : ''}>重新核对</button>
      <button type="button" data-evidence-close aria-label="收起验收依据" title="收起 (Esc)">×</button>
    </header>`;

    let body = '';
    if (!r && this.loading) {
      body = '<div class="steward-ev-body"><p class="steward-line">正在核对当前工作区与受信回执…</p></div>';
    } else if (!r) {
      body = `<div class="steward-ev-body"><p class="steward-ev-error">${esc(this.error || '暂无验收依据')}</p></div>`;
    } else {
      const busyAction = this.verifying || this.reworking || this.accepting;
      const canRun = r.mandate.state === 'tracking' && r.checks.length > 0 && !busyAction && r.verdict !== 'running';
      const roundLabel = r.delivery.roundNumber > 0 ? `到原会话 · 第 ${r.delivery.roundNumber} 轮` : '到原会话';
      const gapsHtml = r.gaps.length
        ? `<section class="steward-ev-alert" data-ev-gaps><h4>未满足与缺口</h4><ul>${r.gaps.map(g => `<li>${esc(g)}</li>`).join('')}</ul></section>`
        : '';
      const risksHtml = r.risks.length
        ? `<section class="steward-ev-risks" data-ev-risks><h4>边界与风险提示</h4><ul>${r.risks.map(x => `<li>${esc(x)}</li>`).join('')}</ul></section>`
        : '';
      const reqsHtml = r.requirements.length
        ? `<section class="steward-ev-section"><h4>逐条要求 · 第 ${r.mandate.revision} 版约定</h4><ul class="steward-ev-reqs">${r.requirements.map(req =>
          `<li data-req-status="${esc(req.status)}"><div class="steward-ev-row"><strong>${esc(req.label)}</strong><span class="steward-ev-pill" data-tone="${esc(req.status)}">${esc(reqStatusLabels[req.status] ?? req.status)}</span></div><p>${esc(req.detail)}</p></li>`
        ).join('')}</ul></section>`
        : '';

      const selfReportsHtml = r.delivery.collaboration.selfReportedTests.length
        ? `<div class="steward-ev-sub"><strong>AI 自述测试（仅作参考，不作通过依据）</strong><ul>${r.delivery.collaboration.selfReportedTests.map(t =>
          `<li><code>${esc(t.command)}</code> · 自述${t.passed ? '通过' : '失败'}${t.summary ? '：' + esc(t.summary) : ''}</li>`
        ).join('')}</ul></div>`
        : '';

      const deliveryHtml = `<section class="steward-ev-section"><h4>执行交卷与版本</h4><dl class="steward-ev-dl">
        <dt>工作区</dt><dd>${esc(r.delivery.worktreeLabel)}</dd>
        <dt>尝试 / 轮次</dt><dd>第 ${r.delivery.attempt} 次尝试 · 第 ${r.delivery.roundNumber} 轮（${esc(r.delivery.sessionState)}）</dd>
        <dt>当前成果版本</dt><dd><code>${esc(shortHash(r.delivery.artifactVersion))}</code></dd>
        <dt>忽略目录说明</dt><dd>${esc(r.delivery.ignoredNotice)}</dd>
        ${r.delivery.collaboration.active ? `<dt>协作复核</dt><dd>${r.delivery.collaboration.reviewCompleted}/${r.delivery.collaboration.reviewRequired}${r.delivery.collaboration.deliveryGap ? ' · ' + esc(r.delivery.collaboration.deliveryGap) : ''}</dd>` : ''}
      </dl>${selfReportsHtml}</section>`;

      const historyHtml = r.history.length
        ? `<section class="steward-ev-section"><h4>受信执行回执记录</h4>${r.history.map(h => {
          const refsHtml = h.refs.length
            ? `<div class="steward-ev-refs">${h.refs.map(ref =>
              `<button type="button" data-open-ref="${esc(ref.refId)}"${this.refLoadingId === ref.refId ? ' disabled' : ''}>${esc(ref.label)}</button>`
            ).join('')}</div>`
            : '';
          const staleText = h.currentStatus === 'stale' ? `<p class="steward-ev-stale">当前已失效：${esc(h.staleReasons.join('；'))}</p>` : '';
          return `<article class="steward-ev-receipt" data-ev-current="${esc(h.currentStatus)}">
            <div class="steward-ev-row"><strong>${esc(h.checkName)} · 第 ${h.checkDefinitionVersion} 版</strong>
              <span>${esc(verdictLabels[h.recordedVerdict] ?? h.recordedVerdict)} · ${h.currentStatus === 'valid' ? '当前有效' : h.currentStatus === 'running' ? '运行中' : '已过期'}</span></div>
            <p>${esc(h.summary)}</p>
            <div class="steward-line">原版本 <code>${esc(shortHash(h.artifactVersion))}</code> · 约定 v${h.mandateRevision} · 尝试 #${h.attempt} 第 ${h.roundNumber} 轮 · ${esc(clock(h.finishedAt ?? h.createdAt))} · 通过 ${h.passedCount} / 失败 ${h.failedCount} / 跳过 ${h.skippedCount}</div>
            ${staleText}${refsHtml}
          </article>`;
        }).join('')}</section>`
        : '<section class="steward-ev-section"><h4>受信执行回执记录</h4><p class="steward-line">尚未运行受信检查。</p></section>';

      const refDisplay = (() => {
        if (!this.refContent?.available || this.refContent.content === undefined) return '';
        if (this.refContent.kind !== 'receipt') return this.refContent.content;
        try { return JSON.stringify(JSON.parse(this.refContent.content), null, 2); }
        catch { return this.refContent.content; }
      })();
      const refPreviewHtml = this.refContent
        ? `<section class="steward-ev-refbox" data-ev-refbox>
            <div class="steward-ev-row"><strong>${esc(this.refContent.label)}</strong><button type="button" data-ref-close>关闭</button></div>
            <div class="steward-line">版本 <code>${esc(shortHash(this.refContent.artifactVersion))}</code>${this.refContent.sha256 ? ' · SHA ' + esc(this.refContent.sha256.slice(0, 10)) : ''}</div>
            ${this.refContent.available && this.refContent.content !== undefined
              ? `<pre><code>${esc(refDisplay)}</code></pre>`
              : `<p class="steward-ev-error">${esc(this.refContent.reason || '该证据引用不可用')}</p>`}
          </section>`
        : '';

      const defaultCheck = r.checks.find(c => !c.latest || c.latest.currentStatus !== 'valid' || c.latest.recordedVerdict !== 'verified') ?? r.checks[0];
      const multiChecksHtml = r.checks.length > 1
        ? `<section class="steward-ev-section"><h4>已固定受信检查（${r.checks.length} 项）</h4><ul class="steward-ev-reqs">${r.checks.map(c =>
          `<li><div class="steward-ev-row"><strong>${esc(c.check.name)}</strong><button type="button" data-evidence-run data-check-id="${esc(c.check.id)}"${canRun ? '' : ' disabled'}>运行此检查</button></div></li>`
        ).join('')}</ul></section>`
        : '';

      const reworkHtml = (() => {
        const rw = this.reworkView;
        if (!this.ctx.reworkEnabled) return '';
        if (!rw) {
          return this.reworkError
            ? `<section class="steward-ev-rework" data-ev-rework data-rework-status="error"><p class="steward-ev-error">${esc(this.reworkError)}</p></section>`
            : '';
        }
        const statusTitle: Record<string, string> = {
          idle: rw.nextMode === 'supplement_evidence' ? '可定向补证' : '可定向修复',
          needs_verification: '需先核验当前版本',
          reworking: '定向返工进行中',
          ready_for_accept: '已达标 · 无需返工',
          stopped_same_failure: '已止损（连续相同失败无新证据）',
          stopped_max_attempts: `已止损（达 ${rw.usedAttempts}/${rw.maxAttempts} 次上限）`,
          blocked: '暂不自动返工',
        };
        const btnLabel = this.reworking
          ? '正在发送定向要求…'
          : rw.nextMode === 'supplement_evidence'
            ? `仅补缺项（${rw.usedAttempts + 1}/${rw.maxAttempts}）`
            : `退回原会话修复（${rw.usedAttempts + 1}/${rw.maxAttempts}）`;
        const attemptStateLabels: Record<string, string> = {
          pending: '准备中',
          sent: '已发出',
          settled: '已落定',
          cancelled: '已取消',
          failed: '发送失败',
        };
        const attemptsHtml = rw.attemptedActions.length
          ? `<ul class="steward-ev-rework-list">${rw.attemptedActions.map(a =>
            `<li>第 ${a.attemptIndex} 次（${a.mode === 'fix' ? '修复' : '补证'} · ${esc(attemptStateLabels[a.state] ?? a.state)}）：${esc(a.targetSummary)}</li>`,
          ).join('')}</ul>`
          : '';
        return `<section class="steward-ev-rework" data-ev-rework data-rework-status="${esc(rw.status)}">
          <div class="steward-ev-row">
            <strong>定向返工与止损 · ${rw.usedAttempts}/${rw.maxAttempts}</strong>
            <span>${esc(statusTitle[rw.status] ?? rw.status)}</span>
          </div>
          <p>${esc(rw.recommendation)}</p>
          ${attemptsHtml}
          ${rw.canTrigger ? `<div class="steward-ev-actions"><button type="button" data-evidence-rework${busyAction ? ' disabled' : ''}>${esc(btnLabel)}</button></div>` : ''}
        </section>`;
      })();

      const acceptHtml = (() => {
        if (!this.ctx.acceptEnabled) return '';
        const acc = this.acceptView;
        if (!acc) {
          return this.acceptError
            ? `<section class="steward-ev-accept" data-ev-accept data-accept-status="error"><p class="steward-ev-error">${esc(this.acceptError)}</p></section>`
            : '';
        }
        const statusTitle: Record<string, string> = {
          eligible: '满足代验门槛',
          accepting: '已发出验收 · 等待进程退出',
          completed: '管家已验收完成',
          human_accepted: '已由人工验收结案',
          blocked: '需人工验收或暂不可代验',
          failed: '上次验收未落定',
        };
        const preserved = acc.latest?.preservedSummary;
        const preservedHtml = preserved
          ? `<div class="steward-line">已保全成果版本 <code>${esc(shortHash(preserved.artifactVersion))}</code> · 第 ${preserved.attempt} 次尝试第 ${preserved.roundNumber} 轮 · ${preserved.evidenceIds.length} 份黑盒回执${preserved.files.length ? ` · ${preserved.files.length} 个变更文件` : ''}</div>`
          : '';
        return `<section class="steward-ev-accept" data-ev-accept data-accept-status="${esc(acc.status)}">
          <div class="steward-ev-row">
            <strong>授权内自主验收</strong>
            <span>${esc(statusTitle[acc.status] ?? acc.status)}</span>
          </div>
          <p>${esc(acc.detail)}</p>
          ${preservedHtml}
          ${acc.canAccept ? `<div class="steward-ev-actions"><button type="button" class="steward-primary" data-evidence-accept${busyAction ? ' disabled' : ''}>${this.accepting ? '正在保全依据并验收…' : '由管家代验结案'}</button></div>` : ''}
        </section>`;
      })();

      body = `<div class="steward-ev-body" tabindex="0">
        <h3>${esc(r.mandate.title)}</h3>
        <div class="steward-ev-meta">
          <span class="steward-ev-pill" data-tone="${esc(r.verdict)}">${esc(verdictLabels[r.verdict] ?? r.verdict)}</span>
          <span class="steward-line">核对于 ${esc(clock(r.checkedAt))}</span>
        </div>
        <p class="steward-ev-summary">${esc(r.oneLineSummary)}</p>
        ${this.error ? `<p class="steward-ev-error" role="alert">${esc(this.error)}</p>` : ''}
        <div class="steward-ev-actions">
          <button type="button" class="steward-primary" data-evidence-run${defaultCheck ? ` data-check-id="${esc(defaultCheck.check.id)}"` : ''}${canRun ? '' : ' disabled'}>${this.verifying || r.verdict === 'running' ? '检查运行中…' : '运行受信检查'}</button>
          <button type="button" data-evidence-jump data-round="${r.delivery.roundNumber}">${esc(roundLabel)}</button>
        </div>
        <p class="steward-ev-trustnote">点击运行将以你的本机账号运行此工作区代码（不执行 AI 报告中的命令，仅运行已固定的 JS 受信检查）。${this.ctx.acceptEnabled ? '代验仅在授权项目、全黑盒通过且无主观项时可用。' : '本片仅判定，不代验。'}</p>
        ${acceptHtml}${reworkHtml}${gapsHtml}${risksHtml}${reqsHtml}${multiChecksHtml}${deliveryHtml}${refPreviewHtml}${historyHtml}
      </div>`;
    }
    const html = header + body;
    if (html !== this.lastHtml) {
      patchHtml(this.ctx.pane, html);
      this.lastHtml = html;
    }
  }
}
