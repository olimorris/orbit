import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncRoadmap } from "../roadmap.ts";
import { loadSettings } from "../config/load.ts";
import { log, logError } from "../log.ts";
import type { Stage } from "../tui/theme.ts";
import type { Forge } from "../merge/forge.ts";
import { heldText } from "../merge/gate.ts";
import { BOT_FILE, parseBotRecord } from "../merge/bot.ts";
import { markIssuesSent, unsentIssuesText } from "./results/found-issues.ts";
import { parseWaivers } from "./results/spec.ts";
import { REVIEW_AGAIN, RUN_CHECKS_AGAIN } from "./thread.ts";
import type { Autonomy } from "../config/autonomy.ts";
import type { Card, Listener } from "./engine.ts";
import { agentLabel } from "../agents/registry.ts";
import {
  addTokens,
  type GateEvidence,
  type Limited,
  type SandboxAsk,
  type StageTokens,
  type Task,
  type TaskStore,
  type Tokens,
} from "./store.ts";

/** What a decision on a card does: approve or drop a spec or a stage, retry or drop a block, turn the sandbox off or keep it, open or stop a PR, merge or leave a held PR. A question has no decision: you reply to it. A warning is only dismissed. */
export type CardKind = "spec" | "stage" | "blocked" | "review" | "merge" | "question" | "warning" | "sandbox";
const KINDS: readonly string[] = [
  "spec",
  "stage",
  "blocked",
  "review",
  "merge",
  "question",
  "warning",
  "sandbox",
] satisfies CardKind[];

let sequence = 0;
/** A new card's ID: "<task>-<kind>-<unique>". Every card gets its own. A revised spec reusing the first card's ID once broke approval. */
export function cardId(taskId: string, kind: CardKind): string {
  return `${taskId}-${kind}-${Date.now().toString(36)}${(sequence++).toString(36)}`;
}

/** The task and kind a card's ID names, or undefined for an ID Orbit didn't make. */
export function parseCardId(id: string): { taskId: string; kind: CardKind } | undefined {
  const [taskId, kind] = id.split("-");
  return taskId && kind && KINDS.includes(kind) ? { taskId, kind: kind as CardKind } : undefined;
}

/** The kind a card's ID names. */
export const cardKind = (id: string): CardKind | undefined => parseCardId(id)?.kind;

/** What a move tells you and the orchestrator. news is queued for the orchestrator, without a wake-up. answered marks what waited on you as dealt with. */
export type Said = { notice: string; tone?: "good" | "bad"; news?: string; answered?: string };

/** The task file there while a stage with advance: approve waits for you. */
export const APPROVAL = "approve.json";
/** The stage waiting, what it came to, and an orchestrator's note still owed to the next worker. */
export type Approval = { stage: string; result: string; note?: string };

/** How many rounds a stage gets to pass, and how many times the orchestrator can send a task back in its life. */
export const MAX_ROUNDS = 2;

/** The orchestrator's moves on a task, named as its tools are. */
export type Move =
  "send_back" | "add_owned_paths" | "overrule" | "ask_user" | "waive" | "prioritise" | "drop_task" | "recreate_task";

/**
 * The one place that says which moves a task allows now. The engine refuses a move this leaves out, and the
 * orchestrator is told what it lists, so the two can't drift apart.
 */
export function allowedMoves(task: Task): { moves: Move[]; sendBacksLeft: number } {
  const sendBacksLeft = Math.max(0, MAX_ROUNDS - (task.sentBack ?? 0));
  const { stage, status } = task;
  const pastSpec = stage !== "spec";
  const open = status !== "done" && status !== "dropped";
  const waitingOnUser = status === "needs-you";
  const rules: Record<Move, boolean> = {
    send_back: pastSpec && (status === "blocked" || waitingOnUser) && sendBacksLeft > 0,
    add_owned_paths: status === "blocked" || (waitingOnUser && pastSpec),
    overrule: stage === "review" && waitingOnUser,
    ask_user: pastSpec && status !== "queued" && status !== "working" && !task.question && !task.sandboxAsk,
    waive: pastSpec && open,
    prioritise: open,
    drop_task: open,
    recreate_task: status !== "done",
  };
  return { moves: (Object.keys(rules) as Move[]).filter((m) => rules[m]), sendBacksLeft };
}

export const allows = (task: Task, move: Move) => allowedMoves(task).moves.includes(move);

/** Whether the task's PR is held for the user because its reviews ran out, so they can allow one more. */
export const reviewsHoldPr = (task: Task) =>
  task.stage === "merge" &&
  task.status === "needs-you" &&
  !!task.gate?.reasons.some((reason) => reason.why === "reviews-ran-out");

