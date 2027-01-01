import { mkdir, readdir, appendFile, readFile, rm, stat } from "node:fs/promises";
import type { SavedIssue } from "./results/found-issues.ts";
import type { WalkthroughStep } from "./results/walkthrough.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Stage } from "../tui/theme.ts";
import type { PlanQuestion, ThreadEvent } from "./thread.ts";
import type { NextJob, StepState } from "./live.ts";
import type { Check, Reason } from "../merge/gate.ts";
import type { ReviewsRanOut } from "./results/review.ts";
import { recordTaskPr } from "./saved-prompt-merges.ts";
import type { SavedPromptRun } from "./saved-prompts.ts";
import type { Stage as LifecycleStage } from "../config/lifecycle.ts";
import type { TaskSkill } from "../config/load.ts";
import type { AgentRef } from "../config/workflow.ts";

export type TaskStatus = "queued" | "working" | "needs-you" | "blocked" | "done" | "dropped";
/** Tokens a stage used. Cache reads are kept apart and don't count against budgets. */
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite?: number };
/** What the merge gate saw when it held a PR. The dock shows it. Cleared when the PR is updated or merged. */
export type GateEvidence = {
  /** The PR's size. Missing when its changes couldn't be listed. */
  files?: number;
  /** Lines changed, over the files git could count. */
  lines?: number;
  checks: Check[];
  reasons: Reason[];
  /** A review bot was configured, so the thread's message has its section, from review-bot.json. */
  bot?: true;
  /** The PR's commits no reviewer saw, for the thread's message. Missing with no reviewed commit on record. */
  commits?: string[];
};
/** The check that failed last. The dock shows it. Cleared when a check run passes. */
export type CheckFailure = {
  /** The failing command. Missing when the cause is not a command. */
  cmd?: string;
  /** Its error lines, the most telling first. */
  lines: string[];
  /** Why, when code can tell: files outside the owned paths, say. */
  cause?: string;
};
export type Task = {
  /** The steps the Tasks tab shows for a held PR (w). Set only while they match the PR, as of when it was last held. */
  walkthrough?: WalkthroughStep[];
  id: string;
  title: string;
  stage: Stage;
  status: TaskStatus;
  owned: string[];
  /** Tasks this one builds on. It starts once they're done, from their branches. */
  after?: string[];
  /** The commit type and scope the orchestrator set, checked against commits: in workflow.yaml. Missing type falls back to the word rules, missing scope is empty. */
  type?: string;
  scope?: string;
  /** The skills the orchestrator gave this task, on top of what the config gives each role (ADR 0043). Missing when it gave none. */
  skills?: TaskSkill[];
  /** The user asked to review this task's spec, so it waits for them whatever the spec stage's advance says. Never cleared. */
  reviewSpec?: boolean;
  /** The saved prompt's run that created it. A copy made with recreate_task has it too. Never cleared. */
  savedPromptRun?: SavedPromptRun;
  branch?: string;
  /** The branch its PR targets. Set when the PR opens: the task it builds on while that one's PR is still open, else the repo's base branch. */
  prBase?: string;
  /** The commit the branch started from. */
  base?: string;
  worktree?: string;
  pr?: string;
  note?: string;
  /** The stages the task started with. Missing on a task saved before they were kept: read it through lifecycleOf. */
  lifecycle?: LifecycleStage[];
  /** Which of the repo's lifecycles: the task runs (ADR 0025). Missing in a repo without them. */
  lifecycleName?: string;
  /** The name of the stage the task is in, so a retry after a block resumes there and keeps the earlier stages' results. */
  step?: LifecycleStage["name"];
  /** The highest risk any reviewer gave, once review passed. The merge gate reads it. */
  risk?: "low" | "medium" | "high";
  /** Why a reviewer was overruled, or that you opened the PR past one. Holds the PR for you. */
  overruled?: string;
  /** The review stages with no reviews left for the task. Holds the PR for you, and you can allow one more review. */
  reviewsRanOut?: ReviewsRanOut[];
  /** Reviewers the orchestrator overruled, each with its reason. */
  overruledReviewers?: Record<string, string>;
  /** Times the orchestrator sent the task back for another worker turn. Capped at MAX_ROUNDS for the task's life. */
  sentBack?: number;
  /** Fix rounds the worker has had after failed checks or review findings. Capped at MAX_ROUNDS for the task's life: a send-back doesn't reset it. Only your retry does. */
  rounds?: number;
  /** Times the reviewers have judged the task. Capped by review.maxReviews in workflow.yaml, plus one for each review bot round and each extra review. */
  reviews?: number;
  /** Reviews you allowed on its held PR after they ran out. Each one lets every review stage judge the task once more. Your retry of a blocked task clears them, as it starts the count of reviews again. */
  extraReviews?: number;
  /** The commit the last finished review round judged. */
  reviewedHead?: string;
  /** You approved the held PR and it isn't merged yet, so a reload still merges it as yours. */
  approved?: boolean;
  /** orbit halt stopped it. It carries on from where it was once the halt is lifted, with no retry from you. */
  halted?: boolean;
  /** Queued only because the user hasn't said whether its next worker or reviewer runs the model they named (model-pick.ts). Cleared when they answer or the task moves on. */
  waitsForPick?: true;
  /** Its stage waits for a usage limit to reset, queued. Cleared when the task moves on. */
  limited?: Limited;
  /** You retried it while it waited, so the worker or reviewers it waited for are tried even though their limits are still on record. */
  tryLimited?: boolean;
  /** Orbit reloaded while the task was working. The new Orbit picks it up where it was, with no retry from you. */
  parked?: boolean;
  /** When the orchestrator put the task first in line. A queued task with one starts before other ready tasks, the latest first. */
  priority?: number;
  /** When the stage or step the task is in began, in ms. */
  stepAt?: number;
  /** Reruns of failed checks Orbit made on the PR's head `head`. A new head starts again. */
  checkReruns?: { head: string; count: number };
  /** Orbit already sent the task back for a failed check. It does so once: a check that fails after it holds the PR for you. */
  checkSentBack?: boolean;
  /** The PR heads Orbit sent back to the worker for the review bot, one a round, for the task's life. */
  botSentBack?: string[];
  /** A task Orbit made to fix a broken base branch. At most one is open at a time. */
  mainFix?: boolean;
  /** The main-fix task this one's PR waits for. Cleared when that task is done or dropped. */
  heldBy?: string;
  /** The orchestrator's open question to the user, until they reply or the orchestrator moves on. Saved so a restart shows it again. */
  question?: { id: string; text: string };
  /** Orbit's open question about turning the sandbox off, in place of the task's usual stop message. Only the user answers it. Saved so a restart shows it again. */
  sandboxAsk?: SandboxAsk;
  /** The user turned the sandbox off when this task asked, so its next worker is told. Never cleared. */
  leftSandbox?: true;
  /** What the merge gate saw when it held the PR. */
  gate?: GateEvidence;
  /** The check that failed last. */
  failure?: CheckFailure;
  /** Tokens used, by stage name. Saved with the task, so they survive a restart. */
  tokens?: StageTokens;
  /** What ran each stage, keyed like tokens: `agent/model` labels, or `agent` with no model set, in the order first used. */
  models?: Record<string, string[]>;
  /** The short model name each stage session actually runs, by seat label. For the thread's header. Follows `running`. */
  live?: Record<string, { agent: string; name: string }>;
  /** What you picked with changeModel for this task's workers and reviewers, by workerKey or reviewerKey. From models.json. */
  picks?: Record<string, AgentRef>;
  /** What each stage session runs now, or ran last, by seat label. From models.json. */
  running?: Record<string, Running>;
  /** How the checks on its PR's latest commit were going when Orbit last asked GitHub. Only for showing: the merge gate never reads it. From pr-checks.json. */
  prChecks?: PrChecks;
};

