import { $ } from "bun";
import { join } from "node:path";
import { syncRoadmap } from "../roadmap.ts";
import type { AgentEvent, AgentKind,AgentSession, Image, SessionOptions } from "../acp/session.ts";
import { loadSettings, loadSpecTemplate, type AgentRef, type Step, type Workflow, neverClash } from "../config/workflow.ts";
import { guardSettings, isOwned } from "../guard/owned.ts";
import type { Stage } from "../tui/theme.ts";
import * as git from "./git.ts";
import { Knowledge } from "../knowledge.ts";
import { log, logError } from "../log.ts";
import { limitOf } from "../acp/limits.ts";
import { addWaiver, parseOwnedPaths, parseWaivers, waiverList, type Waiver } from "./spec.ts";
import { combine, trim, verdictText, checksText, type Verdict } from "./review.ts";
import { Stages, type GrantContext, type Grant, type Handoff, type StageRole, type StageEvent } from "./stages.ts";
import { failureOf } from "./failure.ts";
import { spent, type GateEvidence, type Task, type TaskStore } from "./store.ts";
import { haltRefusal } from "../halt/state.ts";
import { attemptMerge } from "../merge/deliver.ts";
import { changedSource, SOURCE, syncBase, type SkipReason } from "../merge/sync.ts";
import { runHooks, type HookEvent, type HookVars } from "../hooks.ts";
import { ghForge, type Forge } from "../merge/forge.ts";
import { holdText, reasonText, type Change } from "../merge/gate.ts";
import type { LiveEvent, LiveSession, MergeFlow, ReviewFlow, SpecFlow, StageSession, StageSessionOptions, StepFlow, TurnRecord, WorkerFlow } from "./live.ts";
export type { LiveEvent, LiveSession, StageSession, StageSessionOptions } from "./live.ts";

let sequence = 0;
/** A fresh suffix, so every card has its own ID. A revised spec reusing the first card's ID once broke approval. */
const fresh = () => Date.now().toString(36) + (sequence++).toString(36);

/** A message waiting on you in its task's thread. Its id is "<task>-<kind>-<unique>", and kind (spec, blocked, review) says what a decision does. from says who sent it. actions names what a and r do: [approve, reject]. */
export type Card = { id: string; taskId: string; stage: Stage; from: string; title: string; summary: string; actions?: [string, string] };
export type FeedItem = { kind: "text"; text: string } | { kind: "tool"; id: string; title: string; status?: string; toolKind?: string; locations?: { path: string; line?: number | null }[] };
export type Listener = {
  task(t: Task): void;
  card(c: Card): void;
  /** The brief the orchestrator gave a new task, the first thing in its thread. */
  brief?(taskId: string, text: string): void;
  /** A line in a task's thread, such as a round that escalated to a stronger agent. */
  thread?(taskId: string, text: string): void;
  /** A stage agent's hand-in or progress line, for its task's thread. */
  report?(taskId: string, event: StageEvent): void;
  feed(taskId: string, item: FeedItem): void;
  /** tone marks an outcome in the chat: good (passed review, merged) or bad (blocked, failed). */
  notice(text: string, tone?: "good" | "bad"): void;
  /** A merge changed the running Ratchet's own source, so it should reload, as /reload does. */
  reload?(): void;
  /** The orchestrator dealt with a task, so anything waiting on you about it is answered. */
  answered?(taskId: string, text: string): void;
  /**
   * Something the orchestrator should know. With wake, Ratchet starts a turn so it hears now, like after a task
   * stops: done, dropped, blocked or waiting on the user. Without, it hears at the start of its next turn. taskId is
   * the task the news is about, so the orchestrator's answer can go in that task's thread.
   */
  update?(text: string, wake?: boolean, taskId?: string): void;
};
export type StartAgent = (opts: SessionOptions) => Promise<AgentSession>;

/** What the spec agent works from when its session starts. */
const specPrompt = (task: Task, brief: string, template: string) =>
  `# Task ${task.id}: ${task.title}\n\n## Brief\n${brief}\n\nRough owned paths: ${task.owned.join(", ")}\n\n## Spec template\n${template}\n\nWhen the spec is ready, call submit_spec with it. Reply with nothing else.`;

const STEP_PROMPTS = {
  research: "You are researching a task before anyone designs or builds it. You can't edit files. Read the repo and write notes: the files that matter, with paths and line ranges, how they work today, and anything that could trip the build. Search the knowledge_search tool first: earlier notes may already cover it. Finish by calling submit_research with { notes }. Ratchet reads nothing you say. If you can't go on, call report_blocked with { reason } instead.",
  design: "You are designing how a task will be built, before anyone builds it. You can't edit files. Using the spec and research, write a design: what changes in which files, in what order, and the tests to add. Search the knowledge_search tool first for findings and decisions that apply. Finish by calling submit_design with { design }. Ratchet reads nothing you say. If you can't go on, call report_blocked with { reason } instead.",
};

/** A session Ratchet prompts for a stage. watch is set for a read-only one: Ratchet checks afterwards that it left cwd alone. checkout marks the user's own, where nothing is put back. */
type Seat = { session: AgentSession; grant: Grant; text: string; /** Where this turn sits in its step, saved with it. */ flow?: TurnRecord["flow"]; /** A turn from before a reload, taken in place of the next prompt. */ join?: Join; watch?: { cwd: string; checkout?: boolean }; /** What Ratchet refused this turn, such as a command in a read-only session. */ denied?: string[] };
/** A turn from before a reload. unsent: its prompt never went out, so it goes now. Otherwise run waits for its end. */
type Join = { attempt: number; before?: TurnRecord["before"]; unsent?: { text: string; images?: Image[] }; run: () => Promise<void> };
type Worker = Seat & { task: Task; agent: AgentKind; extra: string[] };
/** A task whose step was part way through at a reload, and how to carry it on. */
type Rejoin = { task: Task; start: () => void };
/** A reviewer's session, kept open while its task can come back to review. head is the commit its last verdict judged. task is the copy its tokens count on. */
type Reviewer = { seat: Seat; head: string; task: Task };

/** Ratchet is reloading, so no new prompt goes out. The task stays as it is, and the new Ratchet picks it up. */
export class Paused extends Error {}
/** A stage agent called report_blocked: it can't go on. The task blocks with its reason. */
class StageBlocked extends Error {}
/** A stage agent ended its turn, and then its reminder's turn, without calling its tool. */
class NoSubmission extends Error {}

/** Shortens a token count: 45k, 1.2M. */
const short = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);

/** A task or the run hit its token budget. */
export class BudgetError extends Error {}

/** Most rounds a worker gets to fix failed checks or review findings before it comes to you. */
export const MAX_ROUNDS = 2;

/**
 * Moves tasks through the lifecycle. This is code, not a model: the orchestrator proposes tasks,
 * and the engine decides what runs next and what comes to you.
 */
/** Why your local base branch wasn't updated after a merge, and what to do about it. */
function notSynced(reason: SkipReason, base: string): string {
  return {
    "no remote": `there's no origin remote. Add it back, then run \`git pull origin ${base}\` on ${base}.`,
    "fetch failed": `fetching origin/${base} failed. Check your connection, then run \`git pull\` on ${base}.`,
    "other branch": `you're on another branch. Switch to ${base} and run \`git pull\`.`,
    diverged: `it has commits origin doesn't. On ${base}, run \`git pull --rebase\`, or move those commits to a branch.`,
    "merge failed": `git couldn't apply the update. Finish any merge in progress, then run \`git pull\` on ${base}.`,
  }[reason];
}

/** The task file naming what a worker resolved in a rebase, until the checks pass. */
const UNCHECKED = "rebase.json";
const RESOLVED = "resolved.json";
/** The task file there while a rebase runs, naming what was already uncommitted before it. */
const REBASING = "rebasing.json";
/** The task file there until a worker's turn is checked: what was uncommitted outside its owned paths before it. */
const TURN = "turn.json";
/** The task file naming the reviewers that are on the fallback agent, so a session that outlives a reload is still known as one. */
const FALLBACKS = "fallback.json";
/** The task file there until the worktreeSetup commands have all passed. */
const SETUP = "setup-pending";
const fromOrchestrator = (note?: string) => (note ? `\n\n## From the orchestrator\n${note}` : "");

export class Engine {
  private workers = new Map<string, Worker>();
  /** Research and design sessions taken over from before a reload, until their step runs. */
  private steps = new Map<string, Seat>();
  /** Set by handOver(): turns aren't waited for, and no session closes. */
  private handingOver = false;
  private handedOver = Promise.withResolvers<never>();
  /** Merged tasks still updating the base branch and cleaning up. */
  private tidying = 0;
  private owned: (() => void)[] = [];
  /** Every copy of a task that tokens were counted on, so handOver() can save them. */
  private counting = new Set<Task>();
  /** How each task at merge got there, for a worker turn that outlives a reload. */
  private merges = new Map<string, MergeFlow>();
  /** Tasks whose fix rounds run on the implement step's escalate agent. */
  private escalated = new Set<string>();
  private base = new Map<string, string>();
  /** Tasks holding a worker slot, from the start of build until they finish, block or need you. */
  private active = new Set<string>();
  private runStopped = false;
  /** The note of the last block each task told you and the orchestrator about. Cleared when the task does real work again, so an unchanged block is never announced twice. */
  private announced = new Map<string, string>();
  /** The last budget read from a config that parsed, and the parse error already posted, if any. */
  private lastBudget: { task?: number; run?: number } = {};
  private agents = new WeakMap<Grant, AgentKind>();
  private metered = new WeakSet<Grant>();
  private warnedUnmetered = new Set<AgentKind>();
  /** Where Ratchet's own updates of your base branch left HEAD. */
  private synced = new Set<string>();
  private configError?: string;
  private pumping: Promise<void> = Promise.resolve();
  /** What the orchestrator said when it sent a task back, for the worker's next turn. */
  private feedback = new Map<string, string>();
  /** The spec agent's session for each task still in spec, kept open so the user's replies reach the same agent. */
  /** Set when Ratchet is quitting. Nothing that ends after that counts as a result, so the task stays as it was and resumes next launch. */
  private closing = false;
  /** Set by drain(): no task starts and no prompt goes out, so running turns can finish before a reload. */
  private draining = false;
  /** Agent turns running now, and tasks building, reviewing or drafting a spec. drain() waits for none of either. A task waiting at merge isn't counted: it carries on safely after a reload. */
  private inflight = 0;
  /** Flows running per task. A spec that advances starts the build before its own flow ends, so one task can have two. */
  private busy = new Map<string, number>();
  private hold(id: string) { this.busy.set(id, (this.busy.get(id) ?? 0) + 1); }
  private unhold(id: string) { const n = (this.busy.get(id) ?? 1) - 1; if (n > 0) this.busy.set(id, n); else this.busy.delete(id); this.checkDrained(); }
  private settled: (() => void)[] = [];
  private parkedAll = false;
  /** Tasks at merge opening their PR. drain() waits for them, so a rebase that fails is saved as blocked before a reload. */
  private opening = new Set<string>();
  private checkDrained() {
    if (this.busy.size || this.opening.size) return;
    if (this.inflight === 0) for (const r of this.settled.splice(0)) r();
    if (this.tidying === 0) for (const r of this.owned.splice(0)) r();
  }
  private specs = new Map<string, Seat & { task: Task }>();
  /** The draft on each task's newest spec card. A revision overwrites spec.md to check it, so a decision puts this back. */
  private drafts = new Map<string, string>();
  /** Each task's open reviewer sessions, by reviewer name, so a re-review resumes them. */
  private reviewers = new Map<string, Map<string, Reviewer>>();
  /** Reviewers that hit a usage limit and were handed to the fallback agent, as "<task> <reviewer>". */
  private fallen = new Set<string>();
  /** Every open stage agent session's way to hand in its work. The MCP server finds the caller's here. */
  readonly stages = new Stages();

  constructor(
    private repo: string,
    private workflow: Workflow,
    private store: TaskStore,
    private startAgent: StartAgent,
    private on: Listener,
    private prompts: { worker: string; reviewer: string; spec?: string },
    private limits: { workers: number; checkMinutes?: number; budget?: { task?: number; run?: number }; checkWait?: { total: number; every: number } } = { workers: 3 },
    /** How Ratchet opens, readies and merges PRs. Tests pass a fake. */
    private forge: Forge = ghForge,
    /** The running Ratchet's src/ folder. A merge that changes it reloads Ratchet. Tests point it into their repo. */
    private source: string = SOURCE,
  ) {
    this.stages.onProgress = (id, event) => this.on.report?.(id, event);
    this.stages.onHandoff = (grant, got) => this.store.patchState(grant.task, (s) => { const turn = s.seats?.[grant.session]?.turn; if (turn) turn.got = got; });
    this.handedOver.promise.catch(() => {});
    // Every session is tracked, so ratchet halt can stop them all.
    const start = this.startAgent;
    this.startAgent = async (o) => {
      const s = await start(o);
      this.live.add(s);
      return { ...s, close: () => { this.live.delete(s); s.close(); } };
    };
  }

  private live = new Set<AgentSession>();
  /** When this run began. merge.perRun counts the gate's merges since. */
  private runStart = Date.now();
  /** Merges run one at a time, so two PRs finishing together can't both pass the quota. */
  private merging: Promise<unknown> = Promise.resolve();
  /** Hooks run one at a time, the default postMerge included, so two syncs can't fight over git's index. */
  private hooking: Promise<unknown> = Promise.resolve();

  /** ratchet halt was run: every agent stops. Their tasks block with a note saying why, and nothing starts or merges until it's lifted. */
  halt() {
    log("engine", "halt_stop_agents", { sessions: this.live.size });
    for (const s of [...this.live]) s.close();
  }

  /**
   * The budgets. Read from .ratchet/config.json each time, so raising one takes effect on the next retry. A config that
   * doesn't parse keeps the last good budgets and posts one notice naming the file, until it parses again.
   */
  private async budget(): Promise<{ task?: number; run?: number }> {
    if (this.limits.budget) return this.limits.budget;
    try {
      this.lastBudget = (await loadSettings(this.repo)).budget;
      this.configError = undefined;
    } catch (e) {
      const error = String(e instanceof Error ? e.message : e);
      if (error !== this.configError) {
        this.configError = error;
        log("engine", "config_unreadable", { error });
        this.on.notice(`Ratchet can't read ${error}. It keeps the last good config until the file parses.`);
      }
    }
    return this.lastBudget;
  }

  /** Tokens spent so far this run, and the run's budget. The TUI can show these. */
  async usage(): Promise<{ tokens: number; budget?: number }> {
    return { tokens: await this.runTokens(), budget: (await this.budget()).run };
  }

  /** Counted tokens this run: every task's plus the orchestrator's saved total, above the last budget reset's baseline. */
  private async runTokens(all?: Task[]): Promise<number> {
    return Math.max(0, await this.store.lifetimeTokens(all) - this.store.baseline());
  }

  private overTask(task: Task, budget: number | undefined): string | undefined {
    const n = spent(task);
    return budget && n >= budget ? `${task.id} has used ${short(n)} tokens and its budget is ${short(budget)}. Raise budget.task in .ratchet/config.json, then retry. Or drop the task.` : undefined;
  }

