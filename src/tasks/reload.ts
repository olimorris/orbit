// What Orbit has in flight, and how a reload waits for it or stops it.

/** Orbit is reloading, so no new prompt goes out. The task stays as it is, and the new Orbit picks it up. */
export class Paused extends Error {}

/**
 * A kind of work a reload knows of.
 * - turn: an agent's turn. drain() waits for it. handOver() cuts it loose and leaves it running.
 * - flow: a task building, reviewing or drafting a spec, or the queue starting tasks. It ends early at merge.
 * - opening: a task's PR opening or being rebased.
 * - tidy: the update and cleanup after a merge.
 * - hook: one run of your hook commands. handOver() waits for it. drain() leaves it to the caller.
 *
 * Checks aren't work of their own. handOver() stops them through checkSignal, and drain() leaves them to finish.
 */
export type Work = "turn" | "flow" | "opening" | "tidy" | "hook";

/** What drain() waits for: every running turn and Orbit's own work. */
const DRAIN: Work[] = ["turn", "flow", "opening", "tidy"];
/** What handOver() waits for: Orbit's own work only. */
const HAND_OVER: Work[] = ["flow", "opening", "tidy", "hook"];

type Item = { kind: Work; taskId?: string };
type Waiter = { kinds: Work[]; resolve: () => void };

/**
 * Every unit of work registers here while it runs. A reload asks it to drain or hand over, and it says when the work is
 * done. It's the only place that raises Paused.
 */
export class Reload {
  private items = new Set<Item>();
  private waiters: Waiter[] = [];
  private mode: "running" | "draining" | "handingOver" = "running";
  private closed = false;
  /** Rejects at handOver(), so every turn waited on stops waiting. */
  private cut = Promise.withResolvers<never>();
  private checks = new AbortController();

  constructor() {
    this.cut.promise.catch(() => {});
  }

  /** Aborted by handOver(), with Paused: every check given it stops, and none starts (git.runCheck). */
  get checkSignal(): AbortSignal { return this.checks.signal; }
  /** Set by drain() or handOver(): no task starts and no prompt goes out. */
  get draining() { return this.mode !== "running"; }
  /** Set by handOver(): turns aren't waited for, and no session closes. */
  get handingOver() { return this.mode === "handingOver"; }
  /** Set by close(): Orbit is quitting. Nothing that ends after that counts as a result. */
  get closing() { return this.closed; }

  /** Registers work. The returned function ends it, and is safe to call twice. */
  begin(kind: Work, taskId?: string): () => void {
    const item: Item = { kind, taskId };
    this.items.add(item);
    return () => { if (this.items.delete(item)) this.settle(); };
  }

  /** Runs fn as registered work, ended however it ends. */
  async around<T>(kind: Work, taskId: string | undefined, fn: () => Promise<T>): Promise<T> {
    const end = this.begin(kind, taskId);
    try { return await fn(); } finally { end(); }
  }

  /**
   * Waits for one agent turn. A handover stops the wait with Paused, and the turn runs on. It throws if Orbit is
   * closing, so the caller never uses a partial reply.
   */
  async turn(run: () => Promise<unknown>): Promise<void> {
    const end = this.begin("turn");
    try { await Promise.race([run(), this.cut.promise]); }
    catch (e) { if (this.closed) throw new Error("Orbit is closing"); throw e; }
    finally { end(); }
    if (this.closed) throw new Error("Orbit is closing");
  }

  /** The task's flows reached merge. Waiting on CI picks up safely after a reload, so a reload doesn't wait for them. */
  atMerge(taskId: string) {
    for (const i of this.items) if (i.kind === "flow" && i.taskId === taskId) this.items.delete(i);
    this.settle();
  }

  /** Resolves once no work of these kinds is in flight. */
  idle(...kinds: Work[]): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ kinds, resolve });
    this.settle();
    return promise;
  }

  /** Starts no task and sends no prompt. Resolves once running turns and Orbit's own work have ended. */
  drain(): Promise<void> {
    if (this.mode === "running") this.mode = "draining";
    return this.idle(...DRAIN);
  }

  /** Cancels drain(): work starts again. False when Orbit isn't draining, such as after a handover. */
  resume(): boolean {
    if (this.mode !== "draining") return false;
    this.mode = "running";
    return true;
  }

  /**
   * For a reload that keeps the agents running (ADR 0019): as drain(), but waits for no turn. Every turn waited on
   * stops waiting with Paused, and every check is stopped. Resolves once Orbit's own work in flight is done, hooks
   * included.
   */
  handOver(): Promise<void> {
    this.mode = "handingOver";
    this.cut.reject(new Paused("Orbit is reloading"));
    this.checks.abort(new Paused("Orbit is reloading"));
    return this.idle(...HAND_OVER);
  }

  /** Orbit is quitting. */
  close() { this.closed = true; }

  /** Throws Paused while draining or handing over. The work stops where it is, for the next Orbit. */
  stopIfDraining() { if (this.draining) throw new Paused("Orbit is reloading"); }
  /** Throws Paused while handing over. The step's sessions stay open for the next Orbit. */
  stopIfHandingOver() { if (this.handingOver) throw new Paused("Orbit is reloading"); }

  /** The error is a reload pausing the work, not a failure. */
  paused(e: unknown): boolean { return e instanceof Paused; }
  /** The error is a handover pausing the work. What it holds stays for the next Orbit. */
  handedOver(e: unknown): boolean { return this.handingOver && e instanceof Paused; }
  /** No worker can take a new turn: Orbit is closing, or draining without a handover. A rejoined turn still runs while draining. */
  noTurns(rejoined: boolean): boolean { return this.closed || (this.mode === "draining" && !rejoined); }

  /** How much work of a kind is in flight, or of every kind. */
  count(kind?: Work): number {
    let n = 0;
    for (const i of this.items) if (!kind || i.kind === kind) n++;
    return n;
  }

  /** Tasks a reload is waiting for: their flows and PR openings. */
  get waitingFor(): string[] {
    return [...new Set([...this.items].filter((i) => i.taskId && (i.kind === "flow" || i.kind === "opening")).map((i) => i.taskId!))];
  }

  private settle() {
    this.waiters = this.waiters.filter((w) => {
      for (const i of this.items) if (w.kinds.includes(i.kind)) return true;
      w.resolve();
      return false;
    });
  }
}
