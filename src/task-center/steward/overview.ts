import { setImmediate as yieldToCore } from 'node:timers/promises';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { LocalStageExecutor } from '../local-executor.js';
import { replayStageKey } from '../session-replay-cache.js';
import type { TaskStore } from '../store.js';
import { classifySession, needsDecision, priority } from './classify.js';
import type { StewardEntry, StewardOverview, StewardSettings } from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

type Projection = { signature: string; entries: StewardEntry[]; children: string[] };

/** Request-driven. Subscriptions only invalidate, never replay logs, schedule work or send notifications. */
export class StewardReader {
  private readonly cache = new Map<string, Projection>();
  private readonly parent = new Map<string, string>();
  private readonly workItemStage = new Map<string, string>();
  private readonly unsubscribe: (() => void)[];
  private revision = 0;
  private disposed = false;
  private scope?: StewardSettings;

  constructor(private readonly store: TaskStore, readonly preferences: StewardPreferences,
    private readonly projects: () => readonly ProjectConfig[], private readonly executor: LocalStageExecutor,
    private readonly coordinator?: DelegationCoordinator) {
    const evictWorkItem = (workItemId?: string) => {
      if (!workItemId) return;
      const item = store.getWorkItem(workItemId, { includeDeleted: true });
      const ownerId = item?.parentWorkItemId ?? workItemId;
      const mapped = this.workItemStage.get(ownerId) ?? store.listPrimaryStageTasksByWorkItemIds([ownerId]).get(ownerId)?.id;
      if (mapped) this.cache.delete(mapped);
    };
    const evictStage = (stageId?: string) => {
      if (!stageId) return;
      const mapped = this.parent.get(stageId);
      if (mapped) {
        this.cache.delete(mapped);
        return;
      }
      if (this.cache.delete(stageId)) return;
      const stage = store.getStageTask(stageId);
      if (stage) evictWorkItem(stage.workItemId);
    };
    let eventSeq = store.latestEventSeq();
    this.unsubscribe = [
      store.onEvents(() => {
        if (this.disposed) return;
        if (this.scope) this.applyScope(this.preferences.read());
        const latest = store.latestEventSeq();
        const oldest = store.oldestEventSeq();
        let bumped = false;
        if (eventSeq > latest) {
          eventSeq = 0;
          this.cache.clear();
          bumped = true;
        } else if (oldest !== undefined && eventSeq < oldest - 1) {
          this.cache.clear();
          bumped = true;
        }
        while (true) {
          const events = store.listEventsAfter(eventSeq, 500);
          if (!events.length) break;
          for (const event of events) {
            eventSeq = event.seq;
            // B4：过滤 steward.*，避免管家内部事件反复抬升 revision 导致侧栏无效重刷
            if (event.type.startsWith('steward.')) continue;
            bumped = true;
            if (event.type === 'stage_task.approval' || event.type === 'stage_task.input' || event.type === 'stage_task.takeover') {
              evictStage(event.payload.stageId);
            } else if (event.type === 'stage_task.updated') {
              evictStage(event.payload.stageTask.id);
            } else if (event.type === 'work_item.updated' || event.type === 'work_item.created') {
              evictWorkItem(event.payload.workItem.id);
            } else if (event.type === 'work_item.archived' || event.type === 'work_item.deleted' || event.type === 'work_item.controlled') {
              evictWorkItem(event.payload.workItemId);
            }
          }
          if (events.length < 500) break;
        }
        if (bumped) this.revision++;
      }),
      executor.subscribeAnySession?.(id => {
        const before = this.cache.size;
        evictStage(id);
        if (this.cache.size !== before) this.revision++;
      }) ?? (() => {}),
    ];
  }

  private reset(): void {
    this.cache.clear();
    this.parent.clear();
    this.workItemStage.clear();
    this.scope = undefined;
  }

  private applyScope(settings: StewardSettings): void {
    const previous = this.scope;
    if (previous?.version === settings.version) return;
    if (!settings.enabled || !settings.projectIds.length) return this.reset();
    // 项目已按 ID 排序。仅改名或换图标也会变更设置版本，但不应重新读取历史。
    if (previous && JSON.stringify(previous.projectIds) !== JSON.stringify(settings.projectIds)) this.reset();
    this.scope = settings;
  }