/** What ends a task's line for the orchestrator, space included. */
export function movesText(task: Task): string {
  const { moves, sendBacksLeft } = allowedMoves(task);
  return ` Moves: ${moves.join(", ") || "none"}. Send-backs left: ${sendBacksLeft}.`;
}

/**
 * What the orchestrator is told when a stopped task comes to it first, at hands-off (ADR 0024). The routine test is the
 * ADR's. A task it neither moves nor asks about goes to the user as the card it would have been.
 */
export const DECIDES = `This one comes to you first, and you decide it for the user. It's routine when a move you have answers it, the answer stays inside the approved spec and brief, and it can be undone before merge. Then make the move. If it isn't routine, call ask_user. If you do neither, it goes to the user.`;

/** Why a task waits for a usage limit, in your local time. A time on another day names the day. */
export function limitedNote({ agent, until }: Limited, now = Date.now()): string {
  const at = new Date(until);
  const day =
    at.toDateString() === new Date(now).toDateString()
      ? ""
      : at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "") + " ";
  return `${agentLabel(agent)} is out of quota until ${day}${at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/** Whether a queued task needs no worker slot: it waits only for a usage limit, not for the tasks it builds on or for paths. */
export const slotless = (task: Task) => task.stage === "spec" || task.stage === "merge";

/**
 * Whether nothing is working or able to start. A task that's blocked or waiting on the user isn't busy, and nor is one
 * that waits for it, queued or held behind a main fix. A halted task is busy: it carries on when the halt is lifted.
 */
export function runIsIdle(all: Task[]): boolean {
  const byId = new Map(all.map((t) => [t.id, t]));
  const open = (id: string) => {
    const t = byId.get(id);
    return t && t.status !== "done" && t.status !== "dropped" ? [t] : [];
  };
  const busy = (t: Task, behind: string[] = []): boolean => {
    // Tasks that wait on each other never start.
    if (behind.includes(t.id)) return false;
    // It can't start until the user answers.
    if (t.status === "queued" && t.waitsForPick) return false;
    const waitsFor =
      t.status === "queued"
        ? slotless(t)
          ? []
          : (t.after ?? [])
        : t.status === "working" && t.heldBy
          ? [t.heldBy]
          : [];
    if (t.status === "queued" || t.status === "working")
      return waitsFor.flatMap(open).every((d) => busy(d, [...behind, t.id]));
    return t.status === "blocked" && !!t.halted;
  };
  return !all.some((t) => busy(t));
}

/** How a task ended or stopped, for the idle wake-up. */
function ending(task: Task): string {
  const name = `${task.id} (${task.title})`;
  if (task.status === "needs-you")
    return task.stage === "merge" ? `${name} has its PR held for the user` : `${name} is waiting on the user`;
  return `${name} ${task.status === "dropped" ? "was dropped" : task.status === "blocked" ? "is blocked" : "is done"}`;
}

type Deps = {
  repo: string;
  store: TaskStore;
  on: Listener;
  forge: Forge;
  /** Frees what a finished task holds: its sessions, worker slot and worktree. */
  cleanUp: (task: Task) => Promise<unknown>;
  /** The autonomy level now, read each time. Unset, balanced. */
  level?: () => Autonomy;
};

/** A stopped task the orchestrator has first: where it stopped, and the card it gets if the orchestrator's turn leaves it there. */
type Handed = { token: string; stage: Stage; status: Task["status"]; post: () => void };
let handing = 0;

/** A change with the rules applied. moved: the stage or status differs. closed: a question closed. waited: a usage-limit wait ended. from: the stage it was at. */
type Ruled = { fields: Partial<Task>; moved: boolean; closed: boolean; waited: boolean; from: Stage };

/** What a change expects of the saved task. */
export type Holds = (saved: Task) => boolean;

type Waiter = { id: string; test: (t: Task) => boolean; resolve: (t: Task) => void };

/**
 * Every change to a task goes through here, so the rules for a move hold everywhere. A change is refused or adjusted by
 * them, applied to the saved task, then written to the store and its events, logged, synced to the roadmap and shown through the Listener.
 */
export class Moves {
  /** The note of the last block each task told you and the orchestrator about. Cleared when the task works again, so an unchanged block is never announced twice. */
  private announced = new Map<string, string>();
  /** Set by park(): a task saved as working from then on is marked parked too. */
  private parkedAll = false;
  private waiters = new Set<Waiter>();
  /** The task whose question about the sandbox is open, or about to be. One is open at a time. */
  private sandboxAsker?: string;
  /** The stopped tasks the orchestrator has first, at hands-off, by task. */
  private handed = new Map<string, Handed>();
  /** Each task's last change under way. */
  private turns = new Map<string, Promise<void>>();
  /** The tokens counted on each task that aren't saved yet. */
  private counted = new Map<string, StageTokens>();
  /** Changes whose write failed, by the copy they were made with. */
  private unsaved = new WeakMap<Task, Partial<Task>>();

  constructor(private d: Deps) {}

  /** Saves a new task whole. Any other change names its fields: change(). */
  create(task: Task): Promise<void> {
    return this.inTurn(task.id, async () => {
      const ruled = this.rules(task, {});
      Object.assign(task, ruled.fields);
      await this.d.store.save(task);
      await this.applied({ ...task }, ruled);
    });
  }

  /**
   * Changes these fields of the saved task, and nothing else on it. fields: a function gets the task as it's saved, for
   * a value that builds on the saved one, such as a count or a list. holds: what the change expects of the saved task,
   * such as that it's still at spec. It's refused when that isn't so, and for a dropped task: nothing is saved and
   * nobody is told. Returns whether it was saved. The caller's copy then has the task as it's saved.
   */
  change(task: Task, fields: Partial<Task> | ((saved: Task) => Partial<Task>), holds?: Holds): Promise<boolean> {
    return this.inTurn(task.id, async () => {
      let ruled: Ruled | undefined, patch: Partial<Task> | undefined, counted: StageTokens | undefined;
      let now: Task | undefined;
      try {
        now = await this.d.store.change(task.id, (saved) => {
          const failed = this.unsaved.get(task);
          const wanted = { ...failed, ...(typeof fields === "function" ? fields({ ...saved, ...failed }) : fields) };
          // A dropped task stays dropped, even if its worker was mid-turn when it was dropped.
          if (saved.status === "dropped" && task.status !== "dropped" && wanted.status !== "dropped") return undefined;
          if (holds && !holds(saved)) return undefined;
          patch = wanted;
          ruled = this.rules(saved, patch);
          counted = this.counted.get(task.id);
          this.counted.delete(task.id);
          return counted ? { ...ruled.fields, tokens: addTokens(saved.tokens, counted) } : ruled.fields;
        });
      } catch (e) {
        // The task's next change saves them, such as the block that follows.
        if (counted) this.counted.set(task.id, addTokens(this.counted.get(task.id), counted));
        if (patch) {
          this.unsaved.set(task, patch);
          Object.assign(task, patch);
        }
        throw e;
      }
      if (!now || !ruled) return false;
      this.unsaved.delete(task);
      for (const k of Object.keys(task) as (keyof Task)[]) if (now[k] === undefined) delete task[k];
      Object.assign(task, structuredClone(now));
      await this.applied(now, ruled);
      return true;
    });
  }

  /** Counts tokens a stage of the task used. The task's next change adds them to what's saved, whichever flow makes it. */
  count(id: string, stage: string, tokens: Tokens) {
    this.counted.set(id, addTokens(this.counted.get(id), { [stage]: tokens }));
  }

  /** Puts every token counted so far on disk at once, for a reload. */
  keepTokens() {
    for (const [id, counted] of this.counted) if (this.d.store.keepTokens(id, counted)) this.counted.delete(id);
  }

  /** Records and shows a task that was just saved. */
  private async applied(now: Task, { fields, moved, closed, waited, from }: Ruled) {
    // A task that works again has nothing announced.
    if (fields.status === "working") this.announced.delete(now.id);
    await this.d.store.event(now.id, { type: "task", stage: now.stage, status: now.status, note: now.note });
    log(
      "engine",
      "state",
      { stage: now.stage, status: now.status, note: now.note, ...(fields.pr ? { pr: fields.pr } : {}) },
      now.id,
    );
    if ("sandboxAsk" in fields && !fields.sandboxAsk && this.sandboxAsker === now.id) this.sandboxAsker = undefined;
    if (moved && (now.status === "done" || now.status === "dropped")) await this.syncRoadmap(now);
    this.d.on.task({ ...now });
    if (closed) this.d.on.answered?.(now.id, "Orbit moved the task on, so the question is closed.", "orbit");
    if (waited && now.status === "working") this.tryingAgain(now.id, from);
    this.saved({ ...now });
  }

  /** What else changes with these fields, going by the task as it's saved. */
  private rules(saved: Task, patch: Partial<Task>): Ruled {
    const fields = { ...patch };
    const stageMoved = patch.stage !== undefined && patch.stage !== saved.stage;
    const moved = stageMoved || (patch.status !== undefined && patch.status !== saved.status);
    // A question is about a stopped task. Once Orbit moves the task on, it's closed.
    const movedOn = patch.status === "working" || patch.status === "queued";
    const unasked = !("question" in patch) && !!saved.question && movedOn;
    if (unasked) fields.question = undefined;
    // So is Orbit's about the sandbox, with no answer. The end of a task closes it too, which its own news says.
    const ended = patch.status === "done" || patch.status === "dropped";
    const unsettled = !("sandboxAsk" in patch) && !!saved.sandboxAsk && (movedOn || ended);
    if (unsettled) fields.sandboxAsk = undefined;
    const closed = unasked || (unsettled && movedOn);
    // The dock's live line counts the time on the step from here.
    if (stageMoved || (patch.step !== undefined && patch.step !== saved.step)) fields.stepAt = Date.now();
    // The wait ends when the task starts or stops. What takes over from its card is the caller's, except a start.
    const waited = !!saved.limited && patch.status !== undefined && patch.status !== "queued";
    if (waited) fields.limited = undefined;
    if (saved.waitsForPick && patch.status !== undefined && patch.status !== "queued") fields.waitsForPick = undefined;
    // A note describes the current stage and status, so it goes when either moves, unless the patch sets a new one.
    if (moved && !("note" in patch)) fields.note = undefined;
    const status = patch.status ?? saved.status;
    // After park(), a task still working (a merge waiting on CI) stays marked, so the new Orbit carries it on.
    if (this.parkedAll && status === "working") fields.parked = true;
    // A blocked task waits for a retry or a send-back, so no restart carries it on.
    if (status === "blocked") fields.parked = undefined;
    // An approval covers one merge. Once the task stops for you again, it's spent.
    if (status === "blocked" || status === "needs-you") fields.approved = undefined;
    return { fields, moved, closed, waited, from: saved.stage };
  }

  /** Runs one change to a task at a time, so what's said of each comes in the order they were saved. */
  private inTurn<T>(id: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(id) ?? Promise.resolve()).then(run);
    const over = turn
      .then(
        () => {},
        () => {},
      )
      .then(() => {
        if (this.turns.get(id) === over) this.turns.delete(id);
      });
    this.turns.set(id, over);
    return turn;
  }

  /** Closes the card of a task that waited for a usage limit: its stage is starting again. */
  tryingAgain(id: string, stage: Stage) {
    this.d.on.answered?.(id, `Orbit is trying the ${stage} again`, "orbit", false);
  }

  /** Drop: the task ends without merging. Orbit frees what it holds, closes its open PR and deletes its remote branch. */
  async drop(task: Task, note: string, said: Said) {
    if (await this.change(task, { status: "dropped", note, question: undefined })) this.ended(task);
    this.tell(task, said);
    await this.d.cleanUp(task);
    await this.closePr(task);
  }

  /** Done: the task ends with its work merged or left for you. extra is saved with it. */
  async done(task: Task, note: string, said: Said, extra: Partial<Task> = {}) {
    if (await this.change(task, { ...extra, status: "done", note })) this.ended(task);
    this.tell(task, said);
  }

  /**
   * A task ended or stopped, so the run may be idle. The engine judges that once the queue has settled. Call it just
   * before the news goes out, with no await between, so a prompt that says the run is idle carries the news too.
   */
  private ended(task: Task) {
    this.d.store.addIdleWake({
      id: task.id,
      what: ending(task),
      ...(task.stage === "merge" && task.status === "needs-you" ? { held: true } : {}),
    });
  }

  /** News of a stopped task that wakes the orchestrator. */
  private wake(task: Task, news: string, stopped?: string) {
    this.ended(task);
    this.sendNews(task, news, true, stopped);
  }

  /**
   * Sends the orchestrator a task's news, and with it the issues the task's worker found that it hasn't heard of. With no
   * news they go alone. stopped: the token of a stop it's handed first.
   */
  private sendNews(task: Task, news: string | undefined, wake: boolean, stopped?: string) {
    if (!this.d.on.update) return;
    const issues = unsentIssuesText(this.d.store, task);
    const text = [news, issues].filter(Boolean).join("\n\n");
    if (!text) return;
    this.d.on.update(text, wake, task.id, undefined, stopped);
    // The update is in the saved queue now. Marked before it, a crash in between would lose them.
    if (issues) markIssuesSent(this.d.store, task.id);
  }

  /**
   * Blocked: the task can't go on without you. It comes to you as a card, and the orchestrator hears of it. A block
   * whose note was already told is only saved. quiet saves it and tells nobody, as while Orbit closes.
   * holds: as in change(). A refused block tells nobody.
   * Returns whether it was told.
   */
  async block(
    task: Task,
    note: string,
    o: { wake?: boolean; quiet?: boolean; final?: boolean; holds?: Holds } = {},
  ): Promise<boolean> {
    const again = task.note === note && task.status === "blocked";
    const unchanged = this.announced.get(task.id) === note;
    this.announced.set(task.id, note);
    log("engine", unchanged ? "blocked_unchanged" : "blocked", { stage: task.stage, note }, task.id);
    // Refused, such as for a task dropped since, so nothing stopped and nobody is told.
    if (!(await this.change(task, { status: "blocked", note, sandboxAsk: undefined }, o.holds)) || unchanged || o.quiet)
      return false;
    const post = () => {
      this.blockedCard(task, again);
      this.d.on.notice(
        `${task.id} is ${again ? "still blocked" : "blocked"} at ${task.stage}. It's waiting in its thread.`,
        "bad",
      );
    };
    this.stopped(task, post, `${task.id} is blocked at ${task.stage}: ${note}`, o.wake ?? true, o.final);
    return true;
  }

  /**
   * The task waits at its stage for a usage limit to reset: it's queued, and Orbit starts it when it's due (ADR 0056, ADR
   * 0058). Its card is for a retry before then, or a drop. Nothing stopped, so the orchestrator isn't woken. holds: as in change().
   */
  async waitForQuota(task: Task, limited: Limited, holds?: Holds) {
    const note = limitedNote(limited);
    if (!(await this.change(task, { status: "queued", limited, note }, holds))) return;
    log("engine", "waiting_for_quota", { stage: task.stage, ...limited }, task.id);
    this.d.on.thread?.(task.id, note, task.stage);
    this.quotaCard(task, note);
    this.d.on.notice(`${task.id}'s ${task.stage} waits: ${note}.`);
  }

  /**
   * The task waits at its stage for the user's answer about a model, queued. The question is in the chat already, so it
   * gets no card. holds: as in change().
   */
  async waitForPick(task: Task, note: string, holds?: Holds) {
    if (await this.change(task, { status: "queued", waitsForPick: true, note }, holds))
      log("engine", "waiting_for_pick", { stage: task.stage, note }, task.id);
  }

  /**
   * A task stopped: its card goes up and the orchestrator hears. At hands-off the orchestrator has it first instead, when
   * some move can clear it (final says none can). The card is kept for if its turn leaves the task where it was.
   */
  private stopped(task: Task, post: () => void, news: string, wake: boolean, final = false) {
    if (this.level() !== "hands-off" || final || !allows(task, "send_back")) {
      post();
      if (wake) this.wake(task, news);
      else this.sendNews(task, news, false);
      return;
    }
    const token = `${Date.now().toString(36)}${(handing++).toString(36)}`;
    this.handed.set(task.id, { token, stage: task.stage, status: task.status, post });
    log("engine", "handed_to_orchestrator", { stage: task.stage, status: task.status }, task.id);
    this.d.on.delegated?.(task.id, true);
    if (wake) this.wake(task, `${news}\n\n${DECIDES}`, token);
    else this.sendNews(task, `${news}\n\n${DECIDES}`, false, token);
  }

  private level = (): Autonomy => this.d.level?.() ?? "balanced";

  /**
   * The orchestrator's turn ended: each stopped task it was handed that is still stopped where it was, with no open
   * question, gets the card it would have had, as Now. A task it moved on, dropped or asked about gets none.
   */
  async handBack(told: { id: string; stopped: string }[]) {
    for (const { id, stopped } of told) {
      const held = this.handed.get(id);
      if (!held || held.token !== stopped) continue;
      this.handed.delete(id);
      this.d.on.delegated?.(id, false);
      const task = await this.d.store.load(id);
      if (!task || task.stage !== held.stage || task.status !== held.status || task.question) continue;
      log("engine", "handed_back", { stage: task.stage, status: task.status }, id);
      held.post();
    }
  }

  /** Needs you: the task waits at stage for you to open its PR anyway or stop it. news is what the orchestrator hears. */
  async needsYou(task: Task, stage: Stage, title: string, summary: string, news: string) {
    if (!(await this.change(task, { stage, status: "needs-you", note: title, sandboxAsk: undefined }))) return;
    this.stopped(task, () => this.reviewCard(task, stage, title, summary), news, true);
  }

  /**
   * The sandbox stopped the task, so it asks you whether to turn it off for this repo's workers, in place of the message
   * the stop would have had. It goes straight to you at every level. The orchestrator hears, but isn't woken, as it can't
   * answer. False when it can't ask, because another task is asking or you've said no: the caller stops the task as usual.
   * quiet and holds: as in block().
   */
  async askSandbox(
    task: Task,
    stop: { stage: Stage; status: "blocked" | "needs-you"; note: string; ask: SandboxAsk },
    o: { quiet?: boolean; holds?: Holds } = {},
  ): Promise<boolean> {
    // No await before it's claimed, so two tasks that stop at once can't both ask.
    if ((this.sandboxAsker !== undefined && this.sandboxAsker !== task.id) || this.d.store.sandboxKept()) return false;
    this.sandboxAsker = task.id;
    const { ask, ...fields } = stop;
    const saved = await this.change(task, { ...fields, sandboxAsk: ask }, o.holds).catch((e) => {
      this.sandboxAsker = undefined;
      throw e;
    });
    if (!saved) {
      this.sandboxAsker = undefined;
      return false;
    }
    log("engine", "sandbox_asked", { stage: stop.stage, note: stop.note, text: ask.text }, task.id);
    if (stop.status === "blocked") this.announced.set(task.id, stop.note);
    if (o.quiet) return true;
    this.sandboxCard(task, ask);
    this.d.on.notice(`${task.id} asks whether to turn the sandbox off. It's waiting in its thread.`, "bad");
    this.ended(task);
    this.sendNews(
      task,
      `${task.id} stopped at ${stop.stage}: ${stop.note}\n\nOrbit asked the user whether to turn the sandbox off for this repo's workers. Only they can answer, so leave the task until they do.\n\n${ask.text}`,
      false,
    );
    return true;
  }

  /** You said yes, but the setting couldn't be saved. The task stays stopped, and asks again with why. */
  async askSandboxAgain(task: Task, why: string) {
    // Saved as it is, so what shows the task has its real status again.
    await this.change(task, {});
    this.d.on.thread?.(task.id, why, task.stage);
    this.d.on.notice(`${task.id}: ${why}`, "bad");
    this.sandboxCard(task, task.sandboxAsk!, true);
  }

  /** You said no: no task in this repo asks again, and this one shows the message it would have had. */
  async keepSandbox(task: Task) {
    this.d.store.saveSandboxKept(task.id);
    const ask = task.sandboxAsk!,
      note = task.note ?? "";
    if (!(await this.change(task, { sandboxAsk: undefined }))) return;
    const blocked = task.status === "blocked";
    if (blocked) this.blockedCard(task, false);
    else this.reviewCard(task, task.stage, note, ask.summary ?? note);
    this.wake(
      task,
      `The user kept the sandbox on. ${blocked ? `${task.id} is blocked at ${task.stage}: ${note}` : `${task.id} needs the user: ${note}.\n\n${(ask.summary ?? "").slice(0, 3000)}`}`,
    );
  }

  /** A stage passed and its advance is approve: the task waits for you with its result. */
  async awaitApproval(task: Task, approval: Approval) {
    if (
      !(await this.change(task, {
        stage: "build",
        step: approval.stage,
        status: "needs-you",
        note: `Approve the ${approval.stage} stage`,
      }))
    )
      return;
    this.stageCard(task, approval);
    this.wake(task, `${task.id} needs the user: approve its ${approval.stage} stage.`);
  }

  /** The approval the task is waiting for, if it's waiting for one. */
  async approvalOf(task: Task): Promise<Approval | undefined> {
    const saved = await this.d.store.read(task.id, APPROVAL);
    const approval: Approval | undefined = saved ? JSON.parse(saved) : undefined;
    return approval && task.stage === "build" && task.step === approval.stage ? approval : undefined;
  }

  /** The message for a held PR, from what the gate saw and the task's saved files, so a restart rebuilds the same one. */
  async heldMessage(task: Task, gate: GateEvidence | undefined = task.gate): Promise<string> {
    return heldText({
      reasons: gate?.reasons ?? [],
      checks: gate?.checks ?? [],
      overruled: task.overruled,
      reviewsRanOut: task.reviewsRanOut,
      commits: gate?.commits,
      messages: this.d.store.workerMessages(task.id).map((m) => m.text),
      verdicts: JSON.parse((await this.d.store.read(task.id, "review.json")) ?? "[]"),
      waivers: parseWaivers((await this.d.store.read(task.id, "spec.md")) ?? ""),
      ...(gate?.bot ? { bot: parseBotRecord(await this.d.store.read(task.id, BOT_FILE)) } : {}),
    });
  }

  /** Held: the merge gate held the PR for you. note is why in short, text is heldMessage's. gate is what it saw. */
  async hold(task: Task, h: { note: string; gate: GateEvidence; text: string; news: string }) {
    if (!(await this.change(task, { stage: "merge", status: "needs-you", note: h.note, gate: h.gate }))) return;
    this.heldCard(task, h.text);
    this.wake(task, h.news);
  }

  /** The orchestrator's question about a stopped task: saved on it, and posted in place of what it was waiting with. */
  async ask(task: Task, text: string) {
    const question = { id: cardId(task.id, "question"), text };
    await this.change(task, { question });
    this.questionCard(task, question.id, text);
  }

  /**
   * A warning on a merged task, which stays until you dismiss it. It's saved first, so a reload or restart posts it
   * again. An open question keeps its place, and the warning follows once that's answered.
   */
  async warn(task: Task, text: string) {
    this.d.store.saveWarning(task.id, text);
    const saved = await this.d.store.load(task.id);
    if (!saved?.question) this.warningCard(saved ?? task, text);
  }

  /**
   * Posts again what a stopped task waits with, as cards aren't saved: its open question, else its warning, else its question about the sandbox, else the
   * card of a task that was blocked, waiting on you or waiting for a usage limit. A spec card is the caller's. A halted task has no card of its own. A restored block
   * counts as told.
   */
  async restore(task: Task) {
    if (task.status === "blocked" && !task.halted && task.note) this.announced.set(task.id, task.note);
    // A new ID, as every card gets its own.
    const warning = this.d.store.warning(task.id);
    if (task.sandboxAsk) this.sandboxAsker = task.id;
    if (task.question) this.questionCard(task, cardId(task.id, "question"), task.question.text, true);
    else if (warning !== undefined) this.warningCard(task, warning, true);
    else if (task.sandboxAsk) this.sandboxCard(task, task.sandboxAsk, true);
    else if (task.status === "queued") {
      if (task.limited) this.quotaCard(task, limitedNote(task.limited), true);
    } else if (task.status === "blocked") {
      if (!task.halted) this.blockedCard(task, false, true);
    } else if (task.status === "needs-you" && task.stage === "merge" && task.pr) {
      this.heldCard(task, await this.heldMessage(task), true);
    } else if (task.status === "needs-you") {
      const approval = await this.approvalOf(task);
      if (approval) this.stageCard(task, approval, true);
      else this.reviewCard(task, task.stage, task.note ?? "needs you", task.note ?? "", true);
    }
  }

  /** Marks every task that's working, and every one saved as working from now on, so the new Orbit carries it on. */
  async park() {
    this.parkedAll = true;
    for (const { id, status } of await this.d.store.list()) {
      if (status !== "working") continue;
      // It may have stopped since it was listed.
      const t = await this.d.store.change(id, (saved) => (saved?.status === "working" ? { parked: true } : undefined));
      if (t) log("engine", "parked", { stage: t.stage, step: t.step }, id);
    }
  }

  /**
   * The task's first saved state that matches, starting with the one saved now. It resolves a tick after the save, so
   * what the move does at once after it, such as posting its card, has happened.
   */
  next(taskId: string, test: (t: Task) => boolean): Promise<Task> {
    return new Promise((resolve) => {
      const w: Waiter = { id: taskId, test, resolve };
      this.waiters.add(w);
      void this.d.store.load(taskId).then(
        (t) => {
          if (t && this.waiters.has(w) && test(t)) {
            this.waiters.delete(w);
            resolve(t);
          }
        },
        () => {},
      );
    });
  }

  /** Closes a dropped task's open PR and deletes its remote branch. A failure is noted in its thread, never thrown. */
  async closePr(task: Task) {
    if (!task.pr) return;
    let why: string | undefined;
    try {
      const view = await this.d.forge.view(this.d.repo, task.pr);
      if (!view) why = "couldn't read the PR's state, so it left the PR and its remote branch";
      else if (view.state === "OPEN") why = await this.d.forge.close(this.d.repo, task.pr, task.branch!);
    } catch (e) {
      why = "couldn't close the PR: " + String(e instanceof Error ? e.message : e);
    }
    if (!why) return;
    log("engine", "close_pr_failed", { pr: task.pr, branch: task.branch, why }, task.id);
    this.d.on.thread?.(task.id, `Dropped, but Orbit ${why}`, task.stage);
  }

  private saved(task: Task) {
    for (const w of this.waiters) {
      if (w.id !== task.id || !w.test(task)) continue;
      this.waiters.delete(w);
      setTimeout(() => w.resolve(task), 0);
    }
  }

  private tell(task: Task, said: Said) {
    if (said.answered) this.d.on.answered?.(task.id, said.answered);
    this.d.on.notice(said.notice, said.tone);
    // News of a task that ended is queued for the orchestrator's next prompt. No move is left, so it doesn't wake it. If the run is idle, the engine does.
    this.sendNews(task, said.news, false);
  }

  /** restored: it was up before, and is posted again. */
  private card(kind: CardKind, task: Task, c: Omit<Card, "id" | "taskId">, restored = false) {
    this.d.on.card({ id: cardId(task.id, kind), taskId: task.id, ...c, ...(restored ? { restored } : {}) });
  }

  /** It has no actions: you answer it with a written reply. */
  private questionCard(task: Task, id: string, text: string, restored = false) {
    this.d.on.card({
      id,
      taskId: task.id,
      stage: task.stage,
      from: "Orchestrator",
      title: `${task.id} ${task.title} - question`,
      summary: text,
      ...(restored ? { restored } : {}),
    });
  }

  private warningCard(task: Task, text: string, restored = false) {
    this.card(
      "warning",
      task,
      {
        stage: "merge",
        from: "Orbit",
        title: `${task.id} ${task.title} - your edits are in a git stash`,
        summary: text,
        actions: ["dismiss"],
      },
      restored,
    );
  }

  private sandboxCard(task: Task, ask: SandboxAsk, restored = false) {
    this.card(
      "sandbox",
      task,
      {
        stage: task.stage,
        from: "Orbit",
        title: `${task.id} ${task.title} - turn the sandbox off for this repo's workers?`,
        summary: ask.text,
        actions: ["yes", "no"],
      },
      restored,
    );
  }

  private stageCard(task: Task, approval: Approval, restored = false) {
    this.card(
      "stage",
      task,
      {
        stage: task.stage,
        from: "Orbit",
        title: `${task.id} ${task.title} - approve the ${approval.stage} stage`,
        summary: approval.result,
        actions: ["approve", "reject"],
      },
      restored,
    );
  }

  private blockedCard(task: Task, again: boolean, restored = false) {
    this.card(
      "blocked",
      task,
      {
        stage: task.stage,
        from: "Orbit",
        title: `${task.id} ${task.title} - ${again ? "still blocked" : "blocked"}`,
        summary: (task.note ?? "") + "\n\nFix it, then retry. Or drop the task.",
        actions: ["retry", "drop"],
      },
      restored,
    );
  }

  /** It sends no signal while other work runs: Orbit retries by itself. */
  private quotaCard(task: Task, note: string, restored = false) {
    this.card(
      "blocked",
      task,
      {
        stage: task.stage,
        from: "Orbit",
        title: `${task.id} ${task.title} - out of quota`,
        summary: `${note}.\n\nOrbit then tries the ${task.stage} again by itself. Retry to try it now. Or drop the task.`,
        actions: ["retry", "drop"],
        waits: true,
      },
      restored,
    );
  }

  private reviewCard(task: Task, stage: Stage, title: string, summary: string, restored = false) {
    this.card(
      "review",
      task,
      {
        stage,
        from: stage === "review" ? "Reviewers" : "Orbit",
        title: `${task.id} ${task.title} - ${title.toLowerCase()}`,
        summary,
        // At build it's the checks that stopped it.
        actions: stage === "build" ? ["open PR anyway", "stop", RUN_CHECKS_AGAIN] : ["open PR anyway", "stop"],
      },
      restored,
    );
  }

  private heldCard(task: Task, text: string, restored = false) {
    const canReviewAgain = reviewsHoldPr(task);
    // At hands-off it waits in Needs you, with no signal while other work runs.
    this.card(
      "merge",
      task,
      {
        stage: "merge",
        from: "Orbit",
        title: `${task.id} ${task.title} - PR held for you`,
        summary: `${task.pr}\n\n${text}\n\nApprove to merge it now, or leave it open to merge yourself.${canReviewAgain ? " Or allow one more review." : ""}`,
        actions: canReviewAgain ? ["merge", "leave it", REVIEW_AGAIN] : ["merge", "leave it"],
        ...(this.level() === "hands-off" ? { waits: true } : {}),
      },
      restored,
    );
  }

  /** Orbit, not the orchestrator, marks a finished task in the roadmap. A failure is logged and never stops the task. */
  private async syncRoadmap(task: Task) {
    try {
      const path = join(this.d.repo, (await loadSettings(this.d.repo)).roadmap);
      // No await from here on: an edit the orchestrator makes at the same moment would be lost.
      if (!existsSync(path)) return;
      const before = readFileSync(path, "utf8");
      const after = syncRoadmap(before, [task]);
      if (after !== before) writeFileSync(path, after);
    } catch (e) {
      logError("engine", "roadmap_sync_failed", e, task.id);
    }
  }
}
