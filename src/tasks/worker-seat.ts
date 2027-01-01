// What a build stage's worker runs, and whether it keeps its open session: the user's pick, the stage's escalate agent and a reload.
import { effortOption, spec, type AgentKind } from "../agents/registry.ts";
import { liveModelName, type AgentSession } from "../acp/session.ts";
import type { Stage as LifecycleStage } from "../config/lifecycle.ts";
import type { AgentRef } from "../config/workflow.ts";
import { log } from "../log.ts";
import { askedNote } from "./model-pick.ts";
import type { Reload } from "./reload.ts";
import { putPick, sameRun, type RunsNow } from "./reviewer-seat.ts";
import { workerKey, type Running, type Task, type TaskStore } from "./store.ts";

/** The name of every worker's session, in the task's saved files. */
const WORKER = "worker";
/** How long a live session gets to take a new model or effort. */
const SWITCH_MS = 20_000;

type BuildStage = Extract<LifecycleStage, { kind: "build" }>;

/** A task needs a new session for a worker or reviewer whose model the user is being asked about, so it waits for the answer. */
export class PickWait extends Error {
  constructor(who: string) {
    super(askedNote(who));
  }
}

/** A worker with its session open. The engine keeps what it knows of the worker's turns on it too. */
export type OpenWorker = {
  session: AgentSession;
  /** The build stage it works for. */
  stage: string;
  agent: AgentKind;
  /** The files outside the owned paths that its edit guard lets through. */
  extra: string[];
};

type Deps<W extends OpenWorker> = {
  store: Pick<TaskStore, "models" | "patchModels" | "state" | "patchState">;
  reload: Pick<Reload, "draining" | "stopIfHandingOver">;
  /** Who the user is being asked about, when it's this worker's model. key: its workerKey. */
  asked: (taskId: string, key: string) => string | undefined;
  /** Starts a session on ref. extra: files outside the owned paths it may edit. The worker's own extra can hold more. */
  start: (task: Task, stage: BuildStage, ref: AgentRef, extra: string[]) => Promise<W>;
  /** Says a line in the task's thread. */
  say: (task: Task, text: string) => void;
};

/** What the engine asks of a worker for a fix round. */
export type FixRound = {
  /** Starts a worker when the stage has none open. */
  startIfNone?: boolean;
  /** Never keeps the open session, because its last try at this round failed. */
  afresh?: boolean;
  /** Files outside the owned paths that a new session may edit. */
  extra?: string[];
};

/** What a task's seats hold between calls. A task has one worker open at a time, whichever stage it's for. */
type Held<W> = { worker?: W; escalated: Set<string> };

/** Every task's worker seats, and what they hold. */
export class WorkerSeats<W extends OpenWorker> {
  private tasks = new Map<string, Held<W>>();

  constructor(private deps: Deps<W>) {}

  /** The seat of a build stage's worker. */
  of(taskId: string, stage: BuildStage): WorkerSeat<W> {
    return new WorkerSeat(this.deps, this.held(taskId), taskId, stage);
  }

  /** The task's open worker, whichever stage it's for. */
  current(taskId: string): W | undefined {
    return this.tasks.get(taskId)?.worker;
  }

  /** The tasks with a worker's session open. */
  open(): string[] {
    return [...this.tasks].flatMap(([id, { worker }]) => (worker ? [id] : []));
  }

  /** After a reload: the stages that had escalated still have. buildStage: the one the task is on. */
  restore(taskId: string, buildStage: string) {
    const saved = this.deps.store.state(taskId).escalated;
    // true is from an Orbit that escalated a whole task.
    const stages = saved === true ? [buildStage] : saved || [];
    for (const name of stages) this.held(taskId).escalated.add(name);
  }

  /** After a reload: a session that outlived it is the task's worker again. */
  rejoin(taskId: string, worker: W) {
    this.held(taskId).worker = worker;
  }

  /** Closes the task's worker. Its next turn starts another. */
  close(taskId: string) {
    const held = this.tasks.get(taskId);
    if (held) closeWorker(held);
  }

  private held(taskId: string): Held<W> {
    const held = this.tasks.get(taskId) ?? { escalated: new Set<string>() };
    this.tasks.set(taskId, held);
    return held;
  }
}

function closeWorker(held: Held<OpenWorker>) {
  held.worker?.session.close();
  held.worker = undefined;
}

/**
 * The worker of one build stage of one task. It decides which agent and model the worker runs, and whether a turn goes
 * to the open session or a new one. The engine asks it for a worker before each turn, then prompts that worker itself.
 * With no fallback, a worker's usage limit is the engine's to wait out (ADR 0058).
 */
