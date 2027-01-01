// Who judges for a reviewer now: its own agent or the fallback, its tries, its usage limits and the user's model pick.
import { limitOf, resetTime } from "../acp/limits.ts";
import { GuardError, type AgentSession } from "../acp/session.ts";
import type { Stage as LifecycleStage } from "../config/lifecycle.ts";
import type { AgentRef } from "../config/workflow.ts";
import { log } from "../log.ts";
import type { FeedItem } from "./engine.ts";
import { outsideError } from "./outside-errors.ts";
import type { Reload } from "./reload.ts";
import { trim, type Verdict } from "./results/review.ts";
import type { Handoff } from "./results/stage-tools.ts";
import {
  refName,
  reviewerKey,
  type Limited,
  type Running,
  type Task,
  type TaskModels,
  type TaskStore,
} from "./store.ts";

/** What to do about a worker or reviewer whose agent or model is wrong. */
const CHANGE_IT = "type /model in its thread to give it another.";
/** How the error of a worker or reviewer that handed nothing in ends. */
export const RETRY_OR_CHANGE = ` Retry it. If its agent or model is wrong, ${CHANGE_IT}`;

/** The task file with the reviewers handed to the fallback agent, and why, so a reload keeps them there. */
const FALLBACKS = "fallback.json";
/** The shortest wait before a limited agent is tried again, whatever its message says. */
const LIMIT_GAP = 60_000;
/** The failed tries each agent gets at one review. */
const TRIES = 2;

/**
 * Why a reviewer was handed to the fallback, and its error. left: you picked it a new model in the middle of that review,
 * so it's off the fallback, and only a usage limit can hand that review over again.
 */
type Handover = { cause: "limit" | "failed" | "guard"; error: string; left?: true };
/** A handover's cause in the thread and the feed. */
const HANDED: Record<Handover["cause"], string> = {
  limit: "usage limit",
  failed: "failed twice",
  guard: "guard check failed",
};
/** The same cause in the reason a task blocks. */
const WENT_WRONG: Record<Handover["cause"], string> = {
  limit: "hit its usage limit",
  failed: "failed twice",
  guard: "failed its guard check",
};
/** An error on one line, without the advice that only fits a block. */
const inShort = (error: string) =>
  trim(
    (error.endsWith(RETRY_OR_CHANGE) ? error.slice(0, -RETRY_OR_CHANGE.length) : error).replace(/\s+/g, " ").trim(),
    500,
  );
const textOf = (e: unknown) => String(e instanceof Error ? e.message : e);
/** fallback.json. An older Orbit saved a list of the reviewers, and handed over only on a usage limit. */
const parseHandovers = (text: string | undefined): [string, Handover][] => {
  const saved = JSON.parse(text || "{}") as string[] | Record<string, Handover>;
  return Array.isArray(saved) ? saved.map((name) => [name, { cause: "limit", error: "" }]) : Object.entries(saved);
};

/** A review's fallback failed too. final: on a usage limit, or an outside error past its retries, so no move can clear it. */
export class FallbackFailed extends Error {
  constructor(
    message: string,
    readonly final: boolean,
  ) {
    super(message);
  }
}

export const sameRun = (a: AgentRef | undefined, b: AgentRef) =>
  !!a && a.agent === b.agent && a.model === b.model && a.effort === b.effort;

/**
 * An agent hit its usage limit: saves when it's due back, for every task. That's when its message says, but at least gap
 * from now. Returns undefined, and forgets any earlier time, when the message gives none.
 */
export function saveLimitHit(
  store: Pick<TaskStore, "saveLimit">,
  taskId: string,
  ref: AgentRef,
  limit: string,
  o: { now: number; gap?: number; reviewer?: string },
): number | undefined {
  const reset = resetTime(limit, o.now);
  const until = reset === undefined ? undefined : Math.max(reset, o.now + (o.gap ?? LIMIT_GAP));
  log(
    "engine",
    "usage_limit",
    {
      ...(o.reviewer === undefined ? {} : { reviewer: o.reviewer }),
      ref: refName(ref),
      limit,
      ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
    },
    taskId,
  );
  store.saveLimit(ref, until);
  return until;
}

