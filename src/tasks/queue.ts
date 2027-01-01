// Which task starts next, and why each of the others waits. The queue decides, and the engine acts on it: every decision
// goes to the engine as data, through carryOut.

import { neverClash, type Settings } from "../config/load.ts";
import { type Workflow } from "../config/workflow.ts";
import { haltRefusal } from "../halt/state.ts";
import { log, logError } from "../log.ts";
import { HOLD_MS, waitNote, type Machine, type Short } from "../machine.ts";
import { HoldNotice } from "./hold-notice.ts";
import { askedNote, type PendingPick } from "./model-pick.ts";
import { limitedNote, runIsIdle, slotless } from "./moves.ts";
import type { Places } from "./places.ts";
import type { Reload } from "./reload.ts";
import { withoutFolderMark } from "./results/spec.ts";
import { spent, type IdleWake, type Task, type TaskStore } from "./store.ts";

/** The longest the queue sleeps before it looks at the tasks waiting for a usage limit again. A timer stops while the machine sleeps, so a long one would come late. */
const LIMIT_POLL = 60_000;
/** How often the queue looks for a free shared place while a task waits for one, and after an error reading or saving them. */
const PLACE_POLL = 1_000;
const PLACE_ERROR_POLL = 30_000;

const short = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));

const HALT_NOTE = "Waiting: orbit halt is on. Run orbit halt --lift to carry on.";
const RUN_BUDGET_NOTE = "Waiting: the run's token budget is spent.";
/** Why a task waits when only workers.maxAcrossRepos holds it back. */
const sharedNote = (max: number) =>
  `Waiting for the limit shared by your open Orbits. It lets ${max} ${max === 1 ? "task" : "tasks"} run at once.`;

/** What the queue decided about one queued task. */
export type Decision =
  /** Build or review it. It already has its worker slot, and its shared place. */
  | { kind: "start"; task: Task }
  /** Carry on its spec or merge, which needs no worker slot. */
  | { kind: "startWithoutSlot"; task: Task }
  /** It stays queued, and note says why. */
  | { kind: "wait"; task: Task; note: string }
  /** It stays queued until the user answers about its model. A usage limit it waited for is over. */
  | { kind: "waitForPick"; task: Task; note: string }
  /** The question about its model is settled, so its note is out of date. */
  | { kind: "pickSettled"; task: Task }
  /** It can't start without the user. final: no move of the orchestrator's can clear it. */
  | { kind: "block"; task: Task; reason: string; final: boolean };

export type QueueLimits = {
  /** The most tasks this Orbit works on at once (workers.max). */
  workers: number;
  startOverlappingTasks?: boolean;
  places?: Places;
  /** Set only when work waits for a busy machine (holdNewWorkWhenMachineBusy). */
  machine?: Machine;
  /** Set only when extra tasks may start (workers.maxAcrossReposWhenQuiet). places is set with it. */
  quiet?: Machine;
};

/** What the queue needs from the engine. */
export type QueueDeps = {
  repo: string;
  workflow: Workflow;
  store: TaskStore;
  reload: Reload;
  limits: QueueLimits;
  on: { notice(text: string, tone?: "good" | "bad"): void; idle?(): void };
  /**
   * Acts on a decision. The pass waits for it, so what it saves is saved before pump() resolves. It must not wait for the
   * work it starts, nor for the queue.
   */
  carryOut(decision: Decision): Promise<void>;
  budget(): Promise<Settings["budget"]>;
  runTokens(all?: Task[]): Promise<number>;
  /** The model the user is being asked about for this task, if any. */
  askedPick(id: string): PendingPick | undefined;
  /** Whether the task would start with the worker or reviewer that question is about. */
  startsAsked(task: Task, asked: PendingPick): Promise<boolean>;
  /** When the model the task would start on is due back, if it's out of quota. */
  startLimit(task: Task): Promise<number | undefined>;
};

