import { $ } from "bun";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentKinds, agentLabel, effortOption, isAgent, roleRefusal, spec } from "../acp/agents.ts";
import { isPluginSkill, type PluginExec } from "../acp/plugins.ts";
import {
  filtersSkills,
  isChecksCall,
  liveModelName,
  loadsPlugins,
  skillFolders,
  skillProblem,
  toolCallWaitMs,
  type AgentEvent,
  type AgentKind,
  type AgentSession,
  type Image,
  type OfferedOption,
  type SessionOptions,
} from "../acp/session.ts";
import { RepeatWatch, type Repeat } from "./repeats.ts";
import type { Autonomy } from "../config/autonomy.ts";
import {
  instructionSkills,
  loadModelRules,
  loadPluginRules,
  loadSettings,
  loadSkillRules,
  loadSpecTemplate,
  modelSkills,
  modelSkillsLine,
  pluginSkillRefusal,
  pluginsFor,
  serversFor,
  skillsFor,
  skillsLine,
  taskLifecycle,
  taskSkills,
  type AgentRef,
  type ModelRule,
  type PluginRule,
  type SkillRole,
  type SkillRule,
  type TaskSkill,
  type TaskSkillRole,
  type McpRole,
  type RoleServer,
  type Settings,
  type Workflow,
  neverClash,
} from "../config/workflow.ts";
import { agentsRule, contributingRule } from "../contributing.ts";
import { isOwned } from "../guard/owned.ts";
import { cantOpen } from "../guard/owned-policy.ts";
import { seenRefused, TAKE_OUT } from "../guard/refusals.ts";
import { checkSandbox } from "../guard/sandbox.ts";
import type { Stage } from "../tui/theme.ts";
import * as git from "./git.ts";
import { Knowledge } from "../knowledge.ts";
import { log, logError } from "../log.ts";
import { timeStep } from "../starting.ts";
import { HOLD_MS, waitedFor, waitNote, type Machine, type Short } from "../machine.ts";
import { limitOf } from "../acp/limits.ts";
import {
  addAddedPaths,
  addedPathList,
  addedPathsNote,
  addWaiver,
  parseAddedPaths,
  parseOwnedPaths,
  parseWaivers,
  waiverList,
  checkSpec,
} from "./spec.ts";
import {
  Moves,
  type Holds,
  limitedNote,
  runIsIdle,
  slotless,
  MAX_ROUNDS,
  APPROVAL,
  allows,
  cardId,
  parseCardId,
  type Approval,
  type CardKind,
} from "./moves.ts";
import { HoldNotice } from "./hold-notice.ts";
import { CheckRuns, RUN_CHECKS_WAIT_MS, type CheckResult, type HandedOn } from "./checks.ts";
import {
  combine,
  trim,
  verdictText,
  checksText,
  latestVerdicts,
  saveWorkerSkills,
  stageFile,
  VERDICTS,
  workerSkills,
  workerSkillsText,
  type StageReview,
  type Verdict,
} from "./review.ts";
import {
  FallbackFailed,
  putPick,
  RETRY_OR_CHANGE,
  ReviewerSeats,
  sameRun,
  saveLimitHit,
  type Outcome,
  type ReviewerSeat,
  type Round,
  type RunsNow,
  type SeatSession,
} from "./reviewer-seat.ts";
import { Stages, type GrantContext, type Grant, type Handoff, type StageRole, type StageEvent } from "./stages.ts";
import { errorLines, failureOf } from "./failure.ts";
import type { Places } from "./places.ts";
import {
  askedNote,
  findSeat,
  isYes,
  offeredPick,
  parseAsk,
  pendingPick,
  pickQuestion,
  runText,
  savePendingPick,
  type AgentOffers,
  type PendingPick,
} from "./model-pick.ts";
import { parseProof, prove, proofLine, PROOF_FILE } from "./proof.ts";
import { outsideError, type Outside } from "./outside.ts";
import {
  buildStageAt,
  lifecycleOf,
  refName,
  reviewerKey,
  reviewerSeats,
  spent,
  workerKey,
  workerMessagesSection,
  type IdleWake,
  type Limited,
  type Running,
  type Task,
  type TaskStore,
  type WorkerMessage,
} from "./store.ts";
import type { Stage as LifecycleStage } from "../config/lifecycle.ts";
import {
  sentBack,
  type Actions,
  type Choice,
  type Happened,
  type Message,
  type PlanQuestion,
  type SentBack,
} from "./thread.ts";
import { haltRefusal } from "../halt/state.ts";
import { changedSource, SOURCE, syncBase, type Kept, type SkipReason } from "../merge/sync.ts";
import { runHooks, type HookEvent, type HookVars } from "../hooks.ts";
import { BOT_FILE, botPrompt, commentsText, parseBotRecord, type ReviewBot } from "../merge/bot.ts";
import { ghForge, type Forge, type ThreadComment } from "../merge/forge.ts";
import { isProtected } from "../merge/gate.ts";
import { MergeStage, STATE_CHECK_EVERY_MS, type MergeWork } from "../merge/stage.ts";
import { Rebase, type RebaseRejoin, type RebaseWorker } from "./rebase.ts";
import { CHECK_EVERY_MS } from "../behind.ts";
import { Paused, Reload, type CheckSet } from "./reload.ts";
import {
  wrapSession,
  type Job,
  type LiveEvent,
  type LiveSession,
  type ReviewFlow,
  type SeatRecord,
  type SpecFlow,
  type SpecReply,
  type StageSession,
  type StageSessionOptions,
  type StepFlow,
  type TurnRecord,
  type WorkerFlow,
} from "./live.ts";
import { isTuiTask, readShots, saveShots, shotLabel, NO_SHOTS } from "./shots.ts";
import { takePrDescription, templateLine } from "./pr-template.ts";
import { buildWalkthrough, takeWalkthrough } from "./walkthrough.ts";
const MCP_ROLE: Record<StageRole, McpRole> = {
  spec: "spec",
  research: "report",
  design: "report",
  implement: "worker",
  review: "reviewer",
};
export type { LiveEvent, LiveSession, StageSession, StageSessionOptions } from "./live.ts";

/** A message waiting on you in its task's thread. Its id is "<task>-<kind>-<unique>" (see cardId in moves.ts), and kind says what a decision does. from says who sent it. actions names what a, r and e do: [approve, reject, again]. */
/** waits: it joins Needs you with no signal while other work runs (a held PR at hands-off, or a review waiting for a usage limit). */
export type Card = {
  id: string;
  taskId: string;
  stage: Stage;
  from: string;
  title: string;
  summary: string;
  actions?: Actions;
  waits?: boolean;
  restored?: boolean;
};
export type FeedItem =
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      id: string;
      title: string;
      status?: string;
      toolKind?: string;
      locations?: { path: string; line?: number | null }[];
    };
/**
 * What the warning on a merged task says when your edits couldn't be put back. The files come first, so they show
 * while the dock is folded. The stash is found by its name, since another stash renumbers stash@{n}.
 */
export function heldWarning(base: string, { sha, message, files }: Kept): string {
  const one = files.length === 1;
  return [
    `${files.map((f) => `\`${f}\``).join(", ")} conflicted when put back, so ${one ? "it was" : "they were"} left as ${base} has ${one ? "it" : "them"}.`,
    `Your edits are kept in a git stash named "${message}".`,
    "To get them back, run:",
    "```command\n" +
      `git diff ${sha.slice(0, 12)}^1 ${sha.slice(0, 12)} -- ${files.map(shellWord).join(" ")} | git apply --3way` +
      "\n```",
    "Resolve any conflicts. Then find the stash's `stash@{n}` by its name with `git stash list`, and drop it:",
    "```sh\ngit stash drop 'stash@{n}'\n```",
    "If you don't want the edits, just drop the stash. Dismiss this warning when you're done.",
  ].join("\n\n");
}

/** An ask_user call's question with its options lettered a), b), c) under it. Throws on one with too little to ask. */
function questionText(question: string, options: string[]): string {
  if (!question.trim()) throw new Error("A question needs some text. Say what you need decided.");
  const choices = options.map((o) => o.trim()).filter(Boolean);
  if (choices.length < 2) throw new Error("options needs at least two choices. Send each as its own string.");
  return `${question.trim()}\n${choices.map((o, i) => `${String.fromCharCode(97 + i)}) ${o}`).join("\n")}`;
}

export type Listener = {
  task(t: Task): void;
  card(c: Card): void;
  /** The brief the orchestrator gave a new task, the first thing in its thread, with the skills it gave the task. */
  brief?(taskId: string, text: string, skills?: TaskSkill[]): void;
  /** A line in a task's thread, such as a round that escalated to a stronger agent. stage is the task's stage now. what is what happened, a plain note when left out. */
  thread?(taskId: string, text: string, stage: Stage, what?: Happened): void;
  /** A stage agent's hand-in or progress line, for its task's thread. */
  report?(taskId: string, event: StageEvent): void;
  /** The worker's answer to the user's message (hands-on), for the task's thread. The hook shows it and saves it. With none, the engine only saves it. */
  said?(taskId: string, text: string): void;
  feed(taskId: string, item: FeedItem): void;
  /** The orchestrator's question about the plan, with no task: it waits in the chat until you answer it. */
  plan?(question: PlanQuestion): void;
  /** The orchestrator closed its plan question with no answer from you. reason is what you're told. */
  planClosed?(reason: string): void;
  /** tone marks an outcome in the chat: good (passed review, merged) or bad (blocked, failed). */
  notice(text: string, tone?: "good" | "bad"): void;
  /** A merge changed the running Orbit's own source, so it should reload, as /reload does. */
  reload?(): void;
  /**
   * The orchestrator or Orbit dealt with a task, so anything waiting on you about it is answered. The orchestrator did,
   * unless `by` says Orbit. `text` goes in the thread. The chat says `chat` instead, or nothing when a notice already does.
   * `what` marks a send-back.
   */
  answered?(taskId: string, text: string, by?: "orbit", chat?: string | false, what?: SentBack): void;
  /**
   * Something the orchestrator should know. With wake, Orbit starts a turn so it hears now, like after a task
   * stops: blocked or waiting on the user. Without, it hears at the start of its next turn, like after one ends. taskId is
   * the task the news is about, so the orchestrator's answer can go in that task's thread. hold names the spec hold the
   * news hands over, so the turn that hears it hands back only that hold. stopped names a stopped task handed to the
   * orchestrator first, so the turn that hears it posts the card if the task is still stopped.
   */
  update?(text: string, wake?: boolean, taskId?: string, hold?: string, stopped?: string): void;
  /** A task ended or stopped and the run is idle, so the orchestrator is told, if no prompt has said so yet. idleNow() has what to say. */
  idle?(): void;
  /** At hands-off, the orchestrator has a stopped task first (on) until its turn ends (off). The task isn't in Needs you meanwhile. */
  delegated?(taskId: string, on: boolean): void;
};
/** What a resumed session is told when a restart cut its turn off. The step's own prompt follows it. */
const CARRY_ON = "Orbit restarted during your last turn. Carry on from where you were.";

export type StartAgent = (opts: SessionOptions) => Promise<AgentSession>;

/** What the spec agent works from when its session starts. */
const specPrompt = (task: Task, brief: string, template: string) =>
  `# Task ${task.id}: ${task.title}\n\n## Brief\n${brief}\n\nRough owned paths: ${task.owned.join(", ")}\n\n## Spec template\n${template}\n\nWhen the spec is ready, call submit_spec with it. Reply with nothing else.`;

const STEP_PROMPTS = {
  research:
    "You are researching a task before anyone designs or builds it. You can't edit files. Read the repo and write notes: the files that matter, with paths and line ranges, how they work today, and anything that could trip the build. Search the knowledge_search tool first: earlier notes may already cover it. Finish by calling submit_report with { report }. Orbit reads nothing you say. If you can't go on, call report_blocked with { reason } instead.",
  design:
    "You are designing how a task will be built, before anyone builds it. You can't edit files. Using the spec and research, write a design: what changes in which files, in what order, and the tests to add. Search the knowledge_search tool first for findings and decisions that apply. Finish by calling submit_report with { report }. Orbit reads nothing you say. If you can't go on, call report_blocked with { reason } instead.",
};

/** What a report stage with no prompt of its own is told. */
const REPORT_PROMPT = (name: string) =>
  `You are writing the ${name} report on a task, for the stages after yours and for the user. You can't edit files. Read the spec, the repo and any earlier reports, and do what your instructions ask. Search the knowledge_search tool first for findings and decisions that apply. Finish by calling submit_report with { report }. Orbit reads nothing you say. If you can't go on, call report_blocked with { reason } instead.`;
const stepPrompt = (name: string) =>
  name === "research" || name === "design" ? STEP_PROMPTS[name] : REPORT_PROMPT(name);

/** A spec or report stage: one agent, read-only. */
type ReadStage = Extract<LifecycleStage, { kind: "spec" | "report" }>;
type BuildStage = Extract<LifecycleStage, { kind: "build" }>;
type ReviewStage = Extract<LifecycleStage, { kind: "review" }>;

/** The skills role each stage role's session counts as: research and design are reports, and a worker also fixes review findings. */
const SKILL_ROLE: Record<StageRole, TaskSkillRole> = {
  spec: "spec",
  research: "report",
  design: "report",
  implement: "worker",
  review: "reviewer",
};

/** What each agent does with the repo's ADRs, added to its instructions when the config names their folder. */
const ADR_RULES = {
  spec: (dir: string) =>
    `When the task goes against an ADR or makes a decision that needs one, the spec says to write a new ADR in \`${dir}\`: put \`${dir}\` in the owned paths and add an acceptance criterion for the new ADR. You can't edit files, so the worker writes it.`,
  design: (dir: string) =>
    `When the task goes against an ADR or makes a decision that needs one, your design includes the new ADR to write in \`${dir}\`.`,
  reviewer: (dir: string) => `When the change goes against an ADR and adds no new one in \`${dir}\`, ask for changes.`,
};
const adrRule = (role: keyof typeof ADR_RULES, dir?: string) =>
  dir
    ? `This repo keeps its ADRs in \`${dir}\`. Read the ADRs that bear on the task before you go against one. ${ADR_RULES[role](dir)}`
    : undefined;

/** A session Orbit prompts for a stage. watch is set for a read-only one: Orbit checks afterwards that it left cwd alone. checkout marks the user's own, where nothing is put back. */
type Seat = {
  session: AgentSession;
  grant: Grant;
  text: string /** Where this turn sits in its step, saved with it. */;
  flow?: TurnRecord["flow"] /** A turn from before a reload, taken in place of the next prompt. */;
  join?: Join;
  watch?: {
    cwd: string;
    checkout?: boolean;
  } /** What Orbit refused this turn, such as a command in a read-only session. */;
  denied?: string[] /** What the sandbox refused its session so far, and how to allow it. */;
  refused?: string;
};
/** deliver: a message the user sends the worker during the turn goes in a prompt after it, and the turn's hand-in is set aside. unchanged: says whether the turn changed no files, which then owes no hand-in. carries: the prompt holds the task's owed job, so the saved one is cleared as it goes out. */
type HandoffOptions = { deliver?: boolean; unchanged?: () => Promise<boolean>; carries?: boolean };
/** A turn from before a reload. unsent: its prompt never went out, so it goes now. Otherwise run waits for its end. */
type Join = {
  attempt: number;
  before?: TurnRecord["before"];
  unsent?: {
    text: string;
    images?: Image[];
  } /** The hand-in of a turn whose checks were stopped: nothing is sent or waited for. */;
  kept?: Handoff;
  run: () => Promise<void>;
};
/** stage: the build stage this worker runs. */
type Worker = Seat & {
  stage: string;
  agent: AgentKind;
  extra: string[] /** The turn in progress carries the user's messages, so the worker's text is its answer. */;
  answers?: boolean;
};
/** A task whose step was part way through at a reload, and how to carry it on. */
/** A stage session's repeat watch. nudge or stop is set when a count hits its threshold. cancel is set while a turn runs. */
type Loop = { watch: RepeatWatch; stage: string; nudge?: Repeat; stop?: Repeat; cancel?: () => Promise<void> };
type Rejoin = { task: Task; start: () => void };

/** What the worker said when it reported that the sandbox stopped it, and what Orbit saw its session refused, or "". */
type SandboxClaim = { reason: string; seen: string };
/** A stage agent called report_blocked: it can't go on. The task blocks with its reason. sandbox: set when a worker says the sandbox stopped it. */
class StageBlocked extends Error {
  constructor(
    message: string,
    readonly sandbox?: SandboxClaim,
  ) {
    super(message);
  }
}
/** The error for a report_blocked hand-in. */
const stageBlocked = (who: string, w: Seat, { reason, stoppedBySandbox }: Extract<Handoff, { kind: "blocked" }>) =>
  new StageBlocked(
    `The ${who} can't go on: ${trim(blockedReason(reason, w.refused), 1000)}`,
    stoppedBySandbox ? { reason, seen: seenRefused(w.refused) } : undefined,
  );
/** How each error that stops a task because its checks still fail starts, a rebase's (rebase.ts) included. */
const CHECKS_STILL_FAIL = /^(Checks|The [^:\n]* checks) still fail after /;
/** What a yes to Orbit's question about the sandbox allows. It comes first there, as the dock folds what's long. */
const YES_ALLOWS = "Yes runs this repo's workers and checks without the sandbox. Reviewers stay in it.";
/** What the worker that takes over after a yes is told. */
const LEFT_SANDBOX =
  "The user turned the sandbox off for this repo's workers, so you and Orbit's checks run outside it. An earlier session on this task stopped because of the sandbox. Its work is in this worktree, so carry on from it.";
/** A spec flow was about to start or prompt an agent for a task that's no longer its own to draft. */
class StoodDown extends Error {}
/** A stage agent ended its turn, and then its reminder's turn, without calling its tool. */
class NoSubmission extends Error {}
/** The nudge a repeating agent hears in place of a reminder. */
const nudgeText = (r: Repeat, tool: string) =>
  `You have made the same tool call ${r.count} times: "${r.title}". Orbit interrupted your turn. Try something else, then finish with ${tool} as usual.`;

/** Shortens a token count: 45k, 1.2M. */
const short = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));

/** Whether a check passed, and what it printed. */
type CheckRun = git.CheckRun;

/** How a worker reads a check's result, from run_checks or after a hand-in. */
const checkText = (r: CheckResult) =>
  `\`${r.cmd}\` ${r.ok ? "passed" : "failed"}:\n${r.output}${r.refused ? `\n${r.refused}` : ""}`;
/** Why an agent stopped, with what the sandbox refused it in front, because a long reason is cut short. */
const blockedReason = (reason: string, refused?: string) => (refused ? `${refused} Its reason: ${reason}` : reason);