/** What a session was found to run when a pick was made, to save with it. live: the session switched to the pick. */
export type RunsNow = { running: Running; live: boolean };

/** Puts a pick for a worker or reviewer in a task's models. */
export function putPick(m: TaskModels, { key, label }: { key: string; label: string }, pick: AgentRef, now?: RunsNow) {
  (m.picks ??= {})[key] = pick;
  if (!now) return;
  (m.running ??= {})[label] = now.running;
  if (!now.live) return;
  const ran = ((m.ran ??= {})[now.running.stage] ??= []);
  if (!ran.includes(refName(pick))) ran.push(refName(pick));
}

/** An open reviewer session. */
export type SeatSession = {
  readonly agent: AgentSession;
  /** Its turn from before a reload, not finished with. attempt: the review's try it was on. unsent: its first prompt never went out. */
  readonly pending?: { attempt: number; unsent: boolean };
  /** Sends a prompt, or takes the pending turn in its place, and returns what the session hands in. attempt is saved with the turn. */
  ask(task: Task, who: string, prompt: string, attempt: number): Promise<Handoff>;
  close(): void;
};

/** One round of a review: what every reviewer is asked, and what a seat needs of the task's own flow. */
export type Round = {
  task: Task;
  /** The commit it judges. */
  head: string;
  /** Your retry, which tries the reviewer's own agent whatever is on record. */
  forced: boolean;
  /** The prompt for a new session. */
  prompt: string;
  /** The prompt for a session that has judged this commit before, or undefined when what changed since can't be read. */
  promptSince(head: string): Promise<string | undefined>;
  /** Starts a session on this agent. */
  start(ref: AgentRef): Promise<SeatSession>;
};

/** asked: it needs a new session, and the user is being asked which model that runs. error: why the review can't be judged, as the task's block reason. */
export type Outcome = { verdict: Verdict } | { wait: Limited } | { asked: true } | { error: unknown };

type Deps = {
  store: Pick<TaskStore, "read" | "write" | "models" | "patchModels" | "limits" | "saveLimit" | "state" | "patchState">;
  now: () => number;
  /** The shortest wait before a limited agent is tried again. Only tests set it. */
  limitGap?: number;
  reload: Pick<Reload, "draining" | "closing" | "stopIfDraining" | "handedOver" | "paused">;
  /** Whether a quit, a halt or a drop has stopped the task. */
  stopped: (taskId: string) => Promise<boolean>;
  /** Whether the user is being asked about this reviewer's model, so it starts no new session. key: its reviewerKey. */
  asked: (taskId: string, key: string) => boolean;
  /** Throws once the task's budget is spent. */
  settle: (task: Task) => Promise<void>;
  /** Whether an error is the task's budget being spent. */
  overBudget: (e: unknown) => boolean;
  /** Whether an outside error in this task's stage would still be waited out. */
  retriesLeft: (taskId: string) => boolean;
  feed: (taskId: string, item: FeedItem) => void;
  /** Says a line in the task's thread. */
  say: (task: Task, text: string) => void;
};

/** What a seat holds between calls. head: the commit the open session's last verdict judged. */
type Held = { session?: SeatSession; head?: string; handover?: Handover };

/** Every task's reviewer seats, and what they hold. */
export class ReviewerSeats {
  private tasks = new Map<string, Map<string, Held>>();
  /** Each task's last save, for the next to wait on. */
  private saving = new Map<string, Promise<void>>();

  constructor(private deps: Deps) {}

  /** The seat of one reviewer of a review stage, as reviewerSeats() names it. */
  of(taskId: string, stage: ReviewStage, reviewer: { name: string; ref: AgentRef }): ReviewerSeat {
    return new ReviewerSeat(
      this.deps,
      this.held(taskId, reviewer.name),
      () => this.save(taskId),
      taskId,
      stage,
      reviewer.name,
      reviewer.ref,
    );
  }