/** What one pass read at its start, and what it has found so far. */
type Pass = {
  byId: Map<string, Task>;
  /** In the order they may start. */
  queued: Task[];
  running: Task[];
  halted: boolean;
  runSpent: boolean;
  tokensPerTask: number | undefined;
  lowMemory: boolean;
  /** Memory has been low for so long that one task starts anyway. */
  forced: boolean;
  /** The places only count for extra tasks, and can't be read. The rest of the queue doesn't need them. */
  placesUnread: boolean;
  /** Tasks put first that are waiting only for a worker or for paths. Later tasks don't take those paths before them. */
  first: Task[];
  /** With startOverlappingTasks: ready tasks held back only by their paths. They get the workers left once the others have started. */
  sharing: Task[];
  /** Ready tasks that only a limit on workers holds back, in order. */
  over: Task[];
  /** Set once a task is refused a shared place. */
  full: boolean;
  /** The tasks low memory holds. */
  heldBack: string[];
  /** When the first task waiting for a usage limit is due. */
  due: number;
  /** The IDs of the tasks it started. */
  started: Set<string>;
};

export class TaskQueue {
  /** Tasks holding a worker slot, from the start of build until they finish, block or need you. */
  private active = new Set<string>();
  /** Tasks queued again after a reload or restart because their worker is gone. They start before tasks that were only queued. */
  private carriedOn = new Set<string>();
  /** The last pass in line. Each one starts when the one before it ends. */
  private passes: Promise<void> = Promise.resolve();
  /** Set while the engine restores its tasks. Every pass waits for it, so nothing starts before the tasks under way have their slots back. */
  private restoring?: PromiseWithResolvers<void>;
  private restored = false;
  /** The run's budget was spent at the last pass, so the user has been told. */
  private runStopped = false;
  /** The run is idle with news to tell, but a halt or a spent budget holds it back. */
  private idleHeld = false;
  /** Wakes the queue when the first task that waits for a usage limit is due. */
  private limitTimer?: ReturnType<typeof setTimeout>;
  /** Looks for a free shared place while a task waits for one. Another Orbit gives one back without telling this one. */
  private placeTimer?: ReturnType<typeof setTimeout>;
  /** Since when low memory has held the queue, and when it last let one task start anyway, by the machine's clock. */
  private heldSince?: number;
  private forcedAt?: number;
  /** Stops looking for memory to free up. Set while low memory holds a task. */
  private unwatchMemory?: () => void;
  /** Stops looking for the machine to go quiet. Set while a task could start as an extra. */
  private unwatchQuiet?: () => void;
  /** Tells the user when work has been held for a while. Set only when work waits for the machine. */
  private holdNotice?: HoldNotice;

  constructor(private d: QueueDeps) {
    const { machine } = d.limits;
    if (!machine) return;
    this.holdNotice = new HoldNotice(
      machine,
      (text) => d.on.notice(text),
      (id, held) => {
        // While nothing may start, freeing up memory or CPU starts nothing.
        if (this.stopping || haltRefusal(d.repo)) return false;
        const status = d.store.current(id)?.status;
        return held === "task" ? status === "queued" : status !== "done" && status !== "dropped";
      },
    );
  }

  private get stopping() {
    return this.d.reload.draining || this.d.reload.closing;
  }

  // Passes

  /**
   * Starts every queued task that can run: its dependencies are done, a worker slot is free, and no running task
   * owns the same paths. With `startOverlappingTasks`, workers still free then take the tasks that share paths (ADR 0052). While the
   * machine is quiet, one task that only the limits hold back may then start as an extra (ADR 0062).
   * Runs one at a time, so two calls never start the same task. It waits for whileHeld() to end, so nothing in there may
   * wait for it. Returns whether `id` started.
   */
  pump(id?: string): Promise<boolean> {
    const started = new Set<string>();
    // Counted as work, so a handover can't miss a build it starts.
    const end = this.d.reload.begin("flow");
    this.passes = this.passes
      .then(async () => {
        await this.restoring?.promise;
        if (!this.d.reload.draining) await this.runPass(started);
      })
      .catch((e) => this.passFailed(e))
      .finally(end);
    return this.passes.then(() => id !== undefined && started.has(id));
  }