export class WorkerSeat<W extends OpenWorker> {
  private readonly key: string;

  /** Get one from WorkerSeats.of(). */
  constructor(
    private deps: Deps<W>,
    private held: Held<W>,
    private taskId: string,
    private stage: BuildStage,
  ) {
    this.key = workerKey(stage.name);
  }

  // What it runs

  /** What its next session runs: the user's pick, else escalate for a fix round or once the stage has escalated, else the stage's own. */
  next({ fixing = false } = {}): AgentRef {
    const escalates = fixing || this.held.escalated.has(this.stage.name);
    return this.pick() ?? ((escalates && this.stage.escalate) || this.stage);
  }

  /** What its session in this stage runs or last ran, else what its first will run. */
  runs(): AgentRef {
    return this.last() ?? this.next();
  }

  /** The user's pick, while it waits for the worker's next session. */
  waiting(): AgentRef | undefined {
    const pick = this.pick(),
      last = this.last();
    return pick && last && !sameRun(last, pick) ? pick : undefined;
  }

  /** Its open session. */
  session(): AgentSession | undefined {
    return this.worker()?.session;
  }

  /**
   * The user picked it another agent, model or effort. Its open session switches to that at once if it can. Otherwise the
   * pick waits for the next one. now: what it runs, by its session's own word. Returns the pick as saved, and whether it's live.
   */
  async take(pick: AgentRef, now: AgentRef): Promise<{ pick: AgentRef; live: boolean }> {
    const switched = await switchSession(this.taskId, this.stage.name, () => this.session(), now, pick);
    const seat = { key: this.key, label: WORKER };
    this.deps.store.patchModels(this.taskId, (m) => putPick(m, seat, switched.pick, switched.runsNow));
    return { pick: switched.pick, live: !!switched.runsNow?.live };
  }

  // Its session. Each of these leaves the task with a worker to prompt, unless it says otherwise.

  /** For the stage's build, or a message with no worker open: keeps this stage's worker, and replaces another stage's. */
  async toBuild(task: Task) {
    if (this.worker()) return;
    if (this.held.worker) this.closeToReplace();
    await this.start(task, this.next());
  }

  /**
   * For a fix round. With the stage's escalate set, the first one replaces the worker with one on that agent, and later
   * rounds keep it. A pick takes escalate's place, so it never escalates the stage. Returns whether the worker is new to
   * the task. With none open and no startIfNone, there may still be none.
   */
  async toFix(task: Task, { startIfNone = false, afresh = false, extra = [] }: FixRound = {}): Promise<boolean> {
    if (afresh) this.closeToReplace();
    const escalates = !this.pick() && !!this.stage.escalate && !this.held.escalated.has(this.stage.name);
    const needsStart = !this.worker() && (startIfNone || afresh);
    if (!escalates && !needsStart) return false;
    this.stopIfAsked();
    this.closeToReplace();
    const ref = this.next({ fixing: true });
    await this.start(task, ref, extra);
    // Only once the session is open, so a failed start leaves the next try to escalate and say so.
    if (escalates) this.markEscalated(task, ref);
    return true;
  }

  /**
   * For a turn in a rebase: keeps the worker unless a pick waits or its guard would refuse one of these files. outside:
   * the files the turn may edit outside the owned paths. Returns whether the worker is new to the task.
   */
  async toRebase(task: Task, outside: string[]): Promise<boolean> {
    const worker = this.worker();
    if (worker && outside.every((f) => worker.extra.includes(f)) && !this.owesPick()) return false;
    this.stopIfAsked();
    this.closeToReplace();
    await this.start(task, this.next(), outside);
    return true;
  }

  /**
   * Before any other turn: a pick that waits replaces the open worker. The new one may edit what the old one could, and
   * outside too. Returns whether it did.
   */
  async toPick(task: Task, outside: string[]): Promise<boolean> {
    if (!this.owesPick()) return false;
    const extra = [...new Set([...(this.worker()?.extra ?? []), ...outside])];
    this.closeToReplace();
    await this.start(task, this.next(), extra);
    return true;
  }

  private async start(task: Task, ref: AgentRef, extra: string[] = []) {
    this.stopIfAsked();
    const worker = await this.deps.start(task, this.stage, ref, extra);
    this.held.worker = worker;
    if (!worker.extra.length) return;
    this.deps.store.patchState(this.taskId, (s) => {
      const saved = s.seats?.[WORKER];
      if (saved) saved.extra = worker.extra;
    });
  }