/**
 * text: the question. summary: the usual message's body, for a stop whose note doesn't hold it. rebase: the task stopped
 * in the rebase before a build, which it then owes again.
 */
export type SandboxAsk = { text: string; summary?: string; rebase?: true };

/** The agent a waiting task can go to first, and when it's due back, in ms. */
export type Limited = { agent: AgentRef["agent"]; until: number };

/** A PR's checks, counted. Whatever hasn't passed or failed is still running. */
export type PrChecks = { passed: number; failed: number; total: number };
/**
 * A task's pr-checks.json. sha: the PR's head commit GitHub last named, and counts: its checks, missing when there are
 * none or they couldn't be read. pushed: the commit Orbit last pushed. old: the heads a push replaced, which GitHub can
 * still answer with for a while.
 */
export type PrChecksFile = { sha?: string; counts?: PrChecks; pushed?: string; old?: string[] };

/** What a stage session runs: its stage, what it was started on or switched to, and the model's short name when it has one. */
export type Running = AgentRef & { stage: string; name?: string };
/** A task's models.json. ran: the models sessions were switched to in place, by stage, which Task.models includes. */
export type TaskModels = Pick<Task, "picks" | "running"> & { ran?: Record<string, string[]> };

/** An agent and model as names and the cost view write them: `claude/opus`, or `claude` with no model set. */
export const refName = (r: AgentRef) => (r.model ? `${r.agent}/${r.model}` : r.agent);
/** Where a pick for a build stage's worker is kept. */
export const workerKey = (stage: string) => stage;
/** Where a pick for a reviewer is kept. No stage name has a space, so it's never a worker's. */
export const reviewerKey = (stage: string, reviewer: string) => `${stage} ${reviewer}`;