  /** Runs a change to a queued task between two passes, so none starts the task part way through. */
  betweenPasses(change: () => Promise<void>): Promise<void> {
    const done = this.passes.then(change);
    this.passes = done.catch(() => {});
    return done;
  }

  /** Runs the engine's restore with the queue held: no pass goes ahead until it's done. It must not wait for one, or it never ends. */
  async whileHeld(restore: () => Promise<void>): Promise<void> {
    const restoring = (this.restoring = Promise.withResolvers<void>());
    try {
      await restore();
      this.restored = true;
    } finally {
      this.restoring = undefined;
      restoring.resolve();
    }
  }

  /** Whether whileHeld() is running, so waiting for pump() would never end. */
  get isHeld(): boolean {
    return !!this.restoring;
  }

  private async runPass(started: Set<string>) {
    const pass = await this.readTasks(started);
    for (const task of pass.queued) await this.decide(task, pass);
    for (const task of pass.sharing) await this.decideSharing(task, pass);
    if (this.d.limits.quiet) await this.startExtra(pass);
    this.settlePlaces(pass);
    this.settleMemory(pass);
    this.setLimitTimer(pass.due);
    if (await this.judgeIdle()) this.d.on.idle?.();
  }

  private passFailed(e: unknown) {
    if (this.d.limits.places?.max !== undefined) this.watchPlaces(PLACE_ERROR_POLL);
    if (this.d.limits.quiet) this.watchQuiet(PLACE_ERROR_POLL);
    if (this.heldSince !== undefined) this.watchMemory(PLACE_ERROR_POLL);
    logError("engine", "start_queued_tasks", e);
    this.d.on.notice("Orbit couldn't start queued tasks: " + String(e), "bad");
  }

  /** Reads what a pass goes by, and frees the slots of tasks that stopped. */
  private async readTasks(started: Set<string>): Promise<Pass> {
    const placesUnread = !(await this.refreshPlaces());
    const all = await this.d.store.list();
    const byId = new Map(all.map((t) => [t.id, t]));
    const budget = await this.d.budget();
    const runSpent = await this.isRunSpent(budget, all);
    if (runSpent && !this.runStopped)
      this.d.on.notice(
        `The run's token budget (${short(budget!.totalTokens!)}) is spent, so no new work starts. Raise budget.totalTokens in .orbit/config.json, or run orbit budget reset, to go on.`,
        "bad",
      );
    this.runStopped = runSpent;
    const halted = !!haltRefusal(this.d.repo);
    this.forgetStopped(byId);
    const { machine } = this.d.limits;
    const lowMemory = !!machine?.isShort("memory");
    if (!lowMemory) this.forcedAt = undefined;
    const heldTooLong = this.heldSince !== undefined && machine!.now() - this.heldSince >= HOLD_MS;
    return {
      byId,
      queued: this.inOrder(all),
      running: all.filter((t) => this.active.has(t.id)),
      halted,
      runSpent,
      tokensPerTask: budget?.tokensPerTask,
      lowMemory,
      forced: lowMemory && heldTooLong,
      placesUnread,
      first: [],
      sharing: [],
      over: [],
      full: false,
      heldBack: [],
      due: Infinity,
      started,
    };
  }

  /** False when the places can't be read and only extra tasks need them. Throws when every task needs them. */
  private async refreshPlaces(): Promise<boolean> {
    const { places } = this.d.limits;
    try {
      await places?.refresh();
      return true;
    } catch (e) {
      if (places!.max !== undefined) throw e;
      logError("engine", "read_places", e);
      return false;
    }
  }

  /** Only a task building or in review holds a slot. Anything that stopped gives it back, so it can't hold the queue. */
  private forgetStopped(byId: Map<string, Task>) {
    for (const id of [...this.active]) {
      const t = byId.get(id);
      if (!t || !(t.status === "queued" || t.status === "working") || t.stage === "merge") {
        this.freeSlot(id);
        log("engine", "slot_freed", { status: t?.status, stage: t?.stage }, id);
      }
    }
    for (const id of this.carriedOn) if (byId.get(id)?.status !== "queued") this.carriedOn.delete(id);
  }