  /** A reviewer's open session. */
  session(taskId: string, name: string): AgentSession | undefined {
    return this.tasks.get(taskId)?.get(name)?.session?.agent;
  }

  /** The tasks with a reviewer's session open. */
  open(): string[] {
    return [...this.tasks].flatMap(([id, seats]) => ([...seats.values()].some((s) => s.session) ? [id] : []));
  }

  /** After a reload: the reviewers who were on the fallback still are. */
  async restore(taskId: string) {
    for (const [name, handover] of parseHandovers(await this.deps.store.read(taskId, FALLBACKS)))
      this.held(taskId, name).handover = handover;
  }

  /** After a reload: a session that outlived it is its reviewer's again. head: the commit its last verdict judged, if it gave one. */
  rejoin(taskId: string, name: string, session: SeatSession, head?: string) {
    Object.assign(this.held(taskId, name), { session, head });
  }

  /** After a full restart: each reviewer starts again on its own agent. */
  async startAgain(taskId: string) {
    if (!(await this.deps.store.read(taskId, FALLBACKS))) return;
    for (const s of this.tasks.get(taskId)?.values() ?? []) s.handover = undefined;
    await this.save(taskId);
  }

  /** The task blocked, so its next review starts with the configured reviewers, in new sessions. */
  async leaveFallback(taskId: string) {
    const handed = [...(this.tasks.get(taskId)?.values() ?? [])].filter((s) => s.handover);
    if (!handed.length) return;
    for (const s of handed) {
      if (!s.handover!.left) closeSession(s);
      s.handover = undefined;
    }
    await this.save(taskId);
  }

  /** Closes the task's sessions. Its next review starts new ones, and a reviewer on the fallback stays there. */
  close(taskId: string) {
    for (const s of this.tasks.get(taskId)?.values() ?? []) closeSession(s);
  }

  private held(taskId: string, name: string): Held {
    const seats = this.tasks.get(taskId) ?? new Map<string, Held>();
    this.tasks.set(taskId, seats);
    const held = seats.get(name) ?? {};
    seats.set(name, held);
    return held;
  }

  /** One save of a task at a time, each with the handovers as they are then, so an older one never lands last. */
  private save(taskId: string) {
    const saved = (this.saving.get(taskId) ?? Promise.resolve()).then(() => {
      const handed = [...(this.tasks.get(taskId) ?? [])].flatMap(([name, { handover }]) =>
        handover ? [[name, handover]] : [],
      );
      return this.deps.store.write(taskId, FALLBACKS, JSON.stringify(Object.fromEntries(handed)));
    });
    this.saving.set(
      taskId,
      saved.catch(() => {}),
    );
    return saved;
  }
}

function closeSession(held: Held) {
  const { session } = held;
  held.session = held.head = undefined;
  session?.close();
}

type ReviewStage = Extract<LifecycleStage, { kind: "review" }>;
/** One review as it goes: what hit a limit or failed already, and the last limit's error. */
type Review = { round: Round; tried: Set<string>; limitError?: unknown };
/**
 * How one try at a review went.
 * - failed: it counts, and the same agent may have another.
 * - uncounted: it says nothing about the agent, so the same try runs again.
 * - moved: another agent has the review now, with its own tries.
 */
type Try = Outcome | { failed: string } | "uncounted" | "moved";

/**
 * One reviewer of one task's review stage. It owns the reviewer's session, tries, usage limits, fallback and model pick,
 * and saves them. The engine asks it for a verdict, when it can start and what it runs (ADR 0056, ADR 0057).
 */
export class ReviewerSeat {
  private readonly key: string;

  /** Get one from ReviewerSeats.of(). own: the agent it's set to, with no pick. */
  constructor(
    private deps: Deps,
    private held: Held,
    private save: () => Promise<void>,
    private taskId: string,
    private stage: ReviewStage,
    private name: string,
    private own: AgentRef,
  ) {
    this.key = reviewerKey(stage.name, name);
  }

  /** What its session in this stage runs or last ran, else what its first will be set to. */
  runs(): AgentRef {
    const last = this.last();
    return last?.stage === this.stage.name ? last : (this.pick() ?? this.own);
  }