/** A file name safe to paste into a shell. */
const shellWord = (f: string) => (/^[\w@%+=:,./-]+$/.test(f) ? f : `'${f.replace(/'/g, `'\\''`)}'`);

/** A task or the run hit its token budget. */
export class BudgetError extends Error {}
/** worktreeSetup failed. */
export class SetupError extends Error {}
/** A task's stage has nobody to go to until a usage limit resets, so the task waits. */
class LimitWait extends Error {
  constructor(readonly limited: Limited) {
    super(limitedNote(limited));
  }
}
/** A task needs a new session for a worker or reviewer whose model the user is being asked about, so it waits for the answer. */
class PickWait extends Error {
  constructor(who: string) {
    super(askedNote(who));
  }
}
/** An error no move can clear, so the task's card goes to you at once at every level: a spent budget, a usage limit, a failed worktreeSetup. */
const unclearable = (e: unknown) =>
  e instanceof BudgetError ||
  e instanceof SetupError ||
  (e instanceof FallbackFailed && e.final) ||
  limitOf(e) !== undefined;

export { MAX_ROUNDS };

/** How a thread line about a pick starts. */
const MODEL_CHANGED = "Model changed: ";
/** How long a live session gets to take a new model or effort. */
const SWITCH_MS = 20_000;

/** One of a task's workers or reviewers. key: where its pick is kept. label: its session's name. ref: what it runs with no pick. */
type TaskSeat = {
  key: string;
  role: "implement" | "review";
  stage: BuildStage | ReviewStage;
  label: string;
  ref: AgentRef;
  open: boolean;
  name: string;
  who: string;
};
/** A worker or reviewer whose model you can change. name: its row. who: it in a sentence. next: a pick that waits for its next session. options: its live session's. refused: why an agent can't take it. */
export type OpenAgent = {
  key: string;
  name: string;
  who: string;
  now: AgentRef;
  next?: AgentRef;
  options?: OfferedOption[];
  refused: Partial<Record<AgentKind, string>>;
};

/** Of what several reviewers wait for, the one that comes last: the review needs every reviewer. */
const lastDue = (waits: Limited[]): Limited | undefined => waits.toSorted((a, b) => b.until - a.until)[0];
const modelOption = (options?: OfferedOption[]) =>
  options?.find((o) => o.id === "model") ?? options?.find((o) => o.category === "model");

/** Why this agent's guard rules out a role, or undefined when it covers it. */
export function guardRefusal(
  kind: AgentKind,
  role: "implement" | "review" | "orchestrator" | "helper",
): string | undefined {
  const { label, guard } = spec(kind);
  if (guard.covers === "none")
    return `${label} can't be kept in bounds, so it can't run ${{ implement: "a worker", review: "a reviewer", orchestrator: "the orchestrator", helper: "a helper" }[role]}.`;
  return roleRefusal(kind, role);
}

/** The wait before each retry of an outside error. Once they're used up, the task blocks. */
const RETRY_WAITS = [30_000, 60_000, 120_000];

/** The longest the queue sleeps before it looks at the tasks waiting for a usage limit again. A timer stops while the machine sleeps, so a long one would come late. */
const LIMIT_POLL = 60_000;
/** How often the queue looks for a free shared place while a task waits for one, and after an error reading or saving them. */
const PLACE_POLL = 1_000;
const PLACE_ERROR_POLL = 30_000;

/** The waits between checks that a merged task's branch has left origin: about a minute in all. */
const GONE_WAITS = [5_000, 10_000, 20_000, 30_000];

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

/** The task file there until a worker's turn is checked: what was uncommitted outside its owned paths before it. */
const TURN = "turn.json";
/** The task's file that says its next build only runs the checks. It holds the title of the stop. */
const RECHECK = "recheck";
/** The task file with a run_checks the next Orbit has a use for (CheckRuns.toHandOn), from a config change's reload until the next Orbit has read it. */
const CHECKS_RAN = "checks-ran.json";
/** What a finished task's worktree was kept for: a hash of its uncommitted changes. The clear-up leaves it alone while they're the same. */
const WORKTREE_KEPT = "worktree-kept";
/** The task file naming the done checks the last build left failing, because they fail on its base commit too. */
const BROKEN = "base-broken.json";
/** The task file there until the worktreeSetup commands have all passed. */
const SETUP = "setup-pending";
/** The task file there while a small task's brief is checked as its spec. It stays when a reload stops the checks. */
const FROM_BRIEF = "brief-check";
/** The task file there from a lifecycle switch until the new spec stage's draft passes: the draft it works from, and a reply that draft didn't have yet. */
const SWITCHED = "switched.json";
/** The task file that says the orchestrator holds the spec draft, to approve it or send it back. Empty once it doesn't. */
const HELD = "spec-held";
let holds = 0;
/** The task file there once the user has replied about the spec: from then on the spec is theirs. */
const SPEC_USER = "spec-user";
type Switched = { draft?: string; reply?: string };
/** The task file there while a sent back or retried build still owes a rebase: the branch it goes onto, once it starts. */
const DUE = "rebase-due.json";
/** The task file there from a review's fix round until review starts again, from the first review stage. */
const REFIX = "review-again";
/** The task file naming the build stages the task has moved on from, so a rerun of the reviews doesn't build them again. */
const BUILT = "built.json";
/** from: the task's base before the rebase, so one a reload cut off still knows the rebase moved it. */
type Due = { branch?: string; from?: string };
/** Why a task waits when only workers.maxAcrossRepos holds it back. */
const sharedNote = (max: number) =>
  `Waiting for the limit shared by your open Orbits. It lets ${max} ${max === 1 ? "task" : "tasks"} run at once.`;
/** What a worker that takes over after a usage limit is told. */
const TAKES_OVER =
  "A worker started on this task, then ran out of quota. Its work is in this worktree, so carry on from it.";
const fromOrchestrator = (note?: string) => (note ? `\n\n## From the orchestrator\n${note}` : "");

export class Engine {
  private workers = new Map<string, Worker>();
  /** Report sessions taken over from before a reload, until their stage runs. */
  private steps = new Map<string, Seat>();
  /** The merge stage: from committed work to a merged, held or blocked PR. */
  private readonly mergeStage: MergeStage;
  /** A task's worker-resolved rebase, and what it resolved outside the owned paths. */
  private readonly rebases: Rebase;
  /** Tasks in a build's rebase now. One that fails while Orbit closes still blocks, saying why. */
  private rebasingBuild = new Set<string>();
  /** Stops the check for held PRs' bases moving. */
  private unwatch: () => void;
  private readonly watchHeld: () => () => void;
  /** Set once resume() has restored the saved tasks. */
  private resumed = false;
  /** Tasks created before that. Their steps are under way here, so restore() must not take them for ones the last run left. */
  private created = new Set<string>();
  /** The tasks that had finished before this run, for sweep(). One that finishes during it is cleared up as it does. */
  private finishedBefore?: Set<string>;
  /** Tasks whose step stopped at its next prompt while draining, and retries that came due then. undrain() carries them on. */
  private paused = new Set<string>();
  private retryHeld = new Map<string, Stage>();
  /** Build stages whose fix rounds run on their escalate agent, as "<task> <stage>". */
  private escalated = new Set<string>();
  private base = new Map<string, string>();
  /** Tasks holding a worker slot, from the start of build until they finish, block or need you. */
  private active = new Set<string>();
  /** Set while resume() runs. pump() waits for it, so nothing starts before the tasks under way have their slots back. */
  private resuming?: PromiseWithResolvers<void>;
  /** Tasks resume() queued again because their worker is gone. They start before tasks that were only queued. */
  private carriedOn = new Set<string>();
  private runStopped = false;
  /** The last budget read from a config that parsed, and the parse error already posted, if any. */
  private lastBudget: Settings["budget"] = {};
  private agents = new WeakMap<Grant, AgentKind>();
  private metered = new WeakSet<Grant>();
  /** What each stage session has repeated, so its turn can be nudged or stopped (src/tasks/repeats.ts). */
  private loops = new WeakMap<Grant, Loop>();
  private warnedUnmetered = new Set<AgentKind>();
  private configError?: string;
  private pumping: Promise<void> = Promise.resolve();
  /** The retries of outside errors a task's stage has had. timer is set while one waits. In memory, so a restart starts again. */
  private retries = new Map<string, { tries: number; timer?: ReturnType<typeof setTimeout> }>();
  /** What each task's turn in hand is for. When the turn has to be given again, it's saved as the task's next job. */
  private unfinished = new Map<string, Job>();
  /** Tasks you retried while their worker or spec agent waited: it's tried whatever limit is on record. */
  private forced = new Set<string>();
  /** Tasks that waited for a usage limit, until their next worker is told of the work already there. */
  private pickingUp = new Set<string>();
  /** Wakes the queue when the first task that waits for a usage limit is due. pump() sets it. */
  private limitTimer?: ReturnType<typeof setTimeout>;
  /** Looks for a free shared place while a task waits for one. Another Orbit gives one back without telling this one. */
  private placeTimer?: ReturnType<typeof setTimeout>;
  /** Since when low memory has held the queue, and when it last let one task start anyway, by the machine's clock. */
  private heldSince?: number;
  private forcedAt?: number;
  /** Stops looking for memory to free up. Set while low memory holds a task. */
  private unwatchMemory?: () => void;
  /** Tells the user when work has been held for a while. Set only when work waits for the machine. */
  private holdNotice?: HoldNotice;
  /** Stops looking for the machine to go quiet. Set while a task could start as an extra. */
  private unwatchQuiet?: () => void;
  /** The spec agent's session for each task still in spec, kept open so the user's replies reach the same agent. */
  private specs = new Map<string, Seat>();
  /** The draft on each task's newest spec card. A revision overwrites spec.md to check it, so a decision puts this back. */
  private drafts = new Map<string, string>();
  /** The copy of each task its latest spec flow works on. None from a switch until the new spec stage starts. */
  private specRuns = new Map<string, Task>();
  /** Every copy a spec flow has worked on. One that's no longer in specRuns was replaced. */
  private specFlows = new WeakSet<Task>();
  /** The user's reply the spec agent is revising the draft for, until a draft passes. */
  private revising = new Map<string, string>();
  /** Each task's newest spec card, and the cards a switch withdrew. */
  private specCards = new Map<string, string>();
  private withdrawn = new Set<string>();
  /** What's in line to move each task on from spec, so a switch and an approval never cross. */
  private specTurns = new Map<string, Promise<unknown>>();
  /** Tasks whose worker is in a turn Orbit sent, which delivers a message that arrives meanwhile when it ends. */
  private turning = new Set<string>();
  /** Tasks a message to the worker is starting a turn for. */
  private messaging = new Set<string>();
  /** Each task's reviewers: their sessions, and who judges for them. */
  private readonly reviewers: ReviewerSeats;
  /** Each task's latest run_checks, which a hand-in with no change since reuses. */
  private readonly checkRuns: CheckRuns;
  /** The set of checks each flow is in, by the flow's own copy of its task: a flow that replaces another has one of its own. */
  private checkSets = new Map<Task, CheckSet>();
  /** Each task's last hand-in, as the turn record to put back if a handover stops its checks (owed). */
  private handedIn = new Map<string, { seat: string; turn: TurnRecord }>();
  /** The handover in progress or done. A stopped run_checks is answered once it resolves. */
  private handing?: Promise<void>;
  /** Every open stage agent session's way to hand in its work. The MCP server finds the caller's here. */
  readonly stages = new Stages();
  /** Every change to a task goes through here. Tests await a task's next state with moves.next. */
  readonly moves: Moves;
  /** The top-level skills: entries of the config files, read each time a session starts. Only tests set it. */
  skillRules: () => SkillRule[] = () => loadSkillRules(this.repo);
  /** The top-level modelSkills: entries, read the same way. Only tests set it. */
  modelRules: () => ModelRule[] = () => loadModelRules(this.repo);
  /** The top-level plugins: entries of the config files, read each time a session starts. Only tests set it. */
  pluginRules: () => PluginRule[] = () => loadPluginRules(this.repo);
  /** Asks Claude Code for its plugins. Only tests set it. */
  pluginExec?: PluginExec;
  /** The autonomy level now. The runtime reads the config each time. Unset, balanced. */
  autonomy: () => Autonomy = () => "balanced";
  /** What an agent offers to pick: from its live session's options when given, else from a probe. The runtime sets it. Unset, no model can be proposed. */
  offers?: (agent: AgentKind, options?: OfferedOption[]) => Promise<AgentOffers>;
  /** Adds the repo to reposWithoutWorkerSandbox in the user's personal config, and throws with why when it can't. The runtime sets it. Unset, Orbit never asks to turn the sandbox off. */
  takeOutWorkers?: () => void;
  /** Whether this repo's workers and checks run outside the sandbox. A yes to Orbit's question turns it true with no reload. */
  get workersOutside(): boolean {
    return !!this.limits.withoutWorkerSandbox;
  }

  constructor(
    private repo: string,
    private workflow: Workflow,
    private store: TaskStore,
    private startAgent: StartAgent,
    private on: Listener,
    /** adr: the folder the repo keeps its ADRs in, if the config names one. */
    private prompts: { worker: string; reviewer: string; spec?: string; adr?: string },
    private limits: {
      workers: number /** Whether a worker that would sit idle takes a task that shares owned paths with a running one (settings.workers.startOverlappingTasks). Unset is false. */;
      startOverlappingTasks?: boolean;
      checkMinutes?: number;
      checkSlots?: number /** Whether the user turned the sandbox off for this repo's workers and checks (settings.reposWithoutWorkerSandbox). */;
      withoutWorkerSandbox?: boolean /** The places shared with every other open Orbit (workers.maxAcrossRepos or maxAcrossReposWhenQuiet). Unset, this Orbit goes by its own limits. */;
      places?: Places /** What says the machine is short of memory or CPU (settings.holdNewWorkWhenMachineBusy). Unset, nothing waits for it. */;
      machine?: Machine /** What says the machine is quiet (settings.workers.maxAcrossReposWhenQuiet, which places holds). Unset, no extra task starts. */;
      quiet?: Machine;
      budget?: Settings["budget"];
      checkWait?: { total: number; every: number } /** How often held PRs' bases are checked. Only tests set it. */;
      heldEvery?: number /** How often waiting PRs' states are checked. Only tests set it. */;
      stateEvery?: number /** How long one run_checks call waits. Only tests set it. */;
      runChecksWait?: number /** Each agent kind's tool-call limit. Only tests set it. */;
      toolCallWait?: (agent: AgentKind) => number;
      retryWaits?: number[] /** The waits between checks that a merged branch left origin. Only tests set it. */;
      goneWaits?: number[] /** The shortest wait before a limited agent is tried again. Only tests set it. */;
      limitGap?: number /** The user's MCP servers by role (settings.allServers). Every stage session gets those for its role. */;
      mcpServers?: RoleServer[];
    } = { workers: 3 },
    /** How Orbit opens, readies and merges PRs. Tests pass a fake. */
    private forge: Forge = ghForge,
    /** The running Orbit's src/ folder. A merge that changes it reloads Orbit. Tests point it into their repo. */
    private source: string = SOURCE,
    /** Every unit of work in flight, for a reload. The runtime passes its own, so the orchestrator's turns count too. */
    readonly reload: Reload = new Reload(),
  ) {
    git.setCheckSlots(
      limits.checkSlots ?? git.CHECK_SLOTS,
      limits.places?.max === undefined ? undefined : limits.places,
      limits.machine,
    );
    // While nothing may start, freeing up memory or CPU starts nothing.
    if (limits.machine)
      this.holdNotice = new HoldNotice(
        limits.machine,
        (text) => on.notice(text),
        (id, held) => {
          if (this.reload.draining || this.reload.closing || haltRefusal(repo)) return false;
          const status = store.current(id)?.status;
          return held === "task" ? status === "queued" : status !== "done" && status !== "dropped";
        },
      );
    // A done or dropped task's sessions are never resumed, so their saved IDs go, even when Orbit is quitting. It has no next turn either.
    const forgetEnded = (t: Task) => {
      if (t.status !== "done" && t.status !== "dropped") return;
      store.patchState(t.id, (s) => {
        for (const seat of Object.values(s.seats ?? {})) delete seat.sessionId;
      });
      store.clearNextJob(t.id);
    };
    // A PR's checks can be read between a task's save and it being shown, so the newest reading goes on last.
    this.moves = new Moves({
      repo,
      store,
      on: {
        ...on,
        task: (t) => {
          forgetEnded(t);
          on.task(store.withPrChecks(t));
        },
      },
      forge,
      cleanUp: (t) => this.cleanUp(t),
      level: () => this.autonomy(),
    });
    this.rebases = new Rebase({
      store,
      moves: this.moves,
      on,
      worker: this.rebaseWorker(),
      maxRounds: MAX_ROUNDS,
      widen: (task, files) => this.widen(task, files),
      checks: {
        run: (task, extra) => {
          this.base.set(task.id, task.base!);
          return this.owed(task, () => this.check(task, extra, undefined, this.builtChecks(task)));
        },
        commit: (task, extra) => this.commit(task, extra),
      },
      reload: this.reload,
    });
    this.reviewers = new ReviewerSeats({
      store,
      reload: this.reload,
      now: () => Date.now(),
      limitGap: limits.limitGap,
      stopped: async (id) => this.reload.closing || !!haltRefusal(repo) || (await store.load(id))?.status === "dropped",
      asked: (id, key) => !!this.askedPick(id, key),
      settle: (task) => this.settle(task),
      overBudget: (e) => e instanceof BudgetError,
      retriesLeft: (id) => this.retriesLeft(id),
      feed: (id, item) => on.feed(id, item),
      say: (task, text) => this.threadLine(task, text),
    });
    this.mergeStage = new MergeStage({
      repo,
      store,
      moves: this.moves,
      forge,
      workflow,
      on,
      checkWait: limits.checkWait,
      rebase: this.rebases,
      work: this.mergeWork(),
      reload: this.reload,
    });
    const allowed = () => !haltRefusal(repo);
    this.watchHeld = () => {
      const bases = this.mergeStage.watch(limits.heldEvery ?? CHECK_EVERY_MS, allowed);
      // Not before resume(): it restores cards from a list read earlier, so it could put back the card of a task just done.
      const states = this.resumed
        ? this.mergeStage.watchStates(limits.stateEvery ?? STATE_CHECK_EVERY_MS, allowed)
        : undefined;
      return () => {
        bases();
        states?.();
      };
    };
    this.unwatch = this.watchHeld();
    this.checkRuns = new CheckRuns(
      limits.checkMinutes,
      this.reload.checkSignal,
      (id, what) => this.showCheckWait(id, what),
      (id) => this.checkBuild(id),
      (id) => this.reload.checkSet(id),
    );
    this.stages.onChecks = (id) => this.runChecks(id);
    this.stages.onProgress = (id, event) => this.on.report?.(id, event);
    this.stages.onHandoff = (grant, got) =>
      this.store.patchState(grant.task, (s) => {
        const turn = s.seats?.[grant.session]?.turn;
        if (turn) turn.got = got;
      });
    // Every session is tracked, so orbit halt can stop them all.
    const start = this.startAgent;
    this.startAgent = async (o) => {
      const s = await start(o);
      this.live.add(s);
      return wrapSession(s, {
        close: () => {
          this.live.delete(s);
          s.close();
        },
      });
    };
  }

  /**
   * Changes fields of the saved task, as Moves.change() does. A spec flow's change is refused once the flow was
   * replaced or the task has left spec, whichever step of the flow makes it.
   */
  private change(
    task: Task,
    fields: Partial<Task> | ((saved: Task) => Partial<Task>),
    holds?: Holds,
  ): Promise<boolean> {
    return this.moves.change(task, fields, (saved) => this.expects(task)(saved) && (!holds || holds(saved)));
  }

  /** What every change made with this copy expects of the saved task. Only a spec flow's copy expects anything. */
  private expects(task: Task): Holds {
    return (saved) => !this.specFlows.has(task) || (!this.replaced(task) && saved.stage === "spec");
  }

  /** A spec flow starts on this copy, in place of any before it. */
  private startSpecRun(task: Task) {
    this.specFlows.add(task);
    this.specRuns.set(task.id, task);
  }

  /** Whether the spec flow on this copy was replaced, as by a lifecycle switch. The saved task can't say: it's at spec again, maybe on the same lifecycle. */
  private replaced(task: Task): boolean {
    return this.specFlows.has(task) && this.specRuns.get(task.id) !== task;
  }

  /**
   * Whether the spec flow on this copy has to stop: it was replaced, or the task was dropped or has left spec. From then
   * on it saves nothing, posts nothing and prompts no agent. Once true, it stays true. Never for another flow's copy.
   */
  private stoodDown(task: Task): boolean {
    if (!this.specFlows.has(task)) return false;
    const saved = this.store.current(task.id);
    return this.replaced(task) || (!!saved && (saved.status === "dropped" || saved.stage !== "spec"));
  }

  /** The task's owned paths as they're saved now. A rename on main can change them during the task's own work. */
  private ownedNow(task: Task): string[] {
    return this.store.current(task.id)?.owned ?? task.owned;
  }

  /** The stages the task walks: the list it started with. */
  private stagesOf(task: Task): LifecycleStage[] {
    return lifecycleOf(task, this.workflow);
  }

  /** Where the task is in its list: the stage task.step names, else the first after spec. */
  private at(task: Task): number {
    return Math.max(
      1,
      this.stagesOf(task).findIndex((s) => s.name === task.step),
    );
  }

  private specStage(task: Task): ReadStage {
    return this.stagesOf(task)[0] as ReadStage;
  }

  /** The build stage whose worker acts for the task now: the one it's on, else the nearest before it. */
  private buildStageOf(task: Task): BuildStage {
    return buildStageAt(this.stagesOf(task), this.at(task));
  }

  /** Whether the task is on a review stage. */
  private atReviewStage(task: Task): boolean {
    return this.stagesOf(task).some((s) => s.name === task.step && s.kind === "review");
  }

  private reviewStages(task: Task): ReviewStage[] {
    return this.stagesOf(task).filter((s): s is ReviewStage => s.kind === "review");
  }

  /** The review stage the task is on, else the first. */
  private reviewStage(task: Task): ReviewStage {
    const all = this.reviewStages(task);
    return all.find((s) => s.name === task.step) ?? all[0]!;
  }

  /** A stage's record. With one review stage, a task from an older Orbit has only the list of them all. */
  private async stageReview(task: Task, name: string): Promise<StageReview> {
    const saved = await this.store.read(task.id, stageFile(name));
    if (saved) return JSON.parse(saved);
    return { verdicts: this.reviewStages(task).length === 1 ? await latestVerdicts(this.store, task.id) : [] };
  }

  /** Saves a stage's record, then every stage's latest verdicts as one list. */
  private async saveReview(task: Task, name: string, patch: Partial<StageReview>) {
    await this.store.write(
      task.id,
      stageFile(name),
      JSON.stringify({ ...(await this.stageReview(task, name)), ...patch }, null, 2),
    );
    const all: Verdict[] = [];
    for (const s of this.reviewStages(task)) all.push(...(await this.stageReview(task, s.name)).verdicts);
    await this.store.write(task.id, VERDICTS, JSON.stringify(all, null, 2));
  }

  /** Times this stage has judged the task. With one review stage, that's the task's own count. */
  private async reviewsOf(task: Task, name: string): Promise<number> {
    return this.reviewStages(task).length > 1
      ? ((await this.stageReview(task, name)).reviews ?? 0)
      : (task.reviews ?? 0);
  }

  /** Saves the task's risk, the highest across the review stages, and why any of them leaves its PR held. */
  private async judged(task: Task): Promise<{ verdicts: Verdict[]; risk?: Verdict["risk"] }> {
    const verdicts = await latestVerdicts(this.store, task.id);
    const held: string[] = [];
    for (const s of this.reviewStages(task)) held.push((await this.stageReview(task, s.name)).held ?? "");
    const overruled = held.filter(Boolean).join("; ") || undefined;
    const risk = verdicts.length ? combine(verdicts).risk : overruled ? "high" : undefined;
    await this.change(task, { risk, overruled });
    return { verdicts, risk };
  }

  /** Build stages' own checks, each listed once. before: only the stages before this place in the list. */
  private ownChecks(task: Task, before?: number): string[] {
    return [
      ...new Set(
        this.stagesOf(task)
          .slice(0, before)
          .flatMap((s) => (s.kind === "build" ? s.checks : [])),
      ),
    ];
  }

  /** The build checks a rebase must still pass: every one at merge, else those of the build stages already passed. */
  private builtChecks(task: Task): string[] {
    return this.ownChecks(task, task.stage === "merge" ? undefined : this.at(task));
  }

  private live = new Set<AgentSession>();
  /** After a full restart: each task's seats whose agent sessions can be resumed, by seat name. Each is used once, by the first session that starts for it. */
  private resumable = new Map<string, Map<string, SeatRecord>>();
  /** Resumed sessions whose turn was cut off by the restart: their next prompt says so. */
  private carryOn = new WeakSet<Grant>();
  /** Orbit is quitting: sessions close, but their saved IDs stay for the restart. */
  private quitting = false;
  /** Hooks run one at a time, the default postMerge included, so two syncs can't fight over git's index. */
  private hooking: Promise<unknown> = Promise.resolve();

  /** orbit halt was run: every agent stops. Their tasks block with a note saying why, and nothing starts or merges until it's lifted. */
  halt() {
    log("engine", "halt_stop_agents", { sessions: this.live.size });
    for (const s of [...this.live]) s.close();
    // A task waiting to retry has no session to close, so it's stopped here.
    for (const [id, r] of this.retries) {
      if (!r.timer) continue;
      clearTimeout(r.timer);
      void this.store
        .load(id)
        .then((t) =>
          t?.status === "working" ? this.blocked(t, "Stopped while waiting to retry.", { keepJob: true }) : undefined,
        )
        .catch((e) => logError("engine", "halt_retry", e, id));
    }
  }

  /** Ends a task's retries: its stage got through, it stopped, or someone else moved it. */
  private forgetRetries(id: string) {
    clearTimeout(this.retries.get(id)?.timer);
    this.retries.delete(id);
    this.unfinished.delete(id);
    this.forced.delete(id);
    this.pickingUp.delete(id);
  }

  /**
   * The budgets. Read from .orbit/config.json each time, so raising one takes effect on the next retry. A config that
   * doesn't parse keeps the last good budgets and posts one notice naming the file, until it parses again.
   */
  private async budget(): Promise<Settings["budget"]> {
    if (this.limits.budget) return this.limits.budget;
    try {
      this.lastBudget = (await loadSettings(this.repo)).budget;
      this.configError = undefined;
    } catch (e) {
      const error = String(e instanceof Error ? e.message : e);
      if (error !== this.configError) {
        this.configError = error;
        log("engine", "config_unreadable", { error });
        this.on.notice(`Orbit can't read ${error}. It keeps the last good config until the file parses.`);
      }
    }
    return this.lastBudget;
  }

  /** Tokens spent so far this run, and the run's budget. The TUI can show these. */
  async usage(): Promise<{ tokens: number; budget?: number }> {
    return { tokens: await this.runTokens(), budget: (await this.budget()).totalTokens };
  }

  /** Counted tokens this run: every task's plus the orchestrator's saved total, above the last budget reset's baseline. */
  private async runTokens(all?: Task[]): Promise<number> {
    return Math.max(0, (await this.store.lifetimeTokens(all)) - this.store.baseline());
  }

  private overTask(task: Task, budget: number | undefined): string | undefined {
    const n = spent(task);
    return budget && n >= budget
      ? `${task.id} has used ${short(n)} tokens and its budget is ${short(budget)}. Raise budget.tokensPerTask in .orbit/config.json, then retry. Or drop the task.`
      : undefined;
  }

  /** Adds a turn's tokens to the task under a stage's name. */
  private count(id: string, stage: string, e: AgentEvent) {
    if (e.kind !== "tokens" || (e as LiveEvent).seen) return;
    this.moves.count(id, stage, { input: e.input, output: e.output, cacheRead: e.cacheRead, cacheWrite: e.cacheWrite });
    // The old engine's acked events aren't sent again, so they're on disk at once.
    if (this.reload.handingOver) this.moves.keepTokens();
  }

  /** Notes on the task which agent and model a stage's session runs. */
  private async ran(task: Task, step: string, label: string) {
    const labels = (t: Task) => t.models?.[step] ?? [];
    await this.change(
      task,
      (saved) => ({ models: { ...saved.models, [step]: [...labels(saved), label] } }),
      (saved) => !labels(saved).includes(label),
    );
  }

  /** After a turn: saves the tokens counted on the task, and stops the task if it's over budget. */
  private async settle(task: Task) {
    // No field of its own: every change adds what was counted.
    await this.change(task, {});
    const over = this.overTask(task, (await this.budget()).tokensPerTask);
    if (over) throw new BudgetError(over);
  }

  /** A task's owned paths plus the docs every task keeps in step, each listed once. */
  private withDocs(owned: string[]): string[] {
    const all = [...owned];
    for (const doc of this.workflow.done.docsToKeepCurrent)
      if (!all.some((p) => normPath(p) === normPath(doc))) all.push(doc);
    return all;
  }

  /** The lifecycle a new task runs: the named one, or else the default. A repo without lifecycles: saves no name. */
  private lifecycleFor(name: string | undefined): Pick<Task, "lifecycle" | "lifecycleName"> {
    const { lifecycle, lifecycles, defaultLifecycle } = this.workflow;
    if (!lifecycles) {
      if (name !== undefined)
        throw new Error(`There's no lifecycle "${name}": this repo has no named lifecycles. Leave lifecycle out.`);
      return { lifecycle };
    }
    const picked = name ?? defaultLifecycle!;
    if (!Object.hasOwn(lifecycles, picked))
      throw new Error(
        `There's no lifecycle "${picked}". The lifecycles are: ${Object.keys(lifecycles).join(", ")}. Pass one of them as lifecycle.`,
      );
    return { lifecycle: lifecycles[picked]!.stages, lifecycleName: picked };
  }

  /** The agents that can run a role in this lifecycle, the ones it escalates or falls back to included. */
  private agentsFor(role: TaskSkillRole, stages: LifecycleStage[]): AgentKind[] {
    return stages
      .flatMap((s) => {
        if (s.kind === "review")
          return role === "reviewer" ? [...s.reviewers, ...(s.fallback ? [s.fallback] : [])] : [];
        if (s.kind === "build") return role === "worker" ? [s, ...(s.escalate ? [s.escalate] : [])] : [];
        return s.kind === role ? [s as AgentRef] : [];
      })
      .map((r) => r.agent);
  }

  /** The skills create_task gave, ready to save. Throws on one an agent it's for can't load. */
  private async skillsGiven(raw: unknown, stages: LifecycleStage[]): Promise<TaskSkill[]> {
    const skills = taskSkills(raw);
    for (const { name, roles } of skills) {
      if (isPluginSkill(name)) {
        for (const role of roles) {
          const cant = this.agentsFor(role, stages).find((kind) => !loadsPlugins(kind));
          const why =
            (await pluginSkillRefusal([name], role, this.pluginRules(), this.repo, this.pluginExec))?.why ??
            (cant && `it comes from a plugin, and ${agentLabel(cant)} can't load Claude Code plugins`);
          if (why)
            throw new Error(
              `The skill "${name}" can't be given to the ${role}: ${why}. No task was created. Ask the user to change that, or create the task without it.`,
            );
        }
        continue;
      }
      const folders = skillFolders(this.repo);
      const why = skillProblem(
        name,
        roles.flatMap((r) => this.agentsFor(r, stages)),
        folders,
      );
      if (why)
        throw new Error(
          `The skill "${name}" can't be given to the ${roles.join(" or ")}: ${why}. No task was created. Check the name, ask the user to put the skill in ${folders.join(" or ")}, or create the task without it.`,
        );
    }
    return skills;
  }

  /** The orchestrator's create_task tool. The spec agent drafts the spec in the background from the brief. modelPick: a model the user named for it, which they're asked about as the task is created. */
  async createTask(
    input: {
      title: string;
      brief: string;
      owned: string[];
      after?: string[];
      lifecycle?: string;
      type?: string;
      scope?: string;
      small?: boolean;
      skills?: { name: string; roles?: string[] }[];
      reviewSpec?: boolean;
      modelPick?: unknown;
    },
    mark: Partial<Task> = {},
  ): Promise<Task> {
    if (!(await git.headSha(this.repo)))
      throw new Error(
        "This repo has no commits yet, so Orbit can't branch from it. Ask the user to commit once, then create the task again.",
      );
    const origin = await git.originProblem(this.repo);
    if (origin) {
      const message = `${origin.problem} ${origin.fix}`;
      this.on.notice(message);
      throw new Error(message);
    }
    const runs = this.lifecycleFor(input.lifecycle);
    const wrong = git.commitPartProblem(this.workflow.commits, input);
    if (wrong) throw new Error(`The ${wrong} Create the task again with one of them, or leave it out.`);
    const skills = await this.skillsGiven(input.skills, runs.lifecycle ?? []);
    const after = [...new Set(input.after ?? [])];
    for (const id of after) {
      const dep = await this.store.load(id);
      if (!dep) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs, then create the task again.`);
      if (dep.status === "dropped")
        throw new Error(
          `${id} was dropped, so nothing can build on it. Create the task without it, or recreate ${id} first.`,
        );
    }
    const asked =
      input.modelPick === undefined
        ? undefined
        : await this.checkAsk(
            { id: "The task", title: input.title, stage: "spec", status: "working", owned: [], ...runs },
            input.modelPick,
          );
    const fields: Omit<Task, "id"> = {
      title: input.title,
      stage: "spec",
      status: "working",
      owned: this.withDocs(input.owned),
      ...(input.type ? { type: input.type } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...runs,
      ...(after.length ? { after } : {}),
      ...(skills.length ? { skills } : {}),
      ...(input.reviewSpec ? { reviewSpec: true } : {}),
      ...mark,
    };
    // Before the ID is taken and the task exists, so a refusal uses up neither, and before a worker could start.
    const id = await this.store.nextId(
      asked && ((next) => this.askPick({ id: next, ...fields }, asked.seat, asked.pick)),
    );
    const task: Task = { id, ...fields };
    // Before it's saved, so restore() never reads it without knowing.
    if (!this.resumed) this.created.add(task.id);
    await this.store.write(task.id, "brief.md", input.brief);
    await this.moves.create(task);
    this.on.brief?.(task.id, input.brief, task.skills);
    if (input.small && this.specStage(task).smallTasks !== false) {
      this.on.notice(`${task.id} is small: Orbit is checking its brief as the spec.`);
      void this.briefThenDraft(task, input.brief);
      return task;
    }
    this.on.notice(`The spec agent is drafting ${task.id}'s spec.`);
    void this.draftSpec(task);
    return task;
  }

  /** A decision you made on a card. */
  async decide(cardId: string, choice: Choice) {
    const card = parseCardId(cardId);
    if (!card) return;
    const { taskId, kind } = card;
    const act = () => this.decided(cardId, taskId, kind, choice);
    return kind === "spec" || kind === "blocked" ? this.inSpecTurn(taskId, act) : act();
  }

  private async decided(cardId: string, taskId: string, kind: CardKind, choice: Choice) {
    // A switch withdrew it, so the draft it showed can't be approved.
    if (this.withdrawn.has(cardId)) return;
    const task = await this.store.load(taskId);
    if (!task) return;
    // Dismissing is all a warning offers. The task stays as it is, and so does your stash.
    if (kind === "warning") return this.store.saveWarning(taskId, undefined);
    this.forgetRetries(taskId);
    // Every decision says at once what happens next.
    if (kind === "sandbox") return this.sandboxDecided(task, choice === "approve");
    if (choice === "again") {
      // Only a checks stop offers it, and a stale card must not rerun a task that has moved on.
      if (kind !== "review" || task.stage !== "build" || task.status !== "needs-you") return;
      // The stop's title, kept so the same stop comes back. In a file, as the task may queue across a reload.
      await this.store.write(task.id, RECHECK, task.note ?? "Checks still fail");
      await this.queue(task, `Running ${task.id}'s checks again.`, "");
    } else if (kind === "stage") {
      const waiting = await this.moves.approvalOf(task);
      // A stale card must not move on a task that has left the stage.
      if (!waiting || task.status !== "needs-you") return;
      const name = waiting.stage;
      if (choice !== "approve")
        return this.moves.drop(task, `You rejected the ${name} stage.`, {
          notice: `Rejected ${task.id}'s ${name} stage.`,
          news: `The user rejected ${task.id}'s ${name} stage. Ask what they want changed, then create a new task.`,
        });
      const next = this.stagesOf(task)[await this.onward(task, this.at(task))];
      if (waiting.note) this.oweNote(task.id, waiting.note);
      await this.change(task, { step: next?.name });
      await this.queue(
        task,
        `Approved ${task.id}'s ${name} stage.`,
        next?.kind === "build" ? "A worker is starting." : "It's carrying on.",
      );
    } else if (kind === "spec") {
      // Your decision wins over the orchestrator's hold.
      await this.store.write(taskId, HELD, "");
      const shown = this.drafts.get(taskId);
      if (shown !== undefined) await this.store.write(taskId, "spec.md", shown);
      if (choice === "approve") await this.queue(task, `Approved ${task.id}'s spec.`);
      else
        await this.moves.drop(task, "You rejected the spec.", {
          notice: `Rejected ${task.id}'s spec.`,
          news: `The user rejected ${task.id}'s spec. Ask what they want changed, then create a new task.`,
        });
    } else if (kind === "blocked") {
      // A task that waited for a usage limit started by itself just before you chose.
      if (choice !== "reject" && task.status === "working") return;
      if (choice === "reject")
        await this.moves.drop(task, "You dropped it.", {
          notice: `Dropped ${task.id}.`,
          news: `The user dropped ${task.id} (${task.title}).`,
        });
      else {
        // Your retry is your call to spend more, so the task's rounds start again.
        if (task.rounds || task.sentBack || task.reviews) {
          for (const s of this.reviewStages(task))
            if (await this.store.read(task.id, stageFile(s.name))) await this.saveReview(task, s.name, { reviews: 0 });
          await this.change(task, { rounds: 0, sentBack: 0, reviews: 0 });
        }
        this.on.notice(`Retrying ${task.id} from ${task.stage}.`);
        await this.oweRebase(task);
        if (task.limited && slotless(task)) {
          await this.change(task, { limited: undefined, note: undefined });
          this.forced.add(taskId);
          await this.startWaiting(taskId);
          // Under a halt it's still queued, and the queue says why.
          return void this.pump();
        }
        if (task.limited) await this.change(task, { tryLimited: true });
        if (task.stage === "spec") void this.draftOwed(task);
        else if (task.stage === "merge") void this.mergeOwed(task);
        else await this.queue(task);
      }
    } else if (kind === "review") {
      if (choice === "approve") {
        this.on.notice(`Opening ${task.id}'s PR as you asked. It waits for you to merge it.`);
        // The reviewers didn't pass it, so the gate holds the PR for you, whatever merge.maxRisk says.
        const verdicts = await latestVerdicts(this.store, task.id);
        await this.change(task, {
          risk: verdicts.length ? combine(verdicts).risk : "high",
          overruled: "you opened the PR though the reviewers wanted changes or checks failed",
        });
        void this.mergeStage.run(task);
      } else
        await this.moves.drop(task, "You stopped it at review.", {
          notice: `Stopped ${task.id}.`,
          news: `The user stopped ${task.id} at review.`,
        });
    } else if (kind === "merge") {
      // A stale card, say from a PR Orbit is rebasing now, must not act on a task that isn't held.
      if (task.stage !== "merge" || task.status !== "needs-you") return;
      // The merge stage says whether it merges now or waits for a rebase.
      if (choice === "approve") void this.mergeStage.run(task, { why: "approved" });
      else {
        await this.moves.done(task, `PR left open for you to merge: ${task.pr}`, {
          notice: `Left ${task.id}'s PR open for you.`,
          news: `The user left ${task.id}'s PR open to merge by hand: ${task.pr}`,
        });
        this.taskDone(task);
        await this.cleanUp(task);
      }
    }
  }

  /**
   * Your answer to Orbit's question about the sandbox. A yes saves the setting, then the task carries on where it was: a
   * checks stop runs its checks again, and anything else gets its turn again. Neither counts a fix round. A no leaves the
   * task stopped, with the message it would have had.
   */
  private async sandboxDecided(task: Task, yes: boolean) {
    const ask = task.sandboxAsk;
    // A stale card must not act on a task that has moved on.
    if (!ask || (task.status !== "blocked" && task.status !== "needs-you")) return;
    if (!yes) {
      this.store.clearNextJob(task.id);
      return this.moves.keepSandbox(task);
    }
    try {
      if (!this.takeOutWorkers) throw new Error("this Orbit has no personal config to write");
      this.takeOutWorkers();
    } catch (e) {
      logError("engine", "sandbox_setting_failed", e, task.id);
      return this.moves.askSandboxAgain(
        task,
        `Orbit couldn't add this repo to \`reposWithoutWorkerSandbox\` in ~/.config/orbit/config.json: ${e instanceof Error ? e.message : String(e)}. The sandbox is still on. Fix the file, then answer again.`,
      );
    }
    this.limits.withoutWorkerSandbox = true;
    log("engine", "sandbox_off", {}, task.id);
    this.threadLine(
      task,
      "Orbit added this repo to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json. Its workers and checks now run outside the sandbox.",
    );
    // Its open worker is still inside, and so was its last run_checks.
    this.workers.get(task.id)?.session.close();
    this.workers.delete(task.id);
    this.checkRuns.forget(task.id);
    const runsChecks = task.status === "needs-you";
    if (runsChecks) await this.store.write(task.id, RECHECK, task.note ?? "Checks still fail");
    if (ask.rebase) await this.oweRebase(task);
    if (!(await this.change(task, { sandboxAsk: undefined, leftSandbox: true }))) return;
    if (runsChecks) await this.queue(task, `Running ${task.id}'s checks again, outside the sandbox.`, "");
    else if (task.stage === "merge") void this.mergeOwed(task);
    else await this.queue(task, `${task.id} carries on, outside the sandbox.`);
  }

  /** What Orbit saw the sandbox refuse in each task's last failing checks. Gone once an agent takes a turn or the checks run again. */
  private failedInSandbox = new Map<string, string[]>();

  /** Keeps what the sandbox refused a check whose failure counts. */
  private noteRefused(task: Task, run: CheckRun) {
    const seen = run.ok ? "" : seenRefused(run.refused);
    if (seen) this.failedInSandbox.set(task.id, [...new Set([...(this.failedInSandbox.get(task.id) ?? []), seen])]);
  }

  /**
   * The question to ask in place of a stop's usual message, when the sandbox was on for the work and stopped it. claim:
   * the worker says it did. Otherwise it's the checks that failed, and Orbit saw the sandbox refuse them something.
   */
  private async sandboxQuestion(task: Task, claim?: SandboxClaim): Promise<string | undefined> {
    if (!this.takeOutWorkers || this.limits.withoutWorkerSandbox) return undefined;
    if (claim) {
      const agent = this.workers.get(task.id)?.agent;
      if (!agent || !spec(agent).guard.sandbox || !(await checkSandbox()).works) return undefined;
      // A failing check's refusals say more than the session's, which hold what the agent tries by itself.
      const checks = [
        ...new Set(
          [...this.toldRefused].flatMap(([key, seen]) => (seen && key.startsWith(`${task.id} `) ? [seen] : [])),
        ),
      ];
      const fact = checks.length
        ? `The sandbox refused the checks ${checks.join(", and ")}. `
        : claim.seen
          ? `The sandbox refused the worker ${claim.seen}. `
          : "";
      return `${YES_ALLOWS}\n${fact}The worker says the sandbox stopped it.\n\nThe worker's reason: ${trim(claim.reason, 600)}`;
    }
    const seen = this.failedInSandbox.get(task.id);
    return seen && `${YES_ALLOWS}\nThe checks still fail, and the sandbox refused them ${seen.join(", and ")}.`;
  }

  /** Runs one thing at a time per task, of those that move it on from spec or switch its lifecycle. */
  private inSpecTurn<T>(id: string, run: () => Promise<T>): Promise<T> {
    const next = (this.specTurns.get(id) ?? Promise.resolve()).then(run);
    this.specTurns.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  /**
   * The user's move: give a task at spec another of the repo's lifecycles (ADR 0025). The new lifecycle's spec stage
   * runs again from the current draft, and the open spec card is withdrawn. Past spec the lifecycle is fixed. Throws
   * with why when it can't, having changed nothing.
   */
  switchLifecycle(id: string, name: string): Promise<{ task: Task; changed: boolean; message: string }> {
    return this.inSpecTurn(id, async () => {
      const { lifecycles } = this.workflow;
      if (!lifecycles) throw new Error("This repo has no named lifecycles, so there's nothing to switch.");
      const found = await this.store.load(id);
      if (!found) throw new Error(`There's no task ${id}.`);
      const ended = found.status === "done" || found.status === "dropped";
      if (ended || found.stage !== "spec")
        throw new Error(
          `${id} ${ended ? `is ${found.status}` : "has passed its spec"}, so its lifecycle is fixed. A different lifecycle means a new task.`,
        );
      if (!Object.hasOwn(lifecycles, name))
        throw new Error(`There's no lifecycle "${name}". The lifecycles are: ${Object.keys(lifecycles).join(", ")}.`);
      if (found.lifecycleName === name)
        return { task: found, changed: false, message: `${id} already runs ${name}, so nothing changed.` };

      // The spec stage in hand stands down: nothing it still does is saved.
      this.specRuns.delete(id);
      const card = this.specCards.get(id);
      if (card) this.withdrawn.add(card);
      this.specs.get(id)?.session.close();
      this.specs.delete(id);
      this.forgetRetries(id);

      const job = this.store.nextJob(id)?.job;
      this.store.clearNextJob(id);
      const before = await this.switchedFrom(id);
      // The draft you were shown. A revision that hasn't passed its checks overwrites spec.md.
      const draft = this.drafts.get(id) ?? before?.draft ?? (await this.store.read(id, "spec.md"));
      const reply = this.revising.get(id) ?? (job && "reply" in job ? job.reply : before?.reply);
      this.drafts.delete(id);
      this.store.patchState(id, (s) => {
        delete s.draft;
        delete s.seats?.["spec agent"];
      });
      if (draft !== undefined) await this.store.write(id, "spec.md", draft);
      await this.store.write(id, SWITCHED, JSON.stringify({ draft, reply } satisfies Switched));
      // The picks were for the stages this replaces.
      this.store.patchModels(id, (m) => {
        delete m.picks;
        delete m.running;
      });

      const task = (await this.store.load(id))!;
      // Under a halt nothing starts: the new spec stage runs when it's lifted.
      const halted = haltRefusal(this.repo);
      await this.change(task, {
        lifecycle: lifecycles[name]!.stages,
        lifecycleName: name,
        step: undefined,
        failure: undefined,
        question: undefined,
        ...(halted
          ? {
              status: "blocked",
              halted: true,
              note: `Stopped by orbit halt (${halted}). It carries on when the halt is lifted.`,
            }
          : { status: "working", halted: undefined, note: undefined }),
      });
      log("engine", "lifecycle_switched", { from: found.lifecycleName, to: name }, id);
      await this.store.event(id, { type: "lifecycle", from: found.lifecycleName, to: name });
      this.on.answered?.(id, "Withdrawn: the lifecycle changed", "orbit");
      this.threadLine(task, `Switched to ${name}`, { what: "lifecycle" });
      this.on.update?.(`The user switched ${id} to the ${name} lifecycle.`, false, id);
      const message = `Switched ${id} to ${name}. ${halted ? "Its spec is drafted again when the halt is lifted." : "The spec agent is drafting its spec again."}`;
      this.on.notice(message);
      const saved = { ...task };
      if (!halted) void this.draftSpec(task);
      return { task: saved, changed: true, message };
    });
  }

  private async switchedFrom(id: string): Promise<Switched | undefined> {
    const saved = await this.store.read(id, SWITCHED);
    return saved ? JSON.parse(saved) : undefined;
  }

  /** Puts a task in line for a worker. It starts once its dependencies are done and a worker is free. also: what else changes with it. */
  private async queue(task: Task, said?: string | false, starting = "A worker is starting.", also: Partial<Task> = {}) {
    // A task blocked in review goes back to review, not the start of build. A note from the orchestrator sends it to the worker instead.
    const stage = this.atReviewStage(task) && !this.owesNote(task.id) ? "review" : "build";
    // A task that moves on waits for no approval.
    await this.store.write(task.id, APPROVAL, "");
    if (!(await this.change(task, { ...also, stage, status: "queued", note: undefined, limited: undefined }))) return;
    const pumped = this.pump(task.id);
    // resume() queues tasks with no message, and pump() waits for resume(), so waiting here would never end.
    if (said === false && this.resuming) return;
    // A pass already under way may have started it first, and then ours reports that it started nothing.
    const started = (await pumped) || this.active.has(task.id);
    if (said === false) return;
    const note = (await this.store.load(task.id))?.note;
    const queued = note
      ? `It's queued: ${note.replace(/^Waiting for /, "waiting for ").replace(/\.$/, "")}.`
      : "It's queued.";
    const why = started ? starting : queued;
    this.on.notice([said ?? `Retrying ${task.id}.`, why].filter(Boolean).join(" "));
  }

  /**
   * Starts every queued task that can run: its dependencies are done, a worker slot is free, and no running task
   * owns the same paths. With `startOverlappingTasks`, workers still free then take the tasks that share paths (ADR 0052). While the
   * machine is quiet, one task that only the limits hold back may then start as an extra (ADR 0062).
   * Runs one at a time, so two calls never start the same task. During resume() it waits for that to end, so resume()
   * must never wait for it. Returns whether `id` started.
   */
  pump(id?: string): Promise<boolean> {
    let started = false;
    // Counted as work, so a handover can't miss a build it starts.
    const end = this.reload.begin("flow");
    this.pumping = this.pumping
      .then(async () => {
        await this.resuming?.promise;
        if (this.reload.draining) return;
        const places = this.limits.places;
        /** Set when the places only count for extra tasks and can't be read. The rest of the queue doesn't need them. */
        let unread = false;
        try {
          await places?.refresh();
        } catch (e) {
          if (places!.max !== undefined) throw e;
          unread = true;
          logError("engine", "read_places", e);
        }
        const all = await this.store.list();
        const byId = new Map(all.map((t) => [t.id, t]));
        const budget = await this.budget();
        const runOver = budget.totalTokens !== undefined && (await this.runTokens(all)) >= budget.totalTokens;
        if (runOver && !this.runStopped)
          this.on.notice(
            `The run's token budget (${short(budget.totalTokens!)}) is spent, so no new work starts. Raise budget.totalTokens in .orbit/config.json, or run orbit budget reset, to go on.`,
            "bad",
          );
        this.runStopped = runOver;
        const halted = haltRefusal(this.repo);
        // Only a task building or in review holds a slot. Anything that stopped gives it back, so it can't hold the queue.
        for (const id of [...this.active]) {
          const t = byId.get(id);
          if (!t || !(t.status === "queued" || t.status === "working") || t.stage === "merge") {
            this.freeSlot(id);
            log("engine", "slot_freed", { status: t?.status, stage: t?.stage }, id);
          }
        }
        const running = all.filter((t) => this.active.has(t.id));
        for (const id of this.carriedOn) if (byId.get(id)?.status !== "queued") this.carriedOn.delete(id);
        const carried = (t: Task) => Number(this.carriedOn.has(t.id));
        // Tasks a reload or restart carried on go first. Then those the orchestrator put first, the latest first. Then by ID.
        const queued = all
          .filter((t) => t.status === "queued" && !this.active.has(t.id))
          .sort(
            (a, b) =>
              carried(b) - carried(a) ||
              (b.priority ?? 0) - (a.priority ?? 0) ||
              a.id.localeCompare(b.id, undefined, { numeric: true }),
          );
        /** Tasks put first that are waiting only for a worker or for paths. Later tasks don't take those paths before them. */
        const first: Task[] = [];
        /** With startOverlappingTasks: ready tasks held back only by their paths. They get the workers left once the others have started. */
        const sharing: Task[] = [];
        /** Ready tasks that only a limit on workers holds back, in order. */
        const over: Task[] = [];
        /** Set once a task is refused a shared place. */
        let full = false;
        const machine = this.limits.machine;
        const lowMemory = !!machine?.isShort("memory");
        if (!lowMemory) this.forcedAt = undefined;
        /** Memory has been low for so long that one task starts anyway. */
        let forced = lowMemory && this.heldSince !== undefined && machine!.now() - this.heldSince >= HOLD_MS;
        /** The tasks low memory holds. */
        const heldBack: string[] = [];
        /** Starts a task, or returns why it waits: memory is low, every shared place is taken, or an Orbit that has waited longer is due the next one. */
        const start = (task: Task): string | undefined => {
          // Before it asks for a place, so it doesn't stand in line for one it can't use.
          if (lowMemory && !forced) {
            heldBack.push(task.id);
            return waitNote("memory");
          }
          if (places && !places.take(task.id)) {
            full = true;
            return sharedNote(places.max!);
          }
          if (forced) {
            forced = false;
            this.heldSince = this.forcedAt = machine!.now();
            log("engine", "forced_start", { what: "memory" satisfies Short }, task.id);
          }
          begin(task);
          return undefined;
        };
        const begin = (task: Task) => {
          this.active.add(task.id);
          this.carriedOn.delete(task.id);
          running.push(task);
          if (task.id === id) started = true;
          void this.build(task);
        };
        /** Says why a task still waits. It was read a while ago, so not on one that has left the queue since. */
        const waits = async (task: Task, note: string) => {
          if (task.note !== note) await this.change(task, { note }, (saved) => saved.status === "queued");
        };
        /** When the first task waiting for a usage limit is due. */
        let due = Infinity;
        /** The task waits only for your answer about a model. A usage limit it waited for is over, so its card goes. */
        const asks = async (task: Task, { who }: PendingPick) => {
          const note = askedNote(who),
            limited = !!task.limited;
          if (task.note === note && task.waitsForPick && !limited) return;
          if (
            (await this.change(
              task,
              { note, waitsForPick: true, limited: undefined },
              (saved) => saved.status === "queued",
            )) &&
            limited
          )
            this.on.answered?.(task.id, note, "orbit", false);
        };
        const noWorker = (task: Task) =>
          running.length >= this.limits.workers
            ? `Waiting for a free worker. ${running.length} are busy.`
            : // One a reload carried on kept its place, so it needs no other.
              full && !places!.has(task.id)
              ? sharedNote(places!.max!)
              : undefined;
        for (const task of queued) {
          const asked = this.askedPick(task.id);
          if (task.waitsForPick && !asked)
            await this.change(task, { waitsForPick: undefined, note: undefined }, (saved) => saved.status === "queued");
          if (halted) {
            const note = "Waiting: orbit halt is on. Run orbit halt --lift to carry on.";
            await waits(task, note);
            continue;
          }
          // It holds no worker and no paths until its agent is due back.
          if (task.limited && task.limited.until > Date.now()) {
            due = Math.min(due, task.limited.until);
            const note = limitedNote(task.limited);
            await waits(task, note);
            continue;
          }
          const deps = (task.after ?? []).map((d) => byId.get(d));
          const spent = this.overTask(task, budget.tokensPerTask);
          if (spent) {
            await this.blocked(task, spent, { final: true, keepJob: true });
            continue;
          }
          // A spec agent, or a merge's worker, needs no free worker, and waits for no other task and no paths.
          if (slotless(task)) {
            if (asked && task.waitsForPick) {
              await asks(task, asked);
              continue;
            }
            const note = "Waiting: the run's token budget is spent.";
            if (runOver) {
              await waits(task, note);
              continue;
            }
            if (task.id === id) started = true;
            // Looked at again, in case something else had the task.
            due = Math.min(due, Date.now() + LIMIT_POLL);
            const end = this.reload.begin("flow", task.id);
            // Not waited for: a decision on this task can be waiting for this queue.
            void this.inSpecTurn(task.id, () => this.startWaiting(task.id))
              .catch((e) => logError("engine", "start_waiting", e, task.id))
              .finally(end);
            continue;
          }
          const dropped = deps.find((d) => !d || d.status === "dropped");
          if (dropped) {
            await this.blocked(
              task,
              `${dropped?.id ?? "A task it builds on"} was dropped, and this task builds on it. Drop this task, or ask the orchestrator for a new plan.`,
              { keepJob: true },
            );
            continue;
          }
          const waiting = deps.filter((d) => d!.status !== "done").map((d) => d!.id);
          // It takes no worker and no paths, so other tasks still start.
          if (asked && !runOver && !waiting.length && (await this.startsAsked(task, asked))) {
            await asks(task, asked);
            continue;
          }
          const clash = running.find((r) => overlaps(r.owned, task.owned, neverClash(this.workflow)));
          const ahead = first.find((r) => overlaps(r.owned, task.owned, neverClash(this.workflow)));
          const busy = runOver || waiting.length ? undefined : noWorker(task);
          const held = runOver
            ? "Waiting: the run's token budget is spent."
            : waiting.length
              ? `Waiting for ${waiting.join(" and ")} to finish.`
              : busy;
          const note = held
            ? held
            : clash
              ? `Waiting for ${clash.id}, which owns some of the same paths.`
              : ahead
                ? `Waiting for ${ahead.id}, which is first in line for some of the same paths.`
                : undefined;
          // One carried on doesn't wait for tasks that share no paths to take the free workers first.
          if (note && !(!held && this.limits.startOverlappingTasks && carried(task))) {
            if (task.priority && !runOver && !waiting.length) first.push(task);
            if (!held && this.limits.startOverlappingTasks) {
              sharing.push(task);
              continue;
            }
            if (busy) over.push(task);
            await waits(task, note);
            continue;
          }
          const wait = start(task);
          if (!wait) continue;
          if (task.priority) first.push(task);
          if (full) over.push(task);
          await waits(task, wait);
        }
        for (const task of sharing) {
          const busy = noWorker(task);
          const note = busy ?? start(task);
          if (busy || (note && full)) over.push(task);
          if (note) await waits(task, note);
        }
        if (this.limits.quiet) {
          const extra = await this.startExtra(
            over,
            running,
            (t) => first.filter((r) => queued.indexOf(r) < queued.indexOf(t)),
            unread,
            begin,
          );
          due = Math.min(due, extra.due);
          if (extra.started) {
            const left = over.filter((t) => t !== extra.started);
            for (const task of left) {
              const note = noWorker(task);
              if (note) await waits(task, note);
            }
            // It leaves the line for a shared place when no task here could take one now.
            if (!left.length || running.length >= this.limits.workers) full = false;
          }
        }
        if (places) {
          // What a reload kept for a task that didn't start goes back. Before resume(), it isn't known which ones will.
          if (this.resumed) places.hold(this.active);
          if (full && !this.reload.closing && !this.reload.draining) this.watchPlaces();
          else {
            this.stopWatchingPlaces();
            if (!this.reload.handingOver) places.leave();
          }
        }
        this.holdNotice?.holdTasks(heldBack);
        if (heldBack.length) this.watchMemory();
        else {
          this.stopWatchingMemory();
          // One due to start anyway may still be waiting for a shared place.
          if (!(forced && full)) this.heldSince = undefined;
        }
        clearTimeout(this.limitTimer);
        if (due < Infinity && !this.reload.closing && !this.reload.draining)
          this.limitTimer = setTimeout(() => void this.pump(), Math.min(Math.max(due - Date.now(), 0), LIMIT_POLL));
        if (await this.judgeIdle()) this.on.idle?.();
      })
      .catch((e) => {
        if (this.limits.places?.max !== undefined) this.watchPlaces(PLACE_ERROR_POLL);
        if (this.limits.quiet) this.watchQuiet(PLACE_ERROR_POLL);
        if (this.heldSince !== undefined) this.watchMemory(PLACE_ERROR_POLL);
        logError("engine", "start_queued_tasks", e);
        this.on.notice("Orbit couldn't start queued tasks: " + String(e), "bad");
      })
      .finally(end);
    return this.pumping.then(() => started);
  }

  /**
   * Starts one of the tasks a limit on workers holds back, if the machine is quiet and the ceiling allows it (ADR 0062).
   * While one could start later, it watches for that. ahead: the tasks put first that a task mustn't take paths from. due: when a usage limit that holds one back ends.
   */
  private async startExtra(
    over: Task[],
    running: Task[],
    ahead: (task: Task) => Task[],
    unread: boolean,
    begin: (task: Task) => void,
  ): Promise<{ started?: Task; due: number }> {
    this.stopWatchingQuiet();
    const clashes = (task: Task) =>
      [...running, ...ahead(task)].some((r) => overlaps(r.owned, task.owned, neverClash(this.workflow)));
    // Those that share no paths go first, as for a free worker.
    const [sharing, clear] = [over.filter(clashes), over.filter((t) => !clashes(t))];
    let due = Infinity;
    for (const task of [...clear, ...(this.limits.startOverlappingTasks ? sharing : [])]) {
      const until = await this.startLimit(task);
      if (until !== undefined) {
        due = Math.min(due, until);
        continue;
      }
      if (unread) {
        this.watchQuiet(PLACE_ERROR_POLL);
        break;
      }
      const readings = this.limits.quiet!.quiet();
      let took = false,
        failed = false;
      try {
        took = !!readings && this.limits.places!.takeExtra(task.id);
      } catch (e) {
        failed = true;
        logError("engine", "take_extra_place", e, task.id);
      }
      // Another may be next, once this one's load has shown.
      if (!took || over.length > 1) this.watchQuiet(failed ? PLACE_ERROR_POLL : 0);
      if (!took) break;
      log("engine", "extra_start", { ...readings, running: running.length }, task.id);
      begin(task);
      return { started: task, due };
    }
    return { due };
  }

  /** When the model a queued task would start on is due back, if a usage limit on record says it's out of quota. A review needs an agent for every reviewer. */
  private async startLimit(task: Task): Promise<number | undefined> {
    const now = Date.now();
    const stage = await this.startStage(task);
    if (stage.kind === "merge") return undefined;
    if (stage.kind === "review") {
      const waits = this.reviewersOf(task, stage).flatMap((seat) => seat.startsAt() ?? []);
      return waits.length ? Math.max(...waits) : undefined;
    }
    // A worker's next job can go to escalate, which nextAgentOf knows for the stage the task is on.
    const ref =
      stage.kind !== "build"
        ? (stage as AgentRef)
        : stage.name === this.buildStageOf(task).name
          ? await this.nextAgentOf(task)
          : this.workerRef(task, stage);
    const until = this.store.limits()[refName(ref)];
    return until !== undefined && until > now ? until : undefined;
  }

  /** The stage whose agent a queued task starts with. A note from the orchestrator goes to a build stage, as in sentTo, and a report already written is passed over, as in report. */
  private async startStage(task: Task): Promise<LifecycleStage> {
    const stages = this.stagesOf(task);
    let i = this.at(task);
    if (this.owesNote(task.id)) {
      const build = stages.slice(0, i + 1).findLast((s) => s.kind === "build");
      return build ?? stages[i]!;
    }
    // A worker that fixes review findings has the review stage as its step.
    if (task.stage === "build" && stages[i]!.kind === "review") return this.buildStageOf(task);
    while (stages[i]!.kind === "report" && (await this.store.read(task.id, `${stages[i]!.name}.md`)))
      i = await this.onward(task, i);
    return stages[i]!;
  }

  /**
   * Whether a queued task would start by needing a new session for the worker or reviewer the user is asked about. With
   * other work to do first, such as other reviewers, it starts, and waits when it gets there.
   */
  private async startsAsked(task: Task, { key }: PendingPick): Promise<boolean> {
    if (task.waitsForPick) return true;
    const stage = await this.startStage(task);
    if (stage.kind === "build") {
      if (workerKey(stage.name) !== key) return false;
      // Your rerun of the checks needs no worker, and a note goes to the session that's still open.
      if (!this.owesNote(task.id)) return !(await this.store.read(task.id, RECHECK));
      return this.workers.get(task.id)?.stage !== stage.name;
    }
    if (stage.kind !== "review" || (await this.reviewsOf(task, stage.name)) >= this.reviewCap(task, stage))
      return false;
    const [only, ...others] = reviewerSeats(this.stagesOf(task), stage);
    return (
      !others.length && reviewerKey(stage.name, only!.name) === key && !this.reviewers.session(task.id, only!.name)
    );
  }

  /** Starts the queue once the machine is quiet and an extra task could take a place. pump() sets it again while one still waits. after: the shortest wait first. */
  private watchQuiet(after = 0) {
    this.stopWatchingQuiet();
    if (this.reload.closing || this.reload.draining) return;
    const machine = this.limits.quiet!;
    const from = machine.now();
    let looking = false;
    const off = (this.unwatchQuiet = machine.onReading(async () => {
      if (looking || machine.now() - from < after || !machine.quiet()) return;
      looking = true;
      let free = false,
        failed = false;
      try {
        free = await this.limits.places!.freeExtra();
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

  /**
   * Starts a task queued at spec or merge, whose usage limit has reset or which you retried. Called in the task's spec
   * turn, and it returns once the task is no longer queued, so two calls never start it twice.
   */
  private async startWaiting(id: string) {
    const task = await this.store.load(id);
    if (
      !task ||
      task.status !== "queued" ||
      !slotless(task) ||
      (task.limited && task.limited.until > Date.now()) ||
      (task.waitsForPick && this.askedPick(id))
    )
      return;
    if (this.reload.draining || this.reload.closing || haltRefusal(this.repo)) return;
    log("engine", "carried_on", { stage: task.stage, step: task.step }, id);
    let run: Promise<void>;
    if (task.stage === "merge") {
      run = this.mergeOwed(task);
    } else run = this.draftOwed(task);
    await Promise.race([run, this.moves.next(id, (t) => t.status !== "queued")]);
  }

  /** Saves a note for the worker's next turn, in place of any job it was owed. That it waited for a usage limit stays. */
  private oweNote(id: string, note: string) {
    this.store.setNextJob(id, { ...this.store.nextJob(id), job: { note } });
  }

  /** Whether a note waits for the task's worker. A fix round that waits isn't one. */
  private owesNote(id: string): boolean {
    const job = this.store.nextJob(id)?.job;
    return !!job && "note" in job;
  }

  /** Drafts the spec, or revises it for the words the spec agent is still owed. */
  private draftOwed(task: Task): Promise<void> {
    const job = this.store.nextJob(task.id)?.job;
    const said = job && "reply" in job ? job : undefined;
    return this.draftSpec(task, said?.reply, said?.images, undefined, undefined, said?.byOrchestrator);
  }

  /** Runs the merge. It has no job of its own, as it finds its conflict again, but a worker that takes over after a usage limit is told so. */
  private mergeOwed(task: Task): Promise<void> {
    if (this.store.nextJob(task.id)?.waited) this.pickingUp.add(task.id);
    return this.mergeStage.run(task);
  }

  /** The run is idle with news to tell, but a halt or a spent budget holds it back. */
  private idleHeld = false;

  /**
   * Whether the orchestrator should be told now that the run is idle. News of a task that ended or stopped while other
   * work goes on is discarded. While the run is halted or its budget is spent, the news is kept.
   */
  private async judgeIdle(): Promise<boolean> {
    this.idleHeld = false;
    // Read before the tasks, so one that ends meanwhile isn't discarded.
    const wake = this.store.idleWake();
    if (!wake.length) return false;
    const all = await this.store.list();
    if (!runIsIdle(all)) {
      this.store.dropIdleWake(wake);
      return false;
    }
    this.idleHeld = await this.stoppedRun(all);
    return !this.idleHeld;
  }

  /** Whether orbit halt or a spent budget.totalTokens stops new work. */
  private async stoppedRun(all?: Task[]): Promise<boolean> {
    if (haltRefusal(this.repo)) return true;
    const { totalTokens } = await this.budget();
    return totalTokens !== undefined && (await this.runTokens(all)) >= totalTokens;
  }

  /** What ended or stopped, when the run is idle now and the orchestrator hasn't been told. Otherwise nothing. */
  async idleNow(): Promise<IdleWake[]> {
    if (!this.store.idleWake().length) return [];
    await this.pumping;
    return (await this.judgeIdle()) ? this.store.idleWake() : [];
  }

  /** Carries on after a halt or a spent budget: starts what waited, or tells the orchestrator the run is idle. The runtime calls it on a timer, as raising a budget tells nobody. */
  async carryOnIfFree(): Promise<void> {
    if ((this.idleHeld || this.runStopped) && !(await this.stoppedRun())) await this.pump();
  }

  /** Starts the queue once a shared place is free for this Orbit. pump() sets it again while a task still waits. */
  private watchPlaces(ms = PLACE_POLL) {
    this.stopWatchingPlaces();
    if (this.reload.closing || this.reload.draining) return;
    const timer = (this.placeTimer = setTimeout(async () => {
      let free = false,
        failed = false;
      try {
        free = await this.limits.places!.free();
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

  /** Starts the queue once memory frees up, or once it has been held for so long that one task starts anyway. pump() sets it again while a task still waits. after: the shortest wait first. */
  private watchMemory(after = 0) {
    if (this.reload.closing || this.reload.draining) return;
    const machine = this.limits.machine!;
    const now = machine.now();
    // A task queued soon after one was let through waits only what's left of the time since.
    this.heldSince ??= this.forcedAt !== undefined && now - this.forcedAt < HOLD_MS ? this.forcedAt : now;
    this.unwatchMemory ??= machine.onReading(() => {
      if (machine.now() - now < after || (machine.isShort("memory") && machine.now() - this.heldSince! < HOLD_MS))
        return;
      this.stopWatchingMemory();
      void this.pump();
    });
  }

  private stopWatchingMemory() {
    this.unwatchMemory?.();
    this.unwatchMemory = undefined;
  }

  /** A task's worker slot goes back, with its shared place. False when it had none. */
  private freeSlot(taskId: string): boolean {
    if (!this.active.delete(taskId)) return false;
    this.limits.places?.give(taskId);
    return true;
  }

  /** A task gives up its worker slot, so the next one in line can start. */
  private release(taskId: string) {
    if (this.freeSlot(taskId)) void this.pump();
  }

  /**
   * The orchestrator's move for a task that stopped past its spec, merge included: back to its worker with a note. After
   * the worker's turn the task is reviewed again, up to the review cap, then goes to merge.
   */
  async sendBack(id: string, note: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "send_back")) {
      if (task.stage === "spec")
        throw new Error(`${id} hasn't started yet. Its spec is with the user and the spec agent.`);
      if (task.status !== "blocked" && task.status !== "needs-you")
        throw new Error(
          `${id} is ${task.status}, so there's nothing to send back. Only a blocked task or one waiting on the user can go back.`,
        );
      // Code holds the round limit for the task's life: past it, the orchestrator can only overrule, ask the user or drop.
      throw new Error(
        task.stage === "review" && task.status === "needs-you"
          ? `${id} has been sent back ${MAX_ROUNDS} times and the reviewers still want changes. Overrule a reviewer with a reason, ask the user, or drop it.`
          : `${id} has been sent back ${MAX_ROUNDS} times. Ask the user to retry it in its thread, or drop it.`,
      );
    }
    const delegated = await this.delegates(task);
    await this.change(task, (saved) => ({
      sentBack: (saved.sentBack ?? 0) + 1,
      question: undefined,
      sandboxAsk: undefined,
    }));
    await this.choice(task, "send_back", note);
    if (delegated)
      await this.recordDecided(task, "send_back", `Sent it back to the worker with the note: ${note.trim()}`, note);
    // The queue's notice tells the chat. The note is for the worker, so only the thread has it, once: a delegated
    // decision's own line has it already.
    this.on.answered?.(
      id,
      delegated ? "sent it back to its worker" : "sent back: " + note,
      undefined,
      false,
      sentBack(delegated ? undefined : note),
    );
    this.forgetRetries(id);
    this.oweNote(id, note);
    await this.oweRebase(task);
    await this.queue(task, `The orchestrator sent ${id} back.`);
    return task;
  }

  /** A task stopped at build with a branch to its name is rebased before its worker's next turn. */
  private async oweRebase(task: Task) {
    if (task.stage !== "build" || !task.worktree || !task.branch) return;
    // One still owed keeps where it's going and where it started.
    if (!(await this.store.read(task.id, DUE))) await this.store.write(task.id, DUE, "{}");
  }

  /**
   * The rebase a sent back or retried build owes, onto the branch its PR would target. A task stacked on an unmerged
   * parent isn't rebased. rejoin: a worker's turn in it outlived a reload.
   */
  private async rebaseDue(task: Task, rejoin?: RebaseRejoin) {
    const saved = await this.store.read(task.id, DUE);
    if (!saved) return;
    let due: Due = JSON.parse(saved);
    const wt = task.worktree!;
    // An earlier run moved the base, then was cut off before it finished.
    const moved = !!due.from && due.from !== task.base;
    if (!rejoin) {
      // Left for the next Orbit.
      this.reload.stopIfDraining();
      // Finding the base can need origin too. Without it the turn still runs. A rebase already under way has its branch.
      const target =
        moved && due.branch
          ? { rebase: true, branch: due.branch }
          : task.branch && task.base && (await git.hasRemote(wt))
            ? await this.mergeStage.target(task).catch((e) => {
                logError("engine", "rebase_skipped", e, task.id);
                this.on.notice(`${task.id}'s branch wasn't rebased: ${e instanceof Error ? e.message : e}`, "bad");
                return undefined;
              })
            : undefined;
      if (!target?.rebase) return this.store.write(task.id, DUE, "");
      due = { branch: target.branch, from: due.from ?? task.base };
      await this.store.write(task.id, DUE, JSON.stringify(due));
      // A turn that stopped before its check left its record. It's checked now, before the files move under it.
      const unchecked = await this.store.read(task.id, TURN);
      if (unchecked) await this.revertOutside(task, [], JSON.parse(unchecked));
    }
    const from = due.from ?? task.base;
    this.base.set(task.id, task.base!);
    this.rebasingBuild.add(task.id);
    try {
      await this.rebases.beforeBuild(task, due.branch!, rejoin);
      // Run again, the rebase finds its base already moved, so it sends nothing itself. A rejoined turn's run does.
      if (moved && !rejoin && task.pr) {
        const sent = await git.remoteHead(wt, task.branch!);
        if (sent && sent !== (await git.headSha(wt))) await git.push(wt, task.branch!);
        // The PR changed, so what the gate saw about it is stale.
        await this.change(task, { gate: undefined });
      }
    } catch (e) {
      // A failed rebase is done with: only a new send-back or retry owes another. A reload, quit or halt that cut it
      // off isn't a failure, so it stays owed. Nor is a usage limit or your answer about a model that the task waits for.
      const cutOff =
        this.reload.paused(e) ||
        e instanceof LimitWait ||
        e instanceof PickWait ||
        (this.reload.closing && String(e).includes("Orbit is closing")) ||
        haltRefusal(this.repo);
      if (!cutOff) await this.store.write(task.id, DUE, "");
      throw e;
    }
    this.rebasingBuild.delete(task.id);
    // The reviewers' last verdicts were on commits that are gone, so they judge the whole change again.
    if (task.base !== from) this.reviewers.close(task.id);
    await this.store.write(task.id, DUE, "");
  }

  /**
   * Orbit's own send-back for a required check that still fails after its reruns. The same path as sendBack, but it
   * doesn't count against MAX_ROUNDS. It happens once per task: a check that fails after it holds the PR for the user.
   */
  private async sendBackForChecks(task: Task, checks: string[], output: string) {
    const names = checks.join(", ");
    const note = `The PR's required ${checks.length > 1 ? "checks" : "check"} ${names} failed, and failed again after a rerun. Fix what they report, then finish with submit_build.\n\n${output}`;
    await this.change(task, { checkSentBack: true, gate: undefined });
    log("engine", "check_send_back", { pr: task.pr, checks }, task.id);
    const why = `${checks.length > 1 ? "checks" : "check"} ${names} failed again after a rerun.`;
    this.threadLine(task, `Sent back to the worker: ${why}\n\n${trim(output, 1500)}`, sentBack(why));
    await this.choice(task, "send_back", note, { by: "orbit", checks });
    this.forgetRetries(task.id);
    // The work got as far as its PR, so an earlier wait for a usage limit is over with.
    this.store.setNextJob(task.id, { job: { note } });
    await this.queue(task, `Orbit sent ${task.id} back for failed ${checks.length > 1 ? "checks" : "check"} ${names}.`);
  }

  /**
   * Orbit's own send-back for the review bot's failed check. The same path as sendBackForChecks, with its own count: the
   * PR heads it was for, saved first, so a head never goes back twice.
   */
  private async sendBackForBot(task: Task, head: string, comments: ThreadComment[], bot: ReviewBot) {
    // Dropped while Orbit waited for the bot.
    if (!(await this.change(task, (saved) => ({ botSentBack: [...(saved.botSentBack ?? []), head], gate: undefined }))))
      return;
    const sent = task.botSentBack!;
    const { rounds } = parseBotRecord(await this.store.read(task.id, BOT_FILE));
    await this.store.write(task.id, BOT_FILE, JSON.stringify({ rounds: [...rounds, { head }] }, null, 2));
    const note = botPrompt(bot, comments);
    const round = `round ${sent.length} of ${bot.rounds}`;
    log(
      "engine",
      "bot_send_back",
      { pr: task.pr, check: bot.check, head, round: sent.length, of: bot.rounds, comments: comments.length },
      task.id,
    );
    const why = `the review bot's check ${bot.check} failed, ${round}.`;
    this.threadLine(task, `Sent back to the worker: ${why}\n\n${trim(commentsText(comments), 1500)}`, sentBack(why));
    await this.choice(task, "send_back", note, { by: "orbit", checks: [bot.check] });
    this.forgetRetries(task.id);
    // The work got as far as its PR, so an earlier wait for a usage limit is over with.
    this.store.setNextJob(task.id, { job: { note } });
    await this.queue(task, `Orbit sent ${task.id} back for the review bot's comments, ${round}.`);
  }

  /** Keeps what the worker first said to the review bot's latest round. A later fix hands in its own summary over build.md. */
  private async keepBotSummary(task: Task, summary: string) {
    if (!task.botSentBack?.length) return;
    const record = parseBotRecord(await this.store.read(task.id, BOT_FILE));
    const last = record.rounds.at(-1);
    if (!last || last.summary !== undefined) return;
    last.summary = summary;
    await this.store.write(task.id, BOT_FILE, JSON.stringify(record, null, 2));
  }

  /** The most times a review stage judges this task. Each review bot round adds one, so its fix is always reviewed. */
  private reviewCap(task: Task, stage: ReviewStage): number {
    return stage.maxReviews + (task.botSentBack?.length ?? 0);
  }

  /**
   * The orchestrator's move for a stopped task whose worker needs more files. The task keeps its status until send_back.
   * A running worker's edit guard holds the old paths, so its session closes and the next round starts a new one.
   */
  async addOwnedPaths(id: string, paths: string[], reason: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "add_owned_paths"))
      throw new Error(
        `${id} is ${task.status}. Only a blocked task, or one waiting on the user past its spec, can have its owned paths widened.`,
      );
    const asked = paths
      .map((p) =>
        p
          .trim()
          .replace(/^(\.\/)+/, "")
          .replace(/\/+$/, ""),
      )
      .filter(Boolean);
    if (!asked.length) throw new Error("paths needs at least one path.");
    const outside = asked.filter((p) => p.startsWith("/") || p.split("/").includes(".."));
    if (outside.length)
      throw new Error(`paths must be relative to the repo root and stay inside it, not ${outside.join(", ")}.`);
    if (!reason.trim()) throw new Error("Widening owned paths needs a written reason.");
    const delegated = await this.delegates(task);
    const added = [...new Set(asked)].filter((p) => !task.owned.includes(p));
    const text = `${added.length ? `added owned paths ${added.join(", ")}` : "no new owned paths, it already had them"}: ${reason}`;
    const chat = `The orchestrator added ${added.length ? "" : "no new "}owned paths to ${id}.`;
    // Reviewers judge against spec.md, so the paths and the reason go there.
    if (added.length) await this.editSpec(id, (spec) => addAddedPaths(spec, added, reason));
    const hadQuestion = !!task.question;
    await this.change(task, (saved) => ({ owned: [...new Set([...saved.owned, ...added])], question: undefined }));
    this.workers.get(id)?.session.close();
    this.workers.delete(id);
    await this.choice(task, "add_owned_paths", reason, { paths: added });
    if (delegated)
      await this.recordDecided(
        task,
        "add_owned_paths",
        added.length ? `Added owned paths ${added.join(", ")}` : "Widened owned paths, but it already had them",
        reason,
        chat,
      );
    // A delegated decision's own line has told the chat.
    const said = delegated ? false : chat;
    // A task waiting on the user keeps its message, since widening paths doesn't answer it. Orbit's question about the sandbox stays too.
    if (task.status === "blocked" && !task.sandboxAsk) this.on.answered?.(id, text, undefined, said);
    else if (hadQuestion) {
      this.on.answered?.(id, text, undefined, said);
      await this.moves.restore(task);
    } else this.threadLine(task, `The orchestrator ${text}`);
    return task;
  }

  private specEdits: Promise<unknown> = Promise.resolve();

  /** The orchestrator's additions to a spec.md are made one at a time, so two calls at once can't lose one. */
  private editingSpec<T>(run: () => Promise<T>): Promise<T> {
    const next = this.specEdits.then(run, run);
    this.specEdits = next.catch(() => {});
    return next;
  }

  private editSpec(id: string, edit: (spec: string) => string): Promise<void> {
    return this.editingSpec(async () => {
      await this.store.write(id, "spec.md", edit((await this.store.read(id, "spec.md")) ?? ""));
    });
  }

  /**
   * The orchestrator's move: let a task skip one of its spec's acceptance criteria, with a reason. It's recorded in
   * spec.md and nowhere else. The task's stage and status stay as they are.
   */
  waive(id: string, criterion: string, reason: string): Promise<Task> {
    return this.editingSpec(async () => {
      const task = await this.store.load(id);
      if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
      if (!allows(task, "waive")) {
        if (task.status === "done" || task.status === "dropped") throw new Error(`${id} is already ${task.status}.`);
        throw new Error(`${id} is still at spec. A criterion can be waived once its spec is approved.`);
      }
      if (!criterion.trim()) throw new Error("A waiver needs the criterion it waives.");
      if (!reason.trim()) throw new Error("A waiver needs a written reason.");
      const delegated = await this.delegates(task);
      await this.store.write(
        id,
        "spec.md",
        addWaiver((await this.store.read(id, "spec.md")) ?? "", { criterion, reason }),
      );
      await this.choice(task, "waive", reason, { criterion });
      if (delegated)
        await this.recordDecided(
          task,
          "waive",
          `Waived "${criterion.trim()}"`,
          reason,
          `The orchestrator waived one of ${id}'s criteria.`,
        );
      // A plain line, not `answered`: a waiting message, such as a held PR, still needs its answer.
      this.threadLine(task, `The orchestrator waived "${criterion.trim()}": ${reason.trim()}`);
      return task;
    });
  }

  /**
   * Whether the orchestrator's move on this task is a call made for you: the level is hands-off now, and the task
   * stopped past its spec. The level is the one at the moment the move is made.
   */
  private async delegates(task: Task): Promise<boolean> {
    if (task.stage === "spec" || (task.status !== "blocked" && task.status !== "needs-you")) return false;
    return this.autonomy() === "hands-off";
  }

  /**
   * Records a call the orchestrator made for you: a `decided` event Orbit's summary reads back, and a thread line with
   * the decision and its reason. Built from the tool call's own arguments, never from the orchestrator's text. chat is
   * the short line the chat gets, left out when the move's own notice already says it.
   */
  private async recordDecided(task: Task, move: string, decision: string, reason: string, chat?: string) {
    const why = reason.trim();
    // A send-back's reason is its note, which the decision already has.
    const line = `Decided for you: ${decision}${why && move !== "send_back" ? `. Reason: ${why}` : ""}`;
    await this.store.event(task.id, { type: "decided", move, decision, reason: why });
    this.threadLine(task, line, move === "send_back" ? sentBack(why) : { what: "decided" });
    if (chat) this.on.notice(chat);
  }

  /** A line in the task's thread, under the stage it's at. what: left out for a plain note. */
  private threadLine(task: Task, text: string, what?: Happened) {
    this.on.thread?.(task.id, text, task.stage, what);
  }

  /** Records one of the orchestrator's choices on a task, in its events. */
  private choice(
    task: Task,
    move:
      | "send_back"
      | "overrule"
      | "ask_user"
      | "drop"
      | "prioritise"
      | "add_owned_paths"
      | "waive"
      | "approve_spec"
      | "revise_spec",
    text: string,
    extra: Record<string, unknown> = {},
  ) {
    log("engine", "choice", { move, text, ...extra }, task.id);
    return this.store.event(task.id, { type: "choice", move, text, ...extra });
  }

  /** A task that stopped at review because reviewers still want changes, or an error saying what the orchestrator can do. */
  private async atReview(id: string, move: string): Promise<{ task: Task; stage: ReviewStage; verdicts: Verdict[] }> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "overrule"))
      throw new Error(
        `${id} is at ${task.stage}, ${task.status}. You can ${move} only a task whose reviewers still want changes.`,
      );
    const stage = this.reviewStage(task);
    return { task, stage, verdicts: (await this.stageReview(task, stage.name)).verdicts };
  }

  /**
   * The orchestrator's move: overrule a reviewer, with a written reason. The reason goes in the task's thread and
   * events. Once no reviewer who wants changes is left, the task moves on from that review stage, and the gate holds
   * its PR for the user.
   */
  async overrule(id: string, reviewer: string, reason: string): Promise<Task> {
    const { task, stage, verdicts } = await this.atReview(id, "overrule a reviewer");
    if (!reason.trim()) throw new Error("An overrule needs a written reason.");
    const v = verdicts.find((x) => x.reviewer === reviewer);
    if (!v)
      throw new Error(
        `${id} has no reviewer called ${reviewer}. Its reviewers are ${verdicts.map((x) => x.reviewer).join(", ") || "none yet"}.`,
      );
    if (v.verdict !== "changes") throw new Error(`${reviewer} approved ${id}, so there's nothing to overrule.`);
    const delegated = await this.delegates(task);
    const overruledReviewers = { ...task.overruledReviewers, [reviewer]: reason };
    const left = verdicts.filter((x) => x.verdict === "changes" && !(x.reviewer in overruledReviewers));
    await this.choice(task, "overrule", reason, { reviewer });
    const chat = `The orchestrator overruled ${reviewer} on ${id}.`;
    if (delegated) await this.recordDecided(task, "overrule", `Overruled ${reviewer}`, reason, chat);
    this.on.answered?.(id, `overruled ${reviewer}: ${reason}`, undefined, delegated ? false : chat);
    const held = Object.entries(overruledReviewers)
      .filter(([r]) => verdicts.some((x) => x.reviewer === r))
      .map(([r, why]) => `${r} overruled: ${why}`)
      .join("; ");
    await this.saveReview(task, stage.name, { held });
    await this.change(task, (saved) => ({
      overruledReviewers: { ...saved.overruledReviewers, [reviewer]: reason },
      question: undefined,
    }));
    await this.judged(task);
    if (left.length)
      throw new Error(
        `Overruled ${reviewer}, but ${left.map((x) => x.reviewer).join(", ")} still want changes. Overrule them too, send it back, ask the user or drop it.`,
      );
    const stages = this.stagesOf(task);
    const to = await this.onward(
      task,
      stages.findIndex((s) => s.name === stage.name),
    );
    if (stages[to]!.kind === "merge") void this.walk(task, to).catch((e) => this.failed(task, e));
    else {
      await this.change(task, { step: stages[to]!.name });
      await this.queue(task, `${id} moved on from the ${stage.name} stage.`, "It's carrying on.");
    }
    return task;
  }

  /** Tasks with an ask_user call part way through, so two at once can't both post. */
  private asking = new Set<string>();

  /**
   * The orchestrator's move: put a question about a stopped task to the user, as a waiting message in its thread. It has
   * no a and r: the user answers with a written reply. A task holds one open question at a time, saved on the task.
   */
  async askUser(id: string, question: string, options: string[]): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "ask_user") || this.asking.has(id)) {
      if (task.stage === "spec")
        throw new Error(
          `${id} is at spec, ${task.status}. The spec agent talks to the user there, so ask in the chat or wait until the task stops after spec.`,
        );
      if (task.status === "queued" || task.status === "working")
        throw new Error(
          `${id} is at ${task.stage}, ${task.status}. Wait until it stops (blocked, needs-you, done or dropped), then ask.`,
        );
      throw new Error(
        `${id} already has an open question for the user${task.question ? `: "${task.question.text.split("\n")[0]}"` : ""}. Wait for their reply, or make another move on the task.`,
      );
    }
    const text = questionText(question, options);
    this.asking.add(id);
    try {
      await this.choice(task, "ask_user", question);
      await this.moves.ask(task, text);
    } finally {
      this.asking.delete(id);
    }
    return task;
  }

  /**
   * The orchestrator's move: put a question about the plan, with no task, to the user. One is open at a time, saved so a
   * reload or restart shows it again. It runs without a pause, so two calls at once can't both post.
   */
  askPlan(question: string, options: string[]): void {
    const open = this.store.planQuestion();
    if (open)
      throw new Error(
        `There's already an open plan question for the user: "${open.text.split("\n")[0]}". Wait for their answer, or close it with close_question.`,
      );
    const q = { id: `plan-question-${Date.now().toString(36)}`, text: questionText(question, options), at: Date.now() };
    this.store.savePlanQuestion(q);
    log("engine", "choice", { move: "ask_user", text: question });
    this.on.plan?.(q);
  }

  /** The user answered the plan question: it's closed. Returns it, or undefined when none was open. */
  planAnswered(): PlanQuestion | undefined {
    const q = this.store.planQuestion();
    if (q) this.store.savePlanQuestion(undefined);
    return q;
  }

  /** The orchestrator's move: close its plan question with no answer from the user. Returns it. */
  closePlan(reason: string): PlanQuestion {
    if (!reason.trim()) throw new Error("reason can't be empty. Say why in a short sentence the user will see.");
    const q = this.planAnswered();
    if (!q) throw new Error("There's no open plan question to close.");
    log("engine", "choice", { move: "close_question", text: reason });
    this.on.planClosed?.(reason);
    return q;
  }

  /** The user replied in the thread: the open question is answered, and the message it replaced shows again. */
  async questionAnswered(id: string): Promise<void> {
    const task = await this.store.load(id);
    if (!task?.question) return;
    await this.change(task, { question: undefined });
    await this.moves.restore(task);
  }

  /**
   * The orchestrator's move: put a task first in line. Once queued, it starts before other ready tasks, within the
   * dependency and path rules, and later tasks don't take its paths first. With `startOverlappingTasks`, it's also first of the
   * tasks that share paths. Saved on the task, so it survives a restart.
   */
  async prioritise(id: string): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "prioritise")) throw new Error(`${id} is already ${task.status}.`);
    await this.choice(task, "prioritise", "first in line");
    await this.change(task, { priority: Date.now() });
    // A queue already under way read the old order, so it's looked at again.
    await this.pump(id);
    return (await this.store.load(id)) ?? task;
  }

  /** The orchestrator's move: stop a task for good. Its local branch stays. */
  async dropTask(id: string, reason: string, notice = `The orchestrator dropped ${id}.`): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(task, "drop_task")) throw new Error(`${id} is already ${task.status}.`);
    const delegated = await this.delegates(task);
    await this.choice(task, "drop", reason);
    if (delegated) await this.recordDecided(task, "drop_task", "Dropped the task", reason);
    // The orchestrator made this move itself, so it needs no news of it.
    this.on.answered?.(id, "dropped: " + reason, undefined, false);
    await this.moves.drop(task, "The orchestrator dropped it: " + reason, { notice });
    return task;
  }

  /**
   * The orchestrator's move: drop a task and create a copy with the same title, brief, owned paths, skills, spec review request and `after`.
   * `changes` gives the copy another title, `after` or lifecycle. Unchanged, it keeps its lifecycle's name, with the stages the config has now.
   * The copy starts fresh, and its brief points at the old branch. Tasks waiting on the old one wait on the copy.
   */
  async recreateTask(
    id: string,
    reason: string,
    changes: { title?: string; after?: string[]; lifecycle?: string; type?: string; scope?: string } = {},
  ): Promise<{ old: Task; copy: Task; waiting: string[] }> {
    const old = await this.store.load(id);
    if (!old) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (!allows(old, "recreate_task")) throw new Error(`${id} is already done, so it can't be recreated.`);
    // The old task's dependents move to the copy, so a copy that built on one would wait on itself.
    const tasks = new Map((await this.store.list()).map((t) => [t.id, t]));
    const chain = (changes.after ?? []).filter((a) => tasks.get(a)?.status !== "dropped");
    for (const next of chain) {
      if (next === id)
        throw new Error(`The copy can't build on ${id} or on a task that waits on it. Recreate it with another after.`);
      const t = tasks.get(next);
      if (t && t.status !== "done") chain.push(...(t.after ?? []).filter((a) => !chain.includes(a)));
    }
    const brief = (await this.store.read(id, "brief.md")) ?? "";
    const line =
      `Recreated from ${id}, because ${reason}.` +
      (old.branch
        ? ` Its branch is ${old.branch}. Ask the worker to read it with git if it helps, for example \`git diff <base>...${old.branch}\`.`
        : "");
    // A repo that has dropped lifecycles: has no names left to keep.
    const lifecycle = changes.lifecycle ?? (this.workflow.lifecycles ? old.lifecycleName : undefined);
    const copy = await this.createTask({
      title: changes.title ?? old.title,
      brief: brief.replace(/\s+$/, "") + "\n\n" + line + "\n",
      owned: old.owned,
      after: changes.after ?? old.after,
      lifecycle,
      type: changes.type ?? old.type,
      scope: changes.scope ?? old.scope,
      skills: old.skills,
      reviewSpec: old.reviewSpec,
    });
    // Dependents move to the copy first, or dropping the old task would block them.
    const waiting: string[] = [];
    for (const t of await this.store.list()) {
      if (t.id === id || t.id === copy.id || t.status === "done" || t.status === "dropped" || !t.after?.includes(id))
        continue;
      await this.change(t, (saved) => ({
        after: [...new Set((saved.after ?? []).map((a) => (a === id ? copy.id : a)))],
      }));
      waiting.push(t.id);
    }
    const chat = `The orchestrator recreated ${id} as ${copy.id}.`;
    if (old.status !== "dropped") await this.dropTask(id, `recreated as ${copy.id}: ${reason}`, chat);
    // Dropping it closes a question. One that was already dropped has to be closed here.
    else if (old.question) {
      await this.change(old, { question: undefined });
      this.on.answered?.(id, `recreated as ${copy.id}: ${reason}`, undefined, chat);
    }
    return { old, copy, waiting };
  }

  /**
   * The spec agent drafts the spec from the brief, or revises it after the user's reply. It hands the spec in by
   * calling submit_spec: it's stored as spec.md, and comes to the user as a new message. The session stays open for
   * the user's next reply.
   */
  private async draftSpec(
    task: Task,
    reply?: string,
    images?: Image[],
    checked?: (ok: boolean) => void,
    joined?: SpecFlow,
    byOrchestrator = false,
  ) {
    // A rejoined turn is still for the words it was sent.
    if (joined?.said) ({ reply, images, byOrchestrator = false } = joined.said);
    const said: SpecReply | undefined =
      reply === undefined
        ? undefined
        : { reply, ...(images?.length ? { images } : {}), ...(byOrchestrator ? { byOrchestrator } : {}) };
    const wrote = byOrchestrator ? "The orchestrator wrote this note about the spec, not the user" : "The user replied";
    // A spec that advances starts the build before this flow ends, so one task can have two.
    const end = this.reload.begin("flow", task.id);
    this.startSpecRun(task);
    const stoodDown = () => this.stoodDown(task);
    if (reply !== undefined) this.revising.set(task.id, reply);
    try {
      if (!(await this.change(task, { status: "working", note: undefined }))) return;
      // From the copy as just saved, so it's the lifecycle the task has now.
      const spec = this.specStage(task);
      let switched: Switched | undefined;
      let w = this.specs.get(task.id);
      let prompt: string;
      if (joined) {
        prompt = "";
      } else if (w) {
        if (images?.length && !w.session.images) {
          checked?.(false);
          return await this.noImages(task, "spec agent", !checked);
        }
        prompt =
          reply === undefined
            ? "Try the spec again. Submit the whole spec with submit_spec."
            : `${wrote}:\n\n` + reply + "\n\nSubmit the whole revised spec with submit_spec.";
      } else {
        const template = await loadSpecTemplate(this.repo);
        if (stoodDown()) return;
        const holder: Seat = {
          session: undefined as never,
          grant: undefined as never,
          text: "",
          watch: { cwd: this.repo, checkout: true },
        };
        const opened = await this.openSession(
          task,
          spec.name,
          "spec",
          "spec agent",
          {
            cwd: this.repo,
            ...this.role(spec, "read-only"),
            instructions: [
              this.prompts.spec,
              adrRule("spec", this.prompts.adr),
              contributingRule("spec", this.repo),
              spec.instructions,
            ]
              .filter(Boolean)
              .join("\n\n"),
            headless: true,
            onEvent: this.specEvents(task.id, spec.name, holder),
          },
          { template },
        );
        holder.session = opened.session;
        holder.grant = opened.grant;
        if (stoodDown()) return holder.session.close();
        this.specs.set(task.id, holder);
        w = holder;
        // The check is the session's: an agent that can't take images fails closed, and the spec stays waiting for a reply.
        if (images?.length && !holder.session.images) {
          checked?.(false);
          return await this.noImages(task, "spec agent", !checked);
        }
        const brief = (await this.store.read(task.id, "brief.md")) ?? "";
        switched = await this.switchedFrom(task.id);
        const current =
          switched?.draft ?? (reply === undefined ? undefined : await this.store.read(task.id, "spec.md"));
        prompt = specPrompt(task, brief, template);
        // A new session knows nothing, as after a restart or a switch, so it gets the spec so far and the user's reply too.
        if (switched || reply !== undefined) {
          prompt += `\n\n## Spec so far\n${current ?? "(none yet)"}`;
          if (switched)
            prompt += `\n\nThe user switched this task to the ${task.lifecycleName} lifecycle. Write the spec again from the spec so far, as your instructions ask.`;
          const words = reply ?? switched?.reply;
          if (words !== undefined) prompt += `\n\n${words === reply ? wrote : "The user replied"}:\n\n${words}`;
          prompt += "\n\nSubmit the whole revised spec with submit_spec.";
        }
      }
      checked?.(true);
      const revised = joined?.revised ?? (reply !== undefined || switched?.draft !== undefined);
      for (let round = joined?.round ?? 0; ; round++) {
        w!.flow = { round, revised, ...(said ? { said } : {}) };
        const { markdown } = await this.submission(task, "spec agent", w!, prompt, round === 0 ? images : undefined, {
          carries: true,
        });
        if (stoodDown()) return;
        await this.store.write(task.id, "spec.md", String(markdown).trim());
        const problems = await this.owed(task, () => this.stageChecks(task, this.repo, spec.checks));
        if (stoodDown()) return;
        if (!problems.length) break;
        if (round >= MAX_ROUNDS)
          throw new Error(`The spec's checks still fail after ${MAX_ROUNDS} rounds:\n${problems.join("\n\n")}`);
        prompt =
          "The checks on your spec failed. Fix these and submit the whole spec again with submit_spec:\n\n" +
          problems.join("\n\n");
      }
      this.forgetRetries(task.id);
      await this.finishSpec(task, spec, revised, `The spec agent drafted ${task.id}'s spec.`);
    } catch (e) {
      if (stoodDown()) return void log("engine", "spec_stood_down", {}, task.id);
      if (e instanceof Paused) {
        this.paused.add(task.id);
        return void log("engine", "paused_for_reload", { stage: "spec" }, task.id);
      }
      if (!this.canWait(e)) logError("engine", "spec_failed", e, task.id);
      if (said) this.unfinished.set(task.id, said);
      if (this.canWait(e)) return await this.waitOut(task, e);
      await this.blocked(task, String(e instanceof Error ? e.message : e), { final: unclearable(e) });
    } finally {
      checked?.(true);
      end();
    }
  }

  /**
   * A spec that passed its checks goes in the thread, then the spec stage's advance applies. A switch waits until it's
   * posted or the task has left spec. who: how the spec's source is worded when the task queues.
   */
  private async finishSpec(task: Task, spec: ReadStage, revised: boolean, who: string) {
    await this.inSpecTurn(task.id, async () => {
      // The user can also decide while the checks run.
      if (this.stoodDown(task)) return;
      this.revising.delete(task.id);
      await this.store.write(task.id, SWITCHED, "");
      const text = (await this.store.read(task.id, "spec.md")) ?? "";
      // submit_spec only takes a spec with owned paths, and they define what the worker owns.
      const parsed = parseOwnedPaths(text);
      const owned = parsed && this.withDocs(parsed);
      if (owned && !(await this.change(task, { owned }))) return;
      // As saved now: the user can have asked for a review while the spec was drafted.
      const { reviewSpec } = this.store.current(task.id) ?? task;
      // Every draft that passed its checks goes in the thread, whether or not it waits for approval.
      this.on.report?.(task.id, {
        kind: "result",
        stage: "spec",
        role: "spec",
        text,
        ...(owned ? { owned } : {}),
        checks: [...new Set([...this.workflow.done.checks, ...this.ownChecks(task)])],
      });
      if (spec.advance === "auto" && !reviewSpec) await this.queue(task, who);
      else if (!reviewSpec && (await this.delegable(task))) await this.holdSpec(task, text, revised);
      else await this.toUser(task, text, revised);
    });
  }

  /** A small task: its brief is tried as its spec, and the spec agent drafts it when that doesn't pass. */
  private async briefThenDraft(task: Task, brief: string): Promise<void> {
    if ((await this.specFromBrief(task, brief)) !== "fallback") return;
    // Drafting it would replace the flow that took over from this one.
    if (this.stoodDown(task)) return;
    this.on.notice(`The spec agent is drafting ${task.id}'s spec.`);
    return this.draftSpec(task);
  }

  /**
   * A small task's brief is its spec (ADR 0030), when it passes the template check and the spec stage's checks. Returns
   * "fallback", with the thread saying why, when it doesn't: the caller then runs the spec agent from the same brief.
   * "stood down" means a switch replaced this spec stage, or the task was dropped, so nothing more runs. "paused" means a reload stopped
   * the checks, so the next Orbit tries the brief again.
   */
  private async specFromBrief(task: Task, brief: string): Promise<"used" | "fallback" | "stood down" | "paused"> {
    const end = this.reload.begin("flow", task.id);
    this.startSpecRun(task);
    let paused = false;
    try {
      await this.store.write(task.id, FROM_BRIEF, "1");
      const spec = this.specStage(task);
      const wrong = checkSpec(brief, await loadSpecTemplate(this.repo));
      if (this.stoodDown(task)) return "stood down";
      if (!wrong.length) {
        await this.store.write(task.id, "spec.md", brief.trim());
        wrong.push(...(await this.stageChecks(task, this.repo, spec.checks)));
      }
      if (this.stoodDown(task)) return "stood down";
      if (wrong.length) {
        // A brief that failed isn't a draft: a switch would hand it on as the spec so far.
        await this.store.remove(task.id, "spec.md");
        this.threadLine(task, `The brief didn't pass as a spec, so the spec agent will draft it:\n${wrong.join("\n")}`);
        log("engine", "spec_brief_fallback", { problems: wrong }, task.id);
        return "fallback";
      }
      this.threadLine(task, "This spec is the orchestrator's brief: the task is small, so no spec agent drafted it.");
      log("engine", "spec_from_brief", {}, task.id);
      this.forgetRetries(task.id);
      await this.change(task, { status: "working", note: undefined });
      await this.finishSpec(task, spec, false, `${task.id}'s brief passed as its spec.`);
      return "used";
    } catch (e) {
      // First: a brief whose flow was replaced isn't tried again.
      if (this.stoodDown(task)) return "stood down";
      if (this.reload.paused(e)) {
        paused = true;
        log("engine", "paused_for_reload", { stage: "spec" }, task.id);
        return "paused";
      }
      // Whatever went wrong, the spec agent still drafts it.
      logError("engine", "spec_brief_fallback", e, task.id);
      this.threadLine(
        task,
        `The brief couldn't be used as a spec (${e instanceof Error ? e.message : e}), so the spec agent will draft it.`,
      );
      return "fallback";
    } finally {
      if (!paused) await this.store.write(task.id, FROM_BRIEF, "");
      end();
    }
  }

  private postSpec(task: Task, spec: string, revised: boolean, restored = false) {
    this.drafts.set(task.id, spec);
    this.store.patchState(task.id, (s) => {
      s.draft = spec;
    });
    const id = cardId(task.id, "spec");
    this.specCards.set(task.id, id);
    this.on.card({
      id,
      taskId: task.id,
      stage: "spec",
      from: "Spec agent",
      title: `${task.id} ${task.title} - approve the ${revised ? "revised " : ""}spec`,
      summary:
        spec +
        "\n\nOwned paths you approve: " +
        task.owned.join(", ") +
        "\n\nCommit: " +
        git.taskMessage(task, this.workflow.commits),
      actions: ["approve", "reject"],
      ...(restored ? { restored } : {}),
    });
  }

  /** The spec goes to you: its card, and the task waits on you. A card already showing the draft stays as it is. */
  private async toUser(task: Task, spec: string, revised: boolean, shown = false, restored = false) {
    await this.store.write(task.id, HELD, "");
    if (!(await this.change(task, { status: "needs-you", note: undefined }))) return;
    if (!shown) this.postSpec(task, spec, revised, restored);
  }

  /** Whether you've written in the task's thread: a say from you, or a reply. */
  private async userWrote(id: string): Promise<boolean> {
    if (await this.store.read(id, SPEC_USER)) return true;
    const lines = ((await this.store.read(id, "thread.jsonl")) ?? "").split("\n");
    return lines.some((line) => {
      try {
        const e = JSON.parse(line);
        return (e.kind === "say" && e.from === "you") || (e.kind === "answer" && e.answer?.kind === "reply");
      } catch {
        return false;
      }
    });
  }

  /** The spec stage as the current config has it, for a task's lifecycle. */
  private currentSpecStage(task: Task) {
    return (taskLifecycle(this.workflow, task.lifecycleName) ?? this.workflow).spec;
  }

  /** Whether the orchestrator may read this task's spec first: delegate in the task's saved stage and in the config now, and you haven't written. One you asked to review never comes here. */
  private async delegable(task: Task): Promise<boolean> {
    return (
      this.specStage(task).advance === "delegate" &&
      this.currentSpecStage(task).advance === "delegate" &&
      !(await this.userWrote(task.id))
    );
  }

  /** The orchestrator reads the draft first. It's told, and the task isn't waiting on you. */
  private async holdSpec(task: Task, text: string, revised: boolean) {
    const hold = `${Date.now().toString(36)}${(holds++).toString(36)}`;
    await this.store.write(task.id, HELD, hold);
    if (!(await this.change(task, { status: "working", note: "The orchestrator is reading the spec." }))) return;
    // Its card is up, so your a and r still work and win. The task only waits on you once the orchestrator hands it over.
    this.postSpec(task, text, revised);
    log("engine", "spec_held", {}, task.id);
    this.on.update?.(
      `${task.id}'s spec draft is ready, and you read it first: the user hasn't been asked to approve it yet. Call approve_spec to approve it, revise_spec to send it back to the spec agent with a note, or end your turn without either, which approves it for the user. A spec that isn't routine must go back with revise_spec.\n\nOwned paths: ${task.owned.join(", ")}\n\nDraft:\n\n${text}`,
      true,
      task.id,
      hold,
    );
  }

  /** The orchestrator's turn ended: each spec hold it was told of, and still has, is approved for the user. It goes to them instead when the turn never read it (`read` false: it failed or never started), an owned path is protected or they've written. A newer hold is left for its own turn. */
  async specTurnEnded(told: { id: string; hold: string }[], read = true) {
    for (const { id, hold } of told) {
      await this.inSpecTurn(id, async () => {
        const task = await this.store.load(id);
        if (!task || task.stage !== "spec" || (await this.store.read(id, HELD)) !== hold) return;
        const hit = this.protectedHit(task);
        if (!read || hit.length || (await this.userWrote(id))) {
          log(
            "engine",
            "spec_to_user",
            {
              why: !read
                ? "the orchestrator's turn failed or never started, so nobody read the draft"
                : hit.length
                  ? "the orchestrator's turn ended without a call, and an owned path is protected"
                  : "the orchestrator's turn ended without a call, and the user has written",
            },
            id,
          );
          return this.heldToUser(task);
        }
        log(
          "engine",
          "spec_auto_approved",
          { why: "the orchestrator's turn ended without approve_spec or revise_spec" },
          id,
        );
        const line = "Approved for you: the orchestrator didn't decide";
        this.threadLine(task, line);
        this.on.notice(`${id}: ${line}`);
        await this.approveHeld(task, `The orchestrator didn't decide on ${id}'s spec, so Orbit approved it.`);
      });
    }
  }

  /** A spec the orchestrator held goes to you, with the draft it was shown. */
  private async heldToUser(task: Task) {
    const text = this.drafts.get(task.id) ?? (await this.store.read(task.id, "spec.md")) ?? "";
    const card = this.specCards.get(task.id);
    await this.toUser(task, text, false, !!card && !this.withdrawn.has(card));
    this.on.notice(`${task.id}'s spec is waiting for you.`);
  }

  /**
   * The orchestrator's review_spec: the user asked to review this task's spec, so it waits for them whatever advance
   * says. A draft the orchestrator holds goes to them now. Throws with why when the task isn't at spec.
   */
  reviewSpec(id: string): Promise<Task> {
    return this.inSpecTurn(id, async () => {
      const saved = await this.store.load(id);
      if (!saved) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
      const past = (t: Task) =>
        new Error(
          t.status === "done" || t.status === "dropped"
            ? `${id} is ${t.status}, so its spec can't be reviewed.`
            : `${id} is at ${t.stage}, ${t.status}: it's past its spec, so the spec can't wait for a review.`,
        );
      if (saved.stage !== "spec" || saved.status === "done" || saved.status === "dropped") throw past(saved);
      const held = !!(await this.store.read(id, HELD));
      if (!(await this.change(saved, { reviewSpec: true }, (t) => t.stage === "spec" && t.status !== "done")))
        throw past((await this.store.load(id)) ?? saved);
      log("engine", "spec_review_requested", { held }, id);
      if (held) await this.heldToUser(saved);
      return saved;
    });
  }

  /** The owned paths the merge policy protects. */
  private protectedHit(task: Task): string[] {
    const { protect } = (taskLifecycle(this.workflow, task.lifecycleName) ?? this.workflow).merge;
    // An owned folder overlaps a glob when it holds, or sits in, the glob's literal folder.
    const base = (g: string) => {
      const at = g.search(/[*?[{]/);
      return at < 0 ? g : g.slice(0, at).replace(/[^/]*$/, "");
    };
    return task.owned.filter(
      (p) =>
        isProtected(p, protect) || protect.some((g) => base(g).replace(/\/+$/, "") !== "" && overlaps([p], [base(g)])),
    );
  }

  /**
   * Moves a held spec on as your approval does: the hold clears, the shown draft becomes spec.md and the task queues.
   * chat is false when `why` is all the chat needs.
   */
  private async approveHeld(task: Task, why: string, chat?: false) {
    const id = task.id;
    await this.store.write(id, HELD, "");
    const shown = this.drafts.get(id);
    if (shown !== undefined) await this.store.write(id, "spec.md", shown);
    this.on.answered?.(id, "approved", undefined, chat);
    await this.queue(task, why);
  }

  /** What approve_spec and revise_spec check. Throws with why they can't, having changed nothing. */
  private async heldSpec(id: string, tool: "approve_spec" | "revise_spec"): Promise<Task> {
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
    if (task.stage !== "spec" || task.status === "done" || task.status === "dropped")
      throw new Error(`${id} is at ${task.stage}, ${task.status}, not at spec. ${tool} works only on a spec you hold.`);
    if (task.reviewSpec)
      throw new Error(`The user asked to review ${id}'s spec, so it's theirs to approve. ${tool} is refused.`);
    if (this.specStage(task).advance !== "delegate" || this.currentSpecStage(task).advance !== "delegate")
      throw new Error(`${id}'s spec stage isn't set to delegate, so the user approves its spec. ${tool} is refused.`);
    if (!(await this.store.read(id, HELD)))
      throw new Error(`You aren't holding ${id}'s spec: it's with the user or the spec agent. ${tool} is refused.`);
    if (await this.userWrote(id))
      throw new Error(`The user has written in ${id}'s thread, so its spec is theirs to approve. ${tool} is refused.`);
    return task;
  }

  /** The orchestrator's approve_spec: moves the spec on as your approval does. */
  approveSpec(id: string, reason: string): Promise<Task> {
    return this.inSpecTurn(id, async () => {
      const task = await this.heldSpec(id, "approve_spec");
      const hit = this.protectedHit(task);
      const { protect } = (taskLifecycle(this.workflow, task.lifecycleName) ?? this.workflow).merge;
      if (hit.length)
        throw new Error(
          `${id} owns ${hit.join(", ")}, which the merge policy protects (${protect.join(", ")}), so the user approves its spec. approve_spec is refused.`,
        );
      await this.choice(task, "approve_spec", reason);
      await this.recordDecided(task, "approve_spec", "Approved the spec", reason);
      await this.approveHeld(task, `The orchestrator approved ${id}'s spec.`, false);
      return task;
    });
  }

  /** The orchestrator's revise_spec: its note goes to the spec agent, as a reply of yours does. */
  reviseSpec(id: string, note: string, reason: string): Promise<Task> {
    return this.inSpecTurn(id, async () => {
      const task = await this.heldSpec(id, "revise_spec");
      await this.choice(task, "revise_spec", reason, { note });
      await this.recordDecided(
        task,
        "revise_spec",
        `Sent the spec back with the note: ${note.trim()}`,
        reason,
        `The orchestrator sent ${id}'s spec back.`,
      );
      await this.store.write(id, HELD, "");
      this.threadLine(task, `The orchestrator sent the spec back: ${reason}`);
      void this.draftSpec(task, note, undefined, undefined, undefined, true);
      return task;
    });
  }

  /** The user's written reply about a task in spec goes to its spec agent, which revises the spec. */
  replySpec(id: string, text: string, images?: Image[]): Promise<boolean | "no-images"> {
    return this.inSpecTurn(id, () => this.replyToSpec(id, text, images));
  }

  private async replyToSpec(id: string, text: string, images?: Image[]): Promise<boolean | "no-images"> {
    const task = await this.store.load(id);
    if (!task || task.stage !== "spec" || (task.status !== "needs-you" && !(await this.store.read(id, HELD))))
      return false;
    // From now on the spec is yours: the orchestrator doesn't hold the next draft.
    await this.store.write(id, SPEC_USER, "1");
    await this.store.write(id, HELD, "");
    // A spec agent already running that can't take images never gets the reply: nothing starts.
    if (images?.length && this.specs.get(id) && !this.specs.get(id)!.session.images) {
      this.noImagesNotice(task, "spec agent");
      return "no-images";
    }
    // With images, wait until the spec agent's session is known to take them: a session opened now is checked in draftSpec.
    if (!images?.length) {
      void this.draftSpec(task, text);
      return true;
    }
    const taken = new Promise<boolean>((resolve) => void this.draftSpec(task, text, images, resolve));
    return (await taken) ? true : "no-images";
  }

  private noImagesNotice(task: Task, who: string) {
    this.on.notice(
      `${task.id}'s ${who} (${this.specStage(task).agent}) can't take images, so your reply wasn't sent. Send it again without them.`,
      "bad",
    );
  }

  /** The spec agent can't take images: say so, and leave the spec waiting for a reply. closed: its card went when the reply was taken, so it's posted again. */
  private async noImages(task: Task, who: string, closed: boolean) {
    // The reply was refused, so no later turn is owed it.
    this.store.clearNextJob(task.id);
    this.noImagesNotice(task, who);
    if (closed)
      return this.toUser(task, this.drafts.get(task.id) ?? (await this.store.read(task.id, "spec.md")) ?? "", true);
    await this.change(task, { status: "needs-you" });
  }

  private specEvents(id: string, stage: string, holder: Seat): (e: AgentEvent) => void {
    return (e) => {
      this.count(id, stage, e);
      if (e.kind === "text") holder.text += e.text;
    };
  }

  private reviewEvents(id: string, stage: string, seat: Seat): (e: AgentEvent) => void {
    return (e) => {
      if (e.kind === "text") seat.text += e.text;
      if (e.kind === "denied") (seat.denied ??= []).push(e.title);
      if (e.kind === "refused") seat.refused = e.note;
      this.count(id, stage, e);
    };
  }

  private stepEvents(task: Task, name: string, w: Seat): (e: AgentEvent) => void {
    const feed = this.feed(task, name);
    return (e) => {
      if (e.kind === "text") w.text += e.text;
      if (e.kind === "denied") (w.denied ??= []).push(e.title);
      feed(e);
    };
  }

  /** A task's live feed, its tokens counted under stage. worker: the events are its worker's. */
  private feed(task: Task, stage: string, worker = false): (e: AgentEvent) => void {
    const taskId = task.id;
    return (e) => {
      const w = worker ? this.workers.get(taskId) : undefined;
      this.count(taskId, stage, e);
      if (e.kind === "text") {
        if (w) w.text += e.text;
        this.on.feed(taskId, { kind: "text", text: e.text });
      } else if (e.kind === "refused") {
        if (w) w.refused = e.note;
      } else if (e.kind === "tool") {
        this.on.feed(taskId, {
          kind: "tool",
          id: e.id,
          title: e.title,
          status: e.status,
          toolKind: e.toolKind,
          locations: e.locations,
        });
        if (!(e as LiveEvent).seen) void this.store.event(taskId, { type: "tool", title: e.title, status: e.status });
      }
    };
  }

  /**
   * How a role's session starts: its agent, model and effort, and what keeps it from editing. Claude gets the
   * PreToolUse hook (the owned paths, or none for a read-only role). Codex has no hooks, so its sandbox mode does it,
   * and Orbit checks what every agent left after each of its turns.
   */
  private role(
    ref: AgentRef,
    access: "read-only" | "workspace-write",
    owned: string[] = [],
  ): Pick<SessionOptions, "model" | "effort" | "access" | "owned"> & { agent: AgentKind } {
    return { agent: ref.agent, model: ref.model, effort: ref.effort, access, owned };
  }

  /**
   * Sends the worker one message and returns the summary it hands in with submit_build. Then Orbit checks the turn,
   * whichever agent the worker is: files the turn changed outside the owned paths are put back, and the worker gets one prompt
   * naming them. A second time blocks the task. The worker's branch must also be where Orbit left it.
   * extra names files outside the owned paths that this turn may change, such as ones a rebase conflicted in.
   * A rejoined turn is given the flow it was saved with, and its message isn't sent again.
   */
  private async turn(task: Task, text: string, flow: WorkerFlow, extra: string[] = []): Promise<string> {
    return (await this.turnOf(task, text, flow, extra))!;
  }

  /** What the user told the worker that no prompt has carried yet. */
  private unsentMessages(id: string): WorkerMessage[] {
    return this.store.workerMessages(id).filter((m) => !m.sent);
  }

  /** The messages as the worker reads them, for a prompt. */
  private heardText(messages: WorkerMessage[], when: "first" | "mid" | "idle"): string {
    const list = messages.map((m) => "- " + m.text.replace(/\n/g, "\n  ")).join("\n");
    const many = messages.length > 1;
    const sent = `The user sent you ${many ? "messages" : "a message"} directly${when === "mid" ? " while you worked" : ""}:\n${list}\n\nAnswer ${many ? "them" : "it"} in your reply.`;
    return when === "first"
      ? sent + " Then go on with your task.\n\n"
      : when === "idle"
        ? sent + " Call submit_build only if you changed files."
        : sent;
  }

  /** Whether a reply in the task's thread can go to its worker: the task is on a build stage and still in play. */
  private canMessage(task: Task): boolean {
    if (
      task.stage !== "build" ||
      task.halted ||
      !(["working", "queued", "needs-you", "blocked"] as string[]).includes(task.status)
    )
      return false;
    return this.stagesOf(task).find((s) => s.name === task.step)?.kind === "build";
  }

  async canMessageWorker(id: string): Promise<boolean> {
    const task = await this.store.load(id);
    return !!task && this.canMessage(task);
  }

  /**
   * The user's words for a task's worker (ADR 0024, hands-on). Saved first, so a reload keeps it, and told to the
   * orchestrator in its next updates without waking it. A worker mid-turn gets it when the turn ends. One between
   * turns gets it in its next prompt. A task stopped at build gets a turn for it. Returns false, saving nothing, when the
   * task isn't on a build stage.
   */
  async messageWorker(id: string, text: string): Promise<boolean> {
    const task = await this.store.load(id);
    if (!task || !this.canMessage(task)) return false;
    const saved = this.store.addWorkerMessage(id, text);
    log("engine", "worker_message", { message: saved.id, text, status: task.status }, id);
    this.on.update?.(`The user messaged ${id}'s worker directly. Their words:\n${text}`, false, id);
    if (this.turning.has(id) || this.messaging.has(id) || task.status === "working" || task.status === "queued")
      return true;
    void this.messageTurn(id);
    return true;
  }

  /**
   * A turn for the user's messages, on a task stopped at build. A turn that changes no files owes no hand-in: the task
   * stays as it was. One that changes files hands in as usual, and the checks and the flow after them follow.
   */
  private async messageTurn(id: string) {
    this.messaging.add(id);
    const end = this.reload.begin("flow", id);
    let task = await this.store.load(id);
    try {
      // With no worktree, there's nothing for a worker to run in. The messages go in its first prompt.
      if (!task?.worktree || !this.canMessage(task) || !(await Bun.file(task.worktree + "/.git").exists())) return;
      const stage = this.buildStageOf(task);
      const open = this.workers.get(id);
      let text: string;
      if (open?.stage === stage.name) text = this.heardText(this.unsentMessages(id), "idle");
      else {
        // The messages go once the user has said which model that worker runs (afterPick).
        if (this.askedPick(id, workerKey(stage.name))) return;
        // No worker left, as after a restart: a new one gets the usual prompt, which holds the messages.
        if (open) {
          open.session.close();
          this.workers.delete(id);
        }
        await this.startWorker(task, stage);
        text = `${await this.taskPrompt(task, this.at(task))}\n\n${this.ownLine(task)}${templateLine(task.worktree)}\n\nThe user's messages to you are above. Answer them in your reply. Call submit_build only if you changed files.`;
      }
      this.base.set(id, task.base!);
      const reply = await this.turnOf(task, text, { then: "build" }, [], true);
      if (reply === undefined) {
        log("engine", "worker_message_answered", { changed: false }, id);
        return;
      }
      this.active.add(id);
      this.limits.places?.put([id], true);
      await this.change(task, { status: "working", note: undefined });
      // It's one more busy worker in the notes of the tasks that wait.
      if (this.active.size > this.limits.workers) void this.pump();
      this.on.answered?.(id, "The worker changed files after your message, so Orbit runs the checks again.", "orbit");
      await this.afterBuild(task, reply);
    } catch (e) {
      if (task) await this.failed(task, e);
      else logError("engine", "worker_message", e, id);
    } finally {
      this.messaging.delete(id);
      end();
    }
  }

  /**
   * What a worker's turn leaves in its worktree, as one string: the commit and each uncommitted file's contents. A turn
   * that changes none of it leaves this the same. at: the worktree, when the caller has only just read it.
   */
  private async marks(task: Task, at?: Awaited<ReturnType<typeof git.headAndDirty>>): Promise<string> {
    const wt = task.worktree!;
    const { head, dirty } = at ?? (await git.headAndDirty(wt));
    return JSON.stringify([head, await git.readContents(wt, [...dirty].sort())]);
  }

  /**
   * A worker's turn that may hand in nothing. With `optional`, a turn whose files are the same as before it (marks) owes no
   * hand-in, and this returns undefined. Otherwise it's turn(). Messages from the user that no prompt has carried go
   * first in the prompt.
   */
  private async turnOf(
    task: Task,
    text: string,
    flow: WorkerFlow,
    extra: string[] = [],
    optional = false,
  ): Promise<string | undefined> {
    text = await this.onPick(task, text, flow, extra);
    const w = this.workers.get(task.id)!;
    if (!w.join) {
      // Before the messages below count as sent.
      this.stopIfLimited(task, "worker");
      text = await this.pickUp(task, text);
      const owed = this.unsentMessages(task.id);
      if (owed.length) {
        // A prompt that holds them already, like a new worker's, isn't given them twice.
        const fresh = owed.filter((m) => !text.includes(m.text));
        if (fresh.length) text = this.heardText(fresh, "first") + text;
        this.store.markWorkerMessagesSent(
          task.id,
          owed.map((m) => m.id),
        );
        w.answers = true;
      }
    }
    this.turning.add(task.id);
    try {
      return await this.runTurn(task, text, flow, extra, optional);
    } finally {
      this.turning.delete(task.id);
    }
  }

  /**
   * The first turn of a worker that takes over after a usage limit: its text, with a line in front about the work already
   * there, and the messages that went to the worker before it.
   */
  private async pickUp(task: Task, text: string): Promise<string> {
    if (!this.pickingUp.delete(task.id)) return text;
    const wt = task.worktree!;
    const owned = this.ownedNow(task);
    const there =
      (await git.committedFiles(wt, task.base!)).length > 0 ||
      (await git.dirtyFiles(wt)).some((f) => isOwned(wt, f, owned));
    const heard = workerMessagesSection(
      "The user's messages to the worker",
      this.store.workerMessages(task.id).filter((m) => m.sent && !text.includes(m.text)),
    ).trim();
    return [there ? TAKES_OVER : "", heard, text].filter(Boolean).join("\n\n");
  }

  /**
   * Before a worker's turn: with a pick waiting, the worker's session closes and one on the pick takes the turn. It's new
   * to the task, so the spec goes in front, unless the turn's text has it. Returns the turn's text. A turn from before a
   * reload whose prompt never went out goes to the new session too.
   */
  private async onPick(task: Task, text: string, flow: WorkerFlow, extra: string[]): Promise<string> {
    const w = this.workers.get(task.id)!;
    const unsent = w.join?.attempt === 0 && !flow.putBack ? w.join.unsent : undefined;
    if ((w.join && !unsent) || !this.owesPick(task.id, workerKey(w.stage), "worker")) return text;
    if (unsent) text = unsent.text;
    const stages = this.stagesOf(task);
    const at = stages.findIndex((s) => s.name === w.stage);
    const owned = this.ownedNow(task);
    const outside = extra.filter((f) => !isOwned(task.worktree!, f, owned));
    w.session.close();
    this.workers.delete(task.id);
    await this.startWorker(task, stages[at] as BuildStage, undefined, [...new Set([...w.extra, ...outside])]);
    if (text.includes(`# Task ${task.id}: `)) return text;
    const heard = workerMessagesSection(
      "The user's messages to the worker",
      this.store.workerMessages(task.id).filter((m) => m.sent),
    );
    return `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}${await this.handed(task, at)}${heard}\n\n${this.ownLine(task)}${templateLine(task.worktree)}\n\nAnother agent worked on this task before you. Its work is in this worktree, so carry on from it.\n\n${text}`;
  }

  /** Whether a pick waits for this seat's next session: what the seat runs isn't it. Never while draining or while the user is asked about another, when no session starts. */
  private owesPick(id: string, key: string, label: string): boolean {
    if (this.reload.draining || this.askedPick(id, key)) return false;
    const { picks, running } = this.store.models(id);
    const pick = picks?.[key];
    return !!pick && !sameRun(running?.[label], pick);
  }

  /** Every worker and reviewer in the task's list, and whether each still has work to do where the task is now. */
  private seatsOf(task: Task): TaskSeat[] {
    const stages = this.stagesOf(task);
    const at = task.stage === "spec" ? 0 : this.at(task);
    const left = task.stage !== "merge" && task.status !== "done" && task.status !== "dropped";
    const several = stages.filter((s) => s.kind === "build").length > 1;
    return stages.flatMap((stage, i): TaskSeat[] => {
      if (stage.kind === "build") {
        const open = left && !stages.some((s, j) => s.kind === "build" && j > i && j <= at);
        return [
          {
            key: workerKey(stage.name),
            role: "implement",
            stage,
            label: "worker",
            ref: (this.escalated.has(`${task.id} ${stage.name}`) && stage.escalate) || stage,
            open,
            name: several ? `Worker (${stage.name})` : "Worker",
            who: several ? `the ${stage.name} worker` : "the worker",
          },
        ];
      }
      if (stage.kind !== "review") return [];
      return reviewerSeats(stages, stage).map(({ name, ref }) => ({
        key: reviewerKey(stage.name, name),
        role: "review",
        stage,
        label: name,
        ref,
        open: left && at <= i,
        name: `Reviewer ${name}`,
        who: `reviewer ${name}`,
      }));
    });
  }

  /** The seat's open session, if it has one. */
  private sessionOf(id: string, seat: TaskSeat): AgentSession | undefined {
    if (seat.role === "review") return this.reviewers.session(id, seat.label);
    const w = this.workers.get(id);
    return w?.stage === seat.stage.name ? w.session : undefined;
  }

  /** The reviewer a seat in the list is, or undefined for a worker. */
  private reviewerOf(id: string, { stage, label, ref }: TaskSeat): ReviewerSeat | undefined {
    return stage.kind === "review" ? this.reviewers.of(id, stage, { name: label, ref }) : undefined;
  }

  /** What a seat runs now: its open session's own word, else what it ran last, else what its first session will run. */
  private runs(id: string, seat: TaskSeat): AgentRef {
    const { picks, running } = this.store.models(id);
    const last = running?.[seat.label];
    const ref =
      this.reviewerOf(id, seat)?.runs() ?? (last?.stage === seat.stage.name ? last : (picks?.[seat.key] ?? seat.ref));
    const options = this.sessionOf(id, seat)?.options;
    const model = modelOption(options)?.current ?? ref.model;
    const effort = (isAgent(ref.agent) ? effortOption(spec(ref.agent), options)?.current : undefined) ?? ref.effort;
    return { agent: ref.agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  /** A pick that waits for the seat's next session. */
  private nextPick(id: string, seat: TaskSeat): AgentRef | undefined {
    const reviewer = this.reviewerOf(id, seat);
    if (reviewer) return reviewer.waiting();
    const { picks, running } = this.store.models(id);
    const pick = picks?.[seat.key],
      last = running?.[seat.label];
    return pick && last?.stage === seat.stage.name && !sameRun(last, pick) ? pick : undefined;
  }

  /**
   * Why each agent that can't take the seat can't: its guard, a list of skills it can't be kept to, or a plugin it can't load. With a model, the
   * skills that come with it count too.
   */
  private refusals(seat: TaskSeat, model?: string): Partial<Record<AgentKind, string>> {
    const skills = skillsFor(
      this.skillRules(),
      SKILL_ROLE[seat.role],
      instructionSkills(seat.stage.instructions),
    ) as string[];
    const models = this.modelRules();
    const plugins = pluginsFor(this.pluginRules(), SKILL_ROLE[seat.role]);
    const out: Partial<Record<AgentKind, string>> = {};
    for (const kind of agentKinds()) {
      let why = guardRefusal(kind, seat.role);
      if (!why && !filtersSkills(kind)) {
        const bundled = modelSkills(models, { agent: kind, model });
        if (skills.length)
          why = `${agentLabel(kind)} can't be kept to the skills this role is given: ${skills.join(", ")}.`;
        else if (bundled.length)
          why = `${agentLabel(kind)} can't be kept to the skills \`modelSkills\` in config.json gives ${model}: ${bundled.join(", ")}.`;
      }
      if (!why && plugins.length && !loadsPlugins(kind))
        why = `${agentLabel(kind)} can't load the Claude Code plugins this role has on: ${plugins.join(", ")}.`;
      if (why) out[kind] = why;
    }
    return out;
  }

  /** The task's workers and reviewers that still have work to do, for the model picker, or why there are none. */
  async openAgents(id: string): Promise<{ agents: OpenAgent[] } | { why: string }> {
    const task = await this.store.load(id);
    if (!task) return { why: `There's no task ${id}` };
    if (task.status === "done" || task.status === "dropped")
      return { why: `${id} is ${task.status}, so its models can't change` };
    const seats = this.seatsOf(task).filter((s) => s.open);
    if (!seats.length) return { why: `No worker or reviewer on ${id} has work left` };
    return {
      agents: seats.map((seat) => {
        const now = this.runs(id, seat),
          next = this.nextPick(id, seat);
        return {
          key: seat.key,
          name: seat.name,
          who: seat.who,
          now,
          ...(next ? { next } : {}),
          options: this.sessionOf(id, seat)?.options,
          refused: this.refusals(seat),
        };
      }),
    };
  }

  // A model the user names in the chat (ADR 0080)

  /** The pick the user is being asked about, or has said yes to and Orbit is still applying, for this task. With a key, only that worker's or reviewer's. */
  private askedPick(id: string, key?: string): PendingPick | undefined {
    const p = pendingPick(this.repo);
    if (!p || p.task !== id || (key !== undefined && p.key !== key)) return undefined;
    return p.answered || this.store.planQuestion()?.id === p.question ? p : undefined;
  }

  /**
   * The orchestrator's move: propose a model the user named for one worker or reviewer of an open task. Everything is
   * checked first, then the user is asked. No model changes until they say yes.
   */
  async proposeModel(id: string, raw: unknown): Promise<void> {
    const load = async () => {
      const task = await this.store.load(id);
      if (!task) throw new Error(`There's no task ${id}. Call list_tasks to see the IDs.`);
      if (task.status === "done" || task.status === "dropped")
        throw new Error(`${id} is ${task.status}, so its models can't change.`);
      return task;
    };
    const { pick } = await this.checkAsk(await load(), raw);
    // Reading what the agent offers can take a while, so the task may have moved on.
    const task = await load();
    this.askPick(task, findSeat(this.seatsOf(task), parseAsk(raw), id), pick);
  }

  /** Reads and checks a proposed pick, as the model picker would allow it. Throws with why it can't be made. */
  private async checkAsk(task: Task, raw: unknown): Promise<{ seat: TaskSeat; pick: PendingPick["pick"] }> {
    if (pendingPick(this.repo)?.answered)
      throw new Error("Orbit is still making the last model change the user agreed to. Try again in a moment.");
    const ask = parseAsk(raw);
    const seat = findSeat(this.seatsOf(task), ask, task.id);
    const guard = this.refusals(seat)[ask.agent];
    if (guard) throw new Error(guard);
    if (!this.offers) throw new Error("Orbit can't read which models the agent offers.");
    const live = this.sessionOf(task.id, seat);
    const pick = offeredPick(
      ask,
      await this.offers(ask.agent, live && this.runs(task.id, seat).agent === ask.agent ? live.options : undefined),
    );
    // A model can bring skills of its own that the agent can't be kept to.
    const refused = this.refusals(seat, pick.model)[ask.agent];
    if (refused) throw new Error(refused);
    return { seat, pick };
  }

  /** Asks the user about a checked pick, and saves it. It runs without a pause, so no session for the seat starts in between. */
  private askPick(task: Task, seat: TaskSeat, pick: PendingPick["pick"]) {
    const now = this.runs(task.id, seat),
      next = this.nextPick(task.id, seat);
    // As pickFor does.
    const effort = pick.effort ?? (pick.agent === now.agent ? now.effort : undefined);
    pick = { agent: pick.agent, model: pick.model, ...(effort ? { effort } : {}) };
    if (sameRun(next ?? now, pick))
      throw new Error(
        `${seat.who[0]!.toUpperCase()}${seat.who.slice(1)} runs ${runText(pick)} already, so there's no model to change.`,
      );
    const { text, options } = pickQuestion(task, seat.who, now, next, pick);
    this.askPlan(text, options);
    savePendingPick(this.repo, {
      question: this.store.planQuestion()!.id,
      task: task.id,
      key: seat.key,
      who: seat.who,
      was: runText(next ?? now),
      pick,
    });
    log("engine", "model_proposed", { seat: seat.label, stage: seat.stage.name, ...pick }, task.id);
  }

  /**
   * The plan question was answered or closed. A yes applies the pick that waits on it, and anything else clears it. Either
   * way the task goes on. Returns what Orbit did, for the chat and the orchestrator's turn, or undefined when no pick waited
   * on this question. Only a yes takes time.
   */
  settlePick(question: string, answer: string): Promise<string> | string | undefined {
    const p = pendingPick(this.repo);
    if (!p || p.answered) return undefined;
    if (p.question === question && isYes(answer)) {
      savePendingPick(this.repo, { ...p, answered: true });
      return this.applyPick(p);
    }
    savePendingPick(this.repo, undefined);
    void this.afterPick(p.task);
    return p.question === question ? `Orbit changed no model on ${p.task}: ${p.who} stays on ${p.was}.` : undefined;
  }

  /** Makes the change the user said yes to. While Orbit is reloading or restarting it stays saved, and is made after. */
  private async applyPick(p: PendingPick): Promise<string> {
    const stopping = () => this.reload.draining || this.reload.closing;
    const later = `Orbit is restarting. It changes ${p.who}'s model on ${p.task} after that.`;
    if (stopping()) return later;
    let said: string;
    try {
      said = `Orbit changed a model on ${p.task}: ${(await this.changeModel(p.task, p.key, p.pick, true)).slice(MODEL_CHANGED.length)}`;
    } catch (e) {
      if (stopping()) return later;
      said = `Orbit changed no model on ${p.task}. ${e instanceof Error ? e.message : e}`;
    }
    savePendingPick(this.repo, undefined);
    void this.afterPick(p.task);
    return said;
  }

  /** The question is settled, so what waited for it goes on: the queue, and your messages to a stopped task's worker. */
  private async afterPick(id: string) {
    try {
      const task = await this.store.load(id);
      if (
        task &&
        (task.status === "needs-you" || task.status === "blocked") &&
        this.canMessage(task) &&
        this.unsentMessages(id).length &&
        !this.messaging.has(id) &&
        !this.reload.draining
      )
        void this.messageTurn(id);
    } catch (e) {
      logError("engine", "after_pick", e, id);
    }
    await this.pump();
  }

  /** After a restart, or one that was cancelled: makes the change you said yes to while it waited. */
  private async applyAnswered() {
    const p = pendingPick(this.repo);
    if (!p?.answered || this.reload.draining) return;
    const said = await this.applyPick(p);
    if (pendingPick(this.repo)?.answered) return;
    this.on.notice(said);
    this.on.update?.(said, false, p.task);
  }

  /** Picks in hand, by task: one at a time, so two for the same session can't cross. */
  private picking = new Map<string, Promise<unknown>>();

  /**
   * The user's move: another agent, model or effort for one of the task's workers or reviewers, for this task only. A
   * session that can switch does so at once, mid-turn or not. Otherwise the pick waits, the turn in hand finishes, and the
   * seat's next turn starts a session on it. Returns the thread's line. Throws with why when it can't, having changed nothing.
   * told: the caller tells the orchestrator.
   */
  changeModel(
    id: string,
    key: string,
    pick: { agent: string; model: string; effort?: string },
    told = false,
  ): Promise<string> {
    const next = (this.picking.get(id) ?? Promise.resolve()).then(() =>
      this.reload.around("flow", id, () => this.pickFor(id, key, pick, told)),
    );
    this.picking.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  private async pickFor(
    id: string,
    key: string,
    pick: { agent: string; model: string; effort?: string },
    told: boolean,
  ): Promise<string> {
    if (this.reload.draining || this.reload.closing)
      throw new Error("Orbit is reloading or restarting. Pick again once it's back.");
    const task = await this.store.load(id);
    if (!task) throw new Error(`There's no task ${id}.`);
    const seat = this.seatsOf(task).find((s) => s.key === key);
    if (task.status === "done" || task.status === "dropped")
      throw new Error(`${id} is ${task.status}, so its models can't change.`);
    if (!seat) throw new Error(`${id} has no such worker or reviewer.`);
    if (!seat.open) throw new Error(`${id} has finished its ${seat.stage.name} stage, so ${seat.who} can't change.`);
    if (!isAgent(pick.agent)) throw new Error(`Orbit doesn't run the agent "${pick.agent}".`);
    const refused = this.refusals(seat, pick.model)[pick.agent];
    if (refused) throw new Error(refused);

    const now = this.runs(id, seat);
    const session = this.sessionOf(id, seat);
    const same = pick.agent === now.agent;
    let ref: AgentRef = { agent: pick.agent, model: pick.model };
    const effort = pick.effort ?? (same ? now.effort : undefined);
    if (effort) ref.effort = effort;
    const set = session && same ? await this.switchLive(id, session, now, ref) : undefined;
    // The seat may have moved to another session meanwhile. Then the pick waits for the one after it.
    const still = this.sessionOf(id, seat) === session;
    const live = !!set?.ok && still;
    if (set?.ok) ref = set.ref;
    const name = liveModelName(ref.agent, session?.options);
    // A switch that failed half way and couldn't be undone left the session on the new model.
    const runsNow: RunsNow | undefined =
      still && set && (live || set.model)
        ? {
            live,
            running: {
              stage: seat.stage.name,
              ...(live ? ref : { ...now, model: set.model }),
              ...(name ? { name } : {}),
            },
          }
        : undefined;
    const reviewer = this.reviewerOf(id, seat);
    if (reviewer) await reviewer.take(ref, { now: runsNow, retrying: this.retries.has(id) });
    else this.store.patchModels(id, (m) => putPick(m, seat, ref, runsNow));
    const text = `${MODEL_CHANGED}${seat.who} runs ${agentLabel(ref.agent)} ${ref.model}${ref.effort ? ` at ${ref.effort} effort` : ""} ${live ? "now" : "from its next session"}.`;
    log("engine", "model_changed", { seat: seat.label, stage: seat.stage.name, ...ref, live }, id);
    await this.store.event(id, { type: "model", seat: seat.label, stage: seat.stage.name, ...ref, live });
    // Read again at once: the task's own flow may have saved it since.
    const saved = this.store.current(id) ?? task;
    this.on.task(saved);
    this.threadLine(saved, text, { what: "model" });
    if (!told) this.on.update?.(`The user changed a model on ${id}. ${text}`, false, id);
    if (saved.limited) await this.waitAgain(id);
    return text;
  }

  /** You changed a model while the task waits for a usage limit: it starts now if its worker, or every reviewer, has an agent to go to, else it waits for the right one. */
  private async waitAgain(id: string) {
    // In turn with the pump, which may be starting it.
    const done = this.pumping.then(async () => {
      const task = await this.store.load(id);
      if (!task?.limited || task.status !== "queued") return;
      const wait =
        task.stage === "review"
          ? this.reviewWaits(task, this.reviewStage(task))
          : this.limitOn(task, await this.nextAgentOf(task));
      if (wait && (wait.agent !== task.limited.agent || wait.until !== task.limited.until))
        await this.moves.waitForQuota(task, wait);
      if (wait) return;
      await this.change(task, { limited: undefined, note: undefined });
      this.moves.tryingAgain(id, task.stage);
    });
    this.pumping = done.catch(() => {});
    await done;
    await this.pump(id);
  }

  /** The agent a task waiting at spec, build or merge starts with. */
  private async nextAgentOf(task: Task): Promise<AgentRef> {
    if (task.stage === "spec") return this.specStage(task) as AgentRef;
    const stage = this.buildStageOf(task);
    const job = this.store.nextJob(task.id)?.job;
    // A fix round goes to escalate.
    return this.workerRef(task, stage, job && "fix" in job ? stage.escalate : undefined);
  }

  /** When this agent and model is due back, if a limit on record says it's out of quota. Your retry tries it anyway. */
  private limitOn(task: Task, ref: AgentRef): Limited | undefined {
    const until = this.forced.has(task.id) ? undefined : this.store.limits()[refName(ref)];
    return until !== undefined && until > Date.now() ? { agent: ref.agent, until } : undefined;
  }

  /** Throws LimitWait when what a worker's or spec agent's open session runs is known to be out of quota. A reload sends no prompt, so it isn't stopped. */
  private stopIfLimited(task: Task, label: string) {
    const ran = this.store.models(task.id).running?.[label];
    const wait = ran && !this.reload.draining && this.limitOn(task, ran);
    if (wait) throw new LimitWait(wait);
  }

  /**
   * What a worker's or spec agent's error comes to. A usage limit is saved for every task, and one with a reset time is a
   * wait. Any other error is itself.
   */
  private limitHit(task: Task, ref: AgentRef | undefined, e: unknown): unknown {
    const limit = limitOf(e);
    if (limit === undefined || !ref || this.reload.closing) return e;
    this.forced.delete(task.id);
    const until = saveLimitHit(this.store, task.id, ref, limit, { now: Date.now(), gap: this.limits.limitGap });
    return until === undefined ? e : new LimitWait({ agent: ref.agent, until });
  }

  /**
   * Sets the model and effort on a live session. ok: it runs ref now. An effort the new model has no option for is left out
   * of ref. When it fails after the model changed, the old model is put back, and `model` names the new one if that failed too.
   */
  private async switchLive(
    id: string,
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
      if (changed && session.options?.length && !option)
        return { ok: true, ref: { agent: ref.agent, model: ref.model } };
      if (ref.effort && ref.effort !== (option?.current ?? now.effort)) await set("effort", ref.effort);
      return { ok: true, ref };
    } catch (e) {
      log("engine", "model_switch_failed", { ...ref, error: String(e instanceof Error ? e.message : e) }, id);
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

  private async runTurn(
    task: Task,
    text: string,
    flow: WorkerFlow,
    extra: string[],
    optional: boolean,
  ): Promise<string | undefined> {
    const w = this.workers.get(task.id)!;
    const joined = w.join ? flow : undefined;
    this.on.feed(task.id, { kind: "text", text: "\n" });
    // Origin first: it can be slow, and the worktree is read as it is when the turn starts.
    const pushed = joined ? undefined : await git.remoteHead(task.worktree!, task.branch!);
    // With a record from a turn that never got checked, beforeTurn doesn't need the uncommitted files.
    const now =
      optional || !(joined || (await this.store.read(task.id, TURN)))
        ? await git.headAndDirty(task.worktree!)
        : undefined;
    const before = joined ? joined.codex : { head: now ? now.head : await git.headSha(task.worktree!), pushed };
    const was = optional ? await this.marks(task, now) : undefined;
    w.flow = { ...flow, job: this.unfinished.get(task.id), putBack: joined?.putBack ?? false, codex: before, extra };
    // A turn in a rebase, or for the user's messages, doesn't have the task's owed job in its prompt.
    const carries = !optional && (flow.then === "build" || flow.then === "review");
    let reply: string;
    let held = await this.beforeTurn(task, extra, now?.dirty);
    if (!joined?.putBack) {
      const got = await this.handoff(task, "worker", w, text, undefined, {
        deliver: true,
        carries,
        unchanged: optional ? async () => (await this.marks(task)) === was : undefined,
      });
      if (got === undefined) return undefined;
      if (got.kind === "blocked") {
        log("engine", "stage_agent_blocked", { who: "worker", reason: got.reason }, task.id);
        throw stageBlocked("worker", w, got);
      }
      reply = String(got.value.summary);
      const left = before && (await git.unmoved(task.worktree!, task.branch!, before, task.id));
      const outside = await this.revertOutside(task, extra, held, left);
      if (!outside.length) return reply;
      held = await this.beforeTurn(task, extra);
      this.on.feed(task.id, { kind: "text", text: `\n[Orbit put back ${outside.join(", ")}]\n` });
      w.flow = { ...(w.flow as WorkerFlow), putBack: true };
      text = `You changed files outside your owned paths, so Orbit put them back: ${outside.join(", ")}.\n${this.ownLine(task)}\nEdit nothing else. Redo what you need within those, and finish with submit_build.`;
    }
    reply = String((await this.submission(task, "worker", w, text)).summary);
    const left = before && (await git.unmoved(task.worktree!, task.branch!, before, task.id));
    const again = await this.revertOutside(task, extra, held, left);
    if (again.length)
      await this.change(task, {
        failure: {
          lines: [],
          cause: `the worker changed files outside the owned paths, even after it was told: ${again.join(", ")}`,
        },
      });
    if (again.length)
      throw new Error(
        `The worker changed files outside its owned paths twice, even after Orbit told it: ${again.join(", ")}. Orbit put them back. It owns ${this.ownedNow(task).join(", ")}. Widen the task's owned paths or drop it.`,
      );
    return reply;
  }

  /**
   * What's uncommitted outside the owned paths before a worker's turn, such as a setup command's or a check's output.
   * A turn that never got checked, say after a block or a reload, left its record, and that one still counts.
   * dirty: the uncommitted files, when the caller has only just read them.
   */
  private async beforeTurn(task: Task, extra: string[], dirty?: string[]): Promise<git.Contents> {
    const wt = task.worktree;
    // A task dropped while its worktree was being made has none, and git would run in Orbit's own folder.
    if (!wt) return {};
    const saved = await this.store.read(task.id, TURN);
    if (saved) return JSON.parse(saved);
    const owned = this.ownedNow(task);
    const held = await git.readContents(
      wt,
      (dirty ?? (await git.dirtyFiles(wt))).filter((f) => !isOwned(wt, f, owned) && !extra.includes(f)),
    );
    await this.store.write(task.id, TURN, JSON.stringify(held));
    return held;
  }

  /**
   * Puts back what the turn created, changed or deleted outside the task's owned paths, and returns those files.
   * dirty: the uncommitted files, when the caller has only just read them.
   */
  private async revertOutside(task: Task, extra: string[], held: git.Contents, dirty?: string[]): Promise<string[]> {
    const wt = task.worktree;
    if (!wt) return [];
    const allowed = [...extra, ...(await this.rebases.resolvedOutside(task))];
    dirty ??= await git.dirtyFiles(wt);
    const owned = this.ownedNow(task);
    const paths = [...new Set([...Object.keys(held), ...dirty])].filter(
      (f) => !isOwned(wt, f, owned) && !allowed.includes(f),
    );
    const now = await git.readContents(wt, paths);
    const changed = paths.filter((f) => !Object.hasOwn(held, f) || now[f] !== held[f]);
    const outside = await this.widen(task, changed);
    if (outside.length) {
      await git.revertPaths(
        wt,
        outside.filter((f) => !Object.hasOwn(held, f)),
      );
      await git.restoreContents(
        wt,
        Object.fromEntries(outside.filter((f) => Object.hasOwn(held, f)).map((f) => [f, held[f]!])),
      );
      log("engine", "reverted_outside_owned", { files: outside, owned }, task.id);
    }
    await this.store.write(task.id, TURN, "");
    return outside;
  }

  /**
   * Keeps the files outside the owned paths that match owned.alsoEditable: the task owns those exact files from now on.
   * Returns the rest.
   */
  private async widen(task: Task, outside: string[]): Promise<string[]> {
    const wide = this.workflow.owned.alsoEditable;
    const widened = wide.length ? outside.filter((f) => isOwned(task.worktree!, f, wide)) : [];
    if (!widened.length) return outside;
    await this.change(task, (saved) => ({ owned: [...new Set([...saved.owned, ...widened])] }));
    this.threadLine(
      task,
      `Orbit added ${widened.join(", ")} to the task's owned paths: they match owned.alsoEditable.`,
    );
    await this.store.event(task.id, { type: "also_editable", paths: widened });
    log("engine", "also_editable", { files: widened }, task.id);
    return outside.filter((f) => !widened.includes(f));
  }

  /** What a read-only session's folder looks like before its turn, so afterwards Orbit can tell what the turn changed. */
  private async snapshot(watch: NonNullable<Seat["watch"]>) {
    const { head, dirty } = await this.look(watch);
    return { dirty: new Set(dirty), head };
  }

  /** The commit and uncommitted files a watch looks at, now. In the user's checkout, what Orbit writes there itself is left out. */
  private async look(watch: NonNullable<Seat["watch"]>): Promise<{ head?: string; dirty: string[] }> {
    const { head, dirty } = await git.headAndDirty(watch.cwd);
    if (!watch.checkout) return { head, dirty };
    // The orchestrator can write the roadmap while a spec is drafted.
    const roadmap = await loadSettings(this.repo).then(
      (s) => s.roadmap.replace(/^\.\//, ""),
      () => undefined,
    );
    return { head, dirty: dirty.filter((f) => !f.startsWith(".orbit/state/") && f !== roadmap) };
  }

  /** After a read-only turn: anything it changed fails the step. In a worktree it's put back too. */
  private async untouched(
    task: Task,
    who: string,
    watch: NonNullable<Seat["watch"]>,
    before: Awaited<ReturnType<Engine["snapshot"]>>,
  ) {
    const { head, dirty } = await this.look(watch);
    const changed = dirty.filter((f) => !before.dirty.has(f));
    if (changed.length) {
      if (watch.checkout) {
        log("engine", "read_only_changed_checkout", { who, files: changed }, task.id);
        throw new Error(
          `The ${who} is read-only, but ${changed.join(", ")} changed in your checkout during its turn. Orbit left your files as they are. Check them, then retry.`,
        );
      }
      await git.revertPaths(watch.cwd, changed);
      log("engine", "reverted_read_only", { who, files: changed }, task.id);
      throw new Error(
        `The ${who} is read-only, but it changed ${changed.join(", ")}. Orbit put that back and failed the step. Retry it.`,
      );
    }
    if (!before.head || !head || head === before.head) return;
    if (watch.checkout) {
      // Orbit's own update of your base branch, after a merge, moves HEAD too.
      await this.hooksIdle();
      if (syncedHeads(this.repo).includes(head)) return;
    }
    log("engine", "head_moved", { who, from: before.head, to: head }, task.id);
    if (watch.checkout) {
      // Your own commit or pull, or a hook, moves it too. Orbit can't tell who did.
      throw new Error(
        `The ${who} is read-only, but HEAD in your checkout moved from ${before.head.slice(0, 7)} to ${head.slice(0, 7)} during its turn. This may be your own commit or pull, or a hook. Check it, then retry.`,
      );
    }
    throw new Error(
      `The ${who} is read-only, but it moved the branch from ${before.head.slice(0, 7)} to ${head.slice(0, 7)}. Look at the branch in ${watch.cwd}, then retry.`,
    );
  }

  /** Remembers which agent a session runs, whether its turn reported tokens, and the skills a worker opened. */
  private meter(
    grant: Grant,
    agent: AgentKind,
    onEvent: (e: AgentEvent) => void,
    stage = grant.role as string,
  ): (e: AgentEvent) => void {
    this.agents.set(grant, agent);
    const loop: Loop = {
      watch: new RepeatWatch(
        (title) => isChecksCall(title) && !this.checkRuns.gotResults(grant.task),
        (title) => isChecksCall(title) && this.checkRuns.changed(grant.task),
      ),
      stage,
    };
    this.loops.set(grant, loop);
    return (e) => {
      if (e.kind === "tokens") this.metered.add(grant);
      if (e.kind === "tool" && e.skill && grant.role === "implement") {
        const skill = e.skill;
        try {
          saveWorkerSkills(this.store.dir(grant.task), ({ opened }) => ({ opened: [...new Set([...opened, skill])] }));
        } catch (err) {
          logError("engine", "worker_skill", err, grant.task);
        }
      }
      const hit = loop.watch.feed(e);
      if (hit && !loop.stop) {
        if (hit.act === "stop") loop.stop = hit;
        else loop.nudge ??= hit;
        // Cancels the turn. handoff reads what's pending when the turn ends.
        if (loop.cancel) void loop.cancel().catch((err) => logError("engine", "repeat_cancel", err, grant.task));
      }
      onEvent(e);
    };
  }

  /** A turn ended with no usage. With a budget set, says once per agent that budgets can't see it. */
  async unmetered(agent: AgentKind, only?: "run") {
    const budget = await this.budget();
    if (!(only ? budget.totalTokens : budget.tokensPerTask || budget.totalTokens) || this.warnedUnmetered.has(agent))
      return;
    this.warnedUnmetered.add(agent);
    log("engine", "no_token_usage", { agent });
    this.on.notice(`${agent} reports no token usage, so its tokens aren't counted and budgets can't stop it.`, "bad");
  }

  /**
   * Walks the task's stage list from the stage it's on, once its worktree is ready.
   * rejoined: a report session from before a reload is taken over, so no session closes first.
   * rebase: a worker's turn in this build's rebase outlived a reload.
   */
  async build(task: Task, rejoined = false, rebase?: RebaseRejoin) {
    const end = this.reload.begin("flow", task.id);
    /** Until the owed job is read, a failure such as a setup command's isn't its turn's, so it stays owed. */
    let unread = true;
    try {
      // Dropped just as the queue started it. The drop's clean-up may have run before it took a slot, so that goes back here.
      if (!(await this.change(task, { stage: "build", status: "working", note: undefined })))
        return this.release(task.id);
      // A retry reuses the task's worktree and branch.
      if (!task.worktree || !(await Bun.file(task.worktree + "/.git").exists())) {
        // A task that builds on others starts from their branches, so its worker sees their work. A merged one's work is
        // on the base branch already, and its own branch is stale.
        const from: string[] = [];
        for (const id of task.after ?? []) {
          const dep = await this.store.load(id);
          // A merged one's branch may be deleted already.
          if (dep?.branch && (await git.branchExists(this.repo, dep.branch)) && !(await this.mergeStage.landed(dep)))
            from.push(dep.branch);
        }
        const wt = await git.addWorktree(this.repo, task.id, task.title, from);
        await this.store.write(task.id, SETUP, "1");
        // A new worktree has no earlier turn to judge.
        await this.store.write(task.id, TURN, "");
        await this.change(task, { branch: wt.branch, worktree: wt.path, base: wt.base });
        if (wt.missed)
          this.on.notice(
            `${task.id} started from your local ${wt.missed.from}, because fetching ${wt.missed.base ? `origin/${wt.missed.base}` : "from origin"} failed. It may miss recent merges. Orbit rebases it onto origin before its PR opens, if it can fetch then.`,
            "bad",
          );
      }
      await this.setUp(task);
      // The job stays saved until the turn that carries it starts: a rebase's own turn can come first.
      const { job, waited } = this.store.nextJob(task.id) ?? {};
      unread = false;
      const note = job && "note" in job ? job.note : undefined;
      const fix = job && "fix" in job ? job : undefined;
      if (fix) this.unfinished.set(task.id, fix);
      if (waited) this.pickingUp.add(task.id);
      // An empty note, or a reply to a spec that's been approved since, is for no worker.
      if (job && !note && !fix) this.store.setNextJob(task.id, { waited });
      // You asked to run the checks again. A note from the orchestrator goes to the worker instead.
      const stopped = await this.store.read(task.id, RECHECK);
      if (stopped) {
        this.reload.stopIfHandingOver();
        if (!note) {
          this.store.clearNextJob(task.id);
          return await this.recheck(task, stopped);
        }
        await this.store.write(task.id, RECHECK, "");
      }
      if (note) this.unfinished.set(task.id, { note });
      // Blocked in review: the build is done and committed, so review resumes with nothing re-run.
      const resume = this.atReviewStage(task) && !note;
      // Your retry was for the worker, so a later review doesn't take it as its own.
      if (task.tryLimited && waited) {
        this.forced.add(task.id);
        await this.change(task, { tryLimited: undefined });
      }
      const redo = note ? await this.sentTo(task) : false;
      // Sent back with a note: the worker carries on in its own session, so it keeps what it knew.
      const carry = !!note && this.workers.get(task.id)?.stage === task.step;
      if (!resume && !carry) {
        // A handover closes no session, so the next engine starts this step.
        this.reload.stopIfHandingOver();
        if (!rejoined && !rebase) this.finish(task.id);
      }
      await this.rebaseDue(task, rebase);
      this.base.set(task.id, task.base!);
      const owed = this.unfinished.get(task.id);
      if (owed && "fix" in owed) return await this.redoFix(task, owed);
      if (resume) {
        // No worker takes over.
        this.store.clearNextJob(task.id);
        log("engine", "resume_at_review", {}, task.id);
        return await this.review(task);
      }
      if (carry) {
        // It knows what it did.
        this.pickingUp.delete(task.id);
        const reply = await this.turn(
          task,
          "The orchestrator sent your work back. Fix it. Orbit commits for you. Finish with submit_build." +
            templateLine(task.worktree, true) +
            fromOrchestrator(note),
          { then: "build" },
        );
        this.unfinished.delete(task.id);
        return await this.afterBuild(task, reply);
      }
      await this.walk(task, this.at(task), note, redo);
    } catch (e) {
      await this.failed(task, e, unread);
    } finally {
      end();
    }
  }

  /**
   * Where a send-back's note takes the task: the nearest build stage at or before the one it's on. With none, it stays
   * where it is. Reports from there on are written again. Returns whether a report that had been written is redone.
   */
  private async sentTo(task: Task): Promise<boolean> {
    const stages = this.stagesOf(task);
    const at = this.at(task);
    const build = stages.slice(0, at + 1).findLastIndex((s) => s.kind === "build");
    const to = build < 0 ? at : build;
    const redo = build < 0 && !!(await this.store.read(task.id, `${stages[to]!.name}.md`));
    await this.forgetReports(task, to);
    if (task.step) await this.change(task, { step: stages[to]!.name });
    return redo;
  }

  /** The reports from this place in the list on are out of date, so their stages run again. */
  private async forgetReports(task: Task, from: number) {
    for (const s of this.stagesOf(task).slice(from)) {
      if (s.kind === "report" && (await this.store.read(task.id, `${s.name}.md`)))
        await this.store.write(task.id, `${s.name}.md`, "");
    }
  }

  /** Runs the stage at this place in the task's list. note: the orchestrator's, for the next worker. */
  private async walk(task: Task, i: number, note?: string, redo = false): Promise<void> {
    const stage = this.stagesOf(task)[i];
    if (stage?.kind === "report") return this.report(task, i, stage, note, redo);
    if (stage?.kind === "build") return this.work(task, i, stage, note);
    if (stage?.kind === "review") {
      await this.change(task, { step: stage.name });
      return this.review(task);
    }
    const { verdicts } = await this.judged(task);
    // The build is done, so the slot and paths go to the next task while the PR waits on CI.
    this.release(task.id);
    return this.mergeStage.run(task, { why: "deliver", verdicts });
  }

  /**
   * Where a task goes once the stage at i has passed. A build stage it had already moved on from was redone, so every
   * review runs again from the first. Build stages already done are skipped on the way back.
   */
  private async onward(task: Task, i: number): Promise<number> {
    const stages = this.stagesOf(task);
    const built: string[] = JSON.parse((await this.store.read(task.id, BUILT)) ?? "[]");
    const stage = stages[i]!;
    if (stage.kind === "build") {
      const first = stages.findIndex((s) => s.kind === "review");
      if (!built.includes(stage.name)) await this.store.write(task.id, BUILT, JSON.stringify([...built, stage.name]));
      else if (first >= 0 && first < i) return first;
    }
    let next = i + 1;
    while (stages[next]?.kind === "build" && built.includes(stages[next]!.name)) next++;
    return next;
  }

  private async advance(task: Task, to: number, note?: string): Promise<void> {
    const next = this.stagesOf(task)[to]!;
    // Saved before the next session starts, so a reload doesn't run the stage that passed again.
    if (next.kind !== "merge") await this.change(task, { step: next.name });
    await this.walk(task, to, note);
  }

  /** A stage passed its checks: it waits for your approval, or the next one starts. */
  private async passed(task: Task, i: number, result: string, note?: string): Promise<void> {
    if ((await this.store.load(task.id))?.status === "dropped") return;
    const stages = this.stagesOf(task);
    const stage = stages[i] as ReadStage | BuildStage;
    if (stage.advance !== "auto") return this.awaitApproval(task, { stage: stage.name, result, note });
    await this.advance(task, await this.onward(task, i), note);
  }

  private async awaitApproval(task: Task, approval: Approval) {
    await this.store.write(task.id, APPROVAL, JSON.stringify(approval));
    this.forgetRetries(task.id);
    this.release(task.id);
    this.forgetStep(task.id);
    await this.moves.awaitApproval(task, approval);
  }

  /** The reports written before this place in the list, each under its stage's name. */
  private async handed(task: Task, i: number): Promise<string> {
    let out = "";
    for (const s of this.stagesOf(task).slice(0, i)) {
      const result = s.kind === "report" ? await this.store.read(task.id, `${s.name}.md`) : undefined;
      if (result) out += `\n\n## ${s.name[0]!.toUpperCase() + s.name.slice(1)}\n${result}`;
    }
    return out;
  }

  private async taskPrompt(task: Task, i: number): Promise<string> {
    return (
      `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}` +
      (await this.handed(task, i)) +
      this.messagesToWorker(task.id)
    );
  }

  /** What the user told the task's worker directly, under its heading. Empty when there's nothing. */
  private messagesToWorker(id: string): string {
    return workerMessagesSection("The user's messages to the worker", this.store.workerMessages(id));
  }

  /** A report stage. One already written is kept, so a retry doesn't run it again. */
  private async report(task: Task, i: number, stage: ReadStage, note?: string, redo = false): Promise<void> {
    const file = `${stage.name}.md`;
    let result = (await this.store.read(task.id, file)) || undefined;
    if (result === undefined) {
      await this.change(task, { stage: "build", step: stage.name });
      // Failed checks go back to the build stage before this one. With none, the report's own session fixes them.
      const back = this.stagesOf(task)
        .slice(0, i)
        .findLastIndex((s) => s.kind === "build");
      const got = await this.runStep(
        task,
        stage,
        (await this.taskPrompt(task, i)) + (redo ? fromOrchestrator(note) : ""),
        back < 0,
      );
      if (got.problems.length) return this.goBack(task, back, stage.name, got.problems);
      result = got.result;
      await this.store.write(task.id, file, result);
      // Later tasks, and every agent, can search these notes.
      if (stage.name === "research")
        await new Knowledge(this.repo)
          .add({ kind: "research", title: `${task.id}: ${task.title}`, body: result, by: task.id })
          .catch((e) => {
            logError("engine", "knowledge_save", e, task.id);
            this.threadLine(
              task,
              `Couldn't save the research notes to the repo's knowledge, so later tasks can't search them. The build carries on. ${e instanceof Error ? e.message : e}`,
            );
          });
    }
    await this.passed(task, i, result, note);
  }

  /** A report's checks failed after a build: that build stage's worker fixes them, and the task walks on from there again. */
  private async goBack(task: Task, to: number, from: string, problems: string[]) {
    if ((task.rounds ?? 0) >= MAX_ROUNDS)
      throw new Error(`The ${from} stage's checks still fail after ${MAX_ROUNDS} rounds:\n${problems.join("\n\n")}`);
    await this.forgetReports(task, to);
    await this.change(task, (saved) => ({ rounds: (saved.rounds ?? 0) + 1, step: this.stagesOf(task)[to]!.name }));
    const fix =
      `Orbit's checks failed at the ${from} stage. Fix these. Orbit commits for you. Finish with submit_build:\n\n` +
      problems.join("\n\n") +
      templateLine(task.worktree, true);
    this.unfinished.set(task.id, { fix, then: "build" });
    const intro = await this.escalate(task, true);
    const reply = await this.turn(task, intro + fix, { then: "build" });
    this.unfinished.delete(task.id);
    await this.afterBuild(task, reply);
  }

  /** A build stage: its own worker builds, then its checks run. */
  private async work(task: Task, i: number, stage: BuildStage, note?: string) {
    await this.change(task, { stage: "build", step: stage.name });
    // One that resolved the rebase's conflicts carries on. Another stage's worker is done with.
    const open = this.workers.get(task.id);
    if (open?.stage !== stage.name) {
      if (open) {
        this.reload.stopIfHandingOver();
        open.session.close();
        this.workers.delete(task.id);
      }
      await this.startWorker(task, stage);
    }
    const reply = await this.turn(
      task,
      `${await this.taskPrompt(task, i)}\n\n${this.ownLine(task)}${templateLine(task.worktree, !!note)}` +
        fromOrchestrator(note) +
        "\n\nWhen you're done, call submit_build.",
      { then: "build" },
    );
    this.unfinished.delete(task.id);
    await this.afterBuild(task, reply);
  }

  /** A retry of a fix round whose turn failed: a new worker gets the same findings, and no new round is counted. */
  private async redoFix(task: Task, owed: Extract<Job, { fix: string }>) {
    this.reload.stopIfHandingOver();
    this.workers.get(task.id)?.session.close();
    this.workers.delete(task.id);
    const prompt = (await this.escalate(task, true)) + owed.fix;
    if (owed.then === "review") {
      if (await this.fixRound(task, prompt, { then: "review" })) await this.review(task);
      return;
    }
    const reply = await this.turn(task, prompt, { then: "build" });
    this.unfinished.delete(task.id);
    await this.afterBuild(task, reply);
  }

  /**
   * Runs your worktreeSetup commands in a new worktree. A failure throws, so the task blocks before any agent starts,
   * and a retry runs them again. Once they've passed they don't run again for that worktree.
   */
  private async setUp(task: Task) {
    if (!task.worktree || !(await this.store.read(task.id, SETUP))) return;
    const failures: string[] = [];
    const vars: HookVars = { task: task.id, title: task.title, branch: task.branch };
    await runHooks(task.worktree, "worktreeSetup", this.workflow.hooks.worktreeSetup ?? [], vars, (text) =>
      failures.push(text),
    );
    if (failures.length) throw new SetupError(failures.join("\n\n"));
    await this.store.write(task.id, SETUP, "");
  }

  /**
   * Before a fix round after failed checks or a failed review: with the build stage's escalate set, the first such round
   * closes the worker and starts a new one on the escalate agent, and later rounds reuse it. Returns the task's context
   * for a worker that's new to it, else "". A pick for the stage's worker takes escalate's place. needsWorker: start a worker if the stage's isn't running (a retry that resumed at review).
   */
  private async escalate(task: Task, needsWorker = false, extra: string[] = []): Promise<string> {
    const stage = this.buildStageOf(task);
    const ref = this.store.models(task.id).picks?.[workerKey(stage.name)] ? undefined : stage.escalate;
    const first = ref && !this.escalated.has(`${task.id} ${stage.name}`);
    if (!first && (this.workers.get(task.id)?.stage === stage.name || !needsWorker)) return "";
    this.stopIfAsked(task, stage);
    this.reload.stopIfHandingOver();
    this.workers.get(task.id)?.session.close();
    this.workers.delete(task.id);
    await this.startWorker(task, stage, first ? ref : undefined, extra);
    if (first) {
      // Marked only once the session is open, so a failed start leaves the next try to escalate and say so.
      this.escalated.add(`${task.id} ${stage.name}`);
      this.store.patchState(task.id, (s) => {
        s.escalated = [...this.escalated]
          .filter((k) => k.startsWith(task.id + " "))
          .map((k) => k.slice(task.id.length + 1));
      });
      const text = `Escalated to ${ref.agent}/${ref.model ?? "default model"}`;
      this.threadLine(task, text);
      log("engine", "escalated", { agent: ref.agent, model: ref.model, effort: ref.effort }, task.id);
    }
    return `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}\n\n${this.ownLine(task)}${templateLine(task.worktree)}\n\n`;
  }

  /** What the worker's prompt says about its owned paths, and the paths it may also edit. */
  private ownLine(task: Task): string {
    const wide = this.workflow.owned.alsoEditable;
    const shut = this.shut.get(task.id);
    return (
      `You own: ${this.ownedNow(task).join(", ")}` +
      (wide.length
        ? `\nYou may also edit ${wide.join(", ")}. Orbit adds the files you change there to your owned paths.`
        : "") +
      (shut
        ? `\nYou run inside a sandbox that never opens ${shut.join(", ")}, so you can't write there, though you own it. If the task needs that, call report_blocked with stoppedBySandbox true: the user can take this repo out of the sandbox with \`reposWithoutWorkerSandbox\`.`
        : "") +
      (task.leftSandbox && this.workersOutside ? `\n${LEFT_SANDBOX}` : "")
    );
  }

  /** The owned paths each task's worker can't write, because its sandbox never opens them. */
  private shut = new Map<string, string[]>();

  /** Finds the owned paths this worker's sandbox won't open, and says them in the thread before it starts. A resumed one has been told. */
  private async findShut(task: Task, agent: AgentKind) {
    this.shut.delete(task.id);
    const paths = cantOpen(this.ownedNow(task));
    if (
      !paths.length ||
      this.limits.withoutWorkerSandbox ||
      !spec(agent).guard.sandbox ||
      !(await checkSandbox()).works
    )
      return;
    this.shut.set(task.id, paths);
    if (!this.resumable.get(task.id)?.has("worker"))
      this.threadLine(
        task,
        `The sandbox never opens ${paths.join(", ")}, so the worker can't write there, though the task owns it. ${TAKE_OUT}`,
      );
  }

  /** What a build stage's next worker runs: your pick for it, else its escalate agent once the stage has escalated. */
  private workerRef(task: Task, stage: BuildStage, escalateTo?: AgentRef): AgentRef {
    return (
      this.store.models(task.id).picks?.[workerKey(stage.name)] ??
      escalateTo ??
      ((this.escalated.has(`${task.id} ${stage.name}`) && stage.escalate) || stage)
    );
  }

  /** Throws PickWait when the user is being asked about this stage's worker: it starts no new session until they answer. */
  private stopIfAsked(task: Task, stage: BuildStage) {
    const asked = this.askedPick(task.id, workerKey(stage.name));
    // A reload stops the start itself.
    if (asked && !this.reload.draining) throw new PickWait(asked.who);
  }

  /** Starts a build stage's worker. */
  private async startWorker(task: Task, stage: BuildStage, escalateTo?: AgentRef, extra: string[] = []) {
    this.stopIfAsked(task, stage);
    const ref = this.workerRef(task, stage, escalateTo);
    // The edit guard also lets through what an earlier rebase resolved outside the owned paths.
    const also = [...new Set([...extra, ...(await this.rebases.resolvedOutside(task))])];
    await this.findShut(task, ref.agent);
    this.checkRuns.forgetCalls(task.id);
    const { session, grant } = await this.openSession(task, stage.name, "implement", "worker", {
      cwd: task.worktree!,
      ...this.role(ref, "workspace-write", [...this.ownedNow(task), ...also, ...this.workflow.owned.alsoEditable]),
      instructions: [this.prompts.worker, contributingRule("worker", task.worktree!), stage.instructions]
        .filter(Boolean)
        .join("\n\n"),
      headless: true,
      onEvent: this.feed(task, stage.name, true),
    });
    this.workers.set(task.id, { session, grant, text: "", stage: stage.name, agent: ref.agent, extra: also });
    if (also.length)
      this.store.patchState(task.id, (s) => {
        const seat = s.seats?.worker;
        if (seat) seat.extra = also;
      });
  }

  /** A worker's run_checks: the done checks in its worktree. It answers within the wait limit, finished or not. */
  private async runChecks(id: string): Promise<string> {
    const commands = this.workflow.done.checks;
    const worktree = (await this.store.load(id))?.worktree;
    if (!worktree) throw new Error(`${id} has no worktree to run checks in.`);
    if (!commands.length) {
      log("check", "run_checks", { commands, result: "none" }, id);
      return "There are no checks to run: the definition of done lists none.";
    }
    // The call holds until the run ends, but never past the worker's agent's own tool-call timeout.
    // It goes by the worker's agent kind, which survives the supervisor's proxy session (that copies no limit).
    const agent = this.workers.get(id)?.agent;
    const wait = Math.min(
      this.limits.runChecksWait ?? RUN_CHECKS_WAIT_MS,
      agent ? (this.limits.toolCallWait ?? toolCallWaitMs)(agent) : Infinity,
    );
    let ran: CheckResult[] | undefined;
    try {
      ran = await this.checkRuns.run(id, worktree, commands, wait);
    } catch (e) {
      if (!this.reload.handedOver(e)) throw e;
      log("check", "run_checks", { commands, result: "stopped" }, id);
      // Answered once the rest of the handover is done: a quicker answer would have the worker call this Orbit again.
      await this.handing;
      return "Orbit is reloading, so the checks were stopped and didn't finish. Call run_checks again.";
    }
    log(
      "check",
      "run_checks",
      { commands, result: !ran ? "running" : ran.every((r) => r.ok) ? "passed" : "failed" },
      id,
    );
    const task = this.store.current(id);
    if (task) for (const r of ran ?? []) this.sayRefused(task, r.cmd, r);
    if (!ran) {
      const minutes = Math.max(1, Math.round(wait / 60_000));
      return `The checks are still running. Call run_checks again now: it waits on the same run, for up to ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
    }
    return ran.map(checkText).join("\n\n");
  }

  /** Every check the engine runs. A handover stops it with Paused. */
  private async runCheck(task: Task, cwd: string, cmd: string): Promise<CheckRun> {
    const run = await this.inCheckSet(task, async () =>
      git.runCheck(
        cwd,
        cmd,
        task.id,
        this.limits.checkMinutes,
        this.reload.checkSignal,
        (what) => this.showCheckWait(task.id, what, task),
        await this.checkBuild(task.id),
        this.checkSets.get(task),
      ),
    );
    this.sayRefused(task, cmd, run);
    return run;
  }

  /** Every check run in here is one set, which a reload after a config change waits for whole. One inside another is part of it. */
  private async inCheckSet<T>(task: Task, checks: () => Promise<T>): Promise<T> {
    if (this.checkSets.has(task)) return checks();
    const set = this.reload.checkSet(task.id);
    this.checkSets.set(task, set);
    try {
      return await checks();
    } finally {
      this.checkSets.delete(task);
      set.end();
    }
  }

  /** What a task's checks may write inside the sandbox: all that its worker may. */
  private async checkBuild(id: string): Promise<git.CheckBuild | undefined> {
    const task = this.store.current(id) ?? (await this.store.load(id));
    if (!task) return undefined;
    const owned = [
      ...this.ownedNow(task),
      ...(this.workers.get(id)?.extra ?? []),
      ...(await this.rebases.resolvedOutside(task)),
      ...this.workflow.owned.alsoEditable,
    ];
    return { owned: [...new Set(owned)], tmp: git.taskTmp(this.repo, id), off: !!this.limits.withoutWorkerSandbox };
  }

  /** The failed checks whose refusals each task's thread has heard, by task and command, with what Orbit saw refused, or "". */
  private toldRefused = new Map<string, string>();

  /** Says in the thread that the sandbox may be why a check failed: once, until the check passes. */
  private sayRefused(task: Task, cmd: string, run: CheckRun) {
    const key = `${task.id} ${cmd}`;
    if (run.ok) this.toldRefused.delete(key);
    if (!run.refused) return;
    const told = this.toldRefused.has(key);
    this.toldRefused.set(key, seenRefused(run.refused));
    if (told) return;
    this.threadLine(task, `\`${cmd}\` failed. ${run.refused}`);
  }

  /** The tasks whose check waits for the machine. Each ends the work a handover waits for, so the note is gone before the next Orbit reads the task. */
  private checkWaits = new Map<string, () => void>();

  /**
   * Says in the task's note that its check waits for the machine, or takes that back. Only on a working task: one that
   * waits on you keeps the note that says why. task: the copy of the flow that runs the check. A worker's run_checks has none.
   */
  private async showCheckWait(id: string, what: Short | undefined, task = this.store.current(id)) {
    this.holdNotice?.holdCheck(id, !!what);
    if (what && !this.checkWaits.has(id)) this.checkWaits.set(id, this.reload.begin("flow", id));
    try {
      if (task)
        await this.change(task, { note: what && waitNote(what) }, ({ status, note }) => {
          const shown = waitedFor(note);
          return status === "working" && shown !== what && (!!shown || !note);
        });
    } catch (e) {
      logError("engine", "show_check_wait", e, id);
    } finally {
      if (!what) {
        this.checkWaits.get(id)?.();
        this.checkWaits.delete(id);
      }
    }
  }

  /**
   * Runs the checks the task's last hand-in owes, as one set. A handover that stops them puts that turn's record back, so the next
   * Orbit keeps the session and runs them again without a prompt.
   */
  private async owed<T>(task: Task, checks: () => Promise<T>): Promise<T> {
    const handedIn = this.handedIn.get(task.id);
    try {
      return await this.inCheckSet(task, checks);
    } catch (e) {
      if (handedIn && this.reload.handedOver(e) && !this.stoodDown(task))
        this.store.patchState(task.id, (s) => {
          const seat = s.seats?.[handedIn.seat];
          if (seat) seat.turn = handedIn.turn;
        });
      throw e;
    } finally {
      this.handedIn.delete(task.id);
    }
  }

  /** Runs a stage's own checks, which add to its built-in check. Returns what failed. */
  private async stageChecks(task: Task, cwd: string, commands: string[]): Promise<string[]> {
    const ran: CheckResult[] = [];
    this.failedInSandbox.delete(task.id);
    await this.inCheckSet(task, async () => {
      for (const c of commands) ran.push({ cmd: c, ...(await this.runCheck(task, cwd, c)) });
    });
    for (const r of ran) this.noteRefused(task, r);
    await this.saveFailure(task, ran);
    return ran.filter((r) => !r.ok).map(checkText);
  }

  /**
   * Runs a report stage in its own read-only session, and returns what it hands in with submit_report and the checks that
   * failed in the worktree. ownRounds: the same session gets MAX_ROUNDS to fix them, then this throws.
   */
  private async runStep(
    task: Task,
    stage: ReadStage,
    prompt: string,
    ownRounds: boolean,
  ): Promise<{ result: string; problems: string[] }> {
    const { name } = stage;
    let w = this.steps.get(task.id);
    const joined = w ? (w.flow as StepFlow) : undefined;
    this.steps.delete(task.id);
    if (!w) {
      const seat: Seat = {
        session: undefined as never as AgentSession,
        grant: undefined as never as Grant,
        text: "",
        watch: { cwd: task.worktree! },
      };
      // Roles are fixed: any report stage but research hands in as design does.
      const opened = await this.openSession(task, name, name === "research" ? "research" : "design", `${name} agent`, {
        cwd: task.worktree!,
        ...this.role(stage, "read-only"),
        instructions: [
          stepPrompt(name),
          name === "design" ? adrRule("design", this.prompts.adr) : undefined,
          stage.instructions,
        ]
          .filter(Boolean)
          .join("\n\n"),
        headless: true,
        onEvent: this.stepEvents(task, name, seat),
      });
      seat.session = opened.session;
      seat.grant = opened.grant;
      w = seat;
    }
    let keep = false;
    try {
      for (let round = joined?.round ?? 0; ; round++) {
        this.on.feed(task.id, { kind: "text", text: `\n[${name}]\n` });
        w.flow = { round };
        const v = await this.submission(task, `${name} agent`, w, prompt);
        const result = String(v.report).trim();
        const problems = await this.owed(task, () => this.stageChecks(task, task.worktree!, stage.checks));
        if (!problems.length || !ownRounds) return { result, problems };
        if (round >= MAX_ROUNDS)
          throw new Error(`The ${name} step's checks still fail after ${MAX_ROUNDS} rounds:\n${problems.join("\n\n")}`);
        prompt =
          `The checks on your ${name} failed. Fix these and call ${w.grant.tool} again with the full result:\n\n` +
          problems.join("\n\n");
      }
    } catch (e) {
      keep = this.reload.handedOver(e);
      throw e;
    } finally {
      if (!keep) w.session.close();
    }
  }

  /** Runs a build stage's checks, gives its worker rounds to fix them, commits, then moves on. */
  private async afterBuild(task: Task, first: string) {
    let reply = first;
    try {
      await this.keepBotSummary(task, first);
      const stage = this.buildStageOf(task);
      for (;;) {
        const broken: string[] = [];
        const problems = await this.owed(task, async () => {
          const found = await this.check(
            task,
            [],
            async (cmd, run) => {
              const judged = await this.judgeFailure(task, cmd, run);
              if (judged.onBase) broken.push(cmd);
              return judged;
            },
            stage.checks,
          );
          // The user wrote to the worker while the checks ran. It answers first, and the checks run again on what it hands in.
          if (this.unsentMessages(task.id).length && this.workers.get(task.id)?.stage === stage.name) return undefined;
          if (found.length) return found;
          await this.store.write(task.id, BROKEN, JSON.stringify(broken));
          await this.commitRound(task);
          // The proof reads the committed code, and a failed one is a failed check: the worker gets a fix round.
          return this.proveTests(task);
        });
        if (!problems) {
          reply = await this.turn(task, "Finish with submit_build.", { then: "build" });
          continue;
        }
        if (!problems.length) break;
        // The task's rounds hold across send-backs and reviews, so a task can't loop.
        if ((task.rounds ?? 0) >= MAX_ROUNDS) {
          // Running the checks again can pass this round, and its reviewers read the summary.
          await this.store.write(task.id, "build.md", reply);
          return this.needsYou(task, "build", `Checks still fail after ${MAX_ROUNDS} rounds`, problems.join("\n\n"));
        }
        await this.change(task, (saved) => ({ rounds: (saved.rounds ?? 0) + 1 }));
        const fix =
          "Orbit's checks failed. Fix these. Orbit commits for you. Finish with submit_build:\n\n" +
          problems.join("\n\n") +
          templateLine(task.worktree, true);
        this.unfinished.set(task.id, { fix, then: "build" });
        const intro = await this.escalate(task);
        reply = await this.turn(task, intro + fix, { then: "build" });
        this.unfinished.delete(task.id);
      }
      this.forgetRetries(task.id);
      await this.store.write(task.id, "build.md", reply);
      await this.passed(
        task,
        this.stagesOf(task).findIndex((s) => s.name === stage.name),
        reply,
      );
    } catch (e) {
      await this.failed(task, e);
    }
  }

  /** Runs only the checks, with no worker turn and no round counted. title is the stop you answered. */
  private async recheck(task: Task, title: string) {
    this.base.set(task.id, task.base!);
    const stage = this.buildStageOf(task);
    // You asked for the checks to run again, so an earlier run_checks doesn't count.
    this.checkRuns.forget(task.id);
    const problems = await this.inCheckSet(task, async () => {
      const found = await this.check(
        task,
        [],
        undefined,
        this.atReviewStage(task) ? this.ownChecks(task, this.at(task)) : stage.checks,
      );
      if ((await this.store.load(task.id))?.status === "dropped") return undefined;
      if (found.length) return found;
      // Every check passed this time, so the reviewers hear of none as excused.
      await this.store.write(task.id, BROKEN, "[]");
      await this.commitRound(task);
      return this.proveTests(task);
    });
    if (!problems) return;
    await this.store.write(task.id, RECHECK, "");
    if (problems.length) return this.needsYou(task, "build", title, problems.join("\n\n"));
    // A stop after review fixes goes back to review. One in a build stage moves on from it.
    if (this.atReviewStage(task)) return this.review(task);
    await this.passed(
      task,
      this.stagesOf(task).findIndex((s) => s.name === stage.name),
      (await this.store.read(task.id, "build.md")) ?? "",
    );
  }

  /** A step threw. A halt closes every session, so a task it stopped isn't logged as an error. keepJob: as in blocked(). */
  private async failed(task: Task, e: unknown, keepJob = false) {
    // A halt or a quit comes first: the task carries on after it, and its review waits then.
    if (this.canWait(e)) return this.waitOut(task, e);
    if (e instanceof Paused) {
      this.paused.add(task.id);
      log("engine", "paused_for_reload", { stage: task.stage, step: task.step }, task.id);
      return;
    }
    if (haltRefusal(this.repo)) log("engine", "stopped_by_halt", {}, task.id);
    else logError("engine", "task_failed", e, task.id);
    const claim = e instanceof StageBlocked ? e.sandbox : undefined;
    const note = String(e instanceof Error ? e.message : e);
    // Any other error, such as a worker that didn't start, isn't down to what the sandbox refused an earlier check.
    const question = claim || CHECKS_STILL_FAIL.test(note) ? await this.sandboxQuestion(task, claim) : undefined;
    await this.blocked(task, note, { final: unclearable(e), keepJob, question });
  }

  /** Whether the task waits for this usage limit, or your answer about a model, now. After a halt or a quit it carries on, and meets it then. */
  private canWait(e: unknown): e is LimitWait | PickWait {
    return (e instanceof LimitWait || e instanceof PickWait) && !this.reload.closing && !haltRefusal(this.repo);
  }

  /**
   * The task waits at its stage for a usage limit to reset, or for your answer about a model. It gives up its worker slot,
   * and pump() starts it once it can go on. A worker's or spec agent's job is saved first. A review reads its own from the
   * task's files. One that waits for an answer keeps its round, so the other reviewers don't judge the same commit again.
   */
  private async waitOut(task: Task, e: LimitWait | PickWait) {
    if (this.stoodDown(task)) return;
    const owed = this.store.nextJob(task.id);
    if (task.stage !== "review")
      this.store.setNextJob(task.id, {
        job: this.unfinished.get(task.id) ?? owed?.job,
        waited: e instanceof LimitWait || owed?.waited,
      });
    const round = e instanceof PickWait && task.stage === "review" ? this.store.state(task.id).review : undefined;
    this.rebasingBuild.delete(task.id);
    this.forgetRetries(task.id);
    this.forgetStep(task.id, true);
    if (round)
      this.store.patchState(task.id, (s) => {
        s.review = { ...round, held: true };
      });
    if (e instanceof LimitWait) await this.moves.waitForQuota(task, e.limited, this.expects(task));
    else await this.moves.waitForPick(task, e.message, this.expects(task));
    this.freeSlot(task.id);
    void this.pump();
  }

  /** The orchestrator's turn ended: each stopped task it was handed that's still stopped gets its card. */
  stoppedTurnEnded(told: { id: string; stopped: string }[]) {
    return this.moves.handBack(told);
  }

  /**
   * A task that can't go on without you. It comes to you as a card, and the orchestrator hears about it. The stop clears
   * the job its next turn was owed, except a halt's. keepJob: it stopped before any turn could take the job, so your retry still gives it.
   * question: Orbit's about the sandbox, asked in place of the card when it can be.
   */
  private async blocked(
    task: Task,
    note: string,
    { final = false, keepJob = false, question }: { final?: boolean; keepJob?: boolean; question?: string } = {},
  ) {
    // Closing cuts agent turns off, which isn't a block. A merge that failed for its own reason is still saved.
    const rebasing = this.rebasingBuild.delete(task.id);
    if (this.reload.closing && ((task.stage !== "merge" && !rebasing) || note.includes("Orbit is closing"))) return;
    const halted = haltRefusal(this.repo);
    if ((await this.store.load(task.id))?.status === "dropped" || this.stoodDown(task)) return;
    // A halt is your call, not a problem: the task waits without a card and carries on when the halt is lifted.
    if (halted) {
      log("engine", "halted_task", { stage: task.stage }, task.id);
      this.forgetRetries(task.id);
      this.release(task.id);
      // One still saved had no turn yet, or its turn is due again: it's given once the halt is lifted.
      this.forgetStep(task.id, true);
      await this.change(task, {
        status: "blocked",
        halted: true,
        note: `Stopped by orbit halt (${halted}). It carries on when the halt is lifted.`,
      });
      return;
    }
    if (question) {
      const job = this.unfinished.get(task.id);
      const asked = await this.moves.askSandbox(
        task,
        { stage: task.stage, status: "blocked", note, ask: { text: question, ...(rebasing ? { rebase: true } : {}) } },
        { quiet: this.reload.closing, holds: this.expects(task) },
      );
      if (asked) {
        this.forgetRetries(task.id);
        this.forgetStep(task.id);
        // A yes gives the turn again, even after a restart.
        if (job) this.store.setNextJob(task.id, { job });
        this.release(task.id);
        return void this.hook("taskBlocked", task);
      }
    }
    const outside = outsideError(note);
    if (outside) {
      const waits = this.limits.retryWaits ?? RETRY_WAITS;
      const tries = this.retries.get(task.id)?.tries ?? 0;
      if (tries < waits.length) return this.retryLater(task, outside, note, tries + 1, waits);
      note += `\n\nOrbit tried again ${tries} times before blocking.`;
      final = true;
    }
    this.forgetRetries(task.id);
    this.release(task.id);
    this.forgetStep(task.id, keepJob);
    await this.reviewers.leaveFallback(task.id);
    // While closing there's nobody to tell. The next Orbit puts the card back.
    if (await this.moves.block(task, note, { quiet: this.reload.closing, final, holds: this.expects(task) }))
      void this.hook("taskBlocked", task);
  }

  /**
   * An outside error: the task stays working, with its slot, and its stage runs again after a wait. It counts no
   * send-back or round. A reload or a restart during the wait carries the task on instead.
   */
  private retryLater(task: Task, outside: Outside, message: string, n: number, waits: number[]) {
    const wait = waits[n - 1]!;
    const { id, stage } = task;
    this.forgetStep(id, true);
    this.oweUnfinished(id);
    log("engine", "outside_retry", { stage, try: n, of: waits.length, wait, message }, id);
    this.threadLine(task, `${outside} error, trying again in ${wait / 1000}s (${n} of ${waits.length}): ${message}`);
    const timer = this.reload.closing
      ? undefined
      : setTimeout(
          () => void this.retry(id, stage).catch((e) => logError("engine", "outside_retry_failed", e, id)),
          wait,
        );
    this.retries.set(id, { tries: n, timer });
  }

  /** The turn in hand has to be given again, so its job is owed to the next one. Saved, so a reload or a restart keeps it. */
  private oweUnfinished(id: string) {
    const job = this.unfinished.get(id);
    if (job) this.store.setNextJob(id, { ...this.store.nextJob(id), job });
  }

  /** The wait is over: runs the task's stage again, as your retry of a blocked task does. */
  private async retry(id: string, stage: Stage) {
    const waiting = this.retries.get(id);
    if (!waiting || this.reload.closing) return;
    // Draining: it runs again if the drain is cancelled.
    if (this.reload.draining) {
      this.retryHeld.set(id, stage);
      return;
    }
    const task = await this.store.load(id);
    // Dropped, halted or moved on while it waited.
    if (this.retries.get(id) !== waiting || !task || task.status !== "working" || task.stage !== stage) return;
    waiting.timer = undefined;
    if (haltRefusal(this.repo)) return this.blocked(task, "Stopped while waiting to retry.", { keepJob: true });
    return this.rerun(task);
  }

  /** Runs the task's stage again, from where it stopped. */
  private async rerun(task: Task) {
    const { id, stage } = task;
    if (stage === "merge") return void this.mergeOwed(task);
    this.oweUnfinished(id);
    if (stage === "spec") return void this.draftOwed(task);
    // As your retry does. A rebase that failed is no longer owed, so without this it would be skipped.
    await this.oweRebase(task);
    // It still holds its slot and paths, so it starts at once.
    if (this.active.has(id)) void this.build(task);
    else await this.queue(task, false);
  }

  /** The halt is lifted: every task it stopped carries on from where it was, and the queue starts again. */
  async lifted() {
    const stopped = (await this.store.list()).filter((t) => t.status === "blocked" && t.halted);
    for (const task of stopped) {
      // Never saved as blocked with no halt, or the run could be taken for idle. So a build or review loses its halt as it's queued.
      if (task.stage === "spec" || task.stage === "merge")
        await this.change(task, { halted: undefined, note: undefined, status: "working" });
      log("engine", "halt_carried_on", { stage: task.stage, step: task.step }, task.id);
      if (task.stage === "spec") void this.draftOwed(task);
      else if (task.stage === "merge") void this.mergeOwed(task);
      else await this.queue(task, false, undefined, { halted: undefined });
    }
    const pumped = this.pump();
    this.on.notice(
      stopped.length
        ? `Halt lifted. ${stopped.map((t) => t.id).join(", ")} ${stopped.length === 1 ? "carries" : "carry"} on from where ${stopped.length === 1 ? "it was" : "they were"}.`
        : "Halt lifted.",
    );
    // As in queue(): resume() calls this, and pump() waits for resume().
    if (!this.resuming) await pumped;
  }

  /**
   * Picks up where the last run left off. Cards aren't saved, so anything waiting on you gets its card back.
   * A task that was running when Orbit closed has no worker now, so its stage starts again.
   * live: the stage sessions that outlived a reload. They're taken over, and the step each one was on carries on from
   * its turn's end. Set stages.base first. It returns once every grant is restored, without waiting for any turn.
   * No queued task starts until it's done, whatever calls pump() meanwhile.
   */
  async resume(live: LiveSession[] = []) {
    const resuming = (this.resuming = Promise.withResolvers<void>());
    try {
      await timeStep("restore", () => this.restore(live));
    } finally {
      this.resuming = undefined;
      resuming.resolve();
    }
    // Not waited for: a live session can take a while to switch. The worker or reviewer starts no session until it's done.
    void this.applyAnswered();
    await timeStep("first_queue", () => this.pump());
  }

  /** resume()'s work, with the queue held. It must not wait for pump(). */
  private async restore(live: LiveSession[]) {
    /** The tasks the last run left. Any can be created while this runs. */
    const saved = async () => (await this.store.list()).filter((t) => !this.created.has(t.id));
    this.finishedBefore = new Set(
      (await saved()).filter((t) => t.status === "done" || t.status === "dropped").map((t) => t.id),
    );
    const planned = this.store.planQuestion();
    if (planned) this.on.plan?.(planned);
    // Before anything reads what a task's next turn is owed. One that has ended is owed nothing.
    for (const t of await saved()) {
      this.store.adoptOldJob(t.id);
      if (t.status === "done" || t.status === "dropped") this.store.clearNextJob(t.id);
    }
    // An Orbit that quit while a check waited for the machine left its note. pump() replaces a queued task's.
    for (const t of await saved())
      if (t.status !== "queued" && waitedFor(t.note)) await this.change(t, { note: undefined });
    await this.restoreChecks();
    const rejoining = live.length ? await this.takeOver(live) : new Map<string, Rejoin>();
    // Their agents are already running, so they take their slots whatever the limit.
    for (const { task } of rejoining.values())
      if (task.stage === "build" || task.stage === "review") this.active.add(task.id);
    if (this.active.size) this.limits.places?.put([...this.active]);
    // Without a live session most of what's saved isn't read, and what's left over would mislead a later reload.
    // The session IDs are kept: the sessions started again can resume them.
    if (!live.length)
      for (const t of await saved()) {
        const kept: Record<string, SeatRecord> = {};
        for (const [label, seat] of Object.entries(this.store.state(t.id).seats ?? {})) {
          if (seat.sessionId && seat.agent && seat.stage && t.status !== "done" && t.status !== "dropped")
            kept[label] = {
              agent: seat.agent,
              stage: seat.stage,
              sessionId: seat.sessionId,
              ...((seat.turn || seat.cutOff) && t.status === "working" ? { cutOff: true } : {}),
            };
        }
        if (Object.keys(kept).length) this.resumable.set(t.id, new Map(Object.entries(kept)));
        this.store.patchState(t.id, (s) => {
          const round = t.status === "queued" && s.review?.held ? s.review : undefined;
          for (const k of Object.keys(s)) delete s[k as keyof typeof s];
          if (Object.keys(kept).length) s.seats = kept;
          if (round) s.review = round;
        });
        // A restart puts each reviewer back on its own agent.
        await this.reviewers.startAgain(t.id);
      }
    const carried: Task[] = [];
    /** Working when Orbit closed, with no reload to park them. */
    const restarted: Task[] = [];
    const heldBehind = new Set<string>();
    for (const task of await saved()) {
      if (rejoining.has(task.id)) {
        continue;
      } else if (task.stage === "spec" && task.status === "working" && (await this.store.read(task.id, HELD))) {
        // The orchestrator held this spec when Orbit closed. Its turn is gone, so the spec goes to you.
        await this.change(task, { parked: undefined });
        await this.toUser(
          task,
          (live.length ? this.store.state(task.id).draft : undefined) ??
            (await this.store.read(task.id, "spec.md")) ??
            "",
          false,
          false,
          true,
        );
      } else if (task.status === "working" && task.heldBy) {
        // Waiting for a main-fix task: no card, no block. Released below once that task is done or dropped.
        if (task.parked) await this.change(task, { parked: undefined });
        heldBehind.add(task.heldBy);
      } else if (task.status === "done" || task.status === "dropped") {
        if (task.question || this.store.warning(task.id) !== undefined) await this.moves.restore(task);
      } else if (task.status === "working" && task.parked) {
        carried.push(task);
      } else if (task.status === "working" && haltRefusal(this.repo)) {
        await this.blocked(task, `Orbit closed while this was at ${task.stage}.`, { keepJob: true });
      } else if (task.status === "working") {
        restarted.push(task);
      } else if (task.status === "blocked" && task.halted) {
        // No card of its own: it carries on when the halt is lifted, below if it already has been. An open question still shows.
        if (task.question) await this.moves.restore(task);
      } else if (task.status === "queued" && task.limited) {
        // The pump() after this starts it if it's due.
        await this.moves.restore(task);
      } else if (task.status === "blocked") {
        if (task.parked) await this.change(task, { parked: undefined });
        // The last run already told of this block.
        await this.moves.restore(task);
      } else if (task.status === "needs-you" && task.stage === "spec") {
        const spec =
          (live.length ? this.store.state(task.id).draft : undefined) ??
          (await this.store.read(task.id, "spec.md")) ??
          "";
        this.postSpec(task, spec, false, true);
      } else if (task.status === "needs-you") {
        await this.moves.restore(task);
      }
    }
    // A fix task that finished while Orbit was closed never released its holds.
    for (const id of heldBehind) {
      const fix = await this.store.load(id);
      if (!fix || fix.status === "done" || fix.status === "dropped")
        void this.mergeStage.release(fix ?? ({ id, status: "dropped" } as Task));
    }
    if (!haltRefusal(this.repo) && (await this.store.list()).some((t) => t.status === "blocked" && t.halted))
      await this.lifted();
    const open = (await saved()).filter((t) => (t.status === "blocked" && !t.halted) || t.status === "needs-you");
    const left = [
      ...restarted.map((t) => `${t.id} carried on at ${t.stage}`),
      ...open.map((t) => `${t.id} is ${t.status} at ${t.stage}`),
    ];
    if (left.length) this.on.update?.(`Picked up from the last run: ${left.join("; ")}.`);
    // A message to a worker that no prompt carried before Orbit closed. One on a task that goes on to work goes in its next prompt.
    for (const t of await saved()) {
      if (
        rejoining.has(t.id) ||
        (t.status !== "needs-you" && t.status !== "blocked") ||
        !this.canMessage(t) ||
        !this.unsentMessages(t.id).length
      )
        continue;
      void this.messageTurn(t.id);
    }
    const joined = [...rejoining.values()].map((r) => r.task);
    for (const task of joined) {
      await this.change(task, { parked: undefined });
      log("engine", "rejoined", { stage: task.stage, step: task.step }, task.id);
    }
    for (const r of rejoining.values()) r.start();
    // Tasks a reload or a restart stopped carry on from where they were: a spec is drafted again, a PR is opened or merged, and build or review is queued again.
    for (const task of [...carried, ...restarted]) {
      if (restarted.includes(task))
        this.threadLine(task, `Orbit closed while this was at ${task.stage}. It carried on from there.`);
      await this.change(task, { parked: undefined });
      log("engine", "carried_on", { stage: task.stage, step: task.step }, task.id);
      // A reload that stopped a small task's checks leaves its brief to be tried again.
      if (task.stage === "spec")
        void ((await this.store.read(task.id, FROM_BRIEF))
          ? this.briefThenDraft(task, (await this.store.read(task.id, "brief.md")) ?? "")
          : this.draftOwed(task));
      else if (task.stage === "merge") void this.mergeOwed(task);
      else {
        this.carriedOn.add(task.id);
        await this.queue(task, false);
      }
    }
    const went = [...joined, ...carried];
    if (went.length)
      this.on.update?.(
        `Orbit reloaded on new code. ${went.map((t) => t.id).join(", ")} carried on from where they were.`,
      );
    // The tasks are restored, so the first check of their PRs' states can run now.
    this.resumed = true;
    this.created.clear();
    if (!this.reload.draining && !this.reload.closing) {
      this.unwatch();
      this.unwatch = this.watchHeld();
    }
  }

  /** Takes back the run_checks results a config change's reload handed on. One for other checks than the config names now doesn't count. */
  private async restoreChecks() {
    for (const { id } of await this.store.list()) {
      const saved = await this.store.read(id, CHECKS_RAN);
      if (!saved) continue;
      await this.store.remove(id, CHECKS_RAN);
      try {
        const result = JSON.parse(saved) as HandedOn;
        if (
          Bun.deepEquals(
            result.ran.map((r) => r.cmd),
            this.workflow.done.checks,
          )
        )
          this.checkRuns.restore(id, result);
      } catch (e) {
        logError("engine", "restore_checks", e, id);
      }
    }
  }

  /**
   * Takes over the sessions that outlived a reload, and closes any that no step can use. Returns, for each task whose
   * step was part way through, how to carry it on.
   */
  private async takeOver(live: LiveSession[]): Promise<Map<string, Rejoin>> {
    const tasks = new Map((await this.store.list()).map((t) => [t.id, t]));
    for (const t of tasks.values()) {
      const s = this.store.state(t.id);
      // true is from an Orbit that escalated a whole task.
      for (const name of s.escalated === true ? [this.buildStageOf(t).name] : s.escalated || [])
        this.escalated.add(`${t.id} ${name}`);
      if (s.draft !== undefined) this.drafts.set(t.id, s.draft);
      if (t.status !== "done" && t.status !== "dropped") await this.reviewers.restore(t.id);
    }
    const taken = new Set<string>();
    for (const l of live) {
      // The orchestrator's session is the runtime's, and a helper's is src/helpers/'s.
      if (l.meta.role === "orchestrator" || l.meta.role === "helper") continue;
      const role: StageRole = l.meta.role;
      const label = l.meta.label;
      const task = l.meta.task ? tasks.get(l.meta.task) : undefined;
      const seatOf = task && this.store.state(task.id).seats?.[label];
      const turnOf = task?.status === "working" ? seatOf?.turn : undefined;
      const key = `${task?.id} ${label}`;
      const grant = this.stages.restore(l.meta);
      // A seat saved by an older Orbit names no stage: its role does.
      const stage = seatOf?.stage ?? (role === "implement" && task ? this.buildStageOf(task).name : role);
      const fits =
        !!task &&
        !!grant &&
        !!seatOf &&
        !taken.has(key) &&
        task.status !== "done" &&
        task.status !== "dropped" &&
        this.fits(task, role, stage, turnOf) &&
        // A reviewer with no verdict and no turn to finish has nothing to carry on.
        (role !== "review" || !!seatOf.head || !!turnOf) &&
        ((role !== "research" && role !== "design") || !!turnOf);
      if (!fits) {
        log("engine", "session_closed_on_rejoin", { role, session: label }, l.meta.task);
        l.attach(() => {}).session.close();
        grant?.close();
        continue;
      }
      taken.add(key);
      const seat: Seat = { session: undefined as never, grant, text: "", flow: turnOf?.flow };
      const agent = seatOf.agent ?? this.buildStageOf(task).agent;
      let onEvent: (e: AgentEvent) => void;
      if (role === "spec") {
        seat.watch = { cwd: this.repo, checkout: true };
        this.specs.set(task.id, seat);
        onEvent = this.specEvents(task.id, this.specStage(task).name, seat);
      } else if (role === "implement") {
        this.workers.set(task.id, Object.assign(seat, { stage, agent, extra: seatOf.extra ?? [] }));
        onEvent = this.feed(task, stage, true);
      } else if (role === "review") {
        seat.watch = { cwd: task.worktree! };
        this.reviewers.rejoin(task.id, label, this.reviewerSession(seat), seatOf.head);
        onEvent = this.reviewEvents(task.id, stage, seat);
      } else {
        seat.watch = { cwd: task.worktree! };
        this.steps.set(task.id, seat);
        onEvent = this.stepEvents(task, stage, seat);
      }
      const { session, turn } = l.attach(this.meter(grant, agent, onEvent, stage));
      turn?.catch(() => {});
      this.live.add(session);
      seat.session = wrapSession(session, {
        close: () => {
          grant.close();
          this.live.delete(session);
          session.close();
          this.unsave(task.id, label, seatOf.sessionId);
        },
      });
      if (turnOf) {
        const unsent = turnOf.prompt === undefined ? undefined : { text: turnOf.prompt, images: turnOf.images };
        const error = turnOf.ended?.error;
        seat.join = {
          attempt: turnOf.attempt,
          before: turnOf.before,
          unsent,
          kept: turnOf.kept,
          run: turn ? () => turn : () => (error === undefined ? Promise.resolve() : Promise.reject(new Error(error))),
        };
        if (!unsent && !turnOf.kept) grant.rejoin(turnOf.got);
      } else if (turn) {
        // Its task stopped, so nothing reads this turn.
        void session.cancel().catch((e) => logError("engine", "cancel_on_rejoin", e, task.id));
      }
      log(
        "engine",
        "session_rejoined",
        {
          role,
          session: label,
          turn: turnOf ? (turnOf.kept ? "checks" : seat.join!.unsent ? "unsent" : turn ? "running" : "ended") : "none",
        },
        task.id,
      );
    }

    const carry = new Map<string, Rejoin>();
    for (const task of tasks.values()) {
      if (task.status !== "working") continue;
      const spec = this.specs.get(task.id);
      const step = this.steps.get(task.id);
      const worker = this.workers.get(task.id);
      if (task.stage === "spec") {
        if (spec?.join)
          carry.set(task.id, {
            task,
            start: () => void this.draftSpec(task, undefined, undefined, undefined, spec.flow as SpecFlow),
          });
        continue;
      }
      this.base.set(task.id, task.base!);
      if (step) carry.set(task.id, { task, start: () => void this.build(task, true) });
      else if (worker?.join)
        carry.set(task.id, { task, start: () => void this.rejoinWorker(task, worker.flow as WorkerFlow) });
      else if (task.stage === "review" && this.store.state(task.id).review)
        carry.set(task.id, { task, start: () => void this.rejoinReview(task) });
    }
    return carry;
  }

  /** Whether a session of this role, started for this stage, still has a part in the task. */
  private fits(task: Task, role: StageRole, stage: string, turn?: TurnRecord): boolean {
    if (role === "spec") return task.stage === "spec";
    if (task.stage === "spec" || !task.worktree) return false;
    if (role === "research" || role === "design") return task.stage === "build" && task.step === stage;
    if (role === "review") return this.atReviewStage(task);
    // A worker belongs to its build stage and the review after it. A rebase's turn can come at any stage.
    const then = (turn?.flow as WorkerFlow | undefined)?.then;
    const report = this.stagesOf(task).some((s) => s.name === task.step && s.kind === "report");
    return stage === this.buildStageOf(task).name && (!report || then === "conflict" || then === "rebaseCheck");
  }

  /** Carries on from a worker's turn that outlived a reload. */
  private async rejoinWorker(task: Task, flow: WorkerFlow) {
    if (flow.job) this.unfinished.set(task.id, flow.job);
    if ((flow.then === "conflict" || flow.then === "rebaseCheck") && task.stage === "build")
      return this.build(task, false, flow);
    if (flow.then === "conflict" || flow.then === "rebaseCheck")
      return this.mergeStage.run(task, { why: "deliver", verdicts: flow.merge.verdicts, joined: flow });
    const end = this.reload.begin("flow", task.id);
    try {
      if (flow.then === "build") {
        const reply = await this.turn(task, "", flow, flow.extra);
        this.unfinished.delete(task.id);
        await this.afterBuild(task, reply);
      } else if (await this.fixRound(task, "", flow)) await this.review(task);
    } catch (e) {
      await this.failed(task, e);
    } finally {
      end();
    }
  }

  /** Carries on a review round that was part way through. */
  private async rejoinReview(task: Task) {
    await this.reload.around("flow", task.id, () => this.review(task, true).catch((e) => this.failed(task, e)));
  }

  /** A task stopped, so nothing of its turns is left to carry on. keepJob: its next turn is still owed its job. */
  private forgetStep(id: string, keepJob = false) {
    if (!keepJob) this.store.clearNextJob(id);
    this.store.patchState(id, (s) => {
      delete s.review;
      for (const seat of Object.values(s.seats ?? {})) delete seat.turn;
    });
  }

  /** Saves the check that failed, with its first error lines, on the task. A run that passes clears it. */
  private async saveFailure(task: Task, ran: CheckResult[], cause?: string) {
    const failure = failureOf(ran, cause);
    if (!failure && !task.failure) return;
    await this.change(task, { failure });
  }

  /**
   * A done check failed after a worker's build. Before any fix round, Orbit finds out whether that's the task's doing:
   * it reruns the command, then tries it on a clean checkout of the task's base commit. One that fails there too goes to
   * the main-fix task and counts as passed here (onBase). The orchestrator and the thread hear which it was.
   */
  private async judgeFailure(task: Task, cmd: string, first: CheckRun): Promise<CheckRun & { onBase?: boolean }> {
    // A quit stops the running check, which says nothing about the code.
    if (this.reload.closing) return first;
    let last = first;
    const retries = this.workflow.done.checkRetries ?? 1;
    for (let n = 0; n < retries; n++) {
      const run = await this.runCheck(task, task.worktree!, cmd);
      if (this.reload.closing) return last;
      if (run.ok) {
        this.sayCheck(task, cmd, last, "It passed on a rerun, so it counts as passed. No fix round.");
        return run;
      }
      last = run;
    }
    const next = (task.rounds ?? 0) >= MAX_ROUNDS ? "No fix rounds are left, so it comes to the user." : "Fix round.";
    // A main-fix task's checks fail on the base by definition.
    if (task.mainFix) {
      this.sayCheck(
        task,
        cmd,
        last,
        `It fails on the task's branch, and this task is the one fixing the base. ${next}`,
      );
      return last;
    }
    const base = this.base.get(task.id)!;
    const there = await this.checkOnBase(task, cmd, base);
    if (this.reload.closing) return last;
    if (!there || there.ok) {
      this.sayCheck(
        task,
        cmd,
        last,
        there
          ? `It fails only on the task's branch: it passes on the base commit. ${next}`
          : `Orbit couldn't run it on the base commit, so it's taken as the task's. ${next}`,
      );
      return last;
    }
    // The base's code may be fine: outside the sandbox, the same check could pass there.
    if (there.refused) {
      log("engine", "check_fails_on_base", { cmd, base, sandbox: there.refused }, task.id);
      this.sayCheck(
        task,
        cmd,
        last,
        `It fails on the base commit too, but the sandbox may be why, so Orbit created no task to fix the base. ${next}`,
        there.refused,
      );
      return last;
    }
    const branch = await git.defaultBranch(this.repo).catch(() => "main");
    const fix = await this.mergeStage.fixMain(task, branch, base, [cmd], true);
    if (!fix) {
      this.sayCheck(
        task,
        cmd,
        last,
        `It fails on the base commit too, but Orbit couldn't create a task to fix it. ${next}`,
      );
      return last;
    }
    log("engine", "check_fails_on_base", { cmd, base, fix: fix.id }, task.id);
    this.sayCheck(
      task,
      cmd,
      last,
      `It fails on the base commit too, so it isn't this task's. ${fix.id} fixes it. No fix round for it.`,
    );
    return { ...last, ok: true, onBase: true };
  }

  /** Runs a check on a clean checkout of the base commit, set up like any worktree. Undefined when it couldn't be run. */
  private async checkOnBase(task: Task, cmd: string, base: string): Promise<CheckRun | undefined> {
    try {
      return await this.onBase(task, base, (path) => this.runCheck(task, path, cmd));
    } catch (e) {
      // A reload stopped it, which says nothing about the base.
      if (this.reload.paused(e)) throw e;
      logError("engine", "check_on_base", e, task.id);
      return undefined;
    }
  }

  /** Runs f in a clean checkout of the task's base commit, set up with the worktreeSetup hooks. The checkout goes afterwards. */
  private onBase<T>(task: Task, base: string, f: (path: string) => Promise<T>): Promise<T> {
    const path = join(this.repo, ".orbit/state/worktrees", `${task.id}-base`);
    return git.withCheckout(this.repo, path, base, async () => {
      const failures: string[] = [];
      await runHooks(
        path,
        "worktreeSetup",
        this.workflow.hooks.worktreeSetup ?? [],
        { task: task.id, title: task.title },
        (text) => failures.push(text),
      );
      if (failures.length) throw new Error(failures.join("\n\n"));
      return f(path);
    });
  }

  /** One update to the orchestrator and one thread line about a check that failed after a build. */
  private sayCheck(task: Task, cmd: string, run: CheckRun, outcome: string, refused = run.refused) {
    const text = [`\`${cmd}\` failed. ${outcome}`, ...errorLines(run.output)].join("\n");
    this.threadLine(task, text);
    // The thread has been told what the sandbox refused.
    this.on.update?.(`${task.id}: ${text}${refused ? `\n${refused}` : ""}`, false, task.id);
  }

  /**
   * The diff check backstop and the done checks, then own: the build stage's checks. Returns what failed. judge has the
   * last word on a done check that failed.
   */
  private async check(
    task: Task,
    extra: string[] = [],
    judge?: (cmd: string, run: CheckRun) => Promise<CheckRun>,
    own: string[] = [],
  ): Promise<string[]> {
    const problems: string[] = [];
    this.failedInSandbox.delete(task.id);
    // Only commits: each turn already put back what it changed, so other uncommitted files aren't the worker's.
    const changed = await git.committedFiles(task.worktree!, this.base.get(task.id)!);
    const allowed = [...extra, ...(await this.rebases.unchecked(task)), ...(await this.rebases.resolvedOutside(task))];
    const owned = this.ownedNow(task);
    const outside = changed.filter((f) => !isOwned(task.worktree!, f, owned) && !allowed.includes(f));
    if (outside.length) problems.push("These files are outside your owned paths. Revert them: " + outside.join(", "));
    const ran: CheckResult[] = [];
    const done = this.workflow.done.checks;
    // The worker's passing run_checks stands for the done checks while no file has changed since.
    const reused = done.length ? await this.checkRuns.passed(task.id, task.worktree!) : undefined;
    if (reused) {
      log("check", "reused", { commands: done, tree: reused.tree }, task.id);
      ran.push(...reused.ran);
    } else {
      // This run says more than an earlier run_checks.
      this.checkRuns.forget(task.id);
      for (const c of done) {
        let r = await this.runCheck(task, task.worktree!, c);
        if (!r.ok && judge) r = await judge(c, r);
        ran.push({ cmd: c, ...r });
        if (!r.ok) problems.push(checkText({ cmd: c, ...r }));
      }
    }
    for (const c of own) {
      const r = await this.runCheck(task, task.worktree!, c);
      ran.push({ cmd: c, ...r });
      if (!r.ok) problems.push(checkText({ cmd: c, ...r }));
    }
    for (const r of ran) this.noteRefused(task, r);
    await this.saveFailure(
      task,
      ran,
      outside.length
        ? `${outside.length} file${outside.length === 1 ? "" : "s"} changed outside the owned paths: ${outside.join(", ")}`
        : undefined,
    );
    return problems;
  }

  /**
   * Commits what the worker changed within the task's owned paths and the files a rebase resolved outside them, with a message from the task's title. Workers
   * don't commit: the user's own Claude Code rules can deny `git commit`, so Orbit's code does it. Other files outside
   * the owned paths are never committed.
   */
  private async commit(task: Task, extra: string[] = []) {
    const allowed = [...extra, ...(await this.rebases.resolvedOutside(task))];
    const dirty = await git.dirtyFiles(task.worktree!);
    const owned = this.ownedNow(task);
    const files = dirty.filter((f) => isOwned(task.worktree!, f, owned) || allowed.includes(f));
    const message = git.taskMessage(task, this.workflow.commits);
    const committed = await git.commitFiles(task.worktree!, files, message);
    if (committed) log("engine", "commit", { message, files }, task.id);
    return committed;
  }

  /**
   * Runs the review stage the task is on, with its fix rounds, then moves on. After a fix, the first review stage runs
   * again. rejoined: the round was part way through when Orbit reloaded. A round counts only once its verdicts are in.
   */
  async review(task: Task, rejoined = false) {
    for (;;) {
      if (await this.store.read(task.id, REFIX)) {
        await this.change(task, { step: this.reviewStages(task)[0]!.name });
        await this.store.write(task.id, REFIX, "");
      }
      const stage = this.reviewStage(task);
      const i = this.stagesOf(task).findIndex((s) => s.name === stage.name);
      const round = this.store.state(task.id).review;
      // It waited for your answer about one reviewer's model, and nothing changed since: the verdicts in so far stand.
      const goesOn = !rejoined && !!round?.held && round.head === (await git.headSha(task.worktree!));
      if (goesOn) await this.change(task, { stage: "review", status: "working", step: stage.name });
      else if (!rejoined) {
        // Past the stage's review cap (a send-back or a fix after its last review), it doesn't judge again.
        if ((await this.reviewsOf(task, stage.name)) >= this.reviewCap(task, stage))
          return this.pastLastReview(task, stage, i);
        this.store.patchState(task.id, (s) => {
          delete s.review;
        });
        await this.change(task, { stage: "review", status: "working", step: stage.name });
        // An earlier round's record says nothing about the fix for this review.
        await this.forgetRound(task);
      }
      const verdicts = await this.runRound(task, stage, i, rejoined || goesOn);
      rejoined = false;
      const { pass, risk } = combine(verdicts);
      const reviews = (await this.reviewsOf(task, stage.name)) + 1;
      await this.saveReview(task, stage.name, { verdicts, held: undefined });
      // Saved with the verdicts, before the round that holds it is forgotten. The held-PR message lists what came after it.
      await this.change(task, { reviewedHead: this.store.state(task.id).review?.head });
      this.forgetRetries(task.id);
      this.store.patchState(task.id, (s) => {
        delete s.review;
      });
      // Counted after the round is forgotten, so a restart in between can't count it twice.
      await this.saveReview(task, stage.name, { reviews });
      await this.change(task, (saved) => ({ reviews: (saved.reviews ?? 0) + 1 }));
      if (pass) {
        const all = await this.judged(task);
        const to = await this.onward(task, i);
        this.on.notice(
          this.stagesOf(task)[to]!.kind === "merge"
            ? `${task.id} passed review (${all.risk} risk). Opening a PR.`
            : `${task.id} passed the ${stage.name} stage (${risk} risk).`,
          "good",
        );
        return this.advance(task, to);
      }
      const findings = verdicts
        .filter((v) => v.verdict === "changes")
        .map((v) => `${v.reviewer}: ${v.summary}\n${v.findings.map((f) => "- " + f).join("\n")}`)
        .join("\n\n");
      // The cap holds for the task's life: a send-back, a failed check or another review stage doesn't start it again.
      if ((task.rounds ?? 0) >= MAX_ROUNDS)
        return this.needsYou(task, "review", "Reviewers still want changes", findings, verdictText(verdicts));
      await this.store.write(task.id, REFIX, "1");
      await this.change(task, (saved) => ({ stage: "build", status: "working", rounds: (saved.rounds ?? 0) + 1 }));
      const fix =
        "The reviewers asked for changes. Fix what you agree with, say why in your submit_build summary for anything you don't. Orbit commits for you. Finish with submit_build:\n\n" +
        findings +
        templateLine(task.worktree, true);
      this.unfinished.set(task.id, { fix, then: "review" });
      // A retry that resumed at review has no worker yet, so it starts one and gives it the task's context.
      const prompt = (await this.escalate(task, true)) + fix;
      if (!(await this.fixRound(task, prompt, { then: "review" }))) return;
    }
  }

  /** The worker's turn after a failed review, then the checks. False when the task stopped there. */
  private async fixRound(task: Task, prompt: string, flow: WorkerFlow): Promise<boolean> {
    const fixed = await this.turn(task, prompt, flow, flow.extra);
    this.forgetRetries(task.id);
    await this.store.write(task.id, "build.md", fixed);
    return this.owed(task, async () => {
      const problems = await this.check(task, [], undefined, this.ownChecks(task, this.at(task)));
      if (problems.length) {
        await this.needsYou(task, "build", "Checks fail after review fixes", problems.join("\n\n"));
        return false;
      }
      await this.store.write(task.id, BROKEN, "[]");
      await this.commitRound(task);
      const unproven = await this.proveTests(task);
      if (unproven.length) {
        await this.needsYou(task, "build", "Red-green proof fails after review fixes", unproven.join("\n\n"));
        return false;
      }
      return true;
    });
  }

  /**
   * Red-green proof of the task's new and changed tests, on its latest commit, when workflow.yaml turns it on. Saves the
   * result in the task's folder and says it in the thread. Returns what failed, for a fix round. A proof already saved as
   * passed or exempt for this commit stands, so a reload or retry doesn't run it again.
   */
  private async proveTests(task: Task): Promise<string[]> {
    const config = this.workflow.proof;
    if (!config || !task.worktree) return [];
    const head = await git.revParse(task.worktree, "HEAD");
    const saved = parseProof(await this.store.read(task.id, PROOF_FILE));
    if (saved && saved.head === head && saved.status !== "fail") return [];
    const base = this.base.get(task.id) ?? task.base!;
    let result: Awaited<ReturnType<typeof prove>>;
    try {
      result = await prove({
        config,
        commits: this.workflow.commits,
        task,
        worktree: task.worktree,
        head,
        base,
        onBase: (f) => this.onBase(task, base, f),
        run: async (cwd, cmd) => {
          const run = await this.runCheck(task, cwd, cmd),
            { ok, output, refused } = run;
          // The base's run is meant to fail.
          if (cwd === task.worktree) this.noteRefused(task, run);
          return { ok, output: refused ? `${output}\n${refused}` : output };
        },
      });
    } catch (e) {
      // The round is committed already, so running it again commits nothing. Its first record is kept.
      if (this.reload.handedOver(e))
        await this.store.write(
          task.id,
          "round.json",
          JSON.stringify({ ...JSON.parse((await this.store.read(task.id, "round.json")) || "{}"), stopped: true }),
        );
      throw e;
    }
    // A quit stopped the runs, which says nothing about the tests.
    if (this.reload.closing) return [];
    await this.store.write(task.id, PROOF_FILE, JSON.stringify(result, null, 2));
    log(
      "engine",
      "proof",
      {
        status: result.status,
        head,
        files: result.files.map((f) => ({ file: f.file, ok: f.ok })),
        reason: result.reason,
      },
      task.id,
    );
    this.threadLine(task, proofLine(result));
    return result.status === "fail"
      ? [
          `Red-green proof failed. Your new and changed tests must fail on the base commit for a real reason and pass on your branch, every time.\n${result.reason}`,
        ]
      : [];
  }

  /** Commits a worker's round, and records whether it changed anything. A retry can reach the review cap after a restart. */
  private async commitRound(task: Task) {
    // stopped: a reload stopped this round's proof after it was committed.
    const first = JSON.parse((await this.store.read(task.id, "round.json")) || "{}") as {
      changed?: boolean;
      stopped?: boolean;
    };
    // Closing between the commit and the record leaves no record, never a stale one.
    await this.forgetRound(task);
    const committed = await this.commit(task);
    await this.store.write(
      task.id,
      "round.json",
      JSON.stringify({ changed: committed || !!(first.stopped && first.changed) }),
    );
    await buildWalkthrough(this.store, task);
  }

  private forgetRound(task: Task) {
    return this.store.write(task.id, "round.json", "{}");
  }

  /** The stage has no reviews left: it doesn't judge again, so the task moves on and its PR waits for you. */
  private async pastLastReview(task: Task, stage: ReviewStage, i: number) {
    const n = this.reviewCap(task, stage),
      extra = n - stage.maxReviews;
    const several = this.reviewStages(task).length > 1;
    const { verdicts } = await this.stageReview(task, stage.name);
    log(
      "engine",
      "review_cap",
      { stage: stage.name, reviews: await this.reviewsOf(task, stage.name), max: n },
      task.id,
    );
    // No record: a reload or restart cut the fix round off, or an older Orbit ran it. build.md may be from before the review.
    const { changed } = JSON.parse((await this.store.read(task.id, "round.json")) ?? "{}") as { changed?: boolean };
    let did = "Orbit has no record of a fix round after it";
    if (changed !== undefined)
      did = changed
        ? "the worker made changes without another review"
        : "the worker kept the code, with no further review";
    const passed = several
      ? "the last review passed before later changes"
      : "the last review passed before a send-back";
    const last =
      verdicts.length && combine(verdicts).pass ? passed : "the reviewers wanted changes on their last review";
    const cap = several ? `the ${stage.name} stage's maxReviews` : "review.maxReviews";
    await this.saveReview(task, stage.name, {
      held: `${last} (${cap} is ${stage.maxReviews}${extra ? `, plus ${extra} for the review bot's rounds, so ${n}` : ""}), and ${did}`,
    });
    await this.judged(task);
    const to = await this.onward(task, i);
    this.on.notice(
      `${task.id} has had ${n} ${several ? `${stage.name} ` : ""}review${n === 1 ? "" : "s"}, ${extra ? `the most it can have: ${stage.maxReviews} from workflow.yaml and ${extra} for the review bot` : "the most workflow.yaml allows"}. ` +
        (this.stagesOf(task)[to]!.kind === "merge"
          ? "Opening its PR for you to judge."
          : "It carries on, and its PR waits for you."),
    );
    return this.advance(task, to);
  }

  private reviewersOf(task: Task, stage: ReviewStage): ReviewerSeat[] {
    // One the user is asked about may get another agent, so what its own waits for says nothing yet.
    return reviewerSeats(this.stagesOf(task), stage)
      .filter(({ name }) => !this.askedPick(task.id, reviewerKey(stage.name, name)))
      .map((reviewer) => this.reviewers.of(task.id, stage, reviewer));
  }

  /** What the stage's review must wait for before every reviewer has an agent to go to, or undefined when it can start. forced: your retry. */
  private reviewWaits(task: Task, stage: ReviewStage, forced = false): Limited | undefined {
    return lastDue(this.reviewersOf(task, stage).flatMap((seat) => seat.waitsFor(forced) ?? []));
  }

  /** One round of a review stage: every reviewer judges the same diff, side by side. Returns their verdicts, or throws why the round can't end. */
  private async runRound(task: Task, stage: ReviewStage, i: number, rejoined = false): Promise<Verdict[]> {
    const forced = !!task.tryLimited;
    if (forced) await this.change(task, { tryLimited: undefined });
    // Before any of them starts, so no reviewer judges a round that has to run again.
    const wait = rejoined ? undefined : this.reviewWaits(task, stage, forced);
    if (wait) throw new LimitWait(wait);
    const spec = (await this.store.read(task.id, "spec.md")) ?? "";
    const base = this.base.get(task.id)!;
    const d = await git.diff(task.worktree!, base);
    const saved = rejoined ? this.store.state(task.id).review : undefined;
    const head = saved?.head ?? (await git.headSha(task.worktree!))!;
    this.store.patchState(task.id, (s) => {
      s.review = { head, done: saved?.done ?? {} };
    });
    const summary = (await this.store.read(task.id, "build.md")) ?? "";
    const waivers = parseWaivers(spec);
    const waived = waivers.length
      ? `\n\n## Waived criteria\nThe orchestrator waived these. Don't ask for this work, even if you did before.\n\n${waiverList(waivers)}`
      : "";
    const widened = parseAddedPaths(spec);
    const addedPaths = widened.length ? `\n\n## Added owned paths\n${addedPathsNote}\n\n${addedPathList(widened)}` : "";
    const { criteria, docsToKeepCurrent: docs } = this.workflow.done;
    const done =
      (criteria.map((c) => "- " + c).join("\n") || "- The spec's acceptance criteria") +
      (docs.length
        ? `\n- Each of these docs must change in the same PR as any change it describes: ${docs.join(", ")}.`
        : "");
    // The reviewers mustn't hear that a check passed when it was only excused.
    const broken: string[] = JSON.parse((await this.store.read(task.id, BROKEN)) ?? "[]");
    const passed = [
      ...new Set([...this.workflow.done.checks.filter((c) => !broken.includes(c)), ...this.ownChecks(task, i)]),
    ];
    // Reports written after a build are about the change being judged.
    const stages = this.stagesOf(task);
    const built = stages.findIndex((s) => s.kind === "build");
    const reports = (await this.handed(task, i)).slice((await this.handed(task, built)).length);
    const workerSaid = this.messagesToWorker(task.id);
    const excused = broken.length
      ? `These fail on the task's base commit too, so a separate task fixes them. Don't ask for that work here:\n${broken.map((c) => "- " + c).join("\n")}`
      : "";
    const checks = [passed.length || !excused ? checksText(passed) : "", excused].filter(Boolean).join("\n\n");
    const shots = readShots(this.shotsDir(task));
    const shotsText = shots.length
      ? shots.map((s) => `- ${shotLabel(s)}: ${s.path}`).join("\n")
      : "None were handed in.";
    // Both messages have these, because either can be the first a session sees of the latest hand-in.
    const latestBuild = `## The worker's summary\n${summary || "(none)"}\n\n## Screenshots\n${shotsText}`;
    // A worker runs in its worktree, so the repo's own skills are the ones there.
    const skills = workerSkillsText(workerSkills(this.store.dir(task.id)), skillFolders(task.worktree!));
    const round = {
      task,
      head,
      forced,
      prompt: `# Task ${task.id}: ${task.title}\n\n## Spec\n${spec}${reports}${workerSaid}\n\n## Definition of done\n${done}\n\n## Checks\n${checks}\n\n${latestBuild}${skills}\n\n## Diff\n\`\`\`diff\n${d.slice(0, 100_000)}\n\`\`\``,
      promptSince: async (judged: string) => {
        const since = await git.diff(task.worktree!, judged).catch(() => undefined);
        return since === undefined
          ? undefined
          : `The worker changed the branch since your last verdict.\n\n${latestBuild}${skills}\n\n## What changed since your last review\n\`\`\`diff\n${since.slice(0, 100_000) || "(nothing)"}\n\`\`\`${waived}${addedPaths}${workerSaid}\n\nJudge whether your findings are fixed and whether the new code brings new problems. Call submit_verdict with your verdict on the whole change.`;
      },
    };
    const runs = reviewerSeats(stages, stage).map(async (reviewer) => {
      const start: Round["start"] = (ref) => this.startReviewer(task, stage, reviewer.name, ref);
      const end: Outcome = await this.reviewers.of(task.id, stage, reviewer).verdict({ ...round, start });
      if ("verdict" in end) return end.verdict;
      if ("asked" in end) throw new PickWait(`reviewer ${reviewer.name}`);
      throw "wait" in end ? new LimitWait(end.wait) : end.error;
    });
    try {
      return await Promise.all(runs);
    } catch (e) {
      // The other reviewers finish first. A turn still running could save over the block or a retry, or be prompted again
      // by the retry. A handover waits for their own work too. Quitting waits for nobody.
      if (this.reload.closing) throw e;
      const failed = (await Promise.allSettled(runs)).flatMap((x) => (x.status === "rejected" ? [x.reason] : []));
      // A review with no agent left blocks the task, whatever the others wait for.
      const both = failed.find((x) => x instanceof FallbackFailed);
      if (both) throw both;
      // One that can't go on at all stops the task, whatever the others wait for. A usage limit comes before your answer.
      const stops = failed.find((x) => !(x instanceof LimitWait || x instanceof PickWait));
      if (stops) throw stops;
      const wait = lastDue(failed.flatMap((x) => (x instanceof LimitWait ? [x.limited] : [])));
      throw wait ? new LimitWait(wait) : (failed[0] ?? e);
    }
  }

  /** Starts a reviewer's session on this agent, read-only in the task's worktree. */
  private async startReviewer(task: Task, stage: ReviewStage, name: string, ref: AgentRef): Promise<SeatSession> {
    const seat: Seat = {
      session: undefined as never,
      grant: undefined as never,
      text: "",
      watch: { cwd: task.worktree! },
    };
    const { session, grant } = await this.openSession(task, stage.name, "review", name, {
      cwd: task.worktree!,
      ...this.role(ref, "read-only"),
      shotsFolder: this.shotsDir(task),
      instructions: [
        this.prompts.reviewer,
        adrRule("reviewer", this.prompts.adr),
        contributingRule("reviewer", task.worktree!),
        agentsRule(task.worktree!),
        stage.instructions,
      ]
        .filter(Boolean)
        .join("\n\n"),
      headless: true,
      onEvent: this.reviewEvents(task.id, stage.name, seat),
    });
    seat.session = session;
    seat.grant = grant;
    return this.reviewerSession(seat);
  }

  /** A reviewer's session, as its seat uses it. One taken over from before a reload is given before it's attached, so nothing of it is read yet. */
  private reviewerSession(seat: Seat): SeatSession {
    return {
      get agent() {
        return seat.session;
      },
      get pending() {
        return (
          seat.join && {
            attempt: (seat.flow as ReviewFlow).attempt,
            unsent: !!seat.join.unsent && seat.join.attempt === 0,
          }
        );
      },
      ask: async (task, who, prompt, attempt) => {
        seat.flow = { attempt };
        const got = await this.handoff(task, who, seat, prompt);
        return got.kind === "blocked" ? { ...got, reason: blockedReason(got.reason, seat.refused) } : got;
      },
      close: () => seat.session.close(),
    };
  }

  /** Whether an outside error in this task's stage would still be waited out. */
  private retriesLeft(id: string): boolean {
    return (this.retries.get(id)?.tries ?? 0) < (this.limits.retryWaits ?? RETRY_WAITS).length;
  }

  private async needsYou(task: Task, stage: Stage, title: string, summary: string, forOrchestrator = summary) {
    const question = stage === "build" ? await this.sandboxQuestion(task) : undefined;
    this.release(task.id);
    this.forgetStep(task.id);
    if (
      question &&
      (await this.moves.askSandbox(
        task,
        { stage, status: "needs-you", note: title, ask: { text: question, summary } },
        { quiet: this.reload.closing },
      ))
    )
      return;
    await this.moves.needsYou(
      task,
      stage,
      title,
      summary,
      `${task.id} needs the user: ${title}.\n\n${trim(forOrchestrator, 3000)}`,
    );
  }

  /** What the merge stage asks of the engine: the task's other moves. */
  private mergeWork(): MergeWork {
    return {
      sendBack: (task, checks, output) => this.sendBackForChecks(task, checks, output),
      sendBackForBot: (task, head, comments, bot) => this.sendBackForBot(task, head, comments, bot),
      block: (task, note) => this.blocked(task, note),
      waits: async (task, e) => {
        if (!this.canWait(e)) return false;
        await this.waitOut(task, e);
        return true;
      },
      // The merge got through: its PR is held for you or for a fix task.
      release: (id) => {
        this.forgetRetries(id);
        this.store.clearNextJob(id);
        this.release(id);
      },
      createTask: (input, mark) => this.createTask(input, mark),
      done: async (task) => {
        this.taskDone(task);
        await this.cleanUp(task);
      },
      merged: async (task, base, sha) => {
        // Both before cleanUp lets the next task start: it builds on the updated branch, or waits for the new Orbit.
        const synced = this.postMerge(task, base, sha);
        // Queued behind postMerge, and not waited for.
        this.taskDone(task);
        if (await synced) this.on.reload?.();
        // Only a merged task's branch goes, not a dropped or left-open one's.
        await this.cleanUp(task, true);
        // Not waited for, and not work a reload knows of: it can take a minute.
        void this.dropTrackingRef(task).catch((e) => logError("engine", "tracking_ref_failed", e, task.id));
      },
    };
  }

  /**
   * The worker's turns in a rebase. A conflict turn is sent as it is, and the rebase checks the worktree after it. A turn
   * fixing the checks after it is a build turn, with its owned-paths check. Either is saved with the task's merge flow.
   */
  private rebaseWorker(): RebaseWorker {
    return {
      turn: async (task, t) => {
        // A build's rebase has no merge to go back to. A rejoined one goes by the task's stage.
        const merge = this.mergeStage.flow(task.id) ?? { path: "open" as const, verdicts: [] };
        if (t.flow.then === "conflict") {
          const intro = t.joined ? "" : await this.mergeWorker(task, t.extra);
          const w = this.workers.get(task.id)!;
          w.flow = { ...t.flow, merge, job: this.unfinished.get(task.id) };
          return String(
            (await this.submission(task, "worker", w, intro ? await this.pickUp(task, intro + t.prompt) : t.prompt))
              .summary,
          );
        }
        if (t.joined) return this.turn(task, "", { ...t.flow, merge }, t.extra);
        const owned = this.ownedNow(task);
        const outside = t.extra.filter((f) => !isOwned(task.worktree!, f, owned));
        const intro = (await this.escalate(task, false, outside)) || (await this.mergeWorker(task, t.extra));
        return this.turn(task, intro + t.prompt, { ...t.flow, merge }, t.extra);
      },
    };
  }

  /**
   * The worker for a turn during merge: its own session, or a new one after a restart. A new one also starts when a
   * conflicted file is outside what the session's guard lets it edit. Returns the task's context for a new session.
   */
  private async mergeWorker(task: Task, files: string[]): Promise<string> {
    const w = this.workers.get(task.id);
    const owned = this.ownedNow(task);
    const outside = files.filter((f) => !isOwned(task.worktree!, f, owned));
    const stage = this.buildStageOf(task);
    if (
      w &&
      w.stage === stage.name &&
      outside.every((f) => w.extra.includes(f)) &&
      !this.owesPick(task.id, workerKey(stage.name), "worker")
    )
      return "";
    this.stopIfAsked(task, stage);
    this.reload.stopIfHandingOver();
    w?.session.close();
    this.workers.delete(task.id);
    await this.startWorker(task, stage, undefined, outside);
    return await this.context(task, outside);
  }

  /** What a worker that's new to a task needs to know about it. */
  private async context(task: Task, extra: string[] = []): Promise<string> {
    const also = extra.length ? `\nFor this rebase you may also edit: ${extra.join(", ")}` : "";
    return `# Task ${task.id}: ${task.title}\n\n${(await this.store.read(task.id, "spec.md")) ?? ""}\n\n${this.ownLine(task)}${also}\n\n`;
  }

  /** Runs after whatever hook is running. An error is logged and never reaches the task. */
  private serial<T>(task: Task, run: () => Promise<T>, otherwise: T): Promise<T> {
    const end = this.reload.begin("hook", task.id);
    const next = this.hooking.then(run).catch((e) => {
      logError("engine", "hook", e, task.id);
      return otherwise;
    });
    this.hooking = next;
    void next.finally(end);
    return next;
  }

  /** Queues your commands for an event, with the task as it is now. */
  private hook(event: HookEvent, task: Task, extra: Partial<HookVars> = {}): Promise<void> {
    const commands = this.workflow.hooks[event];
    if (!commands?.length) return Promise.resolve();
    const vars: HookVars = {
      task: task.id,
      title: task.title,
      branch: task.branch,
      pr: task.pr,
      note: task.note,
      ...extra,
    };
    return this.serial(
      task,
      () => runHooks(this.repo, event, commands, vars, (text) => this.on.notice(text, "bad")),
      undefined,
    );
  }

  private taskDone(task: Task) {
    // A dropped task's update is refused, so it never became done.
    if (task.status === "done") void this.hook("taskDone", task);
  }

  /**
   * After Orbit's own merge. Your postMerge commands run if you set any, even none. Otherwise the default does:
   * update your local base branch. Returns whether the default changed Orbit's own source. It never fails the task,
   * which is already done.
   */
  private async postMerge(task: Task, base: string, sha: string): Promise<boolean> {
    if (this.workflow.hooks.postMerge) {
      await this.hook("postMerge", task, { base, sha });
      return false;
    }
    return this.serial(
      task,
      async () => {
        const roadmap = await loadSettings(this.repo).then(
          (s) => s.roadmap,
          () => undefined,
        );
        const r = await syncBase(this.repo, base, task.id, roadmap);
        if (r.moved) recordSynced(this.repo, (await git.headSha(this.repo))!, task.id);
        if (r.marked?.length) {
          const lead = r.moved ? `Updated local ${base} to origin, but your` : "Your";
          this.on.notice(
            `${lead} uncommitted changes didn't all fit. ${r.marked.map((f) => `\`${f}\``).join(", ")} has conflict markers with both versions. Resolve them.`,
            "bad",
          );
        } else if (r.moved) this.on.notice(`Updated local ${base} to origin.`);
        // Held files stay in the stash, so they wait on you until you dismiss them, rather than scroll away in the chat.
        if (r.kept) await this.moves.warn(task, heldWarning(base, r.kept));
        if (!r.moved && r.skipped)
          this.on.notice(`${task.id} merged, but local ${base} wasn't updated: ${notSynced(r.skipped, base)}`, "bad");
        if (!r.moved) return false;
        await this.followRenames(r.renames).catch((e) =>
          log("engine", "owned_rename_failed", { error: String(e) }, task.id),
        );
        return changedSource(this.repo, r.files, this.source);
      },
      false,
    );
  }

  /** Switches an open task's owned path to a file's new name when main renamed it. Folders, globs and removed files are left. */
  private async followRenames(renames: git.Rename[]) {
    if (!renames.length) return;
    for (const task of await this.store.list()) {
      if (task.status === "done" || task.status === "dropped") continue;
      const follow = (owned: string[], { from, to }: git.Rename) =>
        owned.includes(from) ? [...new Set(owned.map((p) => (p === from ? to : p)))] : owned;
      let owned = task.owned;
      for (const rename of renames) {
        const { from, to } = rename;
        if (!owned.includes(from)) continue;
        owned = follow(owned, rename);
        log("engine", "owned_path_renamed", { from, to }, task.id);
        this.threadLine(task, `Owned path ${from} is now ${to}: it was renamed on main.`);
      }
      if (owned === task.owned) continue;
      await this.change(task, (saved) => ({ owned: renames.reduce(follow, saved.owned) }));
    }
  }

  /** Resolves once no hook is queued or running. */
  hooksIdle(): Promise<void> {
    return this.reload.idle("hook");
  }

  private finish(taskId: string) {
    this.steps.get(taskId)?.session.close();
    this.steps.delete(taskId);
    this.specs.get(taskId)?.session.close();
    this.specs.delete(taskId);
    this.workers.get(taskId)?.session.close();
    this.workers.delete(taskId);
    this.reviewers.close(taskId);
  }

  /**
   * Removes the worktrees and temp folders left by tasks that finished before this run. It goes on behind everything
   * else, so a reload doesn't count it as work to wait for, and it stops once Orbit is reloading, restarting or quitting.
   * Returns how many worktrees went and how many are still there.
   */
  async sweep(): Promise<{ removed: number; kept: number }> {
    const count = { removed: 0, kept: 0 };
    const stopping = () => this.reload.draining || this.reload.closing;
    for (const { id } of await this.store.list()) {
      if (this.finishedBefore && !this.finishedBefore.has(id)) continue;
      // Read again, since the ones before it can take a while.
      const t = await this.store.load(id);
      if (t?.status !== "done" && t?.status !== "dropped") continue;
      if (stopping()) break;
      this.removeTmp(id);
      if (!t.worktree) continue;
      try {
        const kept = await this.store.read(id, WORKTREE_KEPT);
        const same = !!kept && kept === (await this.uncommitted(t.worktree));
        if (stopping()) break;
        count[!same && (await this.removeWorktree(t, t.worktree, true)) ? "removed" : "kept"]++;
      } catch (e) {
        logError("engine", "clear_worktree", e, id);
      }
    }
    return count;
  }

  /** A hash of what's uncommitted there. Undefined with nothing, or when the folder can't be read. */
  private uncommitted(worktree: string): Promise<string | undefined> {
    return git.uncommitted(worktree).catch(() => undefined);
  }

  /**
   * Removes a finished task's worktree, unless it has uncommitted changes. What those are is recorded beside the task, so
   * later starts leave it alone until they change. It isn't in task.json, whose age tells auto-prune when the task goes.
   */
  private async removeWorktree(task: Task, worktree: string, aside = false): Promise<boolean> {
    // The folder can be gone already, as when Orbit quit before it could note that.
    if ((await git.removeWorktree(this.repo, worktree, { aside })) || !existsSync(worktree)) {
      await this.change(task, { worktree: undefined });
      await this.store.remove(task.id, WORKTREE_KEPT);
      return true;
    }
    const changes = await this.uncommitted(worktree);
    if (changes) await this.store.write(task.id, WORKTREE_KEPT, changes);
    log("engine", "worktree_kept", { why: changes ? "uncommitted changes" : "git refused", worktree }, task.id);
    return false;
  }

  /** Nothing waits for it, since a big folder takes many seconds. One that can't be deleted is only logged. */
  private removeTmp(id: string): void {
    void git
      .removeTaskTmp(this.repo, id)
      .catch((e) => log("engine", "tmp_kept", { why: String(e instanceof Error ? e.message : e) }, id));
  }

  /** A task that's done or dropped no longer needs its worktree. */
  private async cleanUp(task: Task, merged = false) {
    this.finish(task.id);
    this.checkRuns.forget(task.id);
    this.forgetRetries(task.id);
    // Tasks waiting on this one hear it's done or dropped, even if it never held a worker.
    this.freeSlot(task.id);
    if (task.mainFix) void this.mergeStage.release(task);
    this.removeTmp(task.id);
    // The next task starts after the branch is gone, so none builds on a branch about to be deleted.
    try {
      await this.removeWork(task, merged);
    } finally {
      void this.pump();
    }
  }

  private async removeWork(task: Task, merged: boolean) {
    const { worktree } = task;
    if (worktree && !(await this.removeWorktree(task, worktree)))
      this.on.notice(
        `Kept ${task.id}'s worktree, because it has uncommitted changes: ${worktree}. Save what you need, then run \`git worktree remove --force ${worktree}\`.`,
      );
    // Only a merged task's local branch goes. Git won't delete one a kept worktree has checked out, which is only logged.
    if (!merged || !task.branch) return;
    const r = await git.deleteBranch(this.repo, task.branch);
    if (!r.ok) log("engine", "branch_kept", { why: r.why, branch: task.branch }, task.id);
  }

  /**
   * Removes a merged task's origin/ entry once its branch is gone from origin. GitHub can delete the branch a moment
   * after the merge, so one that's still there is checked again. A reload or a quit drops the checks.
   */
  private async dropTrackingRef({ id, branch }: Task) {
    if (!branch) return;
    const waits = this.limits.goneWaits ?? GONE_WAITS;
    const kept = (why: string) => log("engine", "tracking_ref_kept", { why, branch }, id);
    for (let i = 0; !this.reload.closing && !this.reload.handingOver; i++) {
      const head = await git.remoteHead(this.repo, branch);
      if (head === "") {
        const r = await git.deleteTrackingRef(this.repo, branch);
        if (!r.ok) kept(r.why!);
        return;
      }
      if (head === undefined) return kept("couldn't ask origin");
      const wait = waits[i];
      if (wait === undefined) return kept("still on origin");
      await Bun.sleep(wait);
    }
  }

  /** Waits for one turn. It throws if the turn errored or Orbit is quitting, so the caller never uses a partial reply. */
  private async ask(grant: Grant, run: () => Promise<void>) {
    // One that ends during a handover is saved, since the next engine won't hear of it.
    const ended = (error?: string) => {
      if (this.reload.handingOver)
        this.store.patchState(grant.task, (s) => {
          const t = s.seats?.[grant.session]?.turn;
          if (t) t.ended = { error };
        });
    };
    await this.reload.turn(() => {
      const turn = run();
      turn.then(
        () => ended(),
        (e) => ended(String(e instanceof Error ? e.message : e)),
      );
      return turn;
    });
  }

  /**
   * For a reload that keeps the agents running (ADR 0019): starts no task or session and sends no new prompt, waits for
   * no agent turn and closes no session. Every running or waiting check is stopped, for the next engine to run again.
   * Resolves once the rest of Orbit's work in flight is done: git commands, a PR opening or rebasing, and hooks. Call
   * park() after it.
   */
  handOver(): Promise<void> {
    return (this.handing = this.stopWork());
  }

  private async stopWork(): Promise<void> {
    this.unwatch();
    clearTimeout(this.limitTimer);
    // Its spot in line is kept for the next engine.
    this.stopWatchingPlaces();
    this.stopWatchingMemory();
    this.stopWatchingQuiet();
    log("engine", "hand_over", { turns: this.reload.count("turn"), busy: this.reload.waitingFor });
    // Checks are held only for a config change's reload. It mustn't make a hand-in or a run_checks call run again what it waited for.
    const ran = this.reload.released ? this.checkRuns.toHandOn() : [];
    const done = this.reload.handOver();
    this.moves.keepTokens();
    for (const [id, result] of ran)
      await this.store
        .write(id, CHECKS_RAN, JSON.stringify(result))
        .catch((e) => logError("engine", "keep_checks", e, id));
    await done;
    await this.mergeStage.idle();
    // Hooks the merge queued.
    await this.reload.idle("hook");
    // Tasks stopped at their next prompt, by a drain or by this handover. The next engine carries them on, so a later undrain() mustn't.
    this.paused.clear();
  }

  /**
   * Before a reload: starts no task and sends no new prompt, then resolves once every running agent turn has ended.
   * A task whose next step would prompt an agent stops where it is, still working, for the new Orbit to pick up.
   */
  drain(): Promise<void> {
    this.unwatch();
    this.stopWatchingPlaces();
    this.stopWatchingMemory();
    this.stopWatchingQuiet();
    this.limits.places?.leave();
    this.paused.clear();
    log("engine", "drain", { turns: this.reload.count("turn"), busy: this.reload.waitingFor });
    return this.reload.drain();
  }

  /**
   * Cancels drain(): work starts again. A task that stopped at its next prompt while draining carries on from there, a
   * retry that came due then runs, and the queue starts. Does nothing when Orbit isn't draining.
   */
  async undrain(): Promise<void> {
    if (!this.reload.resume()) return;
    log("engine", "undrain", { paused: [...this.paused] });
    this.unwatch = this.watchHeld();
    const stopped = [...this.paused];
    this.paused.clear();
    const due = [...this.retryHeld];
    this.retryHeld.clear();
    for (const id of stopped) {
      const task = await this.store.load(id);
      if (!task || task.status !== "working") continue;
      this.forgetStep(id, true);
      this.threadLine(task, `Orbit's restart was cancelled. This carried on from ${task.stage}.`);
      log("engine", "carried_on", { stage: task.stage, step: task.step }, id);
      await this.rerun(task);
    }
    for (const [id, stage] of due)
      void this.retry(id, stage).catch((e) => logError("engine", "outside_retry_failed", e, id));
    void this.applyAnswered();
    await this.pump();
  }

  /** Marks every task that's working, so the new Orbit carries it on instead of asking you to retry. */
  park() {
    return this.moves.park();
  }

  /**
   * Starts a stage agent's session with its own MCP link, so its submissions are tied to this task and role. Closing the
   * session closes the link.
   */
  private async openSession(
    task: Task,
    stage: string,
    role: StageRole,
    label: string,
    opts: Omit<SessionOptions, "mcp" | "role" | "task"> & { agent: AgentKind },
    context: GrantContext = {},
  ): Promise<{ session: AgentSession; grant: Grant }> {
    // While Orbit drains for a reload, no new agent starts. The new Orbit starts it.
    this.reload.stopIfDraining();
    // Only a worker or spec agent waits for a limit from here. A review has a fallback, and any other stage blocks.
    const waits = role === "implement" || role === "spec";
    const known = waits && this.limitOn(task, opts);
    if (known) throw new LimitWait(known);
    const grant = this.stages.open(task.id, role, label, context);
    try {
      const TMPDIR = git.makeTaskTmp(this.repo, task.id);
      // A stage agent gets the skills its role is given, and the ones its stage's instructions.skills names (ADR 0033).
      let skills =
        opts.skills ??
        (skillsFor(this.skillRules(), SKILL_ROLE[role], instructionSkills(opts.instructions)) as string[]);
      // The task's own go on top (ADR 0043). An agent that can't limit skills won't start with a list, so it's only told their names.
      const given = (task.skills ?? []).filter((s) => s.roles.includes(SKILL_ROLE[role])).map((s) => s.name);
      if (given.length) {
        if (Array.isArray(skills) && filtersSkills(opts.agent)) skills = [...new Set([...skills, ...given])];
        opts = { ...opts, instructions: [opts.instructions, skillsLine(given)].filter(Boolean).join("\n\n") };
      }
      // Then the ones that come with this session's model (ADR 0051). They're listed for any agent, so one that can't limit skills fails closed.
      const bundled = modelSkills(this.modelRules(), opts);
      if (bundled.length) {
        if (Array.isArray(skills)) skills = [...new Set([...skills, ...bundled])];
        opts = { ...opts, instructions: [opts.instructions, modelSkillsLine(bundled)].filter(Boolean).join("\n\n") };
      }
      // A plugin's skill needs its plugin on for the role, or Claude Code would leave it out and say nothing (ADR 0053).
      const kind = SKILL_ROLE[role];
      const plugins = pluginsFor(this.pluginRules(), kind);
      const wrong = await pluginSkillRefusal(
        [...(Array.isArray(skills) ? skills : []), ...given],
        kind,
        this.pluginRules(),
        this.repo,
        this.pluginExec,
      );
      if (wrong) throw new Error(`The ${label} can't have the skill "${wrong.name}": ${wrong.why}.`);
      const options: StageSessionOptions = {
        ...opts,
        skills,
        ...(plugins.length ? { plugins } : {}),
        env: { ...opts.env, TMPDIR },
        onEvent: this.meter(grant, opts.agent, opts.onEvent, stage),
        role,
        task: task.id,
        mcp: [{ name: "orbit", url: grant.url }, ...serversFor(this.limits.mcpServers, MCP_ROLE[role])],
        meta: grant.meta(),
      };
      if (this.stoodDown(task)) throw new StoodDown();
      // The seat's session from before a restart is resumed once, and only for the same agent and stage.
      const before = this.resumable.get(task.id)?.get(label);
      this.resumable.get(task.id)?.delete(label);
      const { picks, running } = this.store.models(task.id);
      // A pick that was waiting starts a new session, never the old one on another model.
      const waited =
        !!picks?.[role === "review" ? reviewerKey(stage, label) : workerKey(stage)] &&
        !!running?.[label] &&
        !sameRun(running[label], opts);
      // A fallback can be the same agent on another model, so a reviewer never resumes a session that ran the other one.
      const other = role === "review" && !!running?.[label] && refName(running[label]) !== refName(opts);
      const resume =
        before && before.agent === opts.agent && before.stage === stage && !waited && !other ? before : undefined;
      if (resume) options.resume = resume.sessionId;
      const session = await this.startAgent(options);
      // The flow that replaced it has a session of the same name, so this one leaves no record.
      if (this.stoodDown(task)) {
        session.close();
        throw new StoodDown();
      }
      this.store.patchState(task.id, (s) => {
        (s.seats ??= {})[label] = {
          agent: opts.agent,
          stage,
          ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        };
      });
      if (resume && session.resumed) {
        log(
          "engine",
          "session_resumed",
          { role, session: label, sessionId: session.sessionId, cutOff: !!resume.cutOff },
          task.id,
        );
        if (resume.cutOff) this.carryOn.add(grant);
      } else if (resume) {
        const why = session.resumeFailed ?? "the agent started a new session";
        log("engine", "session_resume_failed", { role, session: label, sessionId: resume.sessionId, why }, task.id);
        this.threadLine(task, `Couldn't resume the ${label}'s session: ${why}. Started a fresh one.`);
      }
      // For the reviewers. A worker with none clears the last one's.
      if (role === "implement") saveWorkerSkills(this.store.dir(task.id), () => ({ given: bundled }));
      // What it runs, with the real model name when the agent gives one. Saved on the task so the thread's header follows it.
      const name = liveModelName(opts.agent, session.options);
      const runs: Running = {
        stage,
        agent: opts.agent,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(name ? { name } : {}),
      };
      this.store.patchModels(task.id, (m) => {
        (m.running ??= {})[label] = runs;
      });
      if (JSON.stringify(running?.[label]) !== JSON.stringify(runs))
        await this.change(task, (saved) => ({ running: { ...saved.running, [label]: runs } })).catch(() => {});
      // The caller doesn't hold the session yet, so a failed save has to close it here.
      await this.ran(task, stage, refName(opts)).catch((e) => {
        session.close();
        this.unsave(task.id, label, session.sessionId);
        throw e;
      });
      return {
        session: wrapSession(session, {
          close: () => {
            grant.close();
            session.close();
            this.unsave(task.id, label, session.sessionId);
          },
        }),
        grant,
      };
    } catch (e) {
      grant.close();
      throw waits ? this.limitHit(task, opts, e) : e;
    }
  }

  /** Where a task's screenshots are kept. A hand-in with new ones makes the folder again. */
  private shotsDir(task: Task): string {
    return join(this.store.dir(task.id), "shots");
  }

  /**
   * Takes a build hand-in's screenshots into the task's state folder, and puts them on the hand-in as `shots`. Shots from
   * an earlier hand-in stay until a later one brings its own. A TUI task with none on record says so in its summary.
   */
  private keepShots(task: Task, value: Record<string, any>) {
    const dir = this.shotsDir(task);
    const paths: string[] = value.screenshots ?? [];
    delete value.screenshots;
    const shots = paths.length ? saveShots(dir, paths) : readShots(dir);
    if (shots.length) value.shots = shots;
    else if (isTuiTask(task) && !String(value.summary).includes(NO_SHOTS))
      value.summary = String(value.summary).trimEnd() + "\n\n" + NO_SHOTS;
  }

  /**
   * Prompts a stage agent and returns what it hands in through its tool (or report_blocked). An agent that ends its turn
   * without calling it gets one reminder in the same session. Past that, this throws. What the agent says is never read
   * as a result. `who` names it in messages.
   */
  private async handoff(
    task: Task,
    who: string,
    w: Seat,
    prompt: string,
    images: Image[] | undefined,
    opts: HandoffOptions & { unchanged: () => Promise<boolean> },
  ): Promise<Handoff | undefined>;
  private async handoff(
    task: Task,
    who: string,
    w: Seat,
    prompt: string,
    images?: Image[],
    opts?: HandoffOptions,
  ): Promise<Handoff>;
  private async handoff(
    task: Task,
    who: string,
    w: Seat,
    prompt: string,
    images?: Image[],
    opts: HandoffOptions = {},
  ): Promise<Handoff | undefined> {
    let join = w.join;
    w.join = undefined;
    // A flow that was replaced leaves the record alone: the session that replaced it has the same name.
    const at = (change: (turn: TurnRecord | undefined) => TurnRecord | undefined) => {
      if (this.replaced(task)) return;
      this.store.patchState(w.grant.task, (s) => {
        const seat = ((s.seats ??= {})[w.grant.session] ??= {});
        seat.turn = change(seat.turn);
      });
    };
    const tell = () => void (w.session as StageSession).setMeta?.(w.grant.meta());
    // What owed() puts back if a handover stops the checks on this hand-in. A rebase's conflict turn owes none: the rebase
    // has moved on, and rebase.json already has the next Orbit run its checks.
    const keep = (got: Handoff, attempt: number) => {
      const flow = w.flow;
      if (
        w.grant.role === "review" ||
        got.kind !== "submitted" ||
        this.stoodDown(task) ||
        (flow && "then" in flow && flow.then === "conflict")
      )
        return;
      // The branch was compared after the turn. Orbit's own commit may move it before the next Orbit looks.
      this.handedIn.set(task.id, {
        seat: w.grant.session,
        turn: { attempt, flow: flow && "then" in flow ? { ...flow, codex: undefined } : flow, kept: got },
      });
    };
    if (w.grant.role !== "review") this.handedIn.delete(task.id);
    if (join?.kept) {
      at(() => undefined);
      keep(join.kept, join.attempt);
      return join.kept;
    }
    this.failedInSandbox.delete(task.id);
    const loop = this.loops.get(w.grant);
    const waits = w.grant.role === "implement" || w.grant.role === "spec";
    // The nudge the next prompt carries in place of the reminder.
    let nudge: string | undefined;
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
        if (waits) this.stopIfLimited(task, w.grant.session);
        const refused =
          attempt > 0 && w.denied?.length
            ? ` Orbit refused ${[...new Set(w.denied)].slice(0, 3).join(", ")}: this session can't run that, so carry on without it.`
            : "";
        const send = join?.unsent ?? {
          text: nudge ?? (attempt === 0 ? prompt : `You ended without calling ${w.grant.tool}.${refused} Call it now.`),
          images: nudge === undefined && attempt === 0 ? images : undefined,
        };
        nudge = undefined;
        // A resumed session whose turn the restart cut off hears so, once, in front of what the step sends.
        if (attempt === 0 && !join?.unsent && this.carryOn.delete(w.grant)) send.text = `${CARRY_ON}\n\n${send.text}`;
        w.text = "";
        w.denied = [];
        before = w.watch ? await this.snapshot(w.watch) : undefined;
        if (this.stoodDown(task)) throw new StoodDown();
        w.grant.expect();
        const record: TurnRecord = {
          attempt,
          flow: w.flow,
          ...(before ? { before: { dirty: [...before.dirty], head: before.head } } : {}),
        };
        // A handover sends nothing: the next engine gets the prompt to send.
        if (this.reload.handingOver) at(() => ({ ...record, prompt: send.text, images: send.images }));
        else if (this.reload.draining) w.grant.take();
        this.reload.stopIfDraining();
        at(() => record);
        // Not before: a prompt a drain or a limit stopped leaves the job owed.
        if (opts.carries) this.store.clearNextJob(task.id);
        // A rebase's turn can be the one that tells the worker of the work already there. The job stays owed.
        else if (send.text.includes(TAKES_OVER))
          this.store.setNextJob(task.id, { job: this.store.nextJob(task.id)?.job });
        tell();
        run = () => w.session.prompt(send.text, send.images);
      }
      join = undefined;
      let got: Handoff | undefined;
      if (loop) {
        loop.nudge = undefined;
        loop.stop = undefined;
        loop.cancel = () => w.session.cancel();
      }
      try {
        try {
          await this.ask(w.grant, run);
          got = w.grant.take();
        } catch (e) {
          // An agent can run out just after it hands in. The hand-in counts, and its next turn meets the limit.
          if (limitOf(e) !== undefined) got = w.grant.take();
          if (got?.kind !== "submitted") throw e;
        }
        tell();
        if (got?.kind === "submitted" && w.grant.role === "implement") {
          this.keepShots(task, got.value);
          await takeWalkthrough(this.store, task, got.value);
          await takePrDescription(this.store, task, got.value);
        }
        const result = got?.kind === "submitted" ? w.grant.result(got.value) : undefined;
        if (result && !this.stoodDown(task)) this.on.report?.(task.id, result);
        if (w.watch && before) await this.untouched(task, who, w.watch, before);
        const agent = this.agents.get(w.grant);
        if (sentNow && agent && !this.metered.has(w.grant) && !this.stoodDown(task)) await this.unmetered(agent);
        await this.settle(task);
      } catch (e) {
        // A turn handed over is still running, so its grant and record stay.
        if (this.reload.handedOver(e)) throw e;
        w.grant.take();
        at(() => undefined);
        throw waits ? this.limitHit(task, this.store.models(task.id).running?.[w.grant.session], e) : e;
      } finally {
        if (loop) loop.cancel = undefined;
      }
      at(() => undefined);
      if (loop?.stop && !got) {
        const r = loop.stop;
        log(
          "engine",
          "repeat_stop",
          { stage: loop.stage, title: r.title, count: r.count, role: w.grant.role },
          task.id,
        );
        throw new StageBlocked(
          `The ${who} ran "${trim(r.title, 200)}" ${r.count} times with the same input, so Orbit stopped the ${loop.stage} stage.`,
        );
      }
      if (opts.deliver) {
        if ((w as Worker).answers) {
          (w as Worker).answers = false;
          const said = w.text.trim();
          if (said && this.on.said) this.on.said(task.id, said);
          else if (said)
            void this.store
              .thread(task.id, { kind: "say", at: Date.now(), from: "worker", text: said })
              .catch((e) => logError("engine", "save_thread_event", e, task.id));
        }
        // The user wrote while the worker was in this turn. Its hand-in, if it made one, is set aside: the worker answers, and the task goes on from the hand-in after that.
        const owed = this.stoodDown(task) ? [] : this.unsentMessages(task.id);
        if (owed.length) {
          this.store.markWorkerMessagesSent(
            task.id,
            owed.map((m) => m.id),
          );
          (w as Worker).answers = true;
          log("engine", "worker_message_delivered", { messages: owed.map((m) => m.id), setAside: got?.kind }, task.id);
          prompt =
            this.heardText(owed, "mid") +
            (opts.unchanged
              ? " If you changed files, finish with submit_build. If you changed none, just answer."
              : ` Orbit set aside your last hand-in. ${got ? "Make what the user asks for if it fits your task, then " : ""}call submit_build again.`);
          images = undefined;
          attempt = -1;
          continue;
        }
      }
      if (got) {
        // Your retry worked, so the limit has ended early for every task.
        const ran = waits && this.forced.delete(task.id) && this.store.models(task.id).running?.[w.grant.session];
        if (ran && (this.store.limits()[refName(ran)] ?? 0) > Date.now()) this.store.saveLimit(ran, Date.now());
        keep(got, attempt);
        return got;
      }
      // An agent stuck on one call is nudged in place of a reminder, which it keeps.
      if (loop?.nudge && !this.stoodDown(task)) {
        const r = loop.nudge;
        loop.nudge = undefined;
        nudge = nudgeText(r, w.grant.tool);
        log(
          "engine",
          "repeat_nudge",
          { stage: loop.stage, title: r.title, count: r.count, role: w.grant.role },
          task.id,
        );
        attempt--;
        continue;
      }
      // A turn that owes no hand-in, because it changed no files, ends here.
      if (opts.unchanged && !this.stoodDown(task) && (await opts.unchanged())) return undefined;
      // No reminder for a session that's been replaced.
      if (this.stoodDown(task)) break;
      log(
        "engine",
        attempt === 0 ? "stage_reminder" : "stage_missing",
        { role: w.grant.role, tool: w.grant.tool, said: w.text },
        task.id,
      );
    }
    const said = w.text.trim();
    throw new NoSubmission(
      `The ${who} ended its turn without calling ${w.grant.tool}, even after a reminder.${w.refused ? ` ${w.refused}` : ""}${said ? ` It said: "${trim(said, 500)}"` : ""}${w.grant.role === "implement" || w.grant.role === "review" ? RETRY_OR_CHANGE : " Retry it. If its agent or model is wrong, fix .orbit/workflow.yaml and recreate the task: a task keeps the settings it started with."}`,
    );
  }

  /** Like handoff, for a stage whose agent has nothing else to do: report_blocked stops the task with the agent's reason. Returns the submitted values. */
  private async submission(
    task: Task,
    who: string,
    w: Seat,
    prompt: string,
    images?: Image[],
    opts?: HandoffOptions,
  ): Promise<Record<string, any>> {
    const got = await this.handoff(task, who, w, prompt, images, opts);
    if (got.kind === "blocked") {
      log("engine", "stage_agent_blocked", { who, reason: got.reason }, task.id);
      throw stageBlocked(who, w, got);
    }
    return got.value;
  }

  /** Forgets a closed session's saved ID, so a restart doesn't resume it. Kept while Orbit quits: the restart is what resumes it. */
  private unsave(id: string, label: string, sessionId?: string) {
    if (this.quitting) return;
    this.store.patchState(id, (s) => {
      const seat = s.seats?.[label];
      if (seat?.sessionId && (!sessionId || seat.sessionId === sessionId)) delete seat.sessionId;
    });
  }

  closeAll() {
    this.quitting = true;
    // A turn in hand is cut off by this. Its record goes when the session closes, so the restart is told here.
    for (const id of new Set([
      ...this.workers.keys(),
      ...this.specs.keys(),
      ...this.reviewers.open(),
      ...this.steps.keys(),
    ])) {
      this.store.patchState(id, (s) => {
        for (const seat of Object.values(s.seats ?? {})) if (seat.turn) seat.cutOff = true;
      });
    }
    clearTimeout(this.limitTimer);
    this.stopWatchingPlaces();
    this.stopWatchingMemory();
    this.stopWatchingQuiet();
    this.holdNotice?.stop();
    this.unwatch();
    this.reload.close();
    for (const r of this.retries.values()) clearTimeout(r.timer);
    for (const id of [...this.workers.keys(), ...this.specs.keys(), ...this.reviewers.open(), ...this.steps.keys()])
      this.finish(id);
  }
}

/** Where Orbit's own updates of your base branch left HEAD. In a file, so a reload keeps it. */
const syncedFile = (repo: string) => join(repo, ".orbit/state/synced.json");

/** A missing or unreadable file means Orbit recorded no moves. */
function syncedHeads(repo: string): string[] {
  try {
    const heads = JSON.parse(readFileSync(syncedFile(repo), "utf8"));
    return Array.isArray(heads) ? heads : [];
  } catch {
    return [];
  }
}

/** Keeps the last 50. A failed write is logged, so the update's notices and reload still happen. */
function recordSynced(repo: string, head: string, task: string) {
  try {
    mkdirSync(join(repo, ".orbit/state"), { recursive: true });
    const file = syncedFile(repo);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...syncedHeads(repo), head].slice(-50)) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    logError("engine", "synced_record_failed", e, task);
  }
}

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
  if (!shared.includes("*") || ownsWholeRepo) return false;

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
 * whether named, like docs/GLOSSARY.md, or covered by a glob, like docs/guide/*.
 */
export function overlaps(a: string[], b: string[], shared: string[] = []): boolean {
  const own = (l: string[]) => l.filter((p) => !shared.some((s) => sharedCovers(normPath(s), normPath(p))));
  return own(a).some((x) =>
    own(b).some((y) => {
      const [p, q] = [normPath(x), normPath(y)];
      return (
        p === q || p === "" || q === "" || p === "." || q === "." || q.startsWith(p + "/") || p.startsWith(q + "/")
      );
    }),
  );
}