  /** The queued tasks. Those a reload or restart carried on go first. Then those the orchestrator put first, the latest first. Then by ID. */
  private inOrder(all: Task[]): Task[] {
    const carried = (t: Task) => Number(this.carriedOn.has(t.id));
    return all
      .filter((t) => t.status === "queued" && !this.active.has(t.id))
      .sort(
        (a, b) =>
          carried(b) - carried(a) ||
          (b.priority ?? 0) - (a.priority ?? 0) ||
          a.id.localeCompare(b.id, undefined, { numeric: true }),
      );
  }

  // Deciding on one task

  private wait(task: Task, note: string): Promise<void> {
    return this.d.carryOut({ kind: "wait", task, note });
  }

  private waitForPick(task: Task, asked: PendingPick): Promise<void> {
    return this.d.carryOut({ kind: "waitForPick", task, note: askedNote(asked.who) });
  }

  /** Starts a queued task, says why it waits, blocks it, or leaves it for the workers still free at the end. */
  private async decide(task: Task, pass: Pass): Promise<void> {
    const asked = this.d.askedPick(task.id);
    if (task.waitsForPick && !asked) await this.d.carryOut({ kind: "pickSettled", task });
    if (pass.halted) return this.wait(task, HALT_NOTE);
    // It holds no worker and no paths until its agent is due back.
    if (task.limited && task.limited.until > Date.now()) {
      pass.due = Math.min(pass.due, task.limited.until);
      return this.wait(task, limitedNote(task.limited));
    }
    const overBudget = overTaskBudget(task, pass.tokensPerTask);
    if (overBudget) return this.d.carryOut({ kind: "block", task, reason: overBudget, final: true });
    if (slotless(task)) return this.decideSlotless(task, asked, pass);

    const after = task.after ?? [];
    const gone = after.find((id) => {
      const status = pass.byId.get(id)?.status;
      return status === undefined || status === "dropped";
    });
    if (gone) {
      const fate = pass.byId.has(gone) ? "was dropped" : "no longer exists";
      const reason = `${gone} ${fate}, and this task builds on it. Drop this task, or ask the orchestrator for a new plan.`;
      return this.d.carryOut({ kind: "block", task, reason, final: false });
    }
    const unfinished = after.filter((id) => pass.byId.get(id)!.status !== "done");
    const ready = !pass.runSpent && !unfinished.length;
    // It takes no worker and no paths, so other tasks still start.
    if (asked && ready && (await this.d.startsAsked(task, asked))) return this.waitForPick(task, asked);

    if (pass.runSpent) return this.wait(task, RUN_BUDGET_NOTE);
    if (unfinished.length) return this.wait(task, `Waiting for ${unfinished.join(" and ")} to finish.`);
    return this.decideReady(task, pass);
  }

  /** A spec agent, or a merge's worker, needs no free worker, and waits for no other task and no paths. */
  private async decideSlotless(task: Task, asked: PendingPick | undefined, pass: Pass): Promise<void> {
    if (asked && task.waitsForPick) return this.waitForPick(task, asked);
    if (pass.runSpent) return this.wait(task, RUN_BUDGET_NOTE);
    pass.started.add(task.id);
    // Looked at again, in case something else had the task.
    pass.due = Math.min(pass.due, Date.now() + LIMIT_POLL);
    return this.d.carryOut({ kind: "startWithoutSlot", task });
  }

  /** Only workers, paths, memory and shared places can still hold this task back. */
  private async decideReady(task: Task, pass: Pass): Promise<void> {
    const noWorker = this.noWorkerNote(task, pass);
    const pathsTaken = this.pathsNote(task, pass);
    const mayOverlap = !noWorker && !!this.d.limits.startOverlappingTasks;
    // One carried on doesn't wait for tasks that share no paths to take the free workers first.
    const startsAnyway = mayOverlap && this.carriedOn.has(task.id);
    const note = noWorker ?? pathsTaken;
    if (note && !startsAnyway) {
      if (task.priority) pass.first.push(task);
      if (mayOverlap) {
        pass.sharing.push(task);
        return;
      }
      if (noWorker) pass.over.push(task);
      return this.wait(task, note);
    }
    const refused = await this.tryStart(task, pass);
    if (!refused) return;
    if (task.priority) pass.first.push(task);
    if (pass.full) pass.over.push(task);
    return this.wait(task, refused);
  }