  /** The user's pick, while it waits for the reviewer's next session. */
  waiting(): AgentRef | undefined {
    const pick = this.pick(),
      last = this.last();
    return pick && last?.stage === this.stage.name && !sameRun(last, pick) && !this.onFallback() ? pick : undefined;
  }

  /**
   * The user picked it another agent, model or effort. It's newer than any handover, so the reviewer leaves the fallback.
   * retrying: the review waits to be run again after an outside error.
   */
  async take(pick: AgentRef, { now, retrying }: { now?: RunsNow; retrying: boolean }) {
    this.deps.store.patchModels(this.taskId, (m) => putPick(m, { key: this.key, label: this.name }, pick, now));
    if (!this.onFallback()) return;
    const { review } = this.deps.store.state(this.taskId);
    // A review in progress, or waiting to be retried, has had its one handover.
    this.held.handover =
      (review && !review.done[this.name]) || retrying ? { ...this.held.handover!, left: true } : undefined;
    await this.save();
  }

  /** When it has an agent to go to, or undefined for now. Infinity when no limit says. */
  startsAt(): number | undefined {
    const next = this.judge();
    return "ref" in next ? undefined : (next.wait?.until ?? Infinity);
  }

  /** What it must wait for before it has an agent to go to. Undefined when it can start, or when no limit says when. */
  waitsFor(forced = false): Limited | undefined {
    const next = this.judge({ forced });
    return "ref" in next ? undefined : next.wait;
  }

  /**
   * Gets this round's verdict, from the reviewer or the fallback. A verdict it has already given this round counts. It
   * throws only when something stopped it: a quit, a reload, a halt, a drop or a spent budget.
   */
  async verdict(round: Round): Promise<Outcome> {
    const given = this.deps.store.state(this.taskId).review?.done[this.name];
    if (given) return { verdict: given };
    this.show(this.by(), "in_progress");
    const review: Review = { round, tried: new Set() };
    let end = await this.tries(review, this.held.session?.pending?.attempt ?? 0);
    while (end === "moved") end = await this.tries(review, 0);
    return end;
  }

  /**
   * The tries of the agent that has the review. One that errors, reports it's blocked, or ends without handing in a verdict
   * has failed. It gets one more, in a fresh session. used: the tries it had before a reload.
   */
  private async tries(review: Review, used: number): Promise<Outcome | "moved"> {
    let failure = "";
    for (let failed = used; failed < TRIES; ) {
      const end = await this.try(review, failed);
      if (end === "uncounted") continue;
      if (end === "moved" || !("failed" in end)) return end;
      failure = end.failed;
      failed++;
    }
    this.show(`: failed${this.by()}`, "failed");
    if (this.onFallback()) return { error: this.bothFailed(WENT_WRONG.failed, failure) };
    return {
      error: new Error(
        `Reviewer ${this.name} failed twice, so the task wasn't judged. ${failure} Retry it. If its agent or model is wrong (the model may not exist), ${CHANGE_IT}`,
      ),
    };
  }