  /** Adds a turn's tokens to the task under a stage or build step. */
  private count(task: Task, step: string, e: AgentEvent) {
    if (e.kind !== "tokens" || (e as LiveEvent).seen) return;
    this.counting.add(task);
    const t = ((task.tokens ??= {})[step] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    t.input += e.input; t.output += e.output; t.cacheRead += e.cacheRead; t.cacheWrite = (t.cacheWrite ?? 0) + e.cacheWrite;
    // The old engine's acked events aren't sent again, so they're on disk at once.
    if (this.handingOver) this.store.keepTokens(task);
  }

  /** Notes on the task which agent and model a step's session runs, and saves it. */
  private async ran(task: Task, step: string, label: string) {
    const labels = ((task.models ??= {})[step] ??= []);
    if (labels.includes(label)) return;
    labels.push(label);
    await this.update(task, {});
  }

  /** After a turn: saves the task's tokens, and stops the task if it's over budget. */
  private async settle(task: Task) {
    await this.update(task, {});
    const over = this.overTask(task, (await this.budget()).task);
    if (over) throw new BudgetError(over);
  }

  private async update(task: Task, patch: Partial<Task>) {
    // A dropped task stays dropped, even if its worker was mid-turn when it was dropped.
    const saved = await this.store.load(task.id);
    if (saved?.status === "dropped" && task.status !== "dropped" && patch.status !== "dropped") return;
    // A spec agent's copy of a task that has left spec is stale, such as a draft approved mid-revision. Saving it would pull the task back.
    if (task.stage === "spec" && saved && saved.stage !== "spec") return;
    // A note describes the current stage and status, so it goes when either moves, unless the patch sets a new one.
    if (patch.status === "working") this.announced.delete(task.id);
    const moved = (patch.stage !== undefined && patch.stage !== task.stage) || (patch.status !== undefined && patch.status !== task.status);
    // The dock's live line counts the time on the step from here.
    const stepMoved = (patch.stage !== undefined && patch.stage !== task.stage) || (patch.step !== undefined && patch.step !== task.step);
    if (stepMoved) patch = { ...patch, stepAt: Date.now() };
    // A running task holds its own copy. Owned paths can change in the store (a file renamed on main), so keep the stored list.
    if (saved && !("owned" in patch)) task.owned = saved.owned;
    Object.assign(task, moved && !("note" in patch) ? { ...patch, note: undefined } : patch);
    // After park(), a task still working (a merge waiting on CI) stays marked, so the new Ratchet carries it on.
    if (this.parkedAll && task.status === "working") task.parked = true;
    // A blocked task waits for a retry or a send-back, so no restart carries it on.
    if (task.status === "blocked") task.parked = undefined;
    // An approval covers one merge. Once the task stops for you again, it's spent.
    if (task.status === "blocked" || task.status === "needs-you") task.approved = undefined;
    await this.store.save(task);
    await this.store.event(task.id, { type: "task", stage: task.stage, status: task.status, note: task.note });
    log("engine", "state", { stage: task.stage, status: task.status, note: task.note, ...(patch.pr ? { pr: patch.pr } : {}) }, task.id);
    if (moved && (task.status === "done" || task.status === "dropped")) await this.syncRoadmap(task);
    this.on.task({ ...task });
  }

  /** Ratchet, not the orchestrator, marks a finished task in the roadmap. A failure is logged and never stops the task. */
  private async syncRoadmap(task: Task) {
    try {
      const path = join(this.repo, (await loadSettings(this.repo)).roadmap);
      const file = Bun.file(path);
      if (!(await file.exists())) return;
      const before = await file.text();
      const after = syncRoadmap(before, [task]);
      if (after !== before) await Bun.write(path, after);
    } catch (e) {
      logError("engine", "roadmap_sync_failed", e, task.id);
    }
  }

  /** A task's owned paths plus the docs every task keeps in step, each listed once. */
  private withDocs(owned: string[]): string[] {
    const missing = this.workflow.done.docs.filter((d) => !owned.some((p) => normPath(p) === normPath(d)));
    return [...owned, ...new Set(missing)];
  }

  /** The orchestrator's create_task tool. The spec agent drafts the spec in the background from the brief. */
  async createTask(input: { title: string; brief: string; owned: string[]; after?: string[] }, mark: Partial<Task> = {}): Promise<Task> {
    if (!(await git.headSha(this.repo))) throw new Error("This repo has no commits yet, so Ratchet can't branch from it. Ask the user to commit once, then create the task again.");
    const origin = await git.originProblem(this.repo);
    if (origin) {
      const message = `${origin.problem} ${origin.fix}`;
      this.on.notice(message);
      throw new Error(message);
    }
    const after = [...new Set(input.after ?? [])];
    for (const id of after) {
      const dep = await this.store.load(id);
      if (!dep) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs, then create the task again.`);
      if (dep.status === "dropped") throw new Error(`${id} was dropped, so nothing can build on it. Create the task without it, or recreate ${id} first.`);
    }
    const task: Task = { id: await this.store.nextId(), title: input.title, stage: "spec", status: "working", owned: this.withDocs(input.owned), ...(after.length ? { after } : {}), ...mark };
    await this.store.write(task.id, "brief.md", input.brief);
    await this.update(task, {});
    this.on.brief?.(task.id, input.brief);
    this.on.notice(`The spec agent is drafting ${task.id}'s spec.`);
    void this.draftSpec(task);
    return task;
  }

  /** A decision you made on a card. */
  async decide(cardId: string, choice: "approve" | "reject") {
    const [taskId, kind] = cardId.split("-") as [string, string];
    const task = await this.store.load(taskId);
    if (!task) return;
    // Every decision says at once what happens next.
    if (kind === "spec") {
      const shown = this.drafts.get(taskId);
      if (shown !== undefined) await this.store.write(taskId, "spec.md", shown);
      if (choice === "approve") await this.queue(task, `Approved ${task.id}'s spec.`);
      else {
        await this.update(task, { status: "dropped", note: "You rejected the spec." });
        await this.cleanUp(task);
        this.on.notice(`Rejected ${task.id}'s spec.`);
        this.stopped(task, `The user rejected ${task.id}'s spec. Ask what they want changed, then create a new task.`);
        await this.closePr(task);
      }
    } else if (kind === "blocked") {
      if (choice === "reject") {
        await this.update(task, { status: "dropped", note: "You dropped it." });
        await this.cleanUp(task);
        this.on.notice(`Dropped ${task.id}.`);
        this.stopped(task, `The user dropped ${task.id} (${task.title}).`);
        await this.closePr(task);
      } else {
        // Your retry is your call to spend more, so the task's rounds start again.
        if (task.rounds || task.sentBack || task.reviews) await this.update(task, { rounds: 0, sentBack: 0, reviews: 0, status: task.status });
        this.on.notice(`Retrying ${task.id} from ${task.stage}.`);
        if (task.stage === "spec") void this.draftSpec(task, undefined);
        else if (task.stage === "merge") void this.merge(task); else await this.queue(task);
      }
    } else if (kind === "review") {
      if (choice === "approve") {
        this.on.notice(`Opening ${task.id}'s PR as you asked. It waits for you to merge it.`);
        // The reviewers didn't pass it, so the gate holds the PR for you, whatever merge.maxRisk says.
        const verdicts: Verdict[] = JSON.parse((await this.store.read(task.id, "review.json")) ?? "[]");
        await this.update(task, { risk: verdicts.length ? combine(verdicts).risk : "high", overruled: "you opened the PR though the reviewers wanted changes or checks failed" });
        void this.merge(task);
      } else {
        await this.update(task, { status: "dropped", note: "You stopped it at review." });
        await this.cleanUp(task);
        this.on.notice(`Stopped ${task.id}.`);
        this.stopped(task, `The user stopped ${task.id} at review.`);
        await this.closePr(task);
      }
    } else if (kind === "merge") {
      // A stale card, say from a PR Ratchet is rebasing now, must not act on a task that isn't held.
      if (task.stage !== "merge" || task.status !== "needs-you") return;
      if (choice === "approve") { this.on.notice(`Merging ${task.id}'s PR as you asked.`); void this.mergeHeld(task); }
      else {
        await this.update(task, { status: "done", note: `PR left open for you to merge: ${task.pr}` });
        this.on.notice(`Left ${task.id}'s PR open for you.`);
        this.stopped(task, `The user left ${task.id}'s PR open to merge by hand: ${task.pr}`);
        this.taskDone(task);
        await this.cleanUp(task);
      }
    }
  }

  /**
   * A task stopped somewhere the orchestrator should hear about: done, dropped, blocked or waiting on the user. Ratchet
   * wakes the orchestrator with the news, whichever agent it is. Every stop comes through here, once.
   */
  private stopped(task: Task, text: string, wake = true) {
    this.on.update?.(text, wake, task.id);
  }

  /** Puts a task in line for a worker. It starts once its dependencies are done and a worker is free. */
  private async queue(task: Task, said?: string | false) {
    // A task blocked in review goes back to review, not the start of build. A note from the orchestrator sends it to the worker instead.
    const stage = task.step === "review" && !this.feedback.has(task.id) ? "review" : "build";
    await this.update(task, { stage, status: "queued", note: undefined });
    const started = await this.pump(task.id);
    if (said === false) return;
    const note = (await this.store.load(task.id))?.note;
    const why = started ? "A worker is starting." : `It's queued: ${note?.replace(/^Waiting for /, "waiting for ").replace(/\.$/, "")}.`;
    this.on.notice(`${said ?? `Retrying ${task.id}.`} ${why}`);
  }

  /**
   * Starts every queued task that can run: its dependencies are done, a worker slot is free, and no running task
   * owns the same paths. Runs one at a time, so two calls never start the same task. Returns whether `id` started.
   */
  pump(id?: string): Promise<boolean> {
    let started = false;
    this.pumping = this.pumping.then(async () => {
      if (this.draining) return;
      const all = await this.store.list();
      const byId = new Map(all.map((t) => [t.id, t]));
      const budget = await this.budget();
      const runOver = budget.run !== undefined && (await this.runTokens(all)) >= budget.run;
      if (runOver && !this.runStopped) this.on.notice(`The run's token budget (${short(budget.run!)}) is spent, so no new work starts. Raise budget.run in .ratchet/config.json, or run ratchet budget reset, to go on.`, "bad");
      this.runStopped = runOver;
      const halted = haltRefusal(this.repo);
      // Only a task building or in review holds a slot. Anything that stopped gives it back, so it can't hold the queue.
      for (const id of [...this.active]) {
        const t = byId.get(id);
        if (!t || !(t.status === "queued" || t.status === "working") || t.stage === "merge") {
          this.active.delete(id);
          log("engine", "slot_freed", { status: t?.status, stage: t?.stage }, id);
        }
      }
      const running = all.filter((t) => this.active.has(t.id));
      // Tasks the orchestrator put first go first, the latest first. Then by ID.
      const queued = all.filter((t) => t.status === "queued" && !this.active.has(t.id))
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id, undefined, { numeric: true }));
      /** Tasks put first that are waiting only for a worker or for paths. Later tasks don't take those paths before them. */
      const first: Task[] = [];
      for (const task of queued) {
        if (halted) {
          const note = "Waiting: ratchet halt is on. Run ratchet halt --lift to carry on.";
          if (task.note !== note) await this.update(task, { note });
          continue;
        }
        const deps = (task.after ?? []).map((d) => byId.get(d));
        const over = this.overTask(task, budget.task);
        if (over) { await this.blocked(task, over); continue; }
        const dropped = deps.find((d) => !d || d.status === "dropped");
        if (dropped) {
          await this.blocked(task, `${dropped?.id ?? "A task it builds on"} was dropped, and this task builds on it. Drop this task, or ask the orchestrator for a new plan.`);
          continue;
        }
        const waiting = deps.filter((d) => d!.status !== "done").map((d) => d!.id);
        const clash = running.find((r) => overlaps(r.owned, task.owned, neverClash(this.workflow)));
        const ahead = first.find((r) => overlaps(r.owned, task.owned, neverClash(this.workflow)));
        const note = runOver ? "Waiting: the run's token budget is spent." : waiting.length ? `Waiting for ${waiting.join(" and ")} to finish.`
          : running.length >= this.limits.workers ? `Waiting for a free worker. ${this.limits.workers} are busy.`
          : clash ? `Waiting for ${clash.id}, which owns some of the same paths.`
          : ahead ? `Waiting for ${ahead.id}, which is first in line for some of the same paths.`
          : undefined;
        if (note) {
          if (task.priority && !runOver && !waiting.length) first.push(task);
          if (task.note !== note) await this.update(task, { note });
          continue;
        }
        this.active.add(task.id);
        running.push(task);
        if (task.id === id) started = true;
        void this.build(task);
      }
    }).catch((e) => { logError("engine", "start_queued_tasks", e); this.on.notice("Ratchet couldn't start queued tasks: " + String(e), "bad"); });
    return this.pumping.then(() => started);
  }

  /** A task gives up its worker slot, so the next one in line can start. */
  private release(taskId: string) {
    if (this.active.delete(taskId)) void this.pump();
  }