  /** A task that shares paths takes a worker the others left free. */
  private async decideSharing(task: Task, pass: Pass): Promise<void> {
    const noWorker = this.noWorkerNote(task, pass);
    const note = noWorker ?? (await this.tryStart(task, pass));
    if (!note) return;
    if (noWorker || pass.full) pass.over.push(task);
    return this.wait(task, note);
  }

  private noWorkerNote(task: Task, { running, full }: Pass): string | undefined {
    if (running.length >= this.d.limits.workers) return `Waiting for a free worker. ${running.length} are busy.`;
    const { places } = this.d.limits;
    // One a reload carried on kept its place, so it needs no other.
    return full && !places!.has(task.id) ? sharedNote(places!.max!) : undefined;
  }

  private pathsNote(task: Task, { running, first }: Pass): string | undefined {
    const clash = running.find((r) => this.sharesPaths(r, task));
    if (clash) return `Waiting for ${clash.id}, which owns some of the same paths.`;
    const ahead = first.find((r) => this.sharesPaths(r, task));
    return ahead && `Waiting for ${ahead.id}, which is first in line for some of the same paths.`;
  }

  private sharesPaths(a: Task, b: Task): boolean {
    return overlaps(a.owned, b.owned, neverClash(this.d.workflow));
  }

  /** Starts a task, or returns why it waits: memory is low, every shared place is taken, or an Orbit that has waited longer is due the next one. */
  private async tryStart(task: Task, pass: Pass): Promise<string | undefined> {
    const { places, machine } = this.d.limits;
    // Before it asks for a place, so it doesn't stand in line for one it can't use.
    if (pass.lowMemory && !pass.forced) {
      pass.heldBack.push(task.id);
      return waitNote("memory");
    }
    if (places && !places.take(task.id)) {
      pass.full = true;
      return sharedNote(places.max!);
    }
    if (pass.forced) {
      pass.forced = false;
      this.heldSince = this.forcedAt = machine!.now();
      log("engine", "forced_start", { what: "memory" satisfies Short }, task.id);
    }
    await this.start(task, pass);
    return undefined;
  }

  /** Call it with no await since the task got its shared place, so nothing can ask for the slot in between. */
  private start(task: Task, pass: Pass): Promise<void> {
    this.active.add(task.id);
    this.carriedOn.delete(task.id);
    pass.running.push(task);
    pass.started.add(task.id);
    return this.d.carryOut({ kind: "start", task });
  }

  // Extra tasks

  /**
   * Starts one of the tasks a limit on workers holds back, if the machine is quiet and the ceiling allows it (ADR 0062).
   * While one could start later, it watches for that.
   */
  private async startExtra(pass: Pass): Promise<void> {
    this.stopWatchingQuiet();
    for (const task of this.extrasInOrder(pass)) {
      const until = await this.d.startLimit(task);
      if (until !== undefined) {
        pass.due = Math.min(pass.due, until);
        continue;
      }
      if (pass.placesUnread) return this.watchQuiet(PLACE_ERROR_POLL);
      if (this.takeExtraPlace(task, pass)) {
        await this.start(task, pass);
        await this.extraStarted(task, pass);
      }
      return;
    }
  }

  /** The tasks that could start as an extra. Those that share no paths go first, as for a free worker. */
  private extrasInOrder({ over, running, first, queued }: Pass): Task[] {
    const clashes = (task: Task) => {
      const ahead = first.filter((r) => queued.indexOf(r) < queued.indexOf(task));
      return [...running, ...ahead].some((r) => this.sharesPaths(r, task));
    };
    const clear = over.filter((t) => !clashes(t));
    return this.d.limits.startOverlappingTasks ? [...clear, ...over.filter(clashes)] : clear;
  }