  private async try(review: Review, attempt: number): Promise<Try> {
    const { round } = review,
      { reload } = this.deps;
    const pending = this.held.session?.pending;
    let ref = this.own;
    // The turn in hand ended, or never went out before a reload, so a waiting pick takes over in a new session. So does
    // the agent it goes to now, when a usage limit or its reset has changed that.
    if (!reload.draining && (!pending || pending.unsent)) {
      if (!this.held.session && this.asked()) return { asked: true };
      const next = this.next(review);
      if (!("ref" in next)) return next;
      ref = next.ref;
      const now = this.last();
      if (this.held.session && (this.owesPick() || (now && refName(now) !== refName(ref)))) closeSession(this.held);
    }
    let prompt = round.prompt;
    if (!this.held.session) {
      const failed = await this.start(review, ref, attempt);
      if (failed) return failed;
    } else if (!this.held.session.pending) {
      // A re-review carries on in the reviewer's own session, so it gets only what changed since its last verdict.
      const head = this.held.head!;
      prompt = (await round.promptSince(head)) ?? round.prompt;
      log(
        "engine",
        "review_resumed",
        { reviewer: this.name, since: head.slice(0, 7), chars: prompt.length },
        this.taskId,
      );
    }
    let got: Handoff;
    try {
      got = await this.held.session!.ask(
        round.task,
        `reviewer ${this.onFallback() ? this.spareName : this.name}`,
        prompt,
        attempt,
      );
    } catch (e) {
      if (reload.handedOver(e)) throw e;
      const ran = this.last() ?? ref;
      closeSession(this.held);
      // A spent budget isn't the reviewer's failure, and quitting isn't one either.
      if (reload.closing || this.deps.overBudget(e) || reload.paused(e)) throw e;
      const limit = limitOf(e);
      if (limit !== undefined) return this.hitLimit(review, ran, limit, e);
      const failure = textOf(e);
      log("engine", "reviewer_error", { reviewer: this.name, attempt, error: failure }, this.taskId);
      return this.failed(review, ran, attempt, failure);
    }
    if (got.kind === "submitted") return { verdict: await this.judged(round, got.value) };
    closeSession(this.held);
    const failure = `It reported it can't review: "${trim(got.reason, 500)}"`;
    log("engine", "reviewer_blocked", { reviewer: this.name, attempt, reason: got.reason }, this.taskId);
    return this.failed(review, this.last() ?? ref, attempt, failure);
  }

  /** Opens a session on ref. Returns how the try ended when it can't be prompted. */
  private async start(review: Review, ref: AgentRef, attempt: number): Promise<Try | undefined> {
    const { reload } = this.deps;
    // Again, as the session it had can have closed since. A reload stops the start itself.
    if (!reload.draining && this.asked()) return { asked: true };
    if (this.stage.fallback) await this.save();
    let session: SeatSession;
    try {
      session = await review.round.start(ref);
    } catch (e) {
      if (reload.closing || reload.paused(e)) throw e;
      // An agent can hit its limit before its first prompt, as it proves its guard.
      const limit = limitOf(e);
      if (limit !== undefined) return this.hitLimit(review, ref, limit, e);
      if (!this.stage.fallback) return { error: e };
      // What it runs is saved only once it has started, so owesPick() would count the pick that just failed.
      const pick = this.pick();
      const waiting = !this.onFallback() && !!pick && !sameRun(ref, pick);
      const failure = textOf(e);
      const guard = e instanceof GuardError && !this.onFallback();
      const outside = !(e instanceof GuardError) && !!outsideError(failure);
      // The task waits and runs the review again, as for any outside error. A dropped network would stop the fallback too.
      if (outside && this.deps.retriesLeft(this.taskId)) return { error: e };
      log("engine", "reviewer_error", { reviewer: this.name, attempt, error: failure, starting: true }, this.taskId);
      if (
        await this.movesOn(
          review,
          guard ? "guard" : outside || attempt > 0 ? "failed" : undefined,
          ref,
          failure,
          waiting,
        )
      )
        return "moved";
      if (this.onFallback() && outside) return { error: this.bothFailed("couldn't start", failure, true) };
      return guard || outside ? { error: e } : { failed: failure };
    }
    Object.assign(this.held, { session, head: undefined });
    if (!this.owesPick()) return undefined;
    // Picked while this session was starting. It hasn't been prompted, so it closes now: the pick may have to wait for a
    // usage limit, and a later review must not take this session for one that has judged.
    closeSession(this.held);
    return "uncounted";
  }

  /** The verdict is in: saves it. */
  private async judged({ head, forced }: Round, value: Record<string, any>): Promise<Verdict> {
    const { store, now } = this.deps;
    this.held.head = head;
    // This review is over, so the next one can be handed over again.
    if (this.held.handover?.left) {
      this.held.handover = undefined;
      await this.save();
    }
    // Your retry worked, so the limit has ended early for every task.
    const ran = this.last();
    if (forced && ran && this.limited(ran)) store.saveLimit(ran, now());
    const v: Verdict = {
      reviewer: this.name,
      verdict: value.verdict,
      risk: value.risk,
      summary: value.summary,
      findings: value.findings,
    };
    store.patchState(this.taskId, (s) => {
      if (s.review) s.review.done[this.name] = v;
      const at = s.seats?.[this.name];
      if (at) at.head = head;
    });
    this.show(`: ${v.verdict}, ${v.risk} risk${this.by()}`, "completed");
    return v;
  }

