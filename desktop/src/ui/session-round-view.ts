import type { CockpitItem, SessionRound } from '../cockpit.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import { SessionLogScroll } from './session-log-scroll.js';

interface RoundChange { mutated: boolean; diffCardChanged: boolean }
interface Renderer {
  key(round: SessionRound): string;
  patch(article: HTMLElement, round: SessionRound): RoundChange;
  create(round: SessionRound, previous?: HTMLElement): HTMLElement;
}

function scopeOf(item: CockpitItem): string {
  return JSON.stringify([item.workItem.id, item.stage.id, item.stage.attempts]);
}

/** One per mounted conversation. Full reconciliation binds the live tail for subsequent frames. */
export class SessionRoundView {
  private tail?: { scope: string; article: HTMLElement; renderer: Renderer };

  reset(): void { this.tail = undefined; }

  reconcile(item: CockpitItem, round: SessionRound, previous: HTMLElement | undefined, renderer: Renderer): RoundChange & { article: HTMLElement } {
    const key = renderer.key(round);
    let article: HTMLElement;
    let change: RoundChange;
    if (previous && previous.dataset.renderKey === key) {
      article = previous;
      change = { mutated: false, diffCardChanged: false };
    } else if (previous?.dataset.state === 'running' && round.state === 'running') {
      article = previous;
      change = renderer.patch(article, round);
      article.dataset.renderKey = key;
    } else {
      article = renderer.create(round, previous);
      article.dataset.renderKey = key;
      change = { mutated: true, diffCardChanged: Boolean(round.diff?.files && !round.diff.error) };
    }
    if (round === item.session.rounds.at(-1)) {
      this.tail = round.state === 'running' ? { scope: scopeOf(item), article, renderer } : undefined;
    }
    return { article, ...change };
  }

  patchTail(item: CockpitItem, keeper: SessionLogScroll): boolean {
    const round = item.session.rounds.at(-1);
    const tail = this.tail;
    if (!tail || tail.scope !== scopeOf(item) || !keeper.log.contains(tail.article)
      || round?.state !== 'running' || tail.article.dataset.round !== String(round.number)) return false;
    keeper.beforeChange();
    tail.renderer.patch(tail.article, round);
    tail.article.dataset.renderKey = tail.renderer.key(round);
    keeper.afterChange();
    return true;
  }
}

export function childScope(tab: WorkbenchDelegationTab): string {
  return JSON.stringify([tab.delegationId, tab.childStageId, tab.item?.stage.attempts ?? 0]);
}

function initialState() {
  return { steps: new Set<string>(), groups: new Set<string>(), outputs: new Set<string>(), top: 0, follow: true };
}

/** Keep lightweight reading state per attempt, never a second copy of a transcript. */
export class ChildConversation extends SessionRoundView {
  private states = new Map<string, ReturnType<typeof initialState>>();
  private root?: HTMLElement;
  private scope = '';
  state = initialState();
  scroll?: SessionLogScroll;

  select(scope: string): void {
    if (scope === this.scope) return;
    this.detach();
    this.scope = scope;
    this.state = this.states.get(scope) ?? initialState();
    this.states.set(scope, this.state);
  }

  detach(): void {
    if (this.scroll) {
      this.state.follow = this.scroll.follow;
      this.state.top = this.scroll.log.scrollTop;
      this.scroll.dispose();
    }
    this.scroll = undefined;
    this.root = undefined;
    super.reset();
  }

  override reset(): void {
    this.detach();
    this.scope = '';
    this.states.clear();
    this.state = initialState();
  }

  sync(slot: HTMLElement, item: CockpitItem, render: (round: SessionRound, prior?: HTMLElement) => HTMLElement): void {
    const root = slot.querySelector<HTMLElement>('[data-wb-dlg-rounds]');
    if (!root) { this.detach(); return; }
    const mounted = this.root === root;
    if (!mounted) {
      this.detach();
      this.root = root;
      this.scroll = new SessionLogScroll(slot, undefined, root);
    }
    const old = new Map(Array.from(root.children, el => [(el as HTMLElement).dataset.round, el as HTMLElement]));
    let cursor = root.firstElementChild;
    for (const round of item.session.rounds) {
      const el = render(round, old.get(String(round.number)));
      if (el !== cursor) root.insertBefore(el, cursor);
      cursor = el.nextElementSibling;
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
    if (mounted) this.scroll!.afterChange();
    else if (this.state.follow) this.scroll!.stickToBottom();
    else {
      slot.scrollTop = this.state.top;
      this.scroll!.onUserLayoutChange();
    }
  }
}