  /** Whether the task got a place past the limits. Watches for the next chance when it didn't, or when another task may be next. */
  private takeExtraPlace(task: Task, { over, running }: Pass): boolean {
    const readings = this.d.limits.quiet!.quiet();
    let took = false,
      failed = false;
    try {
      took = !!readings && this.d.limits.places!.takeExtra(task.id);
    } catch (e) {
      failed = true;
      logError("engine", "take_extra_place", e, task.id);
    }
    // Another may be next, once this one's load has shown.
    if (!took || over.length > 1) this.watchQuiet(failed ? PLACE_ERROR_POLL : 0);
    if (took) log("engine", "extra_start", { ...readings, running: running.length }, task.id);
    return took;
  }

  /** One more worker is busy now, so the tasks still held back get a new note. */
  private async extraStarted(extra: Task, pass: Pass): Promise<void> {
    const left = pass.over.filter((t) => t !== extra);
    for (const task of left) {
      const note = this.noWorkerNote(task, pass);
      if (note) await this.wait(task, note);
    }
    // This Orbit leaves the line for a shared place when no task here could take one now.
    if (!left.length || pass.running.length >= this.d.limits.workers) pass.full = false;
  }

  // The end of a pass: what still waits is watched for

  private settlePlaces({ full }: Pass) {
    const { places } = this.d.limits;
    if (!places) return;
    // What a reload kept for a task that didn't start goes back. Before the restore, it isn't known which ones will.
    if (this.restored) places.hold(this.active);
    if (full && !this.stopping) return this.watchPlaces();
    this.stopWatchingPlaces();
    if (!this.d.reload.handingOver) places.leave();
  }

  private settleMemory({ heldBack, forced, full }: Pass) {
    this.holdNotice?.holdTasks(heldBack);
    if (heldBack.length) return this.watchMemory();
    this.stopWatchingMemory();
    // One due to start anyway may still be waiting for a shared place.
    if (!(forced && full)) this.heldSince = undefined;
  }

  private setLimitTimer(due: number) {
    clearTimeout(this.limitTimer);
    if (due === Infinity || this.stopping) return;
    const wait = Math.min(Math.max(due - Date.now(), 0), LIMIT_POLL);
    this.limitTimer = setTimeout(() => void this.pump(), wait);
  }

  /** Starts the queue once a shared place is free for this Orbit. A pass sets it again while a task still waits. */
  private watchPlaces(ms = PLACE_POLL) {
    this.stopWatchingPlaces();
    if (this.stopping) return;
    const timer = (this.placeTimer = setTimeout(async () => {
      let free = false,
        failed = false;
      try {
        free = await this.d.limits.places!.free();
      } catch (e) {
        failed = true;
        logError("engine", "read_places", e);
      }
      // Something else started the queue meanwhile, or stopped it.
      if (this.placeTimer !== timer) return;
      if (free) void this.pump();
      else this.watchPlaces(failed ? PLACE_ERROR_POLL : PLACE_POLL);
    }, ms));
  }

  private stopWatchingPlaces() {
    clearTimeout(this.placeTimer);
    this.placeTimer = undefined;
  }

  /** Starts the queue once memory frees up, or once it has been held for so long that one task starts anyway. A pass sets it again while a task still waits. after: the shortest wait first. */
  private watchMemory(after = 0) {
    if (this.stopping) return;
    const machine = this.d.limits.machine!;
    const now = machine.now();
    // A task queued soon after one was let through waits only what's left of the time since.
    this.heldSince ??= this.forcedAt !== undefined && now - this.forcedAt < HOLD_MS ? this.forcedAt : now;
    this.unwatchMemory ??= machine.onReading(() => {
      if (machine.now() - now < after) return;
      if (machine.isShort("memory") && machine.now() - this.heldSince! < HOLD_MS) return;
      this.stopWatchingMemory();
      void this.pump();
    });
  }

  private stopWatchingMemory() {
    this.unwatchMemory?.();
    this.unwatchMemory = undefined;
  }