  // Who has the review

  /**
   * Who judges now: the agent it's set to, or the stage's fallback while that one is out of quota. With neither, when the
   * first of them is due back, if either said. tried: what hit a limit or failed already in this review.
   */
  private judge({
    tried,
    forced = false,
  }: {
    tried?: Set<string>;
    forced?: boolean;
  } = {}): { ref: AgentRef; spare: boolean } | { wait?: Limited } {
    const known = this.deps.store.limits();
    const own = this.pick() ?? this.own;
    const spare = this.stage.fallback;
    const free = (ref: AgentRef, anyway = false) => !tried?.has(refName(ref)) && (anyway || !this.limited(ref, known));
    if (free(own, forced) && (forced || !this.stays(own, known))) return { ref: own, spare: false };
    if (spare && free(spare)) return { ref: spare, spare: true };
    // One that failed isn't waited for: its limits say nothing about when it can review.
    const failed = this.onFallback() && this.held.handover!.cause !== "limit";
    const wait = [...(failed ? [] : [own]), ...(spare ? [spare] : [])]
      .flatMap((r) => {
        const until = known[refName(r)];
        return until === undefined ? [] : [{ agent: r.agent, until }];
      })
      .sort((a, b) => a.until - b.until)[0];
    return { wait };
  }

  /** Whether it's on the fallback and stays there. One handed over for a usage limit goes back once its agent's reset time has passed. */
  private stays(own: AgentRef, known: Record<string, number>): boolean {
    return (
      this.onFallback() &&
      (this.held.handover!.cause !== "limit" || !((known[refName(own)] ?? Infinity) <= this.deps.now()))
    );
  }

  /** The agent for the next session, with any handover that takes made. With none, how the review ends: a wait, or the limit that stopped it. */
  private next({ round, tried, limitError }: Review): { ref: AgentRef } | { wait: Limited } | { error: unknown } {
    const next = this.judge({ tried, forced: round.forced });
    if (!("ref" in next)) {
      if (next.wait) return { wait: next.wait };
      return {
        error: this.onFallback()
          ? this.bothFailed(WENT_WRONG.limit, limitOf(limitError) ?? String(limitError), true)
          : limitError,
      };
    }
    // Only when it's on the fallback, so `left` survives.
    if (!next.spare) {
      if (this.onFallback()) this.held.handover = undefined;
    } else if (!this.onFallback()) this.handOver(round, "limit", limitOf(limitError) ?? "");
    return { ref: next.ref };
  }

  /** A usage limit is no try of the reviewer's. A pick made since goes first, then the fallback, as judge() says. */
  private async hitLimit(review: Review, ref: AgentRef, limit: string, e: unknown): Promise<"moved" | "uncounted"> {
    review.tried.add(refName(ref));
    review.limitError = e;
    saveLimitHit(this.deps.store, this.taskId, ref, limit, {
      now: this.deps.now(),
      gap: this.deps.limitGap,
      reviewer: this.name,
    });
    if (!this.stage.fallback) return "uncounted";
    await this.mayHandOver(review.round, limit);
    return "moved";
  }

  /** A turn gave no verdict. */
  private async failed(review: Review, ran: AgentRef, attempt: number, failure: string): Promise<Try> {
    return (await this.movesOn(review, attempt > 0 ? "failed" : undefined, ran, failure, this.owesPick()))
      ? "moved"
      : { failed: failure };
  }