  /** Attached only to the existing local sidebar reconciliation, not to a second poll loop. */
  get change(): number { return this.revision; }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.unsubscribe) stop();
    this.reset();
  }

  async overview(badgeOnly: boolean): Promise<StewardOverview> {
    this.preferences.reconcile();
    const settings = this.preferences.read();
    const result = (items: StewardEntry[], checking = false): StewardOverview => ({
      settings, checkedAt: new Date().toISOString(), checking,
      pending: items.filter(needsDecision).length,
      approval: items.some(i => i.kind === 'approval' || i.kind === 'plan'),
      unavailable: items.filter(i => i.kind === 'unavailable').length,
      items: badgeOnly ? [] : items.sort(priority),
    });
    this.applyScope(settings);
    if (!settings.enabled || !settings.projectIds.length) return result([]);
    const allowed = new Set(settings.projectIds);
    const names = new Map(this.projects().filter(p => allowed.has(p.id)).map(p => [p.id, p.name]));
    const candidates = this.store.listSessionWorkItemsPaged([...names.keys()], { archived: false });
    const stages = this.store.listPrimaryStageTasksByWorkItemIds(candidates.map(i => i.id));
    const active = new Set<string>();
    const changed = [];
    for (const item of candidates) {
      const stage = stages.get(item.id);
      if (!stage || stage.status === 'completed') continue;
      active.add(stage.id);
      this.workItemStage.set(item.id, stage.id);
      const signature = JSON.stringify([replayStageKey(stage), item.updatedAt, item.title, names.get(item.projectId)]);
      if (this.cache.get(stage.id)?.signature !== signature) changed.push({ item, stage, signature });
    }
    for (const id of this.cache.keys()) if (!active.has(id)) this.cache.delete(id);

    // Yield between cold batches. An explicit scope change invalidates even an already-started read.
    const checkScope = () => {
      if (this.disposed || this.scope?.version !== settings.version) throw new StewardError(409, '读取范围已变更');
    };
    const start = this.revision;
    const seq = this.store.latestEventSeq();
    for (let i = 0; i < changed.length; i += 12) {
      if (i) {
        await yieldToCore();
        checkScope();
        this.preferences.reconcile();
        checkScope();
      }
      const batch = changed.slice(i, i + 12);
      const incomplete = new Set<string>();
      const summaries = this.coordinator?.buildCollaborationSummariesBatch(batch.map(c => c.item), {
        retainSessionCache: false, onUnavailable: id => incomplete.add(id),
      });
      for (const { item, stage, signature } of batch) {
        const collab = summaries?.get(item.id);
        if (this.cache.get(stage.id)?.signature === signature) continue;
        const project = names.get(item.projectId)!;
        let view;
        try {
          view = this.executor.sessionSnapshotForRuntime(stage, { retain: false });
        } catch {
          // 保留同批、同一父会话下其余可读的请求，下次只重试受影响的会话。
          incomplete.add(item.id);
        }
        const partial = incomplete.has(item.id);
        const entries = classifySession(item, stage, project, view, collab, partial);
        const children = collab?.delegations.map(d => d.childStageId) ?? [];
        this.cache.set(stage.id, { signature: partial ? '' : signature, entries, children });
        for (const id of children) this.parent.set(id, stage.id);
      }
    }
    checkScope();
    // An archive, retry or project change may have landed while yielding. Never publish an old
    // inventory as final. Reconciliation via the existing sidebar refresh will supply the new one.
    if (seq !== this.store.latestEventSeq()) return result([], true);
    this.parent.clear();
    const rows: StewardEntry[] = [];
    for (const id of active) {
      const stored = this.cache.get(id);
      if (!stored) continue;
      for (const child of stored.children) this.parent.set(child, id);
      rows.push(...stored.entries);
    }
    return result(rows, start !== this.revision);
  }
}