  /** Closes the task's worker, whichever stage it's for. A handover closes no session, so the next Orbit does this step. */
  private closeToReplace() {
    this.deps.reload.stopIfHandingOver();
    closeWorker(this.held);
  }

  /** Throws PickWait when the user is being asked about this worker: it starts no new session until they answer. */
  private stopIfAsked() {
    const who = this.deps.asked(this.taskId, this.key);
    // A reload stops the start itself.
    if (who !== undefined && !this.deps.reload.draining) throw new PickWait(who);
  }

  private markEscalated(task: Task, ref: AgentRef) {
    this.held.escalated.add(this.stage.name);
    this.deps.store.patchState(this.taskId, (s) => {
      s.escalated = [...this.held.escalated];
    });
    this.deps.say(task, `Escalated to ${ref.agent}/${ref.model ?? "default model"}`);
    log("engine", "escalated", { agent: ref.agent, model: ref.model, effort: ref.effort }, this.taskId);
  }

  // What it knows

  /** The open worker, if it's this stage's. */
  private worker(): W | undefined {
    const { worker } = this.held;
    return worker?.stage === this.stage.name ? worker : undefined;
  }
  private pick(): AgentRef | undefined {
    return this.deps.store.models(this.taskId).picks?.[this.key];
  }
  /** What its session in this stage runs now or ran last, a live model change included. */
  private last(): Running | undefined {
    const last = this.deps.store.models(this.taskId).running?.[WORKER];
    return last?.stage === this.stage.name ? last : undefined;
  }
  /** Whether a pick waits for its next session. Never while draining or while the user is asked about another, when no session starts. */
  private owesPick(): boolean {
    if (this.deps.reload.draining || this.deps.asked(this.taskId, this.key) !== undefined) return false;
    const pick = this.pick();
    return !!pick && !sameRun(this.last(), pick);
  }
}

/**
 * Tries to move a worker's or reviewer's open session to a pick for the same agent. openSession: the seat's session at
 * the time of the call. If that changes during the switch, the pick waits for the session after it. Returns the pick,
 * without an effort the new model has no option for, and what the session was found to run, if that changed.
 */
export async function switchSession(
  taskId: string,
  stage: string,
  openSession: () => AgentSession | undefined,
  now: AgentRef,
  pick: AgentRef,
): Promise<{ pick: AgentRef; runsNow?: RunsNow }> {
  const session = openSession();
  if (!session || pick.agent !== now.agent) return { pick };
  const set = await setLive(taskId, session, now, pick);
  if (openSession() !== session) return { pick: set.ref };
  // A switch that failed half way and couldn't be undone left the session on the new model.
  const running = set.ok ? set.ref : set.model ? { ...now, model: set.model } : undefined;
  if (!running) return { pick: set.ref };
  const name = liveModelName(pick.agent, session.options);
  return { pick: set.ref, runsNow: { live: set.ok, running: { stage, ...running, ...(name ? { name } : {}) } } };
}

/**
 * Sets the model and effort on a live session. ok: it runs ref now. An effort the new model has no option for is left out
 * of ref. When it fails after the model changed, the old model is put back, and `model` names the new one if that failed too.
 */
async function setLive(
  taskId: string,
  session: AgentSession,
  now: AgentRef,
  ref: AgentRef,
): Promise<{ ok: boolean; ref: AgentRef; model?: string }> {
  const set = async (what: "model" | "effort", value: string) => {
    if (!session.setOption) throw new Error("The session can't change it.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The agent didn't answer within ${SWITCH_MS / 1000}s.`)), SWITCH_MS);
    });
    try {
      await Promise.race([session.setOption(what, value), late]);
    } finally {
      clearTimeout(timer);
    }
  };
  let changed = false;
  try {
    if (ref.model !== now.model) {
      await set("model", ref.model!);
      changed = true;
    }
    const option = effortOption(spec(ref.agent), session.options);
    if (changed && session.options?.length && !option) return { ok: true, ref: { agent: ref.agent, model: ref.model } };
    if (ref.effort && ref.effort !== (option?.current ?? now.effort)) await set("effort", ref.effort);
    return { ok: true, ref };
  } catch (e) {
    log("engine", "model_switch_failed", { ...ref, error: String(e instanceof Error ? e.message : e) }, taskId);
    if (!changed) return { ok: false, ref };
    const back = now.model
      ? await set("model", now.model).then(
          () => true,
          () => false,
        )
      : false;
    return { ok: false, ref, ...(back ? {} : { model: ref.model }) };
  }
}