  /** Starts the queue once the machine is quiet and an extra task could take a place. A pass sets it again while one still waits. after: the shortest wait first. */
  private watchQuiet(after = 0) {
    this.stopWatchingQuiet();
    if (this.stopping) return;
    const machine = this.d.limits.quiet!;
    const from = machine.now();
    let looking = false;
    const off = (this.unwatchQuiet = machine.onReading(async () => {
      if (looking || machine.now() - from < after || !machine.quiet()) return;
      looking = true;
      let free = false,
        failed = false;
      try {
        free = await this.d.limits.places!.freeExtra();
      } catch (e) {
        failed = true;
        logError("engine", "read_places", e);
      }
      looking = false;
      // Something else started the queue meanwhile, or stopped it.
      if (this.unwatchQuiet !== off) return;
      if (failed) this.watchQuiet(PLACE_ERROR_POLL);
      else if (free) {
        this.stopWatchingQuiet();
        void this.pump();
      }
    }));
  }

  private stopWatchingQuiet() {
    this.unwatchQuiet?.();
    this.unwatchQuiet = undefined;
  }

  // Worker slots

  hasSlot(id: string): boolean {
    return this.active.has(id);
  }

  /** A stopped task goes back to work outside a pass, so it takes a slot and a shared place whatever the limits. */
  takeSlot(id: string) {
    this.active.add(id);
    this.d.limits.places?.put([id], true);
  }

  /** Tasks whose agents outlived a reload take their slots back, whatever the limits. They carry on, so it doesn't count as a start. */
  takeBackSlots(ids: string[]) {
    for (const id of ids) this.active.add(id);
    if (this.active.size) this.d.limits.places?.put([...this.active]);
  }

  /** Whether takeSlot() or takeBackSlots() took the count past workers.max. */
  get isOverWorkerLimit(): boolean {
    return this.active.size > this.d.limits.workers;
  }

  /** A task's worker slot goes back, with its shared place. False when it had none. */
  freeSlot(id: string): boolean {
    if (!this.active.delete(id)) return false;
    this.d.limits.places?.give(id);
    return true;
  }

  /** A task gives up its worker slot, so the next one in line can start. */
  release(id: string) {
    if (this.freeSlot(id)) void this.pump();
  }

  /** A task a reload or restart stopped goes ahead of tasks that were only queued. */
  carryOnFirst(id: string) {
    this.carriedOn.add(id);
  }

  /** A task's check waits for the machine, or no longer does. It shares one notice with the tasks low memory holds. */
  holdCheck(id: string, held: boolean) {
    this.holdNotice?.holdCheck(id, held);
  }

  // Whether the run is idle (ADR 0055)

  /** What ended or stopped, when the run is idle now and the orchestrator hasn't been told. Otherwise nothing. */
  async idleNow(): Promise<IdleWake[]> {
    if (!this.d.store.idleWake().length) return [];
    await this.passes;
    return (await this.judgeIdle()) ? this.d.store.idleWake() : [];
  }

  /** Carries on after a halt or a spent budget: starts what waited, or tells the orchestrator the run is idle. */
  async carryOnIfFree(): Promise<void> {
    if ((this.idleHeld || this.runStopped) && !(await this.isRunStopped())) await this.pump();
  }

  /**
   * Whether the orchestrator should be told now that the run is idle. News of a task that ended or stopped while other
   * work goes on is discarded. While the run is halted or its budget is spent, the news is kept.
   */
  private async judgeIdle(): Promise<boolean> {
    this.idleHeld = false;
    // Read before the tasks, so one that ends meanwhile isn't discarded.
    const wake = this.d.store.idleWake();
    if (!wake.length) return false;
    const all = await this.d.store.list();
    if (!runIsIdle(all)) {
      this.d.store.dropIdleWake(wake);
      return false;
    }
    this.idleHeld = await this.isRunStopped(all);
    return !this.idleHeld;
  }

  /** Whether orbit halt or a spent budget.totalTokens stops new work. */
  private async isRunStopped(all?: Task[]): Promise<boolean> {
    return !!haltRefusal(this.d.repo) || this.isRunSpent(await this.d.budget(), all);
  }