type BuildStage = Extract<LifecycleStage, { kind: "build" }>;
type ReviewStage = Extract<LifecycleStage, { kind: "review" }>;

/** The build stage whose worker acts for a task at this place in its list: the one it's on, else the nearest before it, else the first. */
export function buildStageAt(stages: LifecycleStage[], at: number): BuildStage {
  const build = (s: LifecycleStage): s is BuildStage => s.kind === "build";
  return stages.slice(0, at + 1).findLast(build) ?? stages.find(build)!;
}

/**
 * A review stage's reviewers by name. The name keys a reviewer's session, verdict and overrule, so it comes from what the
 * task started with and a pick never changes it. Two on the same agent and model are numbered. With several review
 * stages, the stage goes first, so no two stages share a session or a verdict.
 */
export function reviewerSeats(stages: LifecycleStage[], stage: ReviewStage): { name: string; ref: AgentRef }[] {
  const names = stage.reviewers.map(refName);
  const prefix = stages.filter((s) => s.kind === "review").length > 1 ? `${stage.name}:` : "";
  return stage.reviewers.map((ref, n) => {
    const earlier = names.slice(0, n).filter((other) => other === names[n]).length;
    return { name: prefix + (earlier ? `${names[n]}#${earlier + 1}` : names[n]!), ref };
  });
}

/** The task's stages: the ones it started with, else the workflow's for a task that saved none. */
export function lifecycleOf(
  task: Pick<Task, "lifecycle">,
  workflow: { lifecycle: LifecycleStage[] },
): LifecycleStage[] {
  return task.lifecycle ?? workflow.lifecycle;
}

/** Token counts by stage name, as Task.tokens keeps them. */
export type StageTokens = Record<string, Tokens>;

/** The two counts added up, stage by stage. */
export function addTokens(a: StageTokens = {}, b: StageTokens): StageTokens {
  const sum = { ...a };
  for (const [stage, x] of Object.entries(b)) {
    const had = sum[stage];
    sum[stage] = {
      input: (had?.input ?? 0) + x.input,
      output: (had?.output ?? 0) + x.output,
      cacheRead: (had?.cacheRead ?? 0) + x.cacheRead,
      cacheWrite: (had?.cacheWrite ?? 0) + (x.cacheWrite ?? 0),
    };
  }
  return sum;
}

/** Reads a task saved when the build stage was called implement. No count is lost. */
function renamed(t: Task): Task {
  if (t.step === "implement") t.step = "build";
  const old = t.tokens?.implement;
  if (old) {
    delete t.tokens!.implement;
    t.tokens = addTokens(t.tokens, { build: old });
  }
  const labels = t.models?.implement;
  if (labels) {
    t.models!.build = [...new Set([...labels, ...(t.models!.build ?? [])])];
    delete t.models!.implement;
  }
  return t;
}

/** What counts toward a budget: input, cache writes and output (thought tokens included). Never cache reads. */
export function counted(x: Tokens): number {
  return x.input + (x.cacheWrite ?? 0) + x.output;
}

export function spent(t: Pick<Task, "tokens">): number {
  return Object.values(t.tokens ?? {}).reduce((n, x) => n + counted(x), 0);
}

const WARNING = "warning.md";
/** A task that ended or stopped, for the idle wake-up. what: how it ended, in words. held: the merge gate held its PR. */
export type IdleWake = { key: string; id: string; what: string; held?: boolean };

/** There once the user said no to turning the sandbox off for this repo's workers, so no task asks again. */
const SANDBOX_KEPT = ".orbit/state/sandbox-kept.json";
/** The usage limits Orbit knows of, by agent and model (refName), with when each resets. */
const LIMITS = ".orbit/state/limits.json";
const MODELS = "models.json";
const PR_CHECKS = "pr-checks.json";
const NEXT_JOB = "next-job.json";
const FOUND_ISSUES = "found-issues.json";

/** A task's files live in .orbit/state/tasks/<id>/. Plain files, no database. */
/** Numbers each save's temporary file, so saves of one task at the same moment never share one. */
let saves = 0;

export class TaskStore {
  constructor(readonly repo: string) {}
  dir(id: string) {
    return join(this.repo, ".orbit/state/tasks", id);
  }