  /**
   * Whether this review has another agent to go to, with its own tries. cause is why ref can't give a verdict, or
   * undefined when it has a try left. The failure was the old model's, so a pick that waits comes first. Otherwise the
   * review goes to the fallback, once. A usage limit never comes here: hitLimit() and next() deal with it.
   */
  private async movesOn(
    { round, tried }: Review,
    cause: "failed" | "guard" | undefined,
    ref: AgentRef,
    error: string,
    waiting: boolean,
  ): Promise<boolean> {
    if (!this.stage.fallback) return false;
    await this.unlessStopped(error);
    if (waiting) return true;
    if (!cause || this.held.handover) return false;
    await this.mayHandOver(round, error);
    // Your retry forces the reviewer's own agent, which would otherwise be picked again.
    tried.add(refName(ref));
    this.handOver(round, cause, error);
    await this.save();
    return true;
  }

  /** Throws when a quit, a halt or a drop ended the turn: the reviewer didn't fail. */
  private async unlessStopped(error: string) {
    if (await this.deps.stopped(this.taskId)) throw new Error(error);
  }

  /** Throws when a stop, a reload or a spent budget comes before a handover. The next Orbit runs the review again. */
  private async mayHandOver({ task }: Round, error: string) {
    await this.unlessStopped(error);
    this.deps.reload.stopIfDraining();
    // A turn that failed was never checked against the budget.
    await this.deps.settle(task);
    await this.unlessStopped(error);
  }

  /** Gives this reviewer's reviews to the fallback, and says so. */
  private handOver({ task }: Round, cause: Handover["cause"], error: string) {
    const why = inShort(error);
    this.held.handover = { cause, error: why };
    log("engine", "reviewer_fallback", { reviewer: this.name, fallback: this.spareName, cause, error }, this.taskId);
    this.show(`: ${this.handed()}`, "in_progress");
    this.deps.say(task, `Review by ${this.name}: ${this.handed()}${cause === "limit" ? "" : `: ${why}`}`);
  }

  /** The fallback couldn't give a verdict either. */
  private bothFailed(what: string, error: string, final = false) {
    const { cause, error: before } = this.held.handover!;
    const { name, spareName } = this;
    return new FallbackFailed(
      `Reviewer ${name} and its fallback ${spareName} both failed, so the task wasn't judged.\n\n- ${name} ${WENT_WRONG[cause]}${before ? `: ${before}` : ""}\n- ${spareName} ${what}: ${inShort(error)}\n\nA retry starts with ${name}${this.limited(this.pick() ?? this.own) ? " once its limit has reset, and with " + spareName + " until then" : ""}. If an agent or model is wrong (the model may not exist), ${CHANGE_IT}`,
      final,
    );
  }

  // What it knows

  /** Whether the fallback has this reviewer's reviews. */
  private onFallback(): boolean {
    return !!this.stage.fallback && !!this.held.handover && !this.held.handover.left;
  }
  private get spareName() {
    return this.stage.fallback && refName(this.stage.fallback);
  }
  private pick(): AgentRef | undefined {
    return this.deps.store.models(this.taskId).picks?.[this.key];
  }
  /** What its session runs now or ran last, a live model change included. */
  private last(): Running | undefined {
    return this.deps.store.models(this.taskId).running?.[this.name];
  }
  private limited(ref: AgentRef, known = this.deps.store.limits()): boolean {
    return (known[refName(ref)] ?? 0) > this.deps.now();
  }
  private asked(): boolean {
    return this.deps.asked(this.taskId, this.key);
  }
  /** Whether a pick waits for its next session. One on the fallback stays there: only a new pick moves it. Never while draining or while the user is asked about another, when no session starts. */
  private owesPick(): boolean {
    const pick = this.pick();
    return !this.deps.reload.draining && !this.onFallback() && !this.asked() && !!pick && !sameRun(this.last(), pick);
  }

  // Its line in the feed

  private handed() {
    return `${HANDED[this.held.handover!.cause]}, handed to ${this.spareName}`;
  }
  /** What the line adds once the fallback has the review. */
  private by() {
    return this.onFallback() ? ` (${this.handed()})` : "";
  }
  private show(how: string, status: string) {
    this.deps.feed(this.taskId, {
      kind: "tool",
      id: "review-" + this.name,
      title: `Review by ${this.name}${how}`,
      status,
    });
  }
}