  private async isRunSpent(budget: Settings["budget"], all?: Task[]): Promise<boolean> {
    const total = budget?.totalTokens;
    return total !== undefined && (await this.d.runTokens(all)) >= total;
  }

  // Stopping. The engine puts its Reload in the matching state too, which keeps a pass under way from watching again.

  /** For a reload that keeps the agents running. This Orbit's spot in line for a shared place is kept for the next engine. */
  handOver() {
    this.stopLooking();
  }

  /** For a restart, which can still be cancelled: then pump() starts the queue again. This Orbit leaves the line for a shared place. */
  drain() {
    this.stopLooking();
    this.d.limits.places?.leave();
  }

  /** Orbit is quitting, so no notice about held work comes either. */
  close() {
    this.stopLooking();
    this.holdNotice?.stop();
  }

  private stopLooking() {
    clearTimeout(this.limitTimer);
    this.stopWatchingPlaces();
    this.stopWatchingMemory();
    this.stopWatchingQuiet();
  }
}

/** Why a task has spent its own token budget (budget.tokensPerTask), if it has. */
export function overTaskBudget(task: Task, tokensPerTask: number | undefined): string | undefined {
  const used = spent(task);
  if (!tokensPerTask || used < tokensPerTask) return undefined;
  return `${task.id} has used ${short(used)} tokens and its budget is ${short(tokensPerTask)}. Raise budget.tokensPerTask in .orbit/config.json, then retry. Or drop the task.`;
}

/** A path without a leading ./ or a trailing slash. */
const normPath = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");

/** Glob syntax other than `*`. One of these can match a literal `*`, so a glob's text no longer stands for its files. */
const OTHER_GLOB_SYNTAX = /[?[\]{}!\\]/;

/**
 * Whether a shared entry covers every file an owned path can match. Both are normalised. A shared entry with a `*` is a
 * glob, as in `isOwned`. An owned glob whose cover is hard to prove counts as not covered, so its task may wait.
 */
function sharedCovers(shared: string, owned: string): boolean {
  if (shared === owned) return true;
  const ownsWholeRepo = owned === "" || owned === ".";
  if (ownsWholeRepo) return false;
  if (!shared.includes("*")) return shared === withoutFolderMark(owned);

  const matchesShared = (path: string) => new Bun.Glob(shared).match(path);
  // `docs/guide/**` covers the folder `docs/guide` too, though the glob doesn't match that text.
  const sharedFolder = shared.endsWith("/**") ? shared.slice(0, -"/**".length) : undefined;
  const coversFolder = (folder: string) =>
    sharedFolder !== undefined && (matchesShared(folder) || new Bun.Glob(sharedFolder).match(folder));

  if (!owned.includes("*")) return matchesShared(owned) || coversFolder(owned);
  if (OTHER_GLOB_SYNTAX.test(shared) || OTHER_GLOB_SYNTAX.test(owned)) return false;
  if (!owned.includes("**")) return matchesShared(owned);
  // `**` reaches any depth, so the whole folder above it has to be covered.
  const [folderAbove] = owned.split("/**", 1);
  return !folderAbove!.includes("**") && coversFolder(folderAbove!);
}

/**
 * Whether two tasks' owned paths could touch the same file, such as "src" and "src/a.ts". Shared docs never clash,
 * whether named, like docs/GLOSSARY.md, or covered by a glob, like docs/guide/*. A folder is the same one as `new`, `new/` or `new/**`.
 */
export function overlaps(a: string[], b: string[], shared: string[] = []): boolean {
  const own = (l: string[]) => l.filter((p) => !shared.some((s) => sharedCovers(normPath(s), normPath(p))));
  return own(a).some((x) =>
    own(b).some((y) => {
      const [p, q] = [withoutFolderMark(normPath(x)), withoutFolderMark(normPath(y))];
      return (
        p === q || p === "" || q === "" || p === "." || q === "." || q.startsWith(p + "/") || p.startsWith(q + "/")
      );
    }),
  );
}