  /** Writes the whole task. Only for a new one: change() is for one that's there. It's on disk before this first yields, which change() relies on. */
  async save(task: Task) {
    this.withPrChecks(this.withModels(task));
    this.replace(task.id, "task.json", JSON.stringify(task, null, 2) + "\n");
    recordTaskPr(this.repo, task);
  }
  /**
   * Changes fields of the saved task, and leaves the rest of it alone. make gets the task as saved and returns the fields,
   * or undefined to change nothing. The task is read, changed and written with no await between, so no other write is
   * lost. Returns the task as saved, or undefined when nothing changed or there's no such task.
   */
  async change(id: string, make: (saved: Task) => Partial<Task> | undefined): Promise<Task | undefined> {
    const saved = this.readTask(id);
    const fields = saved && make(saved);
    if (!fields) return undefined;
    const next: Task = structuredClone({ ...saved, ...fields });
    await this.save(next);
    return next;
  }
  async load(id: string): Promise<Task | undefined> {
    // One read of the whole file. Bun.file can read a length it found before a save replaced the file, and cut the JSON short.
    const text = await readFile(join(this.dir(id), "task.json"), "utf8").catch((e) => {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    });
    return text === undefined ? undefined : this.parsed(text);
  }
  /** load(), read at once. */
  private readTask(id: string): Task | undefined {
    let text: string;
    try {
      text = readFileSync(join(this.dir(id), "task.json"), "utf8");
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return undefined;
      throw e;
    }
    return this.parsed(text);
  }
  private parsed(text: string): Task {
    const t = renamed(JSON.parse(text));
    // Before "dropped" existed, a dropped task was saved as done with a note saying so.
    if (t.status === "done" && /^(Dropped|Stopped)/.test(t.note ?? "")) t.status = "dropped";
    this.withPrChecks(this.withModels(t));
    return t;
  }
  /** The task as saved, read at once. For showing a change made outside the task's own flow. */
  current(id: string): Task | undefined {
    try {
      return this.readTask(id);
    } catch {
      return undefined;
    }
  }
  /** The tasks a saved prompt's run created that aren't done or dropped, oldest first. Read at once, so nothing changes between looking and starting another run. */
  openTasksOfRun(runId: string): Task[] {
    let ids: string[] = [];
    try {
      ids = readdirSync(join(this.repo, ".orbit/state/tasks"));
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
    return ids
      .flatMap((id) => this.current(id) ?? [])
      .filter((t) => t.savedPromptRun?.id === runId && t.status !== "done" && t.status !== "dropped")
      .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  }
  /**
   * What you picked for a task's workers and reviewers, and what each session runs. Its own file, so a pick is on disk
   * at once, with no change to the task to wait for. Every load and save puts it on the task. Missing or unreadable counts as empty.
   */
  models(id: string): TaskModels {
    try {
      return JSON.parse(readFileSync(join(this.dir(id), MODELS), "utf8"));
    } catch {
      return {};
    }
  }
  patchModels(id: string, change: (m: TaskModels) => void) {
    const m = this.models(id);
    const was = JSON.stringify(m);
    change(m);
    if (JSON.stringify(m) !== was) this.replace(id, MODELS, JSON.stringify(m, null, 2) + "\n");
  }
  private withModels(task: Task): Task {
    const { picks, running, ran } = this.models(task.id);
    if (picks && Object.keys(picks).length) task.picks = picks;
    else delete task.picks;
    if (running) task.running = running;
    else delete task.running;
    for (const [label, r] of Object.entries(running ?? {})) {
      if (r.name) (task.live ??= {})[label] = { agent: r.agent, name: r.name };
      else if (task.live) delete task.live[label];
    }
    for (const [stage, labels] of Object.entries(ran ?? {}))
      (task.models ??= {})[stage] = [...new Set([...(task.models[stage] ?? []), ...labels])];
    return task;
  }
  /**
   * The last reading of the checks on a task's PR. Its own file, as with the models, so a reading is saved without a change to the task. Missing or unreadable counts as none.
   */
  prChecks(id: string): PrChecksFile {
    try {
      return JSON.parse(readFileSync(join(this.dir(id), PR_CHECKS), "utf8")) ?? {};
    } catch {
      return {};
    }
  }
  /** Changes it. Returns whether what the task shows changed. */
  patchPrChecks(id: string, change: (c: PrChecksFile) => void): boolean {
    const c = this.prChecks(id);
    const was = JSON.stringify(c),
      shown = JSON.stringify(c.counts);
    change(c);
    if (JSON.stringify(c) !== was) this.replace(id, PR_CHECKS, JSON.stringify(c, null, 2) + "\n");
    return JSON.stringify(c.counts) !== shown;
  }
  /** Puts the last reading on the task, or takes an earlier one off it. */
  withPrChecks(task: Task): Task {
    const { counts } = this.prChecks(task.id);
    if (counts) task.prChecks = counts;
    else delete task.prChecks;
    return task;
  }
  async list(): Promise<Task[]> {
    const root = join(this.repo, ".orbit/state/tasks");
    const ids = await readdir(root).catch(() => [] as string[]);
    const tasks = await Promise.all(ids.map((id) => this.load(id)));
    return tasks.filter((t): t is Task => !!t).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  }
  /**
   * The orchestrator's saved tokens, its helpers' included, in .orbit/state/orchestrator.json. Missing or unreadable counts as zero.
   * Read and written synchronously, so a total is on disk the moment an event is handled: a quit loses nothing,
   * and a budget check never sees an old total.
   */
  async orchestratorTokens(): Promise<Tokens> {
    return this.readOrchestratorTokens();
  }
  private readOrchestratorTokens(): Tokens {
    const zero: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    try {
      const t = JSON.parse(readFileSync(join(this.repo, ".orbit/state/orchestrator.json"), "utf8"));
      const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
      return { input: n(t?.input), output: n(t?.output), cacheRead: n(t?.cacheRead), cacheWrite: n(t?.cacheWrite) };
    } catch {
      return zero;
    }
  }
  /** Adds a turn's tokens, the orchestrator's or a helper's, to the saved totals. */
  addOrchestratorTokens(x: Tokens): Tokens {
    const t = this.readOrchestratorTokens();
    const next: Tokens = {
      input: t.input + x.input,
      output: t.output + x.output,
      cacheRead: t.cacheRead + x.cacheRead,
      cacheWrite: (t.cacheWrite ?? 0) + (x.cacheWrite ?? 0),
    };
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    // Write beside it and rename over it, so an interrupted write leaves the old total, never a truncated file.
    const file = join(this.repo, ".orbit/state/orchestrator.json");
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    renameSync(tmp, file);
    return next;
  }
  /** The open plan question. Missing or unreadable counts as none. Synchronous, so two ask_user calls at once can't both save one. */
  planQuestion(): PlanQuestion | undefined {
    try {
      return JSON.parse(readFileSync(join(this.repo, ".orbit/state/plan-question.json"), "utf8"));
    } catch {
      return undefined;
    }
  }
  /** Saves the open plan question, or with none, clears it. */
  savePlanQuestion(q: PlanQuestion | undefined) {
    const file = join(this.repo, ".orbit/state/plan-question.json");
    if (!q) return rmSync(file, { force: true });
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(q, null, 2) + "\n");
    renameSync(tmp, file);
  }
  /**
   * The tasks that ended or stopped since the orchestrator was last told the run is idle, in .orbit/state/idle-wake.json.
   * It outlives a restart and a quit, so the next Orbit still sends the wake-up. Missing or unreadable counts as none.
   */
  idleWake(): IdleWake[] {
    try {
      const w = JSON.parse(readFileSync(join(this.repo, ".orbit/state/idle-wake.json"), "utf8"));
      return Array.isArray(w) ? w : [];
    } catch {
      return [];
    }
  }
  /** Records a task that ended or stopped. A later one for the same task replaces it. Synchronous, so it's on disk before the news of it goes anywhere. */
  addIdleWake(w: Omit<IdleWake, "key">) {
    this.saveIdleWake([...this.idleWake().filter((x) => x.id !== w.id), { ...w, key: crypto.randomUUID() }]);
  }
  /** Takes these off: they were told, or work is running. One recorded since is kept. */
  dropIdleWake(gone: IdleWake[]) {
    const keys = new Set(gone.map((w) => w.key));
    if (keys.size) this.saveIdleWake(this.idleWake().filter((w) => !keys.has(w.key)));
  }
  private saveIdleWake(all: IdleWake[]) {
    const file = join(this.repo, ".orbit/state/idle-wake.json");
    if (!all.length) return rmSync(file, { force: true });
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
    renameSync(tmp, file);
  }
  /** Whether the user said no to turning the sandbox off for this repo's workers. */
  sandboxKept(): boolean {
    return existsSync(join(this.repo, SANDBOX_KEPT));
  }
  saveSandboxKept(task: string) {
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    writeFileSync(
      join(this.repo, SANDBOX_KEPT),
      JSON.stringify({ task, at: new Date().toISOString() }, null, 2) + "\n",
    );
  }
  /** When each limited agent and model is due back, in ms, by refName. One that's due stays until its next limit. Missing or unreadable counts as none. */
  limits(): Record<string, number> {
    try {
      const saved = JSON.parse(readFileSync(join(this.repo, LIMITS), "utf8")) as Record<string, { until?: string }>;
      return Object.fromEntries(
        Object.entries(saved).flatMap(([ref, l]) => {
          const until = Date.parse(l?.until ?? "");
          return Number.isNaN(until) ? [] : [[ref, until]];
        }),
      );
    } catch {
      return {};
    }
  }
  /** Saves when an agent and model is due back, or with no time, forgets what it said before. */
  saveLimit(ref: AgentRef, until: number | undefined) {
    const { [refName(ref)]: _, ...rest } = this.limits();
    const all = until === undefined ? rest : { ...rest, [refName(ref)]: until };
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    const file = join(this.repo, LIMITS);
    const tmp = `${file}.${process.pid}.${++saves}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify(
        Object.fromEntries(Object.entries(all).map(([name, at]) => [name, { until: new Date(at).toISOString() }])),
        null,
        2,
      ) + "\n",
    );
    renameSync(tmp, file);
  }
  /** Every counted token on record: all tasks' and `orbit run`s' plus the orchestrator's saved total. A budget reset doesn't change it. */
  async lifetimeTokens(all?: Task[]): Promise<number> {
    return (
      (all ? all.reduce((n, t) => n + spent(t), 0) : await this.savedTokens()) +
      (await this.namedRunTokens()) +
      counted(await this.orchestratorTokens())
    );
  }
  /** Each saved run's tokens, by the file they were read from, as spentCache does for tasks. */
  private runCache = new Map<string, { key: string; spent: number }>();
  /** The tokens of every `orbit run`, from its file in .orbit/state/runs/. A file that can't be read counts as zero. */
  private async namedRunTokens(): Promise<number> {
    const dir = join(this.repo, ".orbit/state/runs");
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
    const each = await Promise.all(
      names.map(async (name) => {
        const s = await stat(join(dir, name)).catch(() => undefined);
        if (!s) return 0;
        const key = `${s.ino}:${s.size}:${s.mtimeMs}`;
        const hit = this.runCache.get(name);
        if (hit?.key === key) return hit.spent;
        try {
          const run = JSON.parse(await readFile(join(dir, name), "utf8")) as { steps?: { tokens?: Tokens }[] };
          const n = (run.steps ?? []).reduce((sum, step) => sum + (step.tokens ? counted(step.tokens) : 0), 0);
          this.runCache.set(name, { key, spent: n });
          return n;
        } catch {
          return 0;
        }
      }),
    );
    return each.reduce((a, b) => a + b, 0);
  }
  /** Each task's spent tokens, by the task.json it was read from. A save renames a new file over it, so a file that's the same is the same task. */
  private spentCache = new Map<string, { key: string; spent: number }>();
  /** Every saved task's spent tokens. The TUI asks every 2 seconds, so only a task.json that changed is read again. */
  private async savedTokens(): Promise<number> {
    const ids = await readdir(join(this.repo, ".orbit/state/tasks")).catch(() => [] as string[]);
    const each = await Promise.all(
      ids.map(async (id) => {
        const s = await stat(join(this.dir(id), "task.json")).catch(() => undefined);
        if (!s) {
          this.spentCache.delete(id);
          return 0;
        }
        const key = `${s.ino}:${s.size}:${s.mtimeMs}`;
        const hit = this.spentCache.get(id);
        if (hit?.key === key) return hit.spent;
        const t = await this.load(id).catch(() => undefined);
        const n = t ? spent(t) : 0;
        if (t) this.spentCache.set(id, { key, spent: n });
        return n;
      }),
    );
    for (const id of this.spentCache.keys()) if (!ids.includes(id)) this.spentCache.delete(id);
    return each.reduce((a, b) => a + b, 0);
  }
  /**
   * The run budget's baseline, in .orbit/state/budget.json: the lifetime total at the last budget reset.
   * Missing or unreadable counts as zero.
   */
  baseline(): number {
    try {
      const n = JSON.parse(readFileSync(join(this.repo, ".orbit/state/budget.json"), "utf8"))?.baseline;
      return typeof n === "number" && Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  }
  saveBaseline(baseline: number) {
    mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
    const file = join(this.repo, ".orbit/state/budget.json");
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ baseline }, null, 2) + "\n");
    renameSync(tmp, file);
  }
  /** Saves the highest task ID used so far in .orbit/state/next-task-id, so a prune never lets an ID come back. Returns it. */
  async lastId(): Promise<number> {
    const file = join(this.repo, ".orbit/state/next-task-id");
    let last = 0;
    try {
      last = parseInt(readFileSync(file, "utf8")) || 0;
    } catch {
      /* no counter yet */
    }
    const n = (await this.list()).map((t) => parseInt(t.id.slice(1)) || 0);
    const top = Math.max(last, 0, ...n);
    if (top !== last || !existsSync(file)) {
      mkdirSync(join(this.repo, ".orbit/state"), { recursive: true });
      const tmp = `${file}.${process.pid}.${saves++}.tmp`;
      writeFileSync(tmp, String(top));
      renameSync(tmp, file);
    }
    return top;
  }
  /** Takes the next task ID. claim: runs with it just before it's saved as taken, and throws to leave it free. */
  async nextId(claim?: (id: string) => void): Promise<string> {
    const top = (await this.lastId()) + 1;
    claim?.("T" + top);
    const file = join(this.repo, ".orbit/state/next-task-id");
    const tmp = `${file}.${process.pid}.${saves++}.tmp`;
    writeFileSync(tmp, String(top));
    renameSync(tmp, file);
    return "T" + top;
  }
  async write(id: string, name: string, text: string) {
    await mkdir(this.dir(id), { recursive: true });
    await Bun.write(join(this.dir(id), name), text);
  }
  /** Deletes one of a task's files. Nothing if it isn't there. */
  async remove(id: string, name: string) {
    await rm(join(this.dir(id), name), { force: true });
  }
  async read(id: string, name: string): Promise<string | undefined> {
    const f = Bun.file(join(this.dir(id), name));
    return (await f.exists()) ? f.text() : undefined;
  }
  /** A task's saved step state. Missing or unreadable counts as empty. Synchronous, like the writes, so none is lost between two. */
  state(id: string): StepState {
    try {
      return JSON.parse(readFileSync(join(this.dir(id), "step.json"), "utf8"));
    } catch {
      return {};
    }
  }
  patchState(id: string, change: (s: StepState) => void) {
    const s = this.state(id);
    const was = JSON.stringify(s);
    change(s);
    if (JSON.stringify(s) !== was) this.replace(id, "step.json", JSON.stringify(s));
  }
  /** What the task's next turn is owed. Looking clears nothing. Missing or unreadable counts as none. */
  nextJob(id: string): NextJob | undefined {
    return this.json<NextJob>(id, NEXT_JOB);
  }
  /** Saves what the task's next turn is owed, in place of what was. With neither a job nor a wait, or on an ended task, that's nothing. */
  setNextJob(id: string, { job, waited }: NextJob) {
    const status = this.current(id)?.status;
    if ((!job && !waited) || status === "done" || status === "dropped") return this.clearNextJob(id);
    this.replace(
      id,
      NEXT_JOB,
      JSON.stringify({ ...(job ? { job } : {}), ...(waited ? { waited } : {}) } satisfies NextJob),
    );
  }
  clearNextJob(id: string) {
    rmSync(join(this.dir(id), NEXT_JOB), { force: true });
  }
  /**
   * Moves a job an older Orbit saved into the record: the note in step.json, else the job in waited.json, else the note
   * in rebase-due.json. The old copies go once it's saved, so it isn't given twice.
   */
  adoptOldJob(id: string) {
    const note = (this.state(id) as { note?: string }).note;
    const waited = this.json<NextJob>(id, "waited.json");
    const due = this.json<{ note?: string }>(id, "rebase-due.json");
    const job =
      note !== undefined ? { note } : (waited?.job ?? (due?.note !== undefined ? { note: due.note } : undefined));
    if (job || waited) {
      const now = this.nextJob(id);
      this.setNextJob(id, { job: job ?? now?.job, waited: !!waited || now?.waited });
    }
    if (note !== undefined)
      this.patchState(id, (s) => {
        delete (s as { note?: string }).note;
      });
    rmSync(join(this.dir(id), "waited.json"), { force: true });
    if (due?.note !== undefined) this.replace(id, "rebase-due.json", JSON.stringify({ ...due, note: undefined }));
  }
  /** One of a task's JSON files, read at once. Missing, empty or unreadable counts as none. */
  private json<T extends object>(id: string, name: string): T | undefined {
    try {
      return JSON.parse(readFileSync(join(this.dir(id), name), "utf8")) ?? undefined;
    } catch {
      return undefined;
    }
  }
  /** The warning on a merged task that waits until you dismiss it, in its warning.md. Missing or unreadable counts as none. */
  warning(id: string): string | undefined {
    try {
      return readFileSync(join(this.dir(id), WARNING), "utf8");
    } catch {
      return undefined;
    }
  }
  /** Saves a task's warning, or with none, removes it. */
  saveWarning(id: string, text: string | undefined) {
    if (text === undefined) return rmSync(join(this.dir(id), WARNING), { force: true });
    this.replace(id, WARNING, text);
  }
  /** The issues the task's workers found outside it, oldest first. Missing or unreadable counts as none. */
  foundIssues(id: string): SavedIssue[] {
    const saved = this.json<SavedIssue[]>(id, FOUND_ISSUES);
    return Array.isArray(saved) ? saved : [];
  }
  saveFoundIssues(id: string, issues: SavedIssue[]) {
    this.replace(id, FOUND_ISSUES, JSON.stringify(issues, null, 2) + "\n");
  }
  /** What the user told a task's worker directly (ADR 0024), oldest first. Saved before it's sent. */
  workerMessages(id: string): WorkerMessage[] {
    try {
      const m = JSON.parse(readFileSync(join(this.dir(id), WORKER_MESSAGES), "utf8"));
      return Array.isArray(m) ? m : [];
    } catch {
      return [];
    }
  }
  /** Saves a message for the worker, unsent. Synchronous, so it's on disk before anything sends it. */
  addWorkerMessage(id: string, text: string): WorkerMessage {
    const all = this.workerMessages(id);
    const m: WorkerMessage = { id: `${id}-m${all.length + 1}`, at: Date.now(), text };
    this.replace(id, WORKER_MESSAGES, JSON.stringify([...all, m], null, 2) + "\n");
    return m;
  }
  /** Marks messages as sent to a worker. */
  markWorkerMessagesSent(id: string, ids: string[]) {
    const all = this.workerMessages(id);
    if (!all.some((m) => ids.includes(m.id) && !m.sent)) return;
    this.replace(
      id,
      WORKER_MESSAGES,
      JSON.stringify(
        all.map((m) => (ids.includes(m.id) ? { ...m, sent: true } : m)),
        null,
        2,
      ) + "\n",
    );
  }
  /** Adds token counts to the saved task at once, leaving the rest of it alone. False, saving nothing, when it can't be read. */
  keepTokens(id: string, counted: StageTokens): boolean {
    let saved: Task;
    try {
      saved = renamed(JSON.parse(readFileSync(join(this.dir(id), "task.json"), "utf8")));
    } catch {
      return false;
    }
    this.replace(
      id,
      "task.json",
      JSON.stringify({ ...saved, tokens: addTokens(saved.tokens, counted) }, null, 2) + "\n",
    );
    return true;
  }
  /** Written beside the file and renamed over it, so a load never reads half of one. */
  private replace(id: string, name: string, text: string) {
    mkdirSync(this.dir(id), { recursive: true });
    const file = join(this.dir(id), name);
    const tmp = `${file}.${process.pid}.${++saves}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }
  /** Adds one event to a task's thread. The file is the task's audit trail. */
  thread(id: string, e: ThreadEvent): Promise<void> {
    // One write at a time, so events land in the order they happened.
    const saved = this.saving.then(async () => {
      await mkdir(this.dir(id), { recursive: true });
      await appendFile(join(this.dir(id), "thread.jsonl"), JSON.stringify(e) + "\n");
    });
    this.saving = saved.catch(() => {});
    return saved;
  }
  private saving: Promise<void> = Promise.resolve();
  /** When you last had a task's thread open, in ms. */
  async saveSeen(id: string, at: number) {
    await this.write(id, "seen", String(at));
  }
  /** Every task's last-seen time, read back on launch. */
  async seen(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const t of await this.list()) {
      const n = Number(await this.read(t.id, "seen"));
      if (n > 0) out[t.id] = n;
    }
    return out;
  }
  /** Every task's thread, read back on launch. A line that won't parse is skipped. */
  async threads(): Promise<Record<string, ThreadEvent[]>> {
    const ids = await readdir(join(this.repo, ".orbit/state/tasks")).catch(() => [] as string[]);
    const out: Record<string, ThreadEvent[]> = {};
    for (const id of ids) {
      const text = await this.read(id, "thread.jsonl");
      if (!text) continue;
      out[id] = text.split("\n").flatMap((line) => {
        try {
          return line ? [JSON.parse(line) as ThreadEvent] : [];
        } catch {
          return [];
        }
      });
    }
    return out;
  }
  async event(id: string, e: Record<string, unknown>) {
    await mkdir(this.dir(id), { recursive: true });
    await appendFile(join(this.dir(id), "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
  }
}

/** A task's messages to its worker, saved in this file under the task's folder. */
export const WORKER_MESSAGES = "worker-messages.json";
export type WorkerMessage = {
  id: string;
  at: number;
  text: string /** The worker has been prompted with it. */;
  sent?: boolean;
};

/** The messages as a prompt section under a heading, or "" when there are none. */
export function workerMessagesSection(heading: string, messages: Pick<WorkerMessage, "text">[]): string {
  return messages.length
    ? `\n\n## ${heading}\n${messages.map((m) => "- " + m.text.replace(/\n/g, "\n  ")).join("\n")}`
    : "";
}
