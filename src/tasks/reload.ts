// What Orbit has in flight, and how a reload waits for it or stops it.

import { log } from "../log.ts";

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
 * Checks aren't work of their own. handOver() stops them through checkSignal, and drain() leaves them to finish. A reload
 * Orbit starts by itself after a config change waits for the sets of checks that have started (CheckSet, ConfigReload).
 */
export type Work = "turn" | "flow" | "opening" | "tidy" | "hook";

/** What drain() waits for: every running turn and Orbit's own work. */
const DRAIN: Work[] = ["turn", "flow", "opening", "tidy"];
/** What handOver() waits for: Orbit's own work only. */
const HAND_OVER: Work[] = ["flow", "opening", "tidy", "hook"];

type Item = { kind: Work; taskId?: string };
type Waiter = { kinds: Work[]; resolve: () => void };

/** Why a check left the line: its set hasn't started a command, and a reload waits for the ones that have. It's tried again. */
class Held extends Error {}

/**
 * A set of checks a reload never splits: one run_checks call's commands, or all the checks one hand-in gets, with their
 * reruns, base runs and proof. Once it has started a command it runs to its end. Until then it can be held.
 */
export class CheckSet {
  private begun = false;
  constructor(
    readonly taskId: string,
    private reload: Reload,
  ) {}