  /**
   * The orchestrator's move for a task that stopped past its spec, merge included: back to its worker with a note. After
   * the worker's turn the task is reviewed again, up to the review cap, then goes to merge.
   */
  async sendBack(id: string, note: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.stage === "spec") throw new Error(`${id} hasn't started yet. Its spec is with the user and the spec agent.`);
    if (task.status !== "blocked" && task.status !== "needs-you") throw new Error(`${id} is ${task.status}, so there's nothing to send back. Only a blocked task or one waiting on the user can go back.`);
    // Code holds the round limit for the task's life: past it, the orchestrator can only overrule, ask the user or drop.
    const fromReview = task.stage === "review" && task.status === "needs-you";
    if ((task.sentBack ?? 0) >= MAX_ROUNDS) throw new Error(fromReview
      ? `${id} has been sent back ${MAX_ROUNDS} times and the reviewers still want changes. Overrule a reviewer with a reason, ask the user, or drop it.`
      : `${id} has been sent back ${MAX_ROUNDS} times. Ask the user to retry it in its thread, or drop it.`);
    await this.update(task, { sentBack: (task.sentBack ?? 0) + 1, status: task.status });
    await this.choice(task, "send_back", note);
    this.on.answered?.(id, "sent back: " + note);
    this.feedback.set(id, note);
    this.store.patchState(id, (s) => { s.note = note; });
    await this.queue(task, `The orchestrator sent ${id} back.`);
    return task;
  }

  /**
   * Ratchet's own send-back for a required check that still fails after its reruns. The same path as sendBack, but it
   * doesn't count against MAX_ROUNDS. It happens once per task: a check that fails after it holds the PR for the user.
   */
  private async sendBackForChecks(task: Task, checks: string[], output: string) {
    const names = checks.join(", ");
    const note = `The PR's required ${checks.length > 1 ? "checks" : "check"} ${names} failed, and failed again after a rerun. Fix what they report, then finish with submit_build.\n\n${output}`;
    await this.update(task, { checkSentBack: true, gate: undefined });
    log("engine", "check_send_back", { pr: task.pr, checks }, task.id);
    this.on.thread?.(task.id, `Sent back to the worker: ${checks.length > 1 ? "checks" : "check"} ${names} failed again after a rerun.\n\n${trim(output, 1500)}`);
    await this.choice(task, "send_back", note, { by: "ratchet", checks });
    this.feedback.set(task.id, note);
    this.store.patchState(task.id, (s) => { s.note = note; });
    await this.queue(task, `Ratchet sent ${task.id} back for failed ${checks.length > 1 ? "checks" : "check"} ${names}.`);
  }

  /**
   * The orchestrator's move for a blocked task whose worker needs more files. The task stays blocked until send_back.
   * A running worker's edit guard holds the old paths, so its session closes and the next round starts a new one.
   */
  async addOwnedPaths(id: string, paths: string[], reason: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.status !== "blocked") throw new Error(`${id} is ${task.status}. Only a blocked task's owned paths can be widened.`);
    const asked = paths.map((p) => p.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "")).filter(Boolean);
    if (!asked.length) throw new Error("paths needs at least one path.");
    const outside = asked.filter((p) => p.startsWith("/") || p.split("/").includes(".."));
    if (outside.length) throw new Error(`paths must be relative to the repo root and stay inside it, not ${outside.join(", ")}.`);
    if (!reason.trim()) throw new Error("Widening owned paths needs a written reason.");
    const added = [...new Set(asked)].filter((p) => !task.owned.includes(p));
    const text = `${added.length ? `added owned paths ${added.join(", ")}` : "no new owned paths, it already had them"}: ${reason}`;
    await this.update(task, { owned: [...task.owned, ...added], status: task.status });
    this.workers.get(id)?.session.close();
    this.workers.delete(id);
    await this.choice(task, "add_owned_paths", reason, { paths: added });
    this.on.answered?.(id, text);
    return task;
  }

  /** Waivers are written one at a time, so two calls at once can't lose one. */
  private waiving: Promise<unknown> = Promise.resolve();

  /**
   * The orchestrator's move: let a task skip one of its spec's acceptance criteria, with a reason. It's recorded in
   * spec.md and nowhere else. The task's stage and status stay as they are.
   */
  waive(id: string, criterion: string, reason: string): Promise<Task> {
    const run = async () => {
      const task = await this.store.load(id);
      if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
      if (task.status === "done" || task.status === "dropped") throw new Error(`${id} is already ${task.status}.`);
      if (task.stage === "spec") throw new Error(`${id} is still at spec. A criterion can be waived once its spec is approved.`);
      if (!criterion.trim()) throw new Error("A waiver needs the criterion it waives.");
      if (!reason.trim()) throw new Error("A waiver needs a written reason.");
      await this.store.write(id, "spec.md", addWaiver((await this.store.read(id, "spec.md")) ?? "", { criterion, reason }));
      await this.choice(task, "waive", reason, { criterion });
      // A plain line, not `answered`: a waiting message, such as a held PR, still needs its answer.
      this.on.thread?.(id, `The orchestrator waived "${criterion.trim()}": ${reason.trim()}`);
      return task;
    };
    const next = this.waiving.then(run, run);
    this.waiving = next.catch(() => {});
    return next;
  }

  private async waiversOf(id: string) {
    return parseWaivers((await this.store.read(id, "spec.md")) ?? "");
  }

  /** Records one of the orchestrator's choices on a task, in its events. */
  private choice(task: Task, move: "send_back" | "overrule" | "ask_user" | "drop" | "prioritise" | "add_owned_paths" | "waive", text: string, extra: Record<string, unknown> = {}) {
    log("engine", "choice", { move, text, ...extra }, task.id);
    return this.store.event(task.id, { type: "choice", move, text, ...extra });
  }

  /** The reviewers' last verdicts for a task. */
  private async verdictsOf(id: string): Promise<Verdict[]> {
    return JSON.parse((await this.store.read(id, "review.json")) ?? "[]");
  }

  /** How a note about a finished build opens: the review the task actually got. Read from review.json, as callers may hold none. */
  private async reviewOutcome(task: Task): Promise<string> {
    const verdicts = await this.verdictsOf(task.id);
    if (!verdicts.length) return `${task.id} had no review`;
    if (!combine(verdicts).pass) return `${task.id}'s reviewers wanted changes`;
    return task.overruled ? `${task.id}'s last changes had no review` : `${task.id} passed review`;
  }

  /** A task that stopped at review because reviewers still want changes, or an error saying what the orchestrator can do. */
  private async atReview(id: string, move: string): Promise<{ task: Task; verdicts: Verdict[] }> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.stage !== "review" || task.status !== "needs-you") throw new Error(`${id} is at ${task.stage}, ${task.status}. You can ${move} only a task whose reviewers still want changes.`);
    return { task, verdicts: await this.verdictsOf(id) };
  }

  /**
   * The orchestrator's move: overrule a reviewer, with a written reason. The reason goes in the task's thread and
   * events. Once no reviewer who wants changes is left, the PR opens, and the gate holds it for the user.
   */
  async overrule(id: string, reviewer: string, reason: string): Promise<Task> {
    const { task, verdicts } = await this.atReview(id, "overrule a reviewer");
    if (!reason.trim()) throw new Error("An overrule needs a written reason.");
    const v = verdicts.find((x) => x.reviewer === reviewer);
    if (!v) throw new Error(`${id} has no reviewer called ${reviewer}. Its reviewers are ${verdicts.map((x) => x.reviewer).join(", ") || "none yet"}.`);
    if (v.verdict !== "changes") throw new Error(`${reviewer} approved ${id}, so there's nothing to overrule.`);
    const overruledReviewers = { ...task.overruledReviewers, [reviewer]: reason };
    const left = verdicts.filter((x) => x.verdict === "changes" && !(x.reviewer in overruledReviewers));
    await this.choice(task, "overrule", reason, { reviewer });
    this.on.answered?.(id, `overruled ${reviewer}: ${reason}`);
    const overruled = Object.entries(overruledReviewers).map(([r, why]) => `${r} overruled: ${why}`).join("; ");
    await this.update(task, { overruledReviewers, overruled, risk: combine(verdicts).risk, status: "needs-you" });
    if (left.length) throw new Error(`Overruled ${reviewer}, but ${left.map((x) => x.reviewer).join(", ")} still want changes. Overrule them too, send it back, ask the user or drop it.`);
    void this.merge(task, verdicts);
    return task;
  }

  /** The orchestrator's move: put the reviewers' disagreement to the user, as a new message in the task's thread. */
  async askUser(id: string, question: string): Promise<Task> {
    const { task, verdicts } = await this.atReview(id, "ask the user about the reviewers");
    await this.choice(task, "ask_user", question);
    this.on.card({ id: `${task.id}-review-${fresh()}`, taskId: task.id, stage: "review", from: "Orchestrator", title: `${task.id} ${task.title} - reviewers disagree`, summary: `${question}\n\n${verdictText(verdicts)}`, actions: ["open PR anyway", "stop"] });
    return task;
  }

  /**
   * The orchestrator's move: put a task first in line. Once queued, it starts before other ready tasks, within the
   * dependency and path rules, and later tasks don't take its paths first. Saved on the task, so it survives a restart.
   */
  async prioritise(id: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.status === "done" || task.status === "dropped") throw new Error(`${id} is already ${task.status}.`);
    await this.choice(task, "prioritise", "first in line");
    await this.update(task, { priority: Date.now(), status: task.status });
    await this.pump(id);
    return (await this.store.load(id)) ?? task;
  }

  /** The orchestrator's move: stop a task for good. Its local branch stays. */
  async dropTask(id: string, reason: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.status === "done" || task.status === "dropped") throw new Error(`${id} is already ${task.status}.`);
    await this.choice(task, "drop", reason);
    await this.update(task, { status: "dropped", note: "The orchestrator dropped it: " + reason });
    this.on.answered?.(id, "dropped: " + reason);
    this.on.notice(`The orchestrator dropped ${id}: ${reason}`);
    // The orchestrator made this move itself, so it needs no news of it.
    await this.cleanUp(task);
    await this.closePr(task);
    return task;
  }

  /**
   * The orchestrator's move: drop a task and create a copy with the same title, brief, owned paths and `after`.
   * The copy starts fresh, and its brief points at the old branch. Tasks waiting on the old one wait on the copy.
   */
  async recreateTask(id: string, reason: string): Promise<{ old: Task; copy: Task; waiting: string[] }> {
    const old = await this.store.load(id);
    if (!old) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (old.status === "done") throw new Error(`${id} is already done, so it can't be recreated.`);
    const brief = (await this.store.read(id, "brief.md")) ?? "";
    const line = `Recreated from ${id}, because ${reason}.` + (old.branch ? ` Its branch is ${old.branch}. Ask the worker to read it with git if it helps, for example \`git diff <base>...${old.branch}\`.` : "");
    const copy = await this.createTask({ title: old.title, brief: brief.replace(/\s+$/, "") + "\n\n" + line + "\n", owned: old.owned, after: old.after });
    // Dependents move to the copy first, or dropping the old task would block them.
    const waiting: string[] = [];
    for (const t of await this.store.list()) {
      if (t.id === id || t.id === copy.id || t.status === "done" || t.status === "dropped" || !t.after?.includes(id)) continue;
      await this.update(t, { after: [...new Set(t.after.map((a) => (a === id ? copy.id : a)))], status: t.status });
      waiting.push(t.id);
    }
    if (old.status !== "dropped") await this.dropTask(id, `recreated as ${copy.id}: ${reason}`);
    return { old, copy, waiting };
  }

  /**
   * The spec agent drafts the spec from the brief, or revises it after the user's reply. It hands the spec in by
   * calling submit_spec: it's stored as spec.md, and comes to the user as a new message. The session stays open for
   * the user's next reply.
   */
  private async draftSpec(task: Task, reply?: string, images?: Image[], checked?: (ok: boolean) => void, joined?: SpecFlow) {
    this.hold(task.id);
    try {
      const spec = this.workflow.spec;
      await this.update(task, { status: "working", note: undefined });
      let w = this.specs.get(task.id);
      let prompt: string;
      if (joined) {
        w!.task = task;
        prompt = "";
      } else if (w) {
        w.task = task;
        if (images?.length && !w.session.images) { checked?.(false); return await this.noImages(task, "spec agent"); }
        prompt = reply === undefined ? "Try the spec again. Submit the whole spec with submit_spec." : "The user replied:\n\n" + reply + "\n\nSubmit the whole revised spec with submit_spec.";
      } else {
        const template = await loadSpecTemplate(this.repo);
        const holder: Seat & { task: Task } = { session: undefined as never, grant: undefined as never, text: "", task, watch: { cwd: this.repo, checkout: true } };
        const opened = await this.openSession(task, "spec", "spec agent", {
          cwd: this.repo, ...this.role(spec, "read-only"), instructions: [this.prompts.spec, spec.instructions].filter(Boolean).join("\n\n"),
          headless: true,
          onEvent: this.specEvents(holder),
        }, { template });
        holder.session = opened.session;
        holder.grant = opened.grant;
        this.specs.set(task.id, holder);
        w = holder;
        // The check is the session's: an agent that can't take images fails closed, and the spec stays waiting for a reply.
        if (images?.length && !holder.session.images) { checked?.(false); return await this.noImages(task, "spec agent"); }
        const brief = (await this.store.read(task.id, "brief.md")) ?? "";
        const current = reply === undefined ? undefined : await this.store.read(task.id, "spec.md");
        prompt = specPrompt(task, brief, template);
        // A new session after a restart knows nothing, so it gets the spec so far and the user's reply too.
        if (reply !== undefined) prompt += `\n\n## Spec so far\n${current ?? "(none yet)"}\n\nThe user replied:\n\n${reply}\n\nSubmit the whole revised spec with submit_spec.`;
      }
      checked?.(true);
      const revised = joined?.revised ?? reply !== undefined;
      for (let round = joined?.round ?? 0; ; round++) {
        w!.flow = { round, revised };
        const { markdown } = await this.submission(task, "spec agent", w!, prompt, round === 0 ? images : undefined);
        if (await this.pastSpec(task.id)) return;
        await this.store.write(task.id, "spec.md", String(markdown).trim());
        const problems: string[] = [];
        const ran: { cmd: string; ok: boolean; output: string }[] = [];
        for (const c of spec.checks) {
          const r = await git.runCheck(this.repo, c, task.id, this.limits.checkMinutes);
          ran.push({ cmd: c, ...r });
          if (!r.ok) problems.push(`\`${c}\` failed:\n${r.output}`);
        }
        await this.saveFailure(task, ran);
        if (!problems.length) break;
        if (round >= MAX_ROUNDS) throw new Error(`The spec's checks still fail after ${MAX_ROUNDS} rounds:\n${problems.join("\n\n")}`);
        prompt = "The checks on your spec failed. Fix these and submit the whole spec again with submit_spec:\n\n" + problems.join("\n\n");
      }
      // The user can also decide while the checks run.
      if (await this.pastSpec(task.id)) return;
      const text = (await this.store.read(task.id, "spec.md")) ?? "";
      // submit_spec only takes a spec with owned paths, and they define what the worker owns.
      const parsed = parseOwnedPaths(text);
      const owned = parsed && this.withDocs(parsed);
      if (owned) await this.update(task, { owned });
      // Every draft that passed its checks goes in the thread, whether or not it waits for approval.
      this.on.report?.(task.id, { kind: "result", stage: "spec", role: "spec", text, ...(owned ? { owned } : {}), checks: [...this.workflow.done.checks] });
      if (spec.advance === "approve") {
        await this.update(task, { status: "needs-you" });
        this.postSpec(task, text, revised);
      } else {
        await this.queue(task, `The spec agent drafted ${task.id}'s spec.`);
      }
    } catch (e) {
      if (e instanceof Paused) return void log("engine", "paused_for_reload", { stage: "spec" }, task.id);
      logError("engine", "spec_failed", e, task.id);
      if (await this.pastSpec(task.id)) return;
      await this.blocked(task, String(e instanceof Error ? e.message : e));
    } finally { checked?.(true); this.unhold(task.id); }
  }

  /** Whether the user already decided on a draft: the task is dropped or has left spec, so a revision stands down. */
  private async pastSpec(id: string) {
    const saved = await this.store.load(id);
    return !!saved && (saved.status === "dropped" || saved.stage !== "spec");
  }

  private postSpec(task: Task, spec: string, revised: boolean) {
    this.drafts.set(task.id, spec);
    this.store.patchState(task.id, (s) => { s.draft = spec; });
    this.on.card({ id: `${task.id}-spec-${fresh()}`, taskId: task.id, stage: "spec", from: "Spec agent", title: `${task.id} ${task.title} - approve the ${revised ? "revised " : ""}spec`,
      summary: spec + "\n\nOwned paths you approve: " + task.owned.join(", "), actions: ["approve", "reject"] });
  }

  /** The user's written reply about a task in spec goes to its spec agent, which revises the spec. */
  async replySpec(id: string, text: string, images?: Image[]): Promise<boolean | "no-images"> {
    const task = await this.store.load(id);
    if (!task || task.stage !== "spec" || task.status !== "needs-you") return false;
    // A spec agent already running that can't take images never gets the reply: nothing starts.
    if (images?.length && this.specs.get(id) && !this.specs.get(id)!.session.images) { this.noImagesNotice(task, "spec agent"); return "no-images"; }
    // With images, wait until the spec agent's session is known to take them: a session opened now is checked in draftSpec.
    if (!images?.length) { void this.draftSpec(task, text); return true; }
    const taken = new Promise<boolean>((resolve) => void this.draftSpec(task, text, images, resolve));
    return (await taken) ? true : "no-images";
  }

  private noImagesNotice(task: Task, who: string) {
    this.on.notice(`${task.id}'s ${who} (${this.workflow.spec.agent}) can't take images, so your reply wasn't sent. Send it again without them.`, "bad");
  }

  /** The spec agent can't take images: say so, and leave the spec waiting for a reply. */
  private async noImages(task: Task, who: string) {
    this.noImagesNotice(task, who);
    await this.update(task, { status: "needs-you" });
  }

  private specEvents(holder: Seat & { task: Task }): (e: AgentEvent) => void {
    return (e) => { this.count(holder.task, "spec", e); if (e.kind === "text") holder.text += e.text; };
  }

  private reviewEvents(holder: Reviewer): (e: AgentEvent) => void {
    return (e) => { if (e.kind === "text") holder.seat.text += e.text; if (e.kind === "denied") (holder.seat.denied ??= []).push(e.title); this.count(holder.task, "review", e); };
  }

  private stepEvents(task: Task, name: "research" | "design", w: Seat): (e: AgentEvent) => void {
    const feed = this.feed(task, name);
    return (e) => { if (e.kind === "text") w.text += e.text; if (e.kind === "denied") (w.denied ??= []).push(e.title); feed(e); };
  }

  private feed(task: Task, step: string): (e: AgentEvent) => void {
    const taskId = task.id;
    return (e) => {
      const w = this.workers.get(taskId);
      // A task sent back is a fresh copy, so count on the one the worker's current turn belongs to.
      this.count(step === "implement" && w ? w.task : task, step, e);
      if (e.kind === "text") { if (w) w.text += e.text; this.on.feed(taskId, { kind: "text", text: e.text }); }
      else if (e.kind === "tool") { this.on.feed(taskId, { kind: "tool", id: e.id, title: e.title, status: e.status, toolKind: e.toolKind, locations: e.locations }); if (!(e as LiveEvent).seen) void this.store.event(taskId, { type: "tool", title: e.title, status: e.status }); }
    };
  }

  /**
   * How a role's session starts: its agent, model and effort, and what keeps it from editing. Claude gets the
   * PreToolUse hook (the owned paths, or none for a read-only role). Codex has no hooks, so its sandbox mode does it,
   * and Ratchet checks what every agent left after each of its turns.
   */
  private role(ref: AgentRef, access: "read-only" | "workspace-write", owned: string[] = []): Pick<SessionOptions, "model" | "effort" | "access" | "settings"> & { agent: AgentKind } {
    return { agent: ref.agent, model: ref.model, effort: ref.effort, access, ...(ref.agent === "claude" ? { settings: guardSettings(owned) } : {}) };
  }

  /**
   * Sends the worker one message and returns the summary it hands in with submit_build. Then Ratchet checks the turn,
   * whichever agent the worker is: files the turn changed outside the owned paths are put back, and the worker gets one prompt
   * naming them. A second time blocks the task. The worker's branch must also be where Ratchet left it.
   * extra names files outside the owned paths that this turn may change, such as ones a rebase conflicted in.
   * A rejoined turn is given the flow it was saved with, and its message isn't sent again.
   */
  private async turn(task: Task, text: string, flow: WorkerFlow, extra: string[] = []): Promise<string> {
    const w = this.workers.get(task.id)!;
    w.task = task;
    const joined = w.join ? flow : undefined;
    this.on.feed(task.id, { kind: "text", text: "\n" });
    const before = joined ? joined.codex : { head: await git.headSha(task.worktree!), pushed: await git.remoteHead(task.worktree!, task.branch!) };
    w.flow = { ...flow, putBack: joined?.putBack ?? false, codex: before, extra };
    // The note is in this turn's message now.
    this.store.patchState(task.id, (s) => { delete s.note; });
    let reply: string;
    let held = await this.beforeTurn(task, extra);
    if (!joined?.putBack) {
      reply = String((await this.submission(task, "worker", w, text)).summary);
      if (before) await this.unmoved(task, before);
      const outside = await this.revertOutside(task, extra, held);
      if (!outside.length) return reply;
      held = await this.beforeTurn(task, extra);
      this.on.feed(task.id, { kind: "text", text: `\n[Ratchet put back ${outside.join(", ")}]\n` });
      w.flow = { ...w.flow as WorkerFlow, putBack: true };
      text = `You changed files outside your owned paths, so Ratchet put them back: ${outside.join(", ")}.\n${this.ownLine(task)}\nEdit nothing else. Redo what you need within those, and finish with submit_build.`;
    }
    reply = String((await this.submission(task, "worker", w, text)).summary);
    if (before) await this.unmoved(task, before);
    const again = await this.revertOutside(task, extra, held);
    if (again.length) await this.update(task, { failure: { lines: [], cause: `the worker changed files outside the owned paths, even after it was told: ${again.join(", ")}` } });
    if (again.length) throw new Error(`The worker changed files outside its owned paths twice, even after Ratchet told it: ${again.join(", ")}. Ratchet put them back. It owns ${task.owned.join(", ")}. Widen the task's owned paths or drop it.`);
    return reply;
  }

  /**
   * What's uncommitted outside the owned paths before a worker's turn, such as a setup command's or a check's output.
   * A turn that never got checked, say after a block or a reload, left its record, and that one still counts.
   */
  private async beforeTurn(task: Task, extra: string[]): Promise<git.Contents> {
    const wt = task.worktree;
    // A task dropped while its worktree was being made has none, and git would run in Ratchet's own folder.
    if (!wt) return {};
    const saved = await this.store.read(task.id, TURN);
    if (saved) return JSON.parse(saved);
    const held = await git.readContents(wt, (await git.dirtyFiles(wt)).filter((f) => !isOwned(wt, f, task.owned) && !extra.includes(f)));
    await this.store.write(task.id, TURN, JSON.stringify(held));
    return held;
  }

  /** Puts back what the turn created, changed or deleted outside the task's owned paths, and returns those files. */
  private async revertOutside(task: Task, extra: string[], held: git.Contents): Promise<string[]> {
    const wt = task.worktree;
    if (!wt) return [];
    const allowed = [...extra, ...(await this.resolvedOutside(task))];
    const paths = [...new Set([...Object.keys(held), ...(await git.dirtyFiles(wt))])].filter((f) => !isOwned(wt, f, task.owned) && !allowed.includes(f));
    const now = await git.readContents(wt, paths);
    const changed = paths.filter((f) => !Object.hasOwn(held, f) || now[f] !== held[f]);
    const outside = await this.widen(task, changed);
    if (outside.length) {
      await git.revertPaths(wt, outside.filter((f) => !Object.hasOwn(held, f)));
      await git.restoreContents(wt, Object.fromEntries(outside.filter((f) => Object.hasOwn(held, f)).map((f) => [f, held[f]!])));
      log("engine", "reverted_outside_owned", { files: outside, owned: task.owned }, task.id);
    }
    await this.store.write(task.id, TURN, "");
    return outside;
  }

  /**
   * Keeps the files outside the owned paths that match owned.autoWiden: the task owns those exact files from now on.
   * Returns the rest.
   */
  private async widen(task: Task, outside: string[]): Promise<string[]> {
    const wide = this.workflow.owned.autoWiden;
    const widened = wide.length ? outside.filter((f) => isOwned(task.worktree!, f, wide)) : [];
    if (!widened.length) return outside;
    await this.update(task, { owned: [...task.owned, ...widened] });
    this.on.thread?.(task.id, `Ratchet added ${widened.join(", ")} to the task's owned paths: they match owned.autoWiden.`);
    await this.store.event(task.id, { type: "auto_widen", paths: widened });
    log("engine", "auto_widen", { files: widened }, task.id);
    return outside.filter((f) => !widened.includes(f));
  }

  /** Throws when a turn moved the branch or pushed it. Ratchet makes every commit and push, so a session that did is out of bounds, and the task blocks. */
  private async unmoved(task: Task, before: { head?: string; pushed?: string }) {
    const wt = task.worktree!;
    const head = await git.headSha(wt);
    if (before.head && head && head !== before.head) {
      log("engine", "head_moved", { from: before.head, to: head }, task.id);
      throw new Error(`The worker moved the branch ${task.branch} from ${before.head.slice(0, 7)} to ${head.slice(0, 7)}. Only Ratchet commits. Look at the branch in ${wt}, then retry.`);
    }
    const pushed = await git.remoteHead(wt, task.branch!);
    if (before.pushed !== undefined && pushed !== undefined && pushed !== before.pushed) {
      log("engine", "pushed_by_agent", { from: before.pushed, to: pushed }, task.id);
      throw new Error(`The worker pushed ${task.branch} to the remote. Only Ratchet pushes. Check the remote branch, then retry.`);
    }
  }

  /** What a read-only session's folder looks like before its turn, so afterwards Ratchet can tell what the turn changed. */
  private async snapshot(watch: NonNullable<Seat["watch"]>) {
    return { dirty: new Set(await this.dirty(watch)), head: await git.headSha(watch.cwd) };
  }

  /** The uncommitted files a watch looks at. In the user's checkout, what Ratchet writes there itself is left out. */
  private async dirty(watch: NonNullable<Seat["watch"]>): Promise<string[]> {
    const files = await git.dirtyFiles(watch.cwd);
    if (!watch.checkout) return files;
    // The orchestrator can write the roadmap while a spec is drafted.
    const roadmap = await loadSettings(this.repo).then((s) => s.roadmap.replace(/^\.\//, ""), () => undefined);
    return files.filter((f) => !f.startsWith(".ratchet/state/") && f !== roadmap);
  }

  /** After a read-only turn: anything it changed fails the step. In a worktree it's put back too. */
  private async untouched(task: Task, who: string, watch: NonNullable<Seat["watch"]>, before: Awaited<ReturnType<Engine["snapshot"]>>) {
    const changed = (await this.dirty(watch)).filter((f) => !before.dirty.has(f));
    if (changed.length) {
      if (watch.checkout) {
        log("engine", "read_only_changed_checkout", { who, files: changed }, task.id);
        throw new Error(`The ${who} is read-only, but ${changed.join(", ")} changed in your checkout during its turn. Ratchet left your files as they are. Check them, then retry.`);
      }
      await git.revertPaths(watch.cwd, changed);
      log("engine", "reverted_read_only", { who, files: changed }, task.id);
      throw new Error(`The ${who} is read-only, but it changed ${changed.join(", ")}. Ratchet put that back and failed the step. Retry it.`);
    }
    const head = await git.headSha(watch.cwd);
    if (!before.head || !head || head === before.head) return;
    if (watch.checkout) {
      // Ratchet's own update of your base branch, after a merge, moves HEAD too.
      await this.hooksIdle();
      if (this.synced.has(head)) return;
    }
    log("engine", "head_moved", { who, from: before.head, to: head }, task.id);
    if (watch.checkout) {
      // Your own commit or pull, or a hook, moves it too. Ratchet can't tell who did.
      throw new Error(`The ${who} is read-only, but HEAD in your checkout moved from ${before.head.slice(0, 7)} to ${head.slice(0, 7)} during its turn. This may be your own commit or pull, or a hook. Check it, then retry.`);
    }
    throw new Error(`The ${who} is read-only, but it moved the branch from ${before.head.slice(0, 7)} to ${head.slice(0, 7)}. Look at the branch in ${watch.cwd}, then retry.`);
  }

  /** Remembers which agent a session runs, and whether its turn reported tokens. */
  private meter(grant: Grant, agent: AgentKind, onEvent: (e: AgentEvent) => void): (e: AgentEvent) => void {
    this.agents.set(grant, agent);
    return (e) => { if (e.kind === "tokens") this.metered.add(grant); onEvent(e); };
  }

  /** A turn ended with no usage. With a budget set, says once per agent that budgets can't see it. */
  async unmetered(agent: AgentKind, only?: "run") {
    const budget = await this.budget();
    if (!(only ? budget.run : budget.task || budget.run) || this.warnedUnmetered.has(agent)) return;
    this.warnedUnmetered.add(agent);
    log("engine", "no_token_usage", { agent });
    this.on.notice(`${agent} reports no token usage, so its tokens aren't counted and budgets can't stop it.`, "bad");
  }

  /** rejoined: a research or design session from before a reload is taken over, so no session closes first. */
  async build(task: Task, rejoined = false) {
    this.hold(task.id);
    try {
      await this.update(task, { stage: "build", status: "working", note: undefined });
      // A retry reuses the task's worktree and branch.
      if (!task.worktree || !(await Bun.file(task.worktree + "/.git").exists())) {
        // A task that builds on others starts from their branches, so its worker sees their work.
        const deps = await Promise.all((task.after ?? []).map((d) => this.store.load(d)));
        const from = deps.map((d) => d?.branch).filter((b): b is string => !!b);
        const wt = await git.addWorktree(this.repo, task.id, task.title, from);
        await this.store.write(task.id, SETUP, "1");
        // A new worktree has no earlier turn to judge.
        await this.store.write(task.id, TURN, "");
        await this.update(task, { branch: wt.branch, worktree: wt.path, base: wt.base });
        if (wt.missed) this.on.notice(`${task.id} started from your local ${wt.missed.from}, because fetching ${wt.missed.base ? `origin/${wt.missed.base}` : "from origin"} failed. It may miss recent merges. Ratchet rebases it onto origin before its PR opens, if it can fetch then.`, "bad");
      }
      await this.setUp(task);
      this.base.set(task.id, task.base!);
      const note = this.feedback.get(task.id);
      this.feedback.delete(task.id);
      // Blocked in review: the build is done and committed, so review resumes with nothing re-run.
      if (task.step === "review" && !note) {
        log("engine", "resume_at_review", {}, task.id);
        return await this.review(task);
      }
      // Sent back with a note: the worker carries on in its own session, so it keeps what it knew.
      if (note && this.workers.has(task.id)) {
        const reply = await this.turn(task, "The orchestrator sent your work back. Fix it. Ratchet commits for you. Finish with submit_build." + fromOrchestrator(note), { then: "build" });
        return await this.afterBuild(task, reply);
      }
      // A handover closes no session, so the next engine starts this step.
      if (this.handingOver) throw new Paused("Ratchet is reloading");
      if (!rejoined) this.finish(task.id);
      const spec = (await this.store.read(task.id, "spec.md")) ?? "";
      // Research then design, when configured. Each hands the next a file in the task's folder. A retry keeps what's written.
      let handed = "";
      for (const name of ["research", "design"] as const) {
        const step = this.workflow[name];
        if (!step) continue;
        const file = name + ".md";
        let result = await this.store.read(task.id, file);
        if (result === undefined) {
          await this.update(task, { step: name });
          result = await this.runStep(task, name, step, `# Task ${task.id}: ${task.title}\n\n${spec}` + handed);
          await this.store.write(task.id, file, result);
          // Later tasks, and every agent, can search these notes.
          if (name === "research") await new Knowledge(this.repo).add({ kind: "research", title: `${task.id}: ${task.title}`, body: result, by: task.id }).catch((e) => {
            logError("engine", "knowledge_save", e, task.id);
            this.on.thread?.(task.id, `Couldn't save the research notes to the repo's knowledge, so later tasks can't search them. The build carries on. ${e instanceof Error ? e.message : e}`);
          });
        }
        handed += `\n\n## ${name === "research" ? "Research" : "Design"}\n${result}`;
      }
      await this.update(task, { step: "implement" });
      await this.startWorker(task);
      const reply = await this.turn(task, `# Task ${task.id}: ${task.title}\n\n${spec}${handed}\n\n${this.ownLine(task)}` + fromOrchestrator(note) + "\n\nWhen you're done, call submit_build.", { then: "build" });
      await this.afterBuild(task, reply);
    } catch (e) {
      await this.failed(task, e);
    } finally { this.unhold(task.id); }
  }

  /**
   * Runs your worktreeSetup commands in a new worktree. A failure throws, so the task blocks before any agent starts,
   * and a retry runs them again. Once they've passed they don't run again for that worktree.
   */
  private async setUp(task: Task) {
    if (!task.worktree || !(await this.store.read(task.id, SETUP))) return;
    const failures: string[] = [];
    const vars: HookVars = { task: task.id, title: task.title, branch: task.branch };
    await runHooks(task.worktree, "worktreeSetup", this.workflow.hooks.worktreeSetup ?? [], vars, (text) => failures.push(text));
    if (failures.length) throw new Error(failures.join("\n\n"));
    await this.store.write(task.id, SETUP, "");
  }

  /**
   * Before a fix round after failed checks or a failed review: with implement.escalate set, the first such round closes
   * the worker and starts a new one on the escalate agent, and later rounds reuse it. Returns the task's context for a
   * worker that's new to it, else "". needsWorker: start a worker if none is running (a retry that resumed at review).
   */
  private async escalate(task: Task, needsWorker = false, extra: string[] = []): Promise<string> {
    const ref = this.workflow.implement.escalate;
    const first = ref && !this.escalated.has(task.id);
    if (!first && this.workers.has(task.id)) return "";
    if (this.handingOver && (first || needsWorker)) throw new Paused("Ratchet is reloading");
    if (first) {
      this.workers.get(task.id)?.session.close();
      this.workers.delete(task.id);
    } else if (!needsWorker) return "";
    await this.startWorker(task, first ? ref : undefined, extra);
    if (first) {
      // Marked only once the session is open, so a failed start leaves the next try to escalate and say so.
      this.escalated.add(task.id);
      this.store.patchState(task.id, (s) => { s.escalated = true; });
      const text = `Escalated to ${ref.agent}/${ref.model ?? "default model"}`;
      this.on.thread?.(task.id, text);
      log("engine", "escalated", { agent: ref.agent, model: ref.model, effort: ref.effort }, task.id);
    }
    return `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}\n\n${this.ownLine(task)}\n\n`;
  }

  /** What the worker's prompt says about its owned paths, and the paths it may also edit. */
  private ownLine(task: Task): string {
    const wide = this.workflow.owned.autoWiden;
    return `You own: ${task.owned.join(", ")}` + (wide.length ? `\nYou may also edit ${wide.join(", ")}. Ratchet adds the files you change there to your owned paths.` : "");
  }

  /** Starts the implement session for a task, on the escalate agent once the task has escalated. */
  private async startWorker(task: Task, escalateTo?: AgentRef, extra: string[] = []) {
    const impl = this.workflow.implement;
    const ref = escalateTo ?? ((this.escalated.has(task.id) && impl.escalate) || impl);
    // The edit guard also lets through what an earlier rebase resolved outside the owned paths.
    const also = [...new Set([...extra, ...(await this.resolvedOutside(task))])];
    const { session, grant } = await this.openSession(task, "implement", "worker", {
      cwd: task.worktree!,
      ...this.role(ref, "workspace-write", [...task.owned, ...also, ...this.workflow.owned.autoWiden]),
      instructions: [this.prompts.worker, this.workflow.implement.instructions].filter(Boolean).join("\n\n"),
      headless: true,
      onEvent: this.feed(task, "implement"),
    });
    this.workers.set(task.id, { session, grant, text: "", task, agent: ref.agent, extra: also });
    if (also.length) this.store.patchState(task.id, (s) => { const seat = s.seats?.worker; if (seat) seat.extra = also; });
  }

  /**
   * Runs a read-only build step in its own session and returns the result it hands in (submit_research or submit_design).
   * Its checks run in the worktree; on failure the same session gets MAX_ROUNDS to fix them.
   */
  private async runStep(task: Task, name: "research" | "design", step: Step, prompt: string): Promise<string> {
    let w = this.steps.get(task.id);
    const joined = w ? (w.flow as StepFlow) : undefined;
    this.steps.delete(task.id);
    if (!w) {
      const seat: Seat = { session: undefined as never as AgentSession, grant: undefined as never as Grant, text: "", watch: { cwd: task.worktree! } };
      const opened = await this.openSession(task, name, `${name} agent`, {
        cwd: task.worktree!, ...this.role(step, "read-only"), instructions: [STEP_PROMPTS[name], step.instructions].filter(Boolean).join("\n\n"),
        headless: true,
        onEvent: this.stepEvents(task, name, seat),
      });
      seat.session = opened.session; seat.grant = opened.grant;
      w = seat;
    }
    let keep = false;
    try {
      for (let round = joined?.round ?? 0; ; round++) {
        this.on.feed(task.id, { kind: "text", text: `\n[${name}]\n` });
        w.flow = { round };
        const v = await this.submission(task, `${name} agent`, w, prompt);
        const result = String(name === "research" ? v.notes : v.design).trim();
        const problems: string[] = [];
        const ran: { cmd: string; ok: boolean; output: string }[] = [];
        for (const c of step.checks) {
          const r = await git.runCheck(task.worktree!, c, task.id, this.limits.checkMinutes);
          ran.push({ cmd: c, ...r });
          if (!r.ok) problems.push(`\`${c}\` failed:\n${r.output}`);
        }
        await this.saveFailure(task, ran);
        if (!problems.length) return result;
        if (round >= MAX_ROUNDS) throw new Error(`The ${name} step's checks still fail after ${MAX_ROUNDS} rounds:\n${problems.join("\n\n")}`);
        prompt = `The checks on your ${name} failed. Fix these and call ${w.grant.tool} again with the full result:\n\n` + problems.join("\n\n");
      }
    } catch (e) {
      keep = this.handingOver && e instanceof Paused;
      throw e;
    } finally { if (!keep) w.session.close(); }
  }

  /** Runs the checks, gives the worker rounds to fix them, then moves on to review. */
  private async afterBuild(task: Task, first: string) {
    let reply = first;
    try {
      for (;;) {
        const problems = await this.check(task);
        if (problems.length === 0) { await this.commitRound(task); break; }
        // The task's rounds hold across send-backs and reviews, so a task can't loop.
        if ((task.rounds ?? 0) >= MAX_ROUNDS) return this.needsYou(task, "build", `Checks still fail after ${MAX_ROUNDS} rounds`, problems.join("\n\n"));
        await this.update(task, { rounds: (task.rounds ?? 0) + 1 });
        const intro = await this.escalate(task);
        reply = await this.turn(task, intro + "Ratchet's checks failed. Fix these. Ratchet commits for you. Finish with submit_build:\n\n" + problems.join("\n\n"), { then: "build" });
      }
      await this.store.write(task.id, "build.md", reply);
      await this.review(task);
    } catch (e) {
      await this.failed(task, e);
    }
  }

  /** A step threw. A halt closes every session, so a task it stopped isn't logged as an error. */
  private async failed(task: Task, e: unknown) {
    if (e instanceof Paused) { log("engine", "paused_for_reload", { stage: task.stage, step: task.step }, task.id); return; }
    if (haltRefusal(this.repo)) log("engine", "stopped_by_halt", {}, task.id);
    else logError("engine", "task_failed", e, task.id);
    await this.blocked(task, String(e instanceof Error ? e.message : e));
  }

  /** A task that can't go on without you. It comes to you as a card, and the orchestrator hears about it. */
  private async blocked(task: Task, note: string, wake = true) {
    // Closing cuts agent turns off, which isn't a block. A merge that failed for its own reason is still saved.
    if (this.closing && (task.stage !== "merge" || note.includes("Ratchet is closing"))) return;
    const halted = haltRefusal(this.repo);
    if ((await this.store.load(task.id))?.status === "dropped") return;
    // A halt is your call, not a problem: the task waits without a card and carries on when the halt is lifted.
    if (halted) {
      log("engine", "halted_task", { stage: task.stage }, task.id);
      this.release(task.id);
      this.forgetStep(task.id);
      await this.update(task, { status: "blocked", halted: true, note: `Stopped by ratchet halt (${halted}). It carries on when the halt is lifted.` });
      return;
    }
    const again = task.note === note && task.status === "blocked";
    // A block that hasn't changed since the last one told you is only restored in the state, not announced again.
    const unchanged = this.announced.get(task.id) === note;
    this.announced.set(task.id, note);
    log("engine", unchanged ? "blocked_unchanged" : "blocked", { stage: task.stage, note }, task.id);
    this.release(task.id);
    this.forgetStep(task.id);
    await this.update(task, { status: "blocked", note });
    // While closing there's nobody to tell. The next Ratchet puts the card back.
    if (unchanged || this.closing) return;
    this.on.card({ id: `${task.id}-blocked-${fresh()}`, taskId: task.id, stage: task.stage, from: "Ratchet", title: `${task.id} ${task.title} - ${again ? "still blocked" : "blocked"}`,
      summary: note + "\n\nFix it, then retry. Or drop the task.", actions: ["retry", "drop"] });
    this.on.notice(`${task.id} is ${again ? "still blocked" : "blocked"} at ${task.stage}. It's waiting in its thread.`, "bad");
    this.stopped(task, `${task.id} is blocked at ${task.stage}: ${note}`, wake);
    void this.hook("taskBlocked", task);
  }

  /** The halt is lifted: every task it stopped carries on from where it was, and the queue starts again. */
  async lifted() {
    const stopped = (await this.store.list()).filter((t) => t.status === "blocked" && t.halted);
    for (const task of stopped) {
      await this.update(task, { halted: undefined, note: undefined });
      log("engine", "halt_carried_on", { stage: task.stage, step: task.step }, task.id);
      if (task.stage === "spec") void this.draftSpec(task);
      else if (task.stage === "merge") void this.merge(task);
      else await this.queue(task, false);
    }
    this.on.notice(stopped.length ? `Halt lifted. ${stopped.map((t) => t.id).join(", ")} ${stopped.length === 1 ? "carries" : "carry"} on from where ${stopped.length === 1 ? "it was" : "they were"}.` : "Halt lifted.");
    await this.pump();
  }

  /**
   * Picks up where the last run left off. Cards aren't saved, so anything waiting on you gets its card back.
   * A task that was running when Ratchet closed has no worker now, so it comes to you to retry or drop.
   * live: the stage sessions that outlived a reload. They're taken over, and the step each one was on carries on from
   * its turn's end. Set stages.base first. It returns once every grant is restored, without waiting for any turn.
   */
  async resume(live: LiveSession[] = []) {
    const rejoining = live.length ? await this.takeOver(live) : new Map<string, Rejoin>();
    // Without a live session nothing saved is read, and what's left over would mislead a later reload.
    if (!live.length) for (const t of await this.store.list()) this.store.patchState(t.id, (s) => { for (const k of Object.keys(s)) delete s[k as keyof typeof s]; });
    const carried: Task[] = [];
    const heldBehind = new Set<string>();
    for (const task of await this.store.list()) {
      if (rejoining.has(task.id)) {
        continue;
      } else if (task.status === "working" && task.heldBy) {
        // Waiting for a main-fix task: no card, no block. Released below once that task is done or dropped.
        if (task.parked) await this.update(task, { parked: undefined });
        heldBehind.add(task.heldBy);
      } else if (task.status === "working" && task.parked) {
        carried.push(task);
      } else if (task.status === "working") {
        await this.blocked(task, `Ratchet closed while this was at ${task.stage}. Retry to pick it up again.`, false);
      } else if (task.status === "blocked" && task.halted) {
        // No card: it carries on when the halt is lifted, below if it already has been.
        continue;
      } else if (task.status === "blocked") {
        if (task.parked) await this.update(task, { parked: undefined });
        // The last run already told of this block.
        if (task.note) this.announced.set(task.id, task.note);
        this.on.card({ id: `${task.id}-blocked-${fresh()}`, taskId: task.id, stage: task.stage, from: "Ratchet", title: `${task.id} ${task.title} - blocked`,
          summary: (task.note ?? "") + "\n\nFix it, then retry. Or drop the task.", actions: ["retry", "drop"] });
      } else if (task.status === "needs-you" && task.stage === "spec") {
        const spec = (live.length ? this.store.state(task.id).draft : undefined) ?? (await this.store.read(task.id, "spec.md")) ?? "";
        this.postSpec(task, spec, false);
      } else if (task.status === "needs-you" && task.stage === "merge" && task.pr) {
        this.postHeld(task, "Held: " + (task.note ?? "the merge gate held it."), await this.waiversOf(task.id));
      } else if (task.status === "needs-you") {
        this.on.card({ id: `${task.id}-review-${fresh()}`, taskId: task.id, stage: task.stage, from: task.stage === "review" ? "Reviewers" : "Ratchet", title: `${task.id} ${task.title} - ${(task.note ?? "needs you").toLowerCase()}`,
          summary: task.note ?? "", actions: ["open PR anyway", "stop"] });
      }
    }
    // A fix task that finished while Ratchet was closed never released its holds.
    for (const id of heldBehind) {
      const fix = await this.store.load(id);
      if (!fix || fix.status === "done" || fix.status === "dropped") void this.releaseHeld(fix ?? { id, status: "dropped" } as Task);
    }
    if (!haltRefusal(this.repo) && (await this.store.list()).some((t) => t.status === "blocked" && t.halted)) await this.lifted();
    const open = (await this.store.list()).filter((t) => (t.status === "blocked" && !t.halted) || t.status === "needs-you");
    if (open.length) this.on.update?.(`Picked up from the last run: ${open.map((t) => `${t.id} is ${t.status} at ${t.stage}`).join("; ")}.`);
    await this.sweep();
    // The copies their steps carry on with, so the next save doesn't mark one parked again.
    const joined = [...rejoining.values()].map((r) => r.task);
    // Their slots are taken before anything queued can start.
    for (const task of joined) {
      if (task.stage === "build" || task.stage === "review") this.active.add(task.id);
      await this.update(task, { parked: undefined });
      log("engine", "rejoined", { stage: task.stage, step: task.step }, task.id);
    }
    for (const r of rejoining.values()) r.start();
    // Tasks a reload stopped carry on from where they were: a spec is drafted again, a PR is opened or merged, and build or review is queued again.
    for (const task of carried) {
      await this.update(task, { parked: undefined });
      log("engine", "carried_on", { stage: task.stage, step: task.step }, task.id);
      if (task.stage === "spec") void this.draftSpec(task);
      else if (task.stage === "merge") void this.merge(task);
      else await this.queue(task, false);
    }
    const went = [...joined, ...carried];
    if (went.length) this.on.update?.(`Ratchet reloaded on new code. ${went.map((t) => t.id).join(", ")} carried on from where they were.`);
    await this.pump();
  }

  /**
   * Takes over the sessions that outlived a reload, and closes any that no step can use. Returns, for each task whose
   * step was part way through, how to carry it on.
   */
  private async takeOver(live: LiveSession[]): Promise<Map<string, Rejoin>> {
    const tasks = new Map((await this.store.list()).map((t) => [t.id, t]));
    for (const t of tasks.values()) {
      const s = this.store.state(t.id);
      if (s.note !== undefined) this.feedback.set(t.id, s.note);
      if (s.escalated) this.escalated.add(t.id);
      if (s.draft !== undefined) this.drafts.set(t.id, s.draft);
    }
    const taken = new Set<string>();
    for (const l of live) {
      // The orchestrator's session is the runtime's.
      if (l.meta.role === "orchestrator") continue;
      const role: StageRole = l.meta.role;
      const label = l.meta.label;
      const task = l.meta.task ? tasks.get(l.meta.task) : undefined;
      const seatOf = task && this.store.state(task.id).seats?.[label];
      const turnOf = task?.status === "working" ? seatOf?.turn : undefined;
      const key = `${task?.id} ${label}`;
      const grant = this.stages.restore(l.meta);
      const fits = !!task && !!grant && !!seatOf && !taken.has(key) && task.status !== "done" && task.status !== "dropped" && this.fits(task, role)
        // A reviewer with no verdict and no turn to finish has nothing to carry on.
        && (role !== "review" || !!seatOf.head || !!turnOf)
        && ((role !== "research" && role !== "design") || !!turnOf);
      if (!fits) {
        log("engine", "session_closed_on_rejoin", { role, session: label }, l.meta.task);
        l.attach(() => {}).session.close();
        grant?.close();
        continue;
      }
      taken.add(key);
      const seat: Seat = { session: undefined as never, grant, text: "", flow: turnOf?.flow };
      const agent = seatOf.agent ?? this.workflow.implement.agent;
      let onEvent: (e: AgentEvent) => void;
      if (role === "spec") {
        seat.watch = { cwd: this.repo, checkout: true };
        const holder = Object.assign(seat, { task });
        this.specs.set(task.id, holder);
        onEvent = this.specEvents(holder);
      } else if (role === "implement") {
        this.workers.set(task.id, Object.assign(seat, { task, agent, extra: seatOf.extra ?? [] }));
        onEvent = this.feed(task, "implement");
      } else if (role === "review") {
        seat.watch = { cwd: task.worktree! };
        const holder: Reviewer = { seat, head: seatOf.head!, task };
        const open = this.reviewers.get(task.id) ?? new Map<string, Reviewer>();
        this.reviewers.set(task.id, open.set(label, holder));
        const fallen: string[] = JSON.parse((await this.store.read(task.id, FALLBACKS)) ?? "[]");
        if (fallen.includes(label)) this.fallen.add(`${task.id} ${label}`);
        onEvent = this.reviewEvents(holder);
      } else {
        seat.watch = { cwd: task.worktree! };
        this.steps.set(task.id, seat);
        onEvent = this.stepEvents(task, role, seat);
      }
      const { session, turn } = l.attach(this.meter(grant, agent, onEvent));
      turn?.catch(() => {});
      this.live.add(session);
      seat.session = { ...session, close: () => { grant.close(); this.live.delete(session); session.close(); } };
      if (turnOf) {
        const unsent = turnOf.prompt === undefined ? undefined : { text: turnOf.prompt, images: turnOf.images };
        const error = turnOf.ended?.error;
        seat.join = { attempt: turnOf.attempt, before: turnOf.before, unsent, run: turn ? () => turn : () => error === undefined ? Promise.resolve() : Promise.reject(new Error(error)) };
        if (!unsent) grant.rejoin(turnOf.got);
      } else if (turn) {
        // Its task stopped, so nothing reads this turn.
        void session.cancel().catch((e) => logError("engine", "cancel_on_rejoin", e, task.id));
      }
      log("engine", "session_rejoined", { role, session: label, turn: turnOf ? (seat.join!.unsent ? "unsent" : turn ? "running" : "ended") : "none" }, task.id);
    }

    const carry = new Map<string, Rejoin>();
    for (const task of tasks.values()) {
      if (task.status !== "working") continue;
      const spec = this.specs.get(task.id);
      const step = this.steps.get(task.id);
      const worker = this.workers.get(task.id);
      if (task.stage === "spec") {
        if (spec?.join) carry.set(task.id, { task, start: () => void this.draftSpec(task, undefined, undefined, undefined, spec.flow as SpecFlow) });
        continue;
      }
      this.base.set(task.id, task.base!);
      if (step) carry.set(task.id, { task, start: () => void this.build(task, true) });
      else if (worker?.join) carry.set(task.id, { task, start: () => void this.rejoinWorker(task, worker.flow as WorkerFlow) });
      else if (task.stage === "review" && this.store.state(task.id).review) carry.set(task.id, { task, start: () => void this.rejoinReview(task) });
    }
    return carry;
  }

  /** Whether a session of this role still has a part in the task. */
  private fits(task: Task, role: StageRole): boolean {
    if (role === "spec") return task.stage === "spec";
    if (task.stage === "spec" || !task.worktree) return false;
    if (role === "research" || role === "design") return task.stage === "build" && task.step === role;
    if (role === "review") return task.step === "review";
    return task.step !== "research" && task.step !== "design";
  }

  /** Carries on from a worker's turn that outlived a reload. */
  private async rejoinWorker(task: Task, flow: WorkerFlow) {
    if (flow.then === "conflict" || flow.then === "rebaseCheck") return this.merge(task, flow.merge.verdicts, flow);
    this.hold(task.id);
    try {
      if (flow.then === "build") await this.afterBuild(task, await this.turn(task, "", flow, flow.extra));
      else if (await this.fixRound(task, "", flow)) await this.review(task);
    } catch (e) {
      await this.failed(task, e);
    } finally { this.unhold(task.id); }
  }

  /** Carries on a review round that was part way through. */
  private async rejoinReview(task: Task) {
    this.hold(task.id);
    try { await this.review(task, true); }
    catch (e) { await this.failed(task, e); }
    finally { this.unhold(task.id); }
  }

  /** A task stopped, so nothing of its turns is left to carry on. */
  private forgetStep(id: string) {
    this.store.patchState(id, (s) => {
      delete s.note;
      delete s.review;
      for (const seat of Object.values(s.seats ?? {})) delete seat.turn;
    });
  }

  /** Saves the check that failed, with its first error lines, on the task. A run that passes clears it. */
  private async saveFailure(task: Task, ran: { cmd: string; ok: boolean; output: string }[], cause?: string) {
    const failure = failureOf(ran, cause);
    if (!failure && !task.failure) return;
    await this.update(task, { failure });
  }

  /** The diff check backstop and the done checks. Returns what failed. */
  private async check(task: Task, extra: string[] = []): Promise<string[]> {
    const problems: string[] = [];
    // Only commits: each turn already put back what it changed, so other uncommitted files aren't the worker's.
    const changed = await git.committedFiles(task.worktree!, this.base.get(task.id)!);
    const allowed = [...extra, ...(await this.unchecked(task)), ...(await this.resolvedOutside(task))];
    const outside = changed.filter((f) => !isOwned(task.worktree!, f, task.owned) && !allowed.includes(f));
    if (outside.length) problems.push("These files are outside your owned paths. Revert them: " + outside.join(", "));
    const ran: { cmd: string; ok: boolean; output: string }[] = [];
    for (const c of this.workflow.done.checks) {
      const r = await git.runCheck(task.worktree!, c, task.id, this.limits.checkMinutes);
      ran.push({ cmd: c, ...r });
      if (!r.ok) problems.push(`\`${c}\` failed:\n${r.output}`);
    }
    await this.saveFailure(task, ran, outside.length ? `${outside.length} file${outside.length === 1 ? "" : "s"} changed outside the owned paths: ${outside.join(", ")}` : undefined);
    return problems;
  }

  /**
   * Commits what the worker changed within the task's owned paths and the files a rebase resolved outside them, with a message from the task's title. Workers
   * don't commit: the user's own Claude Code rules can deny `git commit`, so Ratchet's code does it. Other files outside
   * the owned paths are never committed.
   */
  private async commit(task: Task, extra: string[] = []) {
    const allowed = [...extra, ...(await this.resolvedOutside(task))];
    const files = (await git.dirtyFiles(task.worktree!)).filter((f) => isOwned(task.worktree!, f, task.owned) || allowed.includes(f));
    const message = git.commitMessage(task.title, this.workflow.commits);
    const committed = await git.commitFiles(task.worktree!, files, message);
    if (committed) log("engine", "commit", { message, files }, task.id);
    return committed;
  }

  /** rejoined: the round was part way through when Ratchet reloaded. A round counts only once its verdicts are in. */
  async review(task: Task, rejoined = false) {
    for (;;) {
      if (!rejoined) {
        // Past the review cap (a send-back after the last review), the work goes straight to a PR that waits for you.
        if ((task.reviews ?? 0) >= this.maxReviews()) return this.pastLastReview(task, await this.verdictsOf(task.id));
        this.store.patchState(task.id, (s) => { delete s.review; });
        await this.update(task, { stage: "review", status: "working", step: "review" });
        // An earlier round's record says nothing about the fix for this review.
        await this.forgetRound(task);
      }
      const verdicts = await this.runReviewers(task, rejoined);
      rejoined = false;
      const { pass, risk } = combine(verdicts);
      await this.store.write(task.id, "review.json", JSON.stringify(verdicts, null, 2));
      this.store.patchState(task.id, (s) => { delete s.review; });
      // Counted after the round is forgotten, so a restart in between can't count it twice.
      await this.update(task, { reviews: (task.reviews ?? 0) + 1 });
      if (pass) {
        this.on.notice(`${task.id} passed review (${risk} risk). Opening a PR.`, "good");
        await this.update(task, { risk, overruled: undefined });
        // The build is done, so the slot and paths go to the next task while the PR waits on CI.
        this.release(task.id);
        return this.merge(task, verdicts);
      }
      const findings = verdicts.filter((v) => v.verdict === "changes").map((v) => `${v.reviewer}: ${v.summary}\n${v.findings.map((f) => "- " + f).join("\n")}`).join("\n\n");
      // The cap holds for the task's life: a send-back or a failed check doesn't start it again.
      if ((task.rounds ?? 0) >= MAX_ROUNDS) return this.needsYou(task, "review", "Reviewers still want changes", findings, verdictText(verdicts));
      await this.update(task, { stage: "build", status: "working", rounds: (task.rounds ?? 0) + 1 });
      // A retry that resumed at review has no worker yet, so it starts one and gives it the task's context.
      const intro = await this.escalate(task, true);
      const prompt = intro + "The reviewers asked for changes. Fix what you agree with, say why in your submit_build summary for anything you don't. Ratchet commits for you. Finish with submit_build:\n\n" + findings;
      if (!(await this.fixRound(task, prompt, { then: "review" }))) return;
    }
  }

  /** The worker's turn after a failed review, then the checks. False when the task stopped there. */
  private async fixRound(task: Task, prompt: string, flow: WorkerFlow): Promise<boolean> {
    const fixed = await this.turn(task, prompt, flow, flow.extra);
    await this.store.write(task.id, "build.md", fixed);
    const problems = await this.check(task);
    if (problems.length) { await this.needsYou(task, "build", "Checks fail after review fixes", problems.join("\n\n")); return false; }
    await this.commitRound(task);
    return true;
  }

  /** Commits a worker's round, and records whether it changed anything. A retry can reach the review cap after a restart. */
  private async commitRound(task: Task) {
    // Closing between the commit and the record leaves no record, never a stale one.
    await this.forgetRound(task);
    await this.store.write(task.id, "round.json", JSON.stringify({ changed: await this.commit(task) }));
  }

  private forgetRound(task: Task) { return this.store.write(task.id, "round.json", "{}"); }

  private maxReviews() { return this.workflow.maxReviews ?? 3; }

  /** No reviews are left: no more reviews, so the PR opens and waits for you. */
  private async pastLastReview(task: Task, verdicts: Verdict[]) {
    const n = this.maxReviews();
    log("engine", "review_cap", { reviews: task.reviews, max: n }, task.id);
    this.on.notice(`${task.id} has had ${n} review${n === 1 ? "" : "s"}, the most workflow.yaml allows. Opening its PR for you to judge.`);
    // No record: a reload or restart cut the fix round off, or an older Ratchet ran it. build.md may be from before the review.
    const { changed } = JSON.parse((await this.store.read(task.id, "round.json")) ?? "{}") as { changed?: boolean };
    let did = "Ratchet has no record of a fix round after it";
    if (changed !== undefined) {
      const said = trim(((await this.store.read(task.id, "build.md")) ?? "").trim(), 500);
      did = `${changed ? "the worker made changes without another review" : "the worker kept the code, with no further review"}. It said: "${said}"`;
    }
    const last = verdicts.length && combine(verdicts).pass ? "the last review passed before a send-back" : "the reviewers wanted changes on their last review";
    await this.update(task, { risk: verdicts.length ? combine(verdicts).risk : "high", overruled: `${last} (review.maxReviews is ${n}), and ${did}` });
    this.release(task.id);
    return this.merge(task, verdicts);
  }

  private async runReviewers(task: Task, rejoined = false): Promise<Verdict[]> {
    const spec = (await this.store.read(task.id, "spec.md")) ?? "";
    const base = this.base.get(task.id)!;
    const d = await git.diff(task.worktree!, base);
    const saved = rejoined ? this.store.state(task.id).review : undefined;
    const head = saved?.head ?? (await git.headSha(task.worktree!))!;
    this.store.patchState(task.id, (s) => { s.review = { head, done: saved?.done ?? {} }; });
    const summary = (await this.store.read(task.id, "build.md")) ?? "";
    const waivers = parseWaivers(spec);
    const waived = waivers.length ? `\n\n## Waived criteria\nThe orchestrator waived these. Don't ask for this work, even if you did before.\n\n${waiverList(waivers)}` : "";
    const { criteria, docs } = this.workflow.done;
    const done = (criteria.map((c) => "- " + c).join("\n") || "- The spec's acceptance criteria")
      + (docs.length ? `\n- These docs change in the same PR as any change they describe: ${docs.join(", ")}.` : "");
    const open = (this.reviewers.get(task.id) ?? new Map<string, Reviewer>());
    this.reviewers.set(task.id, open);
    // A reviewer's session, verdict and overrule are keyed by its name, so two on the same agent and model are numbered.
    const names = this.workflow.reviewers.map((r) => (r.model ? `${r.agent}/${r.model}` : r.agent));
    const runs = this.workflow.reviewers.map(async (r, i) => {
      const earlier = names.slice(0, i).filter((n) => n === names[i]).length;
      const name = earlier ? `${names[i]}#${earlier + 1}` : names[i]!;
      const judged = saved?.done[name];
      if (judged) return judged;
      const full = `# Task ${task.id}: ${task.title}\n\n## Spec\n${spec}\n\n## Definition of done\n${done}\n\n## Checks\n${checksText(this.workflow.done.checks)}\n\n## Diff\n\`\`\`diff\n${d.slice(0, 100_000)}\n\`\`\``;
      const slot = `${task.id} ${name}`;
      const spare = this.workflow.reviewFallback;
      const spareName = spare && (spare.model ? `${spare.agent}/${spare.model}` : spare.agent);
      const handed = `usage limit, handed to ${spareName}`;
      /** What the feed line adds once the fallback has the review. */
      const by = () => (spare && this.fallen.has(slot) ? ` (${handed})` : "");
      this.on.feed(task.id, { kind: "tool", id: "review-" + name, title: "Review by " + name + by(), status: "in_progress" });
      // A reviewer that errors, reports it's blocked, or ends without handing in a verdict has failed. It gets one more try, in a fresh session, then the task blocks.
      let failure = "";
      const first = open.get(name)?.seat;
      for (let attempt = first?.join ? (first.flow as ReviewFlow).attempt : 0; attempt < 2; attempt++) {
        let seat = open.get(name);
        let prompt = full;
        if (seat?.seat.join) seat.task = task;
        else if (seat) {
          // A re-review carries on in the reviewer's own session, so it gets only what changed since its last verdict.
          seat.task = task;
          const since = await git.diff(task.worktree!, seat.head).catch(() => undefined);
          prompt = since === undefined ? full
            : `The worker changed the branch since your last verdict.\n\n## The worker's summary\n${summary || "(none)"}\n\n## What changed since your last review\n\`\`\`diff\n${since.slice(0, 100_000) || "(nothing)"}\n\`\`\`${waived}\n\nJudge whether your findings are fixed and whether the new code brings new problems. Call submit_verdict with your verdict on the whole change.`;
          log("engine", "review_resumed", { reviewer: name, since: seat.head.slice(0, 7), chars: prompt.length }, task.id);
        } else {
          const holder = { task } as Reviewer;
          holder.seat = { session: undefined as never as AgentSession, grant: undefined as never as Grant, text: "", watch: { cwd: task.worktree! } };
          if (spare) await this.store.write(task.id, FALLBACKS, JSON.stringify(this.fallenOf(task.id)));
          const opened = await this.openSession(task, "review", name, {
            cwd: task.worktree!, ...this.role((this.fallen.has(slot) && spare) || r, "read-only"), instructions: this.prompts.reviewer, headless: true,
            onEvent: this.reviewEvents(holder),
          });
          holder.seat.session = opened.session; holder.seat.grant = opened.grant;
          seat = holder;
          open.set(name, seat);
        }
        let got: Handoff;
        seat.seat.flow = { attempt };
        try { got = await this.handoff(task, `reviewer ${name}`, seat.seat, prompt); }
        catch (e) {
          if (this.handingOver && e instanceof Paused) throw e;
          open.delete(name); seat.seat.session.close();
          const limit = limitOf(e);
          // The first limit hands the review to the fallback, without using up a try. The fallback's own limit blocks the
          // task, and a retry starts with the reviewer again.
          if (!this.closing && limit !== undefined && spare && !this.fallen.delete(slot)) {
            this.fallen.add(slot);
            log("engine", "reviewer_fallback", { reviewer: name, fallback: spareName, limit }, task.id);
            this.on.feed(task.id, { kind: "tool", id: "review-" + name, title: `Review by ${name}: ${handed}`, status: "in_progress" });
            this.on.thread?.(task.id, `Review by ${name}: ${handed}`);
            attempt--;
            continue;
          }
          // A usage limit and a spent budget aren't the reviewer's failure, and quitting isn't one either.
          if (this.closing || limit !== undefined || e instanceof BudgetError || e instanceof Paused) throw e;
          failure = String(e instanceof Error ? e.message : e);
          log("engine", "reviewer_error", { reviewer: name, attempt, error: failure }, task.id);
          continue;
        }
        if (got.kind === "submitted") {
          seat.head = head;
          const v: Verdict = { reviewer: name, verdict: got.value.verdict, risk: got.value.risk, summary: got.value.summary, findings: got.value.findings };
          this.store.patchState(task.id, (s) => {
            if (s.review) s.review.done[name] = v;
            const at = s.seats?.[name];
            if (at) at.head = head;
          });
          this.on.feed(task.id, { kind: "tool", id: "review-" + name, title: `Review by ${name}: ${v.verdict}, ${v.risk} risk${by()}`, status: "completed" });
          return v;
        }
        open.delete(name); seat.seat.session.close();
        failure = `It reported it can't review: "${trim(got.reason, 500)}"`;
        log("engine", "reviewer_blocked", { reviewer: name, attempt, reason: got.reason }, task.id);
      }
      this.on.feed(task.id, { kind: "tool", id: "review-" + name, title: `Review by ${name}: failed${by()}`, status: "failed" });
      throw new Error(`Reviewer ${name}${by()} failed twice, so the task wasn't judged. ${failure} Fix the reviewer in .ratchet/workflow.yaml (the model may not exist), then retry.`);
    });
    try { return await Promise.all(runs); }
    catch (e) {
      // The other reviewers finish first. A turn still running could save over the block or a retry, or be prompted again
      // by the retry. A handover waits for their own work too. Quitting waits for nobody.
      if (!this.closing) await Promise.allSettled(runs);
      throw e;
    }
  }

  private fallenOf(taskId: string): string[] {
    return [...this.fallen].filter((s) => s.startsWith(taskId + " ")).map((s) => s.slice(taskId.length + 1));
  }

  private async needsYou(task: Task, stage: Stage, title: string, summary: string, forOrchestrator = summary) {
    this.release(task.id);
    this.forgetStep(task.id);
    await this.update(task, { stage, status: "needs-you", note: title });
    this.on.card({ id: `${task.id}-review-${fresh()}`, taskId: task.id, stage, from: stage === "review" ? "Reviewers" : "Ratchet", title: `${task.id} ${task.title} - ${title.toLowerCase()}`, summary, actions: ["open PR anyway", "stop"] });
    this.stopped(task, `${task.id} needs the user: ${title}.\n\n${trim(forOrchestrator, 3000)}`);
  }

  /** joined: a worker's turn in this merge's rebase outlived a reload, so the merge picks up there. */
  async merge(task: Task, verdicts: Verdict[] = [], joined?: WorkerFlow & { merge: MergeFlow }) {
    // Waiting on CI can take minutes, and a merge picks up safely after a reload, so a reload doesn't wait for it.
    // It does wait for the PR to open or be rebased, or for the rebase to fail.
    this.opening.add(task.id);
    this.busy.delete(task.id); this.checkDrained();
    try {
      await this.update(task, { stage: "merge", status: "working" });
      const spec = (await this.store.read(task.id, "spec.md")) ?? "";
      const deps = await Promise.all((task.after ?? []).map((d) => this.store.load(d)));
      const builds = deps.length ? "Builds on " + deps.map((d) => d!.id + (d!.pr ? ` (${d!.pr})` : ` (${d!.branch})`)).join(", ") + "." : "";
      const body = [builds, spec, "## Review", ...verdicts.map((v) => `- ${v.reviewer}: ${v.verdict}, ${v.risk} risk. ${v.summary}`)].filter(Boolean).join("\n\n");
      const reviewed = verdicts.length ? "\n\nReviewers:\n" + trim(verdictText(verdicts), 3000) : "";
      // Whatever path led here (review passed, an overrule, you opening it past failed checks), the work is committed first.
      if (task.worktree && !joined) {
        // A rebase Ratchet closed during is dropped first, so nothing from it is committed. With a PR open, only one Ratchet started.
        if (!task.pr || (await this.store.read(task.id, REBASING))) await this.dropRebase(task);
        await this.commit(task, await this.unchecked(task));
      }
      // A repo with no remote has nowhere to open a PR, so the task finishes with its work on the branch.
      if (!(await git.hasRemote(task.worktree!))) {
        await this.update(task, { status: "done", note: `No remote, so no PR. The work is on ${task.branch}.` });
        this.on.notice(`${task.id} is done. There's no remote to open a PR on, so the work is on branch ${task.branch}.`, "good");
        this.stopped(task, `${await this.reviewOutcome(task)}. The repo has no remote, so the work is on branch ${task.branch}.${reviewed}`);
        this.taskDone(task);
        return this.cleanUp(task);
      }
      let head: string | undefined;
      this.merges.set(task.id, joined?.merge ?? { path: task.pr ? "update" : "open", verdicts });
      if (joined && joined.merge.path !== "open") {
        try { head = await this.unconflict(task, joined.merge.branch, joined); } catch (e) {
          if (e instanceof Paused || joined.merge.path !== "gate") throw e;
          logError("engine", "merge_conflict", e, task.id);
          return await this.blocked(task, "Couldn't merge the PR. " + String(e instanceof Error ? e.message : e));
        }
      } else if (!task.pr) {
        const target = joined ? { branch: joined.merge.branch!, rebase: joined.then === "conflict" } : await this.prTarget(task);
        // A base branch origin hasn't got can't be targeted either, so GitHub's default is used instead.
        const base = target.rebase && !(await this.rebase(task, target.branch, joined)) ? undefined : target.branch;
        await this.checkRebased(task, joined);
        const pr = await this.forge.open(task.worktree ?? this.repo, task.branch!, task.title, body, base, this.workflow.commits);
        // Dropped while the PR was opening: the drop saw no PR, so it's closed here.
        if ((await this.store.load(task.id))?.status === "dropped") return this.closePr({ ...task, pr });
        await this.update(task, { pr, prBase: base });
        this.on.notice(`${task.id} draft PR opened: ${pr}`);
      } else {
        head = await this.updatePr(task);
        // The held PR changed, so what the gate saw about it is stale.
        if (head && task.gate) await this.update(task, { gate: undefined });
      }
      this.opened(task.id);
      await this.gate(task, reviewed, task.approved, head, joined?.merge.path === "gate");
    } catch (e) {
      if (e instanceof Paused) return void log("engine", "paused_for_reload", { stage: "merge" }, task.id);
      logError("engine", "open_pr", e, task.id);
      await this.blocked(task, `Couldn't ${task.pr ? "update the" : "open a"} PR. ` + String(e instanceof Error ? e.message : e));
    } finally { this.opened(task.id); }
  }

  /**
   * Rebases an open PR that conflicts with its base, before the gate sees it. The same goes for an earlier rebase whose
   * checks never passed. Otherwise it pushes any commits the PR lacks, such as from a send-back. Returns the new head
   * when it pushed one.
   */
  private async updatePr(task: Task): Promise<string | undefined> {
    const view = await this.forge.view(this.repo, task.pr!).catch(() => undefined);
    if (view && view.state !== "OPEN") return undefined;
    if (view && (view.mergeable === "CONFLICTING" || (await this.unchecked(task)).length)) return this.unconflict(task, view.base ?? task.prBase);
    return this.pushNew(task);
  }

  /**
   * Pushes the branch only when origin's head is behind it. A branch that's ahead, say after GitHub's Update branch, is
   * left alone, and so is one that's gone. Throws when each has commits the other lacks, so neither side is lost.
   */
  private async pushNew(task: Task): Promise<string | undefined> {
    const wt = task.worktree, branch = task.branch;
    if (!wt || !branch || (await this.unchecked(task)).length) return undefined;
    const pushed = await git.remoteHead(wt, branch);
    const head = await git.headSha(wt);
    if (!pushed || !head || pushed === head) return undefined;
    const contains = async (a: string, b: string) => (await $`git merge-base --is-ancestor ${a} ${b}`.cwd(wt).quiet().nothrow()).exitCode === 0;
    if (await contains(pushed, head)) {
      // No force, so git rejects the push if someone else pushed since the check.
      const sent = await $`git push -u origin ${branch}`.cwd(wt).quiet().nothrow();
      log("git", "cmd", { cmd: `git push -u origin ${branch}`, cwd: wt, exit: sent.exitCode }, task.id);
      if (sent.exitCode !== 0) throw new Error(`Ratchet couldn't push ${branch}: ${sent.stderr.toString().trim()}`);
      return head;
    }
    // Someone else's commits may not be here yet. The empty refmap leaves origin/<branch>, which push's lease trusts, as it was.
    const fetched = await $`git fetch -q --refmap= origin ${branch}`.cwd(wt).quiet().nothrow();
    log("git", "cmd", { cmd: `git fetch --refmap= origin ${branch}`, cwd: wt, exit: fetched.exitCode }, task.id);
    if (await contains(head, pushed)) {
      this.on.thread?.(task.id, `${branch} on origin has commits the task's branch lacks, so Ratchet pushed nothing. The PR is used as it is on origin.`);
      return undefined;
    }
    throw new Error(`${branch} on origin has commits the task's branch lacks, and the task has commits origin lacks. Ratchet pushed nothing. Bring the two together by hand, then retry.`);
  }

  private opened(taskId: string) {
    if (this.opening.delete(taskId)) this.checkDrained();
  }

  /**
   * The branch a task's PR targets. A task built on one other task whose PR is still open stacks on that branch.
   * Otherwise it's the repo's base branch, and the task's own commits are rebased onto it first: a parent's squash merge
   * put its work there as a different commit, and the parent's branch may be gone.
   */
  private async prTarget(task: Task): Promise<{ branch: string; rebase: boolean }> {
    const wt = task.worktree!;
    const deps = (await Promise.all((task.after ?? []).map((d) => this.store.load(d)))).filter((d): d is Task => !!d);
    const unmerged: Task[] = [];
    for (const d of deps) if (!(await this.landed(d))) unmerged.push(d);
    if (unmerged.length === 1 && deps.length === 1 && unmerged[0]!.branch) return { branch: unmerged[0]!.branch, rebase: false };
    const branch = await git.defaultBranch(wt);
    // With some of several parents still unmerged, their commits stay on the branch, so it isn't rebased.
    return { branch, rebase: unmerged.length === 0 };
  }

  /** Whether a task's work is on the base branch: its PR merged, or its branch is gone from origin. */
  private async landed(dep: Task): Promise<boolean> {
    if (dep.pr) {
      const view = await this.forge.view(this.repo, dep.pr).catch(() => undefined);
      if (view) return view.state === "MERGED";
    }
    return !!dep.branch && (await git.remoteHead(this.repo, dep.branch)) === "";
  }

  /**
   * Rebases the task's own commits onto origin's base branch, before its PR opens or when the open PR conflicts. A conflict in any file goes to the
   * worker to resolve, and Ratchet carries the rebase on. If that fails, the rebase is aborted and this throws, so the
   * task blocks with the branch as it was.
   */
  private async rebase(task: Task, branch: string, joined?: WorkerFlow): Promise<boolean> {
    const wt = task.worktree!;
    const onto = "origin/" + branch;
    const at = joined?.then === "conflict" ? joined : undefined;
    const merge = this.merges.get(task.id);
    if (merge) merge.branch = branch;
    // Without origin's base branch there's nothing to rebase onto. The PR opens as it is, and GitHub says what's wrong.
    if (!at && !(await git.fetchBranch(wt, branch))) {
      log("engine", "rebase_skipped", { onto, why: "fetch failed" }, task.id);
      this.on.notice(`${task.id}'s branch wasn't rebased onto ${onto}, because fetching it failed. Its PR may conflict or include stale history, and GitHub will show it. Check the PR before you merge it.`, "bad");
      return false;
    }
    const resolved = new Set(await this.unchecked(task));
    if (!at) await this.store.write(task.id, REBASING, JSON.stringify(await git.dirtyFiles(wt)));
    try {
      let r = at ? { conflicts: at.files } : await git.rebaseOnto(wt, onto, task.base!);
      for (let round = at?.round ?? 0; r.conflicts.length; round++) {
        if (round >= 10) throw new Error(`Rebasing ${task.branch} onto ${onto} kept conflicting in ${r.conflicts.join(", ")}. Ratchet left the branch as it was.`);
        log("engine", "rebase_conflict", { onto, files: r.conflicts }, task.id);
        for (const f of r.conflicts) resolved.add(f);
        // Kept on disk until the checks pass, so a retry or a reload still runs them. Written before the rebase can finish.
        await this.store.write(task.id, UNCHECKED, JSON.stringify([...resolved]));
        // No worker can take a turn now. The task blocks, so the next Ratchet doesn't run the rebase again by itself.
        const rejoined = at && round === at.round ? at : undefined;
        if ((this.draining && !this.handingOver && !rejoined) || this.closing) throw new Error(`Rebasing ${task.branch} onto ${onto} conflicts in ${r.conflicts.join(", ")}, and Ratchet was stopping, so no worker could resolve it. Ratchet left the branch as it was.`);
        const edited = await this.resolveConflicts(task, onto, r.conflicts, round, rejoined);
        const left = await git.withMarkers(wt, r.conflicts);
        if (left.length) throw new Error(`The worker left conflict markers in ${left.join(", ")} while rebasing onto ${onto}. Ratchet left the branch as it was. Retry, or resolve it by hand.`);
        r = await git.rebaseContinue(wt, [...new Set([...r.conflicts, ...edited])]);
      }
    } catch (e) {
      // A handover leaves the rebase stopped, for the next engine to carry on or drop.
      if (!(this.handingOver && e instanceof Paused)) await this.dropRebase(task);
      throw e;
    }
    await this.store.write(task.id, REBASING, "");
    const outside = [...resolved].filter((f) => !isOwned(wt, f, task.owned));
    if (outside.length) await this.store.write(task.id, RESOLVED, JSON.stringify([...new Set([...(await this.resolvedOutside(task)), ...outside])]));
    const base = await git.revParse(wt, onto);
    this.base.set(task.id, base);
    await this.update(task, { base });
    log("engine", "rebased", { onto, base: base.slice(0, 7) }, task.id);
    return true;
  }

  /** Aborts an unfinished rebase and removes what it left behind, such as a new file the worker made, which an abort keeps. */
  private async dropRebase(task: Task) {
    const wt = task.worktree!;
    await git.rebaseAbort(wt);
    const before = await this.store.read(task.id, REBASING);
    if (!before) return;
    const had = new Set<string>(JSON.parse(before));
    await git.revertPaths(wt, (await git.dirtyFiles(wt)).filter((f) => !had.has(f)));
    await this.store.write(task.id, REBASING, "");
  }

  /** Files outside the owned paths that a rebase had to resolve. They're part of the task's diff from then on. */
  private async resolvedOutside(task: Task): Promise<string[]> {
    return JSON.parse((await this.store.read(task.id, RESOLVED)) || "[]");
  }

  /** The files the worker resolved in a rebase whose checks haven't passed yet. Empty when none are waiting. */
  private async unchecked(task: Task): Promise<string[]> {
    return JSON.parse((await this.store.read(task.id, UNCHECKED)) || "[]");
  }

  /**
   * The worker for a turn during merge: its own session, or a new one after a restart. A new one also starts when a
   * conflicted file is outside what the session's guard lets it edit. Returns the task's context for a new session.
   */
  private async mergeWorker(task: Task, files: string[]): Promise<string> {
    const w = this.workers.get(task.id);
    const outside = files.filter((f) => !isOwned(task.worktree!, f, task.owned));
    if (w && outside.every((f) => w.extra.includes(f))) { w.task = task; return ""; }
    if (this.handingOver) throw new Paused("Ratchet is reloading");
    w?.session.close();
    this.workers.delete(task.id);
    await this.startWorker(task, undefined, outside);
    return await this.context(task, outside);
  }

  /** What a worker that's new to a task needs to know about it. */
  private async context(task: Task, extra: string[] = []): Promise<string> {
    const also = extra.length ? `\nFor this rebase you may also edit: ${extra.join(", ")}` : "";
    return `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}\n\n${this.ownLine(task)}${also}\n\n`;
  }

  /**
   * The worker resolves the conflict markers of a stopped rebase. Returns the other files it changed that it may, to go
   * into the same commit. Changes anywhere else are put back.
   */
  private async resolveConflicts(task: Task, onto: string, files: string[], round: number, joined?: Extract<WorkerFlow, { then: "conflict" }>): Promise<string[]> {
    const wt = task.worktree!;
    const intro = joined ? "" : await this.mergeWorker(task, files);
    const w = this.workers.get(task.id)!;
    // The replayed commit's own changes are already dirty, so only what's new is the worker's doing.
    const dirty = new Set(joined ? joined.dirty : await git.dirtyFiles(wt));
    const before = joined ? joined.codex : { head: await git.headSha(wt), pushed: await git.remoteHead(wt, task.branch!) };
    w.flow = { then: "conflict", onto, files, dirty: [...dirty], round, codex: before, merge: this.merges.get(task.id)! };
    await this.submission(task, "worker", w, intro + `Ratchet is rebasing your branch onto ${onto} ${task.pr ? "so its PR can merge" : "to open the PR"}. Other changes landed there, so these files have conflict markers: ${files.join(", ")}.\n\nResolve them in place: keep the intent of both sides, and remove every <<<<<<<, ======= and >>>>>>> line. Edit the files only. Never run \`git rebase\`, \`git merge\`, \`git reset\` or \`git checkout\`: Ratchet carries the rebase on. Finish with submit_build.`);
    // Ending the rebase moves HEAD by itself, so then only a push is checked, and the note says what really happened.
    const ended = !(await git.rebasing(wt));
    if (before) await this.unmoved(task, ended ? { pushed: before.pushed } : before);
    if (ended) throw new Error(`The worker ended the rebase of ${task.branch} onto ${onto}, so Ratchet couldn't carry it on. Retry, or resolve it by hand.`);
    const allowed =(f: string) => isOwned(wt, f, task.owned) || files.includes(f);
    const outside = await this.widen(task, (await git.dirtyFiles(wt)).filter((f) => !dirty.has(f) && !allowed(f)));
    if (outside.length) {
      await git.revertPaths(wt, outside);
      log("engine", "reverted_outside_owned", { files: outside, owned: task.owned }, task.id);
    }
    return (await git.unstagedFiles(wt)).filter(allowed);
  }

  /**
   * After a rebase the worker had to resolve, runs the checks. Failures go back to the worker, at most MAX_ROUNDS times.
   * These turns aren't the task's rounds or send-backs.
   */
  private async checkRebased(task: Task, joined?: WorkerFlow) {
    const extra = await this.unchecked(task);
    if (!extra.length) return;
    this.base.set(task.id, task.base!);
    let from = 0;
    if (joined?.then === "rebaseCheck") {
      await this.turn(task, "", joined, joined.extra);
      from = joined.round + 1;
    }
    for (let round = from; ; round++) {
      const problems = await this.check(task, extra);
      await this.commit(task, extra);
      if (!problems.length) break;
      if (round >= MAX_ROUNDS) throw new Error(`Checks still fail after rebasing ${task.branch} and ${MAX_ROUNDS} fix rounds:\n${problems.join("\n\n")}`);
      const outside = extra.filter((f) => !isOwned(task.worktree!, f, task.owned));
      const escalated = await this.escalate(task, false, outside);
      const intro = escalated || (await this.mergeWorker(task, extra));
      await this.turn(task, intro + "Ratchet rebased your branch, and its checks now fail. Fix these. Don't run git: Ratchet commits for you. Finish with submit_build:\n\n" + problems.join("\n\n"), { then: "rebaseCheck", round, merge: this.merges.get(task.id)! }, extra);
    }
    await this.store.write(task.id, UNCHECKED, "[]");
  }

  /** You approved a held PR. */
  private async mergeHeld(task: Task) {
    try {
      await this.update(task, { stage: "merge", status: "working", approved: true });
      this.merges.set(task.id, { path: "gate", verdicts: [] });
      await this.gate(task, "", true);
    } catch (e) {
      if (e instanceof Paused) return void log("engine", "paused_for_reload", { stage: "merge" }, task.id);
      logError("engine", "merge_held", e, task.id);
      await this.blocked(task, "Couldn't merge the PR. " + String(e instanceof Error ? e.message : e));
    }
  }

  /**
   * Runs the merge gate on the task's draft PR. Ratchet's code merges it when the gate allows. Otherwise the PR waits
   * on you, with a message in the task's thread naming each rule that held it. `byUser` skips the gate: you said merge it.
   * A PR that conflicts with its base is rebased and tried once more.
   */
  private async gate(task: Task, reviewed: string, byUser = false, pushed?: string, rebased = false) {
    let changed: Change[] | undefined;
    // While a main-fix task is open, only its own PR merges. Asked again just before the merge, in the gate's turn.
    let waitsFor: string | undefined;
    const others = async () => { const fix = byUser ? undefined : await this.openFix(); return fix && fix.id !== task.id ? fix.id : undefined; };
    const forge: Forge = { ...this.forge, merge: async (cwd, pr, sha) => {
      waitsFor = await others();
      return waitsFor ? `Waiting for ${waitsFor}, which fixes the broken main` : this.forge.merge(cwd, pr, sha);
    } };
    const attempt = async (head?: string) => attemptMerge({
      repo: this.repo, task: task.id, pr: task.pr!, base: task.prBase, merge: this.workflow.merge, forge, risk: task.risk, overruled: task.overruled,
      reviewed: (await this.verdictsOf(task.id)).length > 0,
      changes: async () => (changed = await git.prChanges(this.repo, task.base!, task.branch!)), runStart: this.runStart, byUser, head, ...(this.limits.checkWait ? { wait: this.limits.checkWait } : {}),
      serial: <T>(f: () => Promise<T>) => {
        const next = this.merging.then(f, f);
        this.merging = next.catch(() => {});
        return next;
      },
    });
    let result = await attempt(pushed);
    if ("error" in result && result.conflict && !rebased) {
      let head: string | undefined;
      this.merges.set(task.id, { path: "gate", verdicts: this.merges.get(task.id)?.verdicts ?? [] });
      try { head = await this.unconflict(task, result.conflict.base); } catch (e) {
        if (e instanceof Paused) throw e;
        logError("engine", "merge_conflict", e, task.id);
        return this.blocked(task, "Couldn't merge the PR. " + String(e instanceof Error ? e.message : e));
      }
      if (head) result = await attempt(head);
    }
    // A failed check is rerun, then sent back to the worker, before the PR waits for you.
    while (!byUser && !("error" in result) && !result.merged) {
      const failed = result.reasons.find((r) => r.why === "failed-checks");
      const head = result.head;
      if (!failed || failed.why !== "failed-checks" || !head) break;
      const used = task.checkReruns?.head === head ? task.checkReruns.count : 0;
      if (used < this.workflow.merge.checkRetries) {
        if (!this.forge.rerun) break;
        const err = await this.forge.rerun(this.repo, task.pr!, failed.checks);
        if (err) { log("engine", "check_rerun_failed", { pr: task.pr, checks: failed.checks, error: err }, task.id); break; }
        await this.update(task, { checkReruns: { head, count: used + 1 } });
        log("engine", "check_rerun", { pr: task.pr, checks: failed.checks, head, count: used + 1 }, task.id);
        this.on.thread?.(task.id, `Reran failed ${failed.checks.length > 1 ? "checks" : "check"} ${failed.checks.join(", ")} (rerun ${used + 1} of ${this.workflow.merge.checkRetries}).`);
        result = await attempt(head);
        continue;
      }
      if (!task.mainFix && (await this.mainBroken(task, failed.checks))) return;
      if (task.checkSentBack || !this.forge.failures) break;
      const output = await this.forge.failures(this.repo, task.pr!, failed.checks);
      if (!output) break;
      return this.sendBackForChecks(task, failed.checks, output);
    }
    if (waitsFor && "error" in result) return this.holdForFix(task, waitsFor);
    if ("error" in result) return this.blocked(task, "Couldn't merge the PR. " + result.error);
    if (result.merged) {
      await this.update(task, { status: "done", gate: undefined, note: byUser ? "Merged by Ratchet, as you approved." : "Merged by Ratchet: the merge gate passed." });
      this.on.notice(`${task.id} merged: ${task.pr}`, "good");
      this.stopped(task, `${await this.reviewOutcome(task)} and Ratchet merged its PR: ${task.pr}${reviewed}`);
      // A reload waits for all of this, so it can't stop Ratchet part way through the update or the cleanup.
      this.inflight++;
      this.tidying++;
      try {
        // Both before cleanUp lets the next task start: it builds on the updated branch, or waits for the new Ratchet.
        const merged = this.postMerge(task, result.base, result.sha);
        // Queued behind postMerge, and not waited for.
        this.taskDone(task);
        if (await merged) this.on.reload?.();
        await this.cleanUp(task);
        await this.rebaseHeld(task);
      } finally { this.inflight--; this.tidying--; this.checkDrained(); }
      return;
    }
    this.release(task.id);
    const why = result.reasons.map(reasonText).join("; ");
    // What the gate saw, kept for the dock. The size is from this attempt, so a gate that held before it listed the changes has none.
    const lines = changed?.reduce((n, c) => n + (c.lines ?? 0), 0);
    const gate: GateEvidence = { ...(changed ? { files: changed.length, lines } : {}), checks: result.checks ?? [], reasons: result.reasons };
    // Read first, so nothing waits between the task showing as held and its message.
    const waivers = await this.waiversOf(task.id);
    await this.update(task, { stage: "merge", status: "needs-you", note: trim(why, 200), gate });
    this.postHeld(task, holdText(result.reasons), waivers);
    this.stopped(task, `${await this.reviewOutcome(task)} and its draft PR is open: ${task.pr}. Ratchet's merge gate held it for the user. ${holdText(result.reasons)}${reviewed}`);
  }

  /** The open main-fix task: one that's not done or dropped. */
  private async openFix(): Promise<Task | undefined> {
    return (await this.store.list()).find((t) => t.mainFix && t.status !== "done" && t.status !== "dropped");
  }

  /**
   * After reruns, a required check still fails on the PR. If the same check fails on the base branch's latest commit
   * on GitHub, main is broken: the task waits behind the one fix task, and isn't sent back. Returns whether it held.
   * Anything else, such as a check that passes there or a state that can't be read, returns false.
   */
  private async mainBroken(task: Task, checks: string[]): Promise<boolean> {
    if (!this.forge.branchChecks) return false;
    try {
      const base = (await this.forge.view(this.repo, task.pr!))?.base ?? task.prBase ?? (await git.defaultBranch(this.repo));
      const there = await this.forge.branchChecks(this.repo, base);
      const broken = there ? checks.filter((n) => there.checks.some((c) => c.name === n && c.state === "fail")) : [];
      if (!there || !broken.length) return false;
      log("engine", "main_broken", { base, sha: there.sha, checks: broken }, task.id);
      const fix = await this.fixMain(task, base, there.sha, broken);
      if (!fix) return false;
      await this.holdForFix(task, fix.id);
      return true;
    } catch (e) {
      logError("engine", "main_broken", e, task.id);
      return false;
    }
  }

  private fixing: Promise<unknown> = Promise.resolve();

  /** The open main-fix task, or a new one. One at a time, even when several tasks find the breakage together. */
  private fixMain(found: Task, base: string, sha: string, checks: string[]): Promise<Task | undefined> {
    const next = this.fixing.then(async () => {
      const open = await this.openFix();
      if (open) return open;
      const names = checks.join(", ");
      const brief = `# Fix the broken ${base}\n\nThe required ${checks.length > 1 ? "checks" : "check"} ${names} fail on \`${base}\` itself, at ${sha}. `
        + `${found.id}'s PR found it, and fails them for the same reason. Fix ${base} so ${checks.length > 1 ? "they pass" : "it passes"} again, with the smallest change that does. Don't add features.`;
      const fix = await this.createTask({ title: `Fix the broken ${base}: ${names}`, brief, owned: [] }, { mainFix: true, priority: Date.now() });
      log("engine", "main_fix_created", { fix: fix.id, base, sha, checks }, found.id);
      this.on.notice(`${found.id}'s required ${checks.length > 1 ? "checks" : "check"} ${names} fail on ${base} too. Ratchet created ${fix.id} to fix it, first in line.`, "bad");
      this.on.thread?.(found.id, `${names} fail on ${base} as well, so ${base} is broken. Ratchet created ${fix.id} to fix it. This PR waits for it.`);
      return fix;
    }).catch((e) => { logError("engine", "fix_main", e, found.id); return undefined; });
    this.fixing = next;
    return next;
  }

  /** The PR waits for the fix task. It isn't needs-you, raises no card and isn't sent back. */
  private async holdForFix(task: Task, fixId: string) {
    this.release(task.id);
    const note = `Waiting for ${fixId}, which fixes the broken main`;
    log("engine", "main_hold", { fix: fixId, pr: task.pr }, task.id);
    if (task.heldBy !== fixId) this.on.thread?.(task.id, note + ".");
    await this.update(task, { stage: "merge", status: "working", note, heldBy: fixId });
  }

  /** The fix task is done or dropped: each held task is rebased onto the new main, and goes through the gate again. */
  private async releaseHeld(fix: Task) {
    const held = (await this.store.list()).filter((t) => t.heldBy === fix.id && t.status !== "done" && t.status !== "dropped");
    if (!held.length) return;
    log("engine", "holds_released", { fix: fix.id, tasks: held.map((t) => t.id), fixStatus: fix.status });
    for (const t of held) {
      try {
        this.on.thread?.(t.id, `${fix.id} ${fix.status === "done" ? "merged" : "was dropped"}. Bringing this PR up to ${t.prBase ?? "the base"} and running the merge gate again.`);
        await this.update(t, { heldBy: undefined, status: "working", note: undefined });
        this.merges.set(t.id, { path: "gate", verdicts: [] });
        const head = fix.status === "done" ? await this.unconflict(t, t.prBase) : undefined;
        await this.gate(t, "", false, head);
      } catch (e) {
        if (e instanceof Paused) { log("engine", "paused_for_reload", { stage: "merge" }, t.id); continue; }
        logError("engine", "release_held", e, t.id);
        await this.blocked(t, "Couldn't merge the PR. " + String(e instanceof Error ? e.message : e));
      }
    }
  }

  /**
   * After a merge, rebases each other task's held PR that GitHub says now conflicts. The worker resolves the conflicts,
   * and the PR goes back through the gate. A PR that doesn't conflict, or whose answer is still UNKNOWN after the wait,
   * is left as it is. So is one whose branch on origin has commits the task's lacks.
   */
  private async rebaseHeld(merged: Task) {
    let tasks: Task[];
    try { tasks = await this.store.list(); } catch (e) { return logError("engine", "rebase_held", e, merged.id); }
    for (const held of tasks) {
      if (held.id === merged.id || held.stage !== "merge" || held.status !== "needs-you" || !held.pr || !held.worktree || !held.branch || !held.base) continue;
      try {
        if (this.draining) return;
        const view = await this.mergeableView(held.pr);
        if (!view || view.state !== "OPEN" || view.mergeable !== "CONFLICTING") continue;
        const task = (await this.store.load(held.id)) ?? held;
        // Someone may have acted on it during the wait.
        if (task.stage !== "merge" || task.status !== "needs-you") continue;
        if (!(await this.originKept(task))) continue;
        this.merges.set(task.id, { path: "gate", verdicts: this.merges.get(task.id)?.verdicts ?? [] });
        await this.update(task, { status: "working" });
        this.on.answered?.(task.id, "Ratchet is rebasing the PR after another merge.");
        let head: string | undefined;
        try { head = await this.unconflict(task, view.base ?? task.prBase); } catch (e) {
          if (e instanceof Paused) { log("engine", "paused_for_reload", { stage: "merge" }, task.id); continue; }
          logError("engine", "rebase_held", e, task.id);
          await this.blocked(task, "Couldn't rebase the PR after another merge. " + String(e instanceof Error ? e.message : e));
          continue;
        }
        if (!head) { await this.update(task, { status: "needs-you" }); continue; }
        this.on.thread?.(task.id, `${merged.id}'s merge made this PR conflict with its base. Ratchet rebased it and pushed it.`);
        await this.update(task, { gate: undefined });
        await this.gate(task, "", task.approved, head, true);
      } catch (e) {
        if (e instanceof Paused) { log("engine", "paused_for_reload", { stage: "merge" }, held.id); continue; }
        logError("engine", "rebase_held", e, held.id);
      }
    }
  }

  /** The PR's view once GitHub has worked out `mergeable`. Still UNKNOWN after the wait comes back as it is. */
  private async mergeableView(pr: string) {
    const wait = this.limits.checkWait ?? { total: 30_000, every: 2_000 };
    let view = await this.forge.view(this.repo, pr).catch(() => undefined);
    for (let waited = 0; view && view.mergeable === "UNKNOWN" && waited < wait.total; waited += wait.every) {
      await new Promise((r) => setTimeout(r, wait.every));
      view = (await this.forge.view(this.repo, pr).catch(() => undefined)) ?? view;
    }
    return view;
  }

  /** Whether the task's branch has everything its PR branch has on origin. If not, the thread says why and nothing is pushed. */
  private async originKept(task: Task): Promise<boolean> {
    const wt = task.worktree!, branch = task.branch!;
    const pushed = await git.remoteHead(wt, branch);
    const head = await git.headSha(wt);
    if (!pushed || !head || pushed === head) return true;
    const contains = async (a: string, b: string) => (await $`git merge-base --is-ancestor ${a} ${b}`.cwd(wt).quiet().nothrow()).exitCode === 0;
    await $`git fetch -q --refmap= origin ${branch}`.cwd(wt).quiet().nothrow();
    if (await contains(pushed, head)) return true;
    this.on.thread?.(task.id, `${branch} on origin has commits the task's branch lacks, so Ratchet didn't rebase the PR or push to it. It stays as it was.`);
    return false;
  }

  /**
   * Rebases a PR that conflicts with its base, runs the checks if the worker had to resolve anything, and updates the PR.
   * Returns its new head, or undefined when Ratchet can't rebase this branch. Throws when the rebase or the checks fail.
   */
  private async unconflict(task: Task, base: string | undefined, joined?: WorkerFlow): Promise<string | undefined> {
    // Without a worktree git would run in whatever folder Ratchet is in.
    if (!task.worktree || !task.base || !task.branch) return undefined;
    // Left for the next Ratchet, which tries the merge again.
    if (this.draining && !joined) throw new Paused("Ratchet is reloading");
    // A reload waits for this, as it does for a PR opening.
    this.opening.add(task.id);
    try {
      const branch = base ?? (await git.defaultBranch(task.worktree));
      // With one of several parents unmerged, its commits are only on this branch, and a rebase would drop them.
      if (!joined) {
        const target = await this.prTarget(task);
        if (!target.rebase && !(task.after?.length === 1 && target.branch === branch)) return undefined;
        this.on.notice(`${task.id}'s PR conflicts with ${branch}. Rebasing it.`);
        await this.dropRebase(task);
        await this.commit(task, await this.unchecked(task));
      }
      if (joined?.then !== "rebaseCheck" && !(await this.rebase(task, branch, joined))) return undefined;
      await this.checkRebased(task, joined);
      await git.push(task.worktree, task.branch);
      return await git.headSha(task.worktree);
    } finally { this.opened(task.id); }
  }

  /** Runs after whatever hook is running. An error is logged and never reaches the task. */
  private serial<T>(task: Task, run: () => Promise<T>, otherwise: T): Promise<T> {
    const next = this.hooking.then(run).catch((e) => { logError("engine", "hook", e, task.id); return otherwise; });
    this.hooking = next;
    return next;
  }

  /** Queues your commands for an event, with the task as it is now. */
  private hook(event: HookEvent, task: Task, extra: Partial<HookVars> = {}): Promise<void> {
    const commands = this.workflow.hooks[event];
    if (!commands?.length) return Promise.resolve();
    const vars: HookVars = { task: task.id, title: task.title, branch: task.branch, pr: task.pr, note: task.note, ...extra };
    return this.serial(task, () => runHooks(this.repo, event, commands, vars, (text) => this.on.notice(text, "bad")), undefined);
  }

  private taskDone(task: Task) {
    // A dropped task's update is refused, so it never became done.
    if (task.status === "done") void this.hook("taskDone", task);
  }

  /**
   * After Ratchet's own merge. Your postMerge commands run if you set any, even none. Otherwise the default does:
   * update your local base branch. Returns whether the default changed Ratchet's own source. It never fails the task,
   * which is already done.
   */
  private async postMerge(task: Task, base: string, sha: string): Promise<boolean> {
    if (this.workflow.hooks.postMerge) {
      await this.hook("postMerge", task, { base, sha });
      return false;
    }
    return this.serial(task, async () => {
      const r = await syncBase(this.repo, base, task.id);
      if (r.moved) this.synced.add((await git.headSha(this.repo))!);
      if (r.kept) {
        const { ref, message } = r.kept;
        this.on.notice(`${r.moved ? `Updated local ${base} to origin, but your` : "Your"} uncommitted changes conflicted when put back. `
          + `They're safe in ${ref}, "${message}". Run \`git stash pop ${ref}\`, resolve the conflicts, then \`git stash drop ${ref}\`. `
          + `If you don't want them, just drop it.`, "bad");
      } else if (r.moved) this.on.notice(`Updated local ${base} to origin.`);
      if (!r.moved && r.skipped) this.on.notice(`${task.id} merged, but local ${base} wasn't updated: ${notSynced(r.skipped, base)}`, "bad");
      if (!r.moved) return false;
      await this.followRenames(r.renames).catch((e) => log("engine", "owned_rename_failed", { error: String(e) }, task.id));
      return changedSource(this.repo, r.files, this.source);
    }, false);
  }

  /** Switches an open task's owned path to a file's new name when main renamed it. Folders, globs and removed files are left. */
  private async followRenames(renames: git.Rename[]) {
    if (!renames.length) return;
    for (const task of await this.store.list()) {
      if (task.status === "done" || task.status === "dropped") continue;
      let owned = task.owned;
      for (const { from, to } of renames) {
        if (!owned.includes(from)) continue;
        owned = [...new Set(owned.flatMap((p) => (p === from ? [to] : [p])))];
        log("engine", "owned_path_renamed", { from, to }, task.id);
        this.on.thread?.(task.id, `Owned path ${from} is now ${to}: it was renamed on main.`);
      }
      if (owned === task.owned) continue;
      await this.update(task, { owned });
      // Running copies are other objects: the edit guard and the next save read these.
      for (const live of [this.workers.get(task.id)?.task, this.specs.get(task.id)?.task]) if (live) live.owned = owned;
    }
  }

  /** Resolves once every hook queued so far has run. */
  async hooksIdle(): Promise<void> { await this.hooking; }

  private postHeld(task: Task, text: string, waivers: Waiver[]) {
    const waived = waivers.length ? `\n\nWaived criteria:\n\n${waiverList(waivers)}` : "";
    this.on.card({ id: `${task.id}-merge-${fresh()}`, taskId: task.id, stage: "merge", from: "Ratchet", title: `${task.id} ${task.title} - PR held for you`,
      summary: `${task.pr}\n\n${text}${waived}\n\nApprove to merge it now, or leave it open to merge yourself.`, actions: ["merge", "leave it"] });
  }

  private finish(taskId: string) {
    this.steps.get(taskId)?.session.close();
    this.steps.delete(taskId);
    this.specs.get(taskId)?.session.close();
    this.specs.delete(taskId);
    this.workers.get(taskId)?.session.close();
    this.workers.delete(taskId);
    for (const r of this.reviewers.get(taskId)?.values() ?? []) r.seat.session.close();
    this.reviewers.delete(taskId);
  }

  /** Removes worktrees left by tasks that finished before this run, such as from an older Ratchet. */
  async sweep() {
    for (const t of await this.store.list()) {
      if (t.status !== "done" && t.status !== "dropped") continue;
      if (t.worktree) await this.cleanUp(t, true);
      else git.removeTaskTmp(this.repo, t.id);
    }
  }

  /** Closes a dropped task's open PR and deletes its remote branch. A failure is noted in its thread, never thrown. */
  private async closePr(task: Task) {
    if (!task.pr) return;
    let why: string | undefined;
    try {
      const view = await this.forge.view(this.repo, task.pr);
      if (!view) why = "couldn't read the PR's state, so it left the PR and its remote branch";
      else if (view.state === "OPEN") why = await this.forge.close(this.repo, task.pr, task.branch!);
    } catch (e) {
      why = "couldn't close the PR: " + String(e instanceof Error ? e.message : e);
    }
    if (!why) return;
    log("engine", "close_pr_failed", { pr: task.pr, branch: task.branch, why }, task.id);
    this.on.thread?.(task.id, `Dropped, but Ratchet ${why}`);
  }

  /** A task that's done or dropped no longer needs its worktree. quiet: a kept one is only logged, as at startup. */
  private async cleanUp(task: Task, quiet = false) {
    this.finish(task.id);
    // Tasks waiting on this one hear it's done or dropped, even if it never held a worker.
    this.active.delete(task.id);
    void this.pump();
    if (task.mainFix) void this.releaseHeld(task);
    try { git.removeTaskTmp(this.repo, task.id); } catch (e) { log("engine", "tmp_kept", { why: String(e instanceof Error ? e.message : e) }, task.id); }
    if (!task.worktree) return;
    if (await git.removeWorktree(this.repo, task.worktree)) return this.update(task, { worktree: undefined });
    log("engine", "worktree_kept", { why: "uncommitted changes", worktree: task.worktree }, task.id);
    if (!quiet) this.on.notice(`Kept ${task.id}'s worktree, because it has uncommitted changes: ${task.worktree}. Save what you need, then run \`git worktree remove --force ${task.worktree}\`.`);
  }

  /** Waits for one turn. It throws if the turn errored or Ratchet is quitting, so the caller never uses a partial reply. */
  private async ask(grant: Grant, run: () => Promise<void>) {
    this.inflight++;
    try {
      const turn = run();
      // One that ends during a handover is saved, since the next engine won't hear of it.
      const ended = (error?: string) => {
        if (this.handingOver) this.store.patchState(grant.task, (s) => { const t = s.seats?.[grant.session]?.turn; if (t) t.ended = { error }; });
      };
      turn.then(() => ended(), (e) => ended(String(e instanceof Error ? e.message : e)));
      await Promise.race([turn, this.handedOver.promise]);
    } catch (e) { if (this.closing) throw new Error("Ratchet is closing"); throw e; }
    finally { this.inflight--; this.checkDrained(); }
    if (this.closing) throw new Error("Ratchet is closing");
  }

  /**
   * For a reload that keeps the agents running (ADR 0019): starts no task or session and sends no new prompt, waits for
   * no agent turn and closes no session. Resolves once Ratchet's own work in flight is done: git commands, checks, a PR
   * opening or rebasing, and hooks. Call park() after it.
   */
  async handOver(): Promise<void> {
    this.draining = true;
    this.handingOver = true;
    log("engine", "hand_over", { turns: this.inflight, busy: [...this.busy.keys()] });
    for (const t of this.counting) this.store.keepTokens(t);
    this.handedOver.reject(new Paused("Ratchet is reloading"));
    await this.pumping;
    const done = new Promise<void>((r) => this.owned.push(r));
    this.checkDrained();
    await done;
    await this.merging;
    await this.hooking;
  }

  /**
   * Before a reload: starts no task and sends no new prompt, then resolves once every running agent turn has ended.
   * A task whose next step would prompt an agent stops where it is, still working, for the new Ratchet to pick up.
   */
  drain(): Promise<void> {
    this.draining = true;
    log("engine", "drain", { turns: this.inflight, busy: [...this.busy.keys()] });
    const p = new Promise<void>((r) => this.settled.push(r));
    this.checkDrained();
    return p;
  }

  /** Tasks a reload is waiting for, for the notice while it waits. */
  get waitingFor() { return [...new Set([...this.busy.keys(), ...this.opening])]; }

  /** Marks every task that's working, so the new Ratchet carries it on instead of asking you to retry. */
  async park() {
    this.parkedAll = true;
    for (const t of await this.store.list()) if (t.status === "working") { t.parked = true; await this.store.save(t); log("engine", "parked", { stage: t.stage, step: t.step }, t.id); }
  }

  /**
   * Starts a stage agent's session with its own MCP link, so its submissions are tied to this task and role. Closing the
   * session closes the link.
   */
  private async openSession(task: Task, role: StageRole, label: string, opts: Omit<SessionOptions, "mcp" | "role" | "task"> & { agent: AgentKind }, context: GrantContext = {}): Promise<{ session: AgentSession; grant: Grant }> {
    // While Ratchet drains for a reload, no new agent starts. The new Ratchet starts it.
    if (this.draining) throw new Paused("Ratchet is reloading");
    const grant = this.stages.open(task.id, role, label, context);
    try {
      const TMPDIR = git.makeTaskTmp(this.repo, task.id);
      const options: StageSessionOptions = { ...opts, env: { ...opts.env, TMPDIR }, onEvent: this.meter(grant, opts.agent, opts.onEvent), role, task: task.id, mcp: [{ name: "ratchet", url: grant.url }], meta: grant.meta() };
      const session = await this.startAgent(options);
      this.store.patchState(task.id, (s) => { (s.seats ??= {})[label] = { agent: opts.agent }; });
      // The caller doesn't hold the session yet, so a failed save has to close it here.
      await this.ran(task, role, opts.model ? `${opts.agent}/${opts.model}` : opts.agent).catch((e) => { session.close(); throw e; });
      return { session: { ...session, close: () => { grant.close(); session.close(); } }, grant };
    } catch (e) {
      grant.close();
      throw e;
    }
  }

  /**
   * Prompts a stage agent and returns what it hands in through its tool (or report_blocked). An agent that ends its turn
   * without calling it gets one reminder in the same session. Past that, this throws. What the agent says is never read
   * as a result. `who` names it in messages.
   */
  private async handoff(task: Task, who: string, w: Seat, prompt: string, images?: Image[]): Promise<Handoff> {
    let join = w.join;
    w.join = undefined;
    const at = (change: (turn: TurnRecord | undefined) => TurnRecord | undefined) =>
      this.store.patchState(w.grant.task, (s) => {
        const seat = ((s.seats ??= {})[w.grant.session] ??= {});
        seat.turn = change(seat.turn);
      });
    const tell = () => void (w.session as StageSession).setMeta?.(w.grant.meta());
    for (let attempt = join?.attempt ?? 0; attempt < 2; attempt++) {
      let before: Awaited<ReturnType<Engine["snapshot"]>> | undefined;
      let run: () => Promise<void>;
      // A rejoined turn's tokens may have been counted before the reload, so it can't tell.
      const sentNow = !join || !!join.unsent;
      this.metered.delete(w.grant);
      if (join && !join.unsent) {
        before = join.before && { dirty: new Set(join.before.dirty), head: join.before.head };
        run = join.run;
      } else {
        const refused = attempt > 0 && w.denied?.length ? ` Ratchet refused ${[...new Set(w.denied)].slice(0, 3).join(", ")}: this session can't run that, so carry on without it.` : "";
        const send = join?.unsent ?? { text: attempt === 0 ? prompt : `You ended without calling ${w.grant.tool}.${refused} Call it now.`, images: attempt === 0 ? images : undefined };
        w.text = "";
        w.denied = [];
        before = w.watch ? await this.snapshot(w.watch) : undefined;
        w.grant.expect();
        const record: TurnRecord = { attempt, flow: w.flow, ...(before ? { before: { dirty: [...before.dirty], head: before.head } } : {}) };
        // A handover sends nothing: the next engine gets the prompt to send.
        if (this.handingOver) at(() => ({ ...record, prompt: send.text, images: send.images }));
        if (this.draining) { if (!this.handingOver) w.grant.take(); throw new Paused("Ratchet is reloading"); }
        at(() => record);
        tell();
        run = () => w.session.prompt(send.text, send.images);
      }
      join = undefined;
      let got: Handoff | undefined;
      try {
        await this.ask(w.grant, run);
        got = w.grant.take();
        tell();
        const result = got?.kind === "submitted" ? w.grant.result(got.value) : undefined;
        if (result) this.on.report?.(task.id, result);
        if (w.watch && before) await this.untouched(task, who, w.watch, before);
        const agent = this.agents.get(w.grant);
        if (sentNow && agent && !this.metered.has(w.grant)) await this.unmetered(agent);
        await this.settle(task);
      } catch (e) {
        // A turn handed over is still running, so its grant and record stay.
        if (this.handingOver && e instanceof Paused) throw e;
        w.grant.take();
        at(() => undefined);
        throw e;
      }
      at(() => undefined);
      if (got) return got;
      log("engine", attempt === 0 ? "stage_reminder" : "stage_missing", { role: w.grant.role, tool: w.grant.tool, said: w.text }, task.id);
    }
    const said = w.text.trim();
    throw new NoSubmission(`The ${who} ended its turn without calling ${w.grant.tool}, even after a reminder.${said ? ` It said: "${trim(said, 500)}"` : ""} Retry it, or check its agent and model in .ratchet/workflow.yaml.`);
  }

  /** Like handoff, for a stage whose agent has nothing else to do: report_blocked stops the task with the agent's reason. Returns the submitted values. */
  private async submission(task: Task, who: string, w: Seat, prompt: string, images?: Image[]): Promise<Record<string, any>> {
    const got = await this.handoff(task, who, w, prompt, images);
    if (got.kind === "blocked") {
      log("engine", "stage_agent_blocked", { who, reason: got.reason }, task.id);
      throw new StageBlocked(`The ${who} can't go on: ${trim(got.reason, 1000)}`);
    }
    return got.value;
  }

  closeAll() { this.closing = true; for (const id of [...this.workers.keys(), ...this.specs.keys(), ...this.reviewers.keys(), ...this.steps.keys()]) this.finish(id); }
}

const normPath = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");

/** Whether two tasks' owned paths could touch the same file, such as "src" and "src/a.ts". Shared docs, like docs/GLOSSARY.md, never clash. */
export function overlaps(a: string[], b: string[], shared: string[] = []): boolean {
  const own = (l: string[]) => l.filter((p) => !shared.some((s) => normPath(s) === normPath(p)));
  return own(a).some((x) => own(b).some((y) => {
    const [p, q] = [normPath(x), normPath(y)];
    return p === q || p === "" || q === "" || p === "." || q === "." || q.startsWith(p + "/") || p.startsWith(q + "/");
  }));
}
