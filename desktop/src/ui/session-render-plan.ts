/** UI work only. Accepted patches live in CockpitApp, never in a frame callback. */
type MainUpdate = 'tail' | 'session' | 'shell';
type ChildUpdate = 'tail' | 'page';
interface Batch { main?: MainUpdate; child?: ChildUpdate }
const rank = { tail: 0, session: 1, shell: 2 };

export class SessionRenderPlan {
  private pending: Batch = {};
  private drawing?: Batch;
  private frame?: number;

  constructor(
    private readonly hidden: () => boolean,
    private readonly drawMain: (kind: MainUpdate) => void,
    private readonly drawChild: (kind: ChildUpdate) => void,
  ) {}

  main(kind: MainUpdate): void {
    if (!this.pending.main || rank[kind] > rank[this.pending.main]) this.pending.main = kind;
    this.schedule();
  }

  child(kind: ChildUpdate): void {
    if (this.pending.child !== 'page') this.pending.child = kind;
    this.schedule();
  }

  /** A synchronous draw can consume the other region, but not work enqueued during this draw. */
  consume(region: keyof Batch): void {
    delete (this.drawing ?? this.pending)[region];
    if (!this.pending.main && !this.pending.child) this.cancelFrame();
  }

  visibilityChanged(): void {
    if (this.hidden()) this.cancelFrame();
    else this.schedule();
  }

  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  private schedule(): void {
    if (this.frame !== undefined || this.drawing || this.hidden() || (!this.pending.main && !this.pending.child)) return;
    if (typeof requestAnimationFrame === 'function') this.frame = requestAnimationFrame(this.flush);
    else this.flush();
  }

  private readonly flush = (): void => {
    this.frame = undefined;
    if (this.hidden()) return;
    const batch = this.drawing = this.pending;
    this.pending = {};
    try {
      if (batch.main) this.drawMain(batch.main);
      if (batch.child) this.drawChild(batch.child);
    } finally {
      this.drawing = undefined;
      this.schedule();
    }
  };
}