  get started() {
    return this.begun;
  }
  /** Aborted while the set is held. None once it has started a command. */
  get held(): AbortSignal | undefined {
    return this.begun ? undefined : this.reload.holdSignal;
  }
  /** Resolves once the set may line up a command. Rejects with stop's reason if that's aborted first. */
  async open(stop?: AbortSignal): Promise<void> {
    stop?.throwIfAborted();
    while (!this.begun && this.reload.released) {
      const stopped = Promise.withResolvers<never>();
      const leave = () => stopped.reject(stop!.reason);
      stop?.addEventListener("abort", leave, { once: true });
      try {
        await Promise.race([this.reload.released, stopped.promise]);
      } finally {
        stop?.removeEventListener("abort", leave);
      }
      stop?.throwIfAborted();
    }
  }
  /** One of its commands is starting. */
  start() {
    this.begun = true;
  }
  /** Every command has ended, or the set won't run any more. */
  end() {
    this.reload.endCheckSet(this);
  }
}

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
  private sets = new Set<CheckSet>();
  private hold = new AbortController();
  private release?: PromiseWithResolvers<void>;
  /** Told when a set of checks that had started a command ends. */
  onChecksEnded?: () => void;

  constructor() {
    this.cut.promise.catch(() => {});
  }

  /** Aborted by handOver(), with Paused: every check given it stops, and none starts (git.runCheck). */
  get checkSignal(): AbortSignal {
    return this.checks.signal;
  }
  /** Aborted while sets that haven't started a command are held. */
  get holdSignal(): AbortSignal {
    return this.hold.signal;
  }
  /** Set while sets are held. Resolves once they're let go. */
  get released(): Promise<void> | undefined {
    return this.release?.promise;
  }
  /** The tasks with a set of checks that has started a command. */
  get checking(): string[] {
    return [...new Set([...this.sets].filter((s) => s.started).map((s) => s.taskId))];
  }

  /** Registers a set of checks. Its end() must be called, however it ends. */
  checkSet(taskId: string): CheckSet {
    const set = new CheckSet(taskId, this);
    this.sets.add(set);
    return set;
  }

  endCheckSet(set: CheckSet) {
    if (this.sets.delete(set) && set.started) this.onChecksEnded?.();
  }

  /** Holds every set that hasn't started a command, one in line for a slot included, or lets them go. */
  holdChecks(on: boolean) {
    if (on === !!this.release) return;
    log("check", on ? "held" : "let_go", { running: this.checking });
    if (on) {
      this.release = Promise.withResolvers<void>();
      this.hold.abort(new Held("Orbit is about to reload"));
    } else {
      this.hold = new AbortController();
      this.release?.resolve();
      this.release = undefined;
    }
  }

  /** Set by drain() or handOver(): no task starts and no prompt goes out. */
  get draining() {
    return this.mode !== "running";
  }
  /** Set by handOver(): turns aren't waited for, and no session closes. */
  get handingOver() {
    return this.mode === "handingOver";
  }
  /** Set by close(): Orbit is quitting. Nothing that ends after that counts as a result. */
  get closing() {
    return this.closed;
  }

  /** Registers work. The returned function ends it, and is safe to call twice. */
  begin(kind: Work, taskId?: string): () => void {
    const item: Item = { kind, taskId };
    this.items.add(item);
    return () => {
      if (this.items.delete(item)) this.settle();
    };
  }

  /** Runs fn as registered work, ended however it ends. */
  async around<T>(kind: Work, taskId: string | undefined, fn: () => Promise<T>): Promise<T> {
    const end = this.begin(kind, taskId);
    try {
      return await fn();
    } finally {
      end();
    }
  }

  /**
   * Waits for one agent turn. A handover stops the wait with Paused, and the turn runs on. It throws if Orbit is
   * closing, so the caller never uses a partial reply.
   */
  async turn(run: () => Promise<unknown>): Promise<void> {
    const end = this.begin("turn");
    try {
      await Promise.race([run(), this.cut.promise]);
    } catch (e) {
      if (this.closed) throw new Error("Orbit is closing");
      throw e;
    } finally {
      end();
    }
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

  /** Starts no task and sends no prompt. Resolves once running turns and Orbit's own work have ended. Held checks are let go, since those wait for them. */
  drain(): Promise<void> {
    this.holdChecks(false);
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
   * stops waiting with Paused, and every check is stopped, the held ones too. Resolves once Orbit's own work in flight is done, hooks
   * included.
   */
  handOver(): Promise<void> {
    this.mode = "handingOver";
    this.cut.reject(new Paused("Orbit is reloading"));
    this.checks.abort(new Paused("Orbit is reloading"));
    return this.idle(...HAND_OVER);
  }

  /** Orbit is quitting. */
  close() {
    this.closed = true;
  }

  /** Throws Paused while draining or handing over. The work stops where it is, for the next Orbit. */
  stopIfDraining() {
    if (this.draining) throw new Paused("Orbit is reloading");
  }
  /** Throws Paused while handing over. The step's sessions stay open for the next Orbit. */
  stopIfHandingOver() {
    if (this.handingOver) throw new Paused("Orbit is reloading");
  }

  /** The error is a reload pausing the work, not a failure. */
  paused(e: unknown): boolean {
    return e instanceof Paused;
  }
  /** The error is a handover pausing the work. What it holds stays for the next Orbit. */
  handedOver(e: unknown): boolean {
    return this.handingOver && e instanceof Paused;
  }
  /** No worker can take a new turn: Orbit is closing, or draining without a handover. A rejoined turn still runs while draining. */
  noTurns(rejoined: boolean): boolean {
    return this.closed || (this.mode === "draining" && !rejoined);
  }

  /** How much work of a kind is in flight, or of every kind. */
  count(kind?: Work): number {
    let n = 0;
    for (const i of this.items) if (!kind || i.kind === kind) n++;
    return n;
  }

  /** Tasks a reload is waiting for: their flows and PR openings. */
  get waitingFor(): string[] {
    return [
      ...new Set(
        [...this.items].filter((i) => i.taskId && (i.kind === "flow" || i.kind === "opening")).map((i) => i.taskId!),
      ),
    ];
  }

  private settle() {
    this.waiters = this.waiters.filter((w) => {
      for (const i of this.items) if (w.kinds.includes(i.kind)) return true;
      w.resolve();
      return false;
    });
  }
}

/** How long after the last confirmed change, or the last edit in the TUI's input, an automatic reload waits. */
export const RELOAD_QUIET_MS = 10_000;

/** What draws Orbit, or serves it. start reloads. userWait: how long in ms the user holds the reload up, or Infinity while there's no saying (unsent text, an open editor). */
export type ReloadFront = { start: () => void; userWait?: () => number };

/**
 * The reload Orbit starts by itself after a confirmed config change. It waits for a quiet spell since the last change,
 * for the user, and for every set of checks that has started a command. Sets that haven't are held meanwhile, except
 * while it's the user it waits for. Kept in memory: any other start reads the new config anyway.
 */
export class ConfigReload {
  private owed = false;
  private since = 0;
  /** The user typed after the change, so the quiet spell is theirs and holds no checks. */
  private typed = false;
  private restarting = false;
  private ended = false;
  private timer?: unknown;
  private front?: ReloadFront;

  constructor(
    private reload: Reload,
    private o: {
      quietMs?: number;
      now?: () => number;
      setTimer?: (fn: () => void, ms: number) => unknown;
      clearTimer?: (t: unknown) => void;
    } = {},
  ) {
    reload.onChecksEnded = () => this.look();
  }

  /** Who reloads. One asked for before then waits for it. */
  attach(front: ReloadFront) {
    this.front = front;
    this.look();
  }

  /** A change that needs a reload was written. what: the part the reload applies. Returns the line that says so. */
  request(what: string): string {
    if (this.restarting) {
      this.owed = true;
      return `The restart that's waiting will apply ${what}.`;
    }
    const tasks = this.ended ? [] : this.reload.checking;
    if (!this.ended) {
      this.owed = true;
      this.since = this.now();
      log("engine", "config_reload_owed", { waitingFor: tasks });
      this.look();
      // A typed yes is still in the input here, and it isn't text typed after the change.
      this.typed = false;
    }
    const names = tasks.map((t) => `${t}'s`);
    const whose = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    return `Orbit will reload by itself to apply ${what}${whose ? `, once ${whose} checks finish` : ""}.`;
  }

  /** The input changed, or an editor closed. */
  userChanged() {
    this.look();
  }

  /** A restart waits, and applies the change itself. */
  restartBegins() {
    this.restarting = true;
    this.stopTimer();
  }
  /** The restart was cancelled, so the reload is owed again. */
  restartCancelled() {
    this.restarting = false;
    this.since = this.now();
    this.look();
  }

  /** Orbit is reloading or stopping, however that began. Held checks stay held: a reload stops them, and after a quit none may start. */
  end() {
    this.ended = true;
    this.owed = false;
    this.stopTimer();
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }
  private stopTimer() {
    if (this.timer !== undefined)
      (this.o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = undefined;
  }

  /** Reloads if nothing is in its way. Otherwise holds or lets go of checks, and looks again when that may have changed. */
  private look() {
    this.stopTimer();
    if (!this.owed || this.restarting) return;
    const user = this.front?.userWait?.() ?? 0;
    if (user === Infinity) this.typed = true;
    this.reload.holdChecks(user !== Infinity && !(this.typed && user > 0));
    const left = Math.max(user, this.since + (this.o.quietMs ?? RELOAD_QUIET_MS) - this.now());
    if (left === Infinity) return;
    if (left > 0) {
      this.timer = (this.o.setTimer ?? setTimeout)(() => {
        this.timer = undefined;
        this.look();
      }, left);
      return;
    }
    if (this.reload.checking.length || !this.front) return;
    this.owed = false;
    log("engine", "config_reload");
    this.front.start();
  }
}
