// What Orbit does with a hand-in: runs its checks, notes what's broken on the base, commits, and proves its tests.
import { join } from "node:path";
import type { Workflow } from "../../config/workflow.ts";
import { isOwned } from "../../guard/owned.ts";
import { seenRefused } from "../../sandbox/refusals.ts";
import { runHooks } from "../../hooks.ts";
import { log, logError } from "../../log.ts";
import type { Short } from "../../machine.ts";
import type { CheckResult, CheckRuns } from "./checks.ts";
import type { Listener } from "../engine.ts";
import { errorLines, failureOf } from "./failure.ts";
import type { Flakes } from "./flakes.ts";
import * as git from "../git.ts";
import type { TurnRecord } from "../live.ts";
import { MAX_ROUNDS } from "../moves.ts";
import { parseProof, PROOF_FILE, prove, proofLine, type ProofResult } from "./proof.ts";
import type { Rebase } from "../rebase.ts";
import type { CheckSet, Reload } from "../reload.ts";
import type { Task, TaskStore } from "../store.ts";
import { buildWalkthrough } from "./walkthrough.ts";

/** The task file naming the done checks the last build left failing, because they fail on its base commit too. */
export const BROKEN_ON_BASE = "base-broken.json";
/** The task file saying whether the worker's latest round changed anything (Round). "{}" while there's no record. */
export const ROUND = "round.json";

/** round.json. stopped: a reload stopped the round's proof after it was committed. */
export type Round = { changed?: boolean; stopped?: boolean };

/** What a run of checks found. refused: what Orbit saw the sandbox refuse the ones that failed. */
export type Checked = { problems: string[]; refused: string[] };

/**
 * What became of a hand-in.
 * - passed: its checks passed, it's committed and its tests are proven.
 * - outdated: the caller said it no longer stands, so nothing was noted or committed.
 * - failed: by says whether its checks or its proof failed. After a failed proof it's committed.
 */
export type HandInResult =
  | { kind: "passed" }
  | { kind: "outdated" }
  | { kind: "failed"; by: "checks" | "proof"; problems: string; refused: string[] };

/** A task stops with an error because its checks still fail. refused: as in Checked. */
export class ChecksStillFail extends Error {
  constructor(
    message: string,
    readonly refused: string[],
  ) {
    super(message);
  }
}

/** A worker's or stage agent's hand-in, as the turn record that has the next Orbit check it with no prompt. seat: its session's name. */
export type KeptHandIn = { seat: string; turn: TurnRecord };

/** Whether the hand-in is still the one to go on with, now that its checks have ended. */
type StillStands = () => boolean | Promise<boolean>;

/** Has the last word on a done check that failed. */
type Judge = (cmd: string, run: git.CheckRun) => Promise<git.CheckRun>;

type Deps = {
  repo: string;
  workflow: Pick<Workflow, "done" | "hooks" | "proof" | "commits">;
  store: TaskStore;
  reload: Pick<Reload, "closing" | "checkSignal" | "checkSet" | "handedOver" | "paused">;
  /** The worker's own run_checks. One that passed stands for the done checks while no file has changed since. */
  checkRuns: Pick<CheckRuns, "passed" | "forget">;
  checkMinutes?: number;
  /** The files a rebase had to resolve, which the task may change though it doesn't own them. */
  rebased: Pick<Rebase, "unchecked" | "resolvedOutside">;
  /** The task's owned paths as they're saved now. */
  owned: (task: Task) => string[];
  /** The commit the task's changes are compared with. */
  base: (task: Task) => string;
  /** What the task's checks may write inside the sandbox. */
  sandboxPaths: (taskId: string) => Promise<git.CheckBuild | undefined>;
  /** Told when a check waits for the machine, and when that ends. */
  onWait: (task: Task, what: Short | undefined) => Promise<void>;
  /** Whether another flow took over from the one on this copy of the task. */
  stoodDown: (task: Task) => boolean;
  change: (task: Task, fields: Partial<Task>) => Promise<unknown>;
  /** The task that fixes a check which fails on the base commit, or undefined when it couldn't be created. */
  fixMain: (task: Task, branch: string, base: string, cmd: string) => Promise<Pick<Task, "id"> | undefined>;
  /** Says a line in the task's thread. */
  say: (task: Task, text: string) => void;
  /** News for the orchestrator. */
  update: NonNullable<Listener["update"]>;
  /** Where a check that passes on a rerun is recorded. */
  flakes: Pick<Flakes, "passedOnRerun">;
};

/** How a worker reads a check's result, from run_checks or after a hand-in. */
export const checkText = (r: CheckResult) =>
  `\`${r.cmd}\` ${r.ok ? "passed" : "failed"}:\n${r.output}${r.refused ? `\n${r.refused}` : ""}`;

/** What Orbit saw the sandbox refuse the runs that failed, each thing once. */
function refusedIn(runs: git.CheckRun[]): string[] {
  const seen = runs.filter((r) => !r.ok).map((r) => seenRefused(r.refused));
  return [...new Set(seen.filter(Boolean))];
}

/**
 * Every task's hand-ins. The engine passes one on and reads the result: what happens next, such as a fix round or a stop,
 * is the engine's. One hand-in's checks, reruns, base runs, commit and proof are one check set (ADR 0079).
 */
export class HandIns {
  /** The set of checks each flow is in, by the flow's own copy of its task: a flow that replaces another has one of its own. */
  private checkSets = new Map<Task, CheckSet>();
  /** Each task's last hand-in, to put back if a handover stops its checks. */
  private kept = new Map<string, KeptHandIn>();
  /** The failed checks whose refusals each task's thread has heard, by task and command, with what Orbit saw refused, or "". */
  private toldRefused = new Map<string, string>();

  constructor(private deps: Deps) {}

  /** An agent handed in. If a handover stops the checks on it, its turn's record goes back, so the next Orbit runs them again. */
  keep(taskId: string, handIn: KeptHandIn) {
    this.kept.set(taskId, handIn);
  }

  /** The next checks aren't on a hand-in, or the agent is about to make another. */
  forget(taskId: string) {
    this.kept.delete(taskId);
  }

  /** A build's hand-in. A done check that fails is run again, then on the base commit, before it counts as failed. */
  checkBuild(task: Task, stageChecks: string[], stillStands?: StillStands): Promise<HandInResult> {
    const brokenOnBase: string[] = [];
    const judge: Judge = async (cmd, first) => {
      const { run, onBase } = await this.judgeFailure(task, cmd, first);
      if (onBase) brokenOnBase.push(cmd);
      return run;
    };
    return this.checkAndCommit(task, stageChecks, brokenOnBase, stillStands, judge);
  }

  /** Work whose failures count as they are, with no rerun and no run on the base commit. */
  checkOnce(task: Task, stageChecks: string[], stillStands?: StillStands): Promise<HandInResult> {
    return this.checkAndCommit(task, stageChecks, [], stillStands);
  }

  /** brokenOnBase: filled by judge as the checks run. */
  private checkAndCommit(
    task: Task,
    stageChecks: string[],
    brokenOnBase: string[],
    stillStands?: StillStands,
    judge?: Judge,
  ): Promise<HandInResult> {
    return this.onHandIn(task, async () => {
      const checked = await this.check(task, stageChecks, [], judge);
      if (stillStands && !(await stillStands())) return { kind: "outdated" };
      if (checked.problems.length) return failed("checks", checked);
      // The reviewers hear of these as excused, not as passed.
      await this.deps.store.write(task.id, BROKEN_ON_BASE, JSON.stringify(brokenOnBase));
      await this.commitRound(task);
      // The proof reads the committed code.
      const proven = await this.proveTests(task);
      return proven.problems.length ? failed("proof", proven) : { kind: "passed" };
    });
  }

  /** The checks a rebase owes. extra: files outside the owned paths they allow. The rebase commits by itself. */
  checkRebase(task: Task, stageChecks: string[], extra: string[]): Promise<Checked> {
    return this.onHandIn(task, () => this.check(task, stageChecks, extra));
  }

  /** A spec or report stage's own checks, which add to its built-in check. */
  checkReport(task: Task, cwd: string, commands: string[]): Promise<Checked> {
    return this.onHandIn(task, async () => {
      const ran: CheckResult[] = [];
      for (const cmd of commands) ran.push({ cmd, ...(await this.runCheck(task, cwd, cmd)) });
      await this.saveFailure(task, ran);
      return { problems: ran.filter((r) => !r.ok).map(checkText), refused: refusedIn(ran) };
    });
  }

  /**
   * Commits what the worker changed within the task's owned paths and the files a rebase resolved outside them, with a message from the task's title. Workers
   * don't commit: the user's own Claude Code rules can deny `git commit`, so Orbit's code does it. Other files outside
   * the owned paths are never committed.
   */
  async commit(task: Task, extra: string[] = []): Promise<boolean> {
    const allowed = [...extra, ...(await this.deps.rebased.resolvedOutside(task))];
    const dirty = await git.dirtyFiles(task.worktree!);
    const owned = this.deps.owned(task);
    const files = dirty.filter((f) => isOwned(task.worktree!, f, owned) || allowed.includes(f));
    const message = git.taskMessage(task, this.deps.workflow.commits);
    const committed = await git.commitFiles(task.worktree!, files, message);
    if (committed) log("engine", "commit", { message, files }, task.id);
    return committed;
  }

  /** The record of an earlier round says nothing about the next one. */
  forgetRound(task: Task) {
    return this.deps.store.write(task.id, ROUND, "{}");
  }

  /** Says in the thread that the sandbox may be why a check failed: once, until the check passes. */
  sayRefused(task: Task, cmd: string, run: git.CheckRun) {
    const key = `${task.id} ${cmd}`;
    if (run.ok) this.toldRefused.delete(key);
    if (!run.refused) return;
    const told = this.toldRefused.has(key);
    this.toldRefused.set(key, seenRefused(run.refused));
    if (told) return;
    this.deps.say(task, `\`${cmd}\` failed. ${run.refused}`);
  }

  /** What the thread has heard the sandbox refuse the task's checks that haven't passed since, each thing once. */
  toldRefusals(taskId: string): string[] {
    const seen = [...this.toldRefused].filter(([key]) => key.startsWith(`${taskId} `)).map(([, refused]) => refused);
    return [...new Set(seen.filter(Boolean))];
  }

  /**
   * Runs the checks the task's last hand-in owes, as one set. A handover that stops them puts that turn's record back, so the next
   * Orbit keeps the session and runs them again without a prompt.
   */
  private async onHandIn<T>(task: Task, checks: () => Promise<T>): Promise<T> {
    const { reload, store, stoodDown } = this.deps;
    const kept = this.kept.get(task.id);
    try {
      return await this.inCheckSet(task, checks);
    } catch (e) {
      if (kept && reload.handedOver(e) && !stoodDown(task))
        store.patchState(task.id, (s) => {
          const seat = s.seats?.[kept.seat];
          if (seat) seat.turn = kept.turn;
        });
      throw e;
    } finally {
      this.kept.delete(task.id);
    }
  }

  /** Every check run in here is one set, which a reload after a config change waits for whole. */
  private async inCheckSet<T>(task: Task, checks: () => Promise<T>): Promise<T> {
    const set = this.deps.reload.checkSet(task.id);
    this.checkSets.set(task, set);
    try {
      return await checks();
    } finally {
      this.checkSets.delete(task);
      set.end();
    }
  }

  /** Every check Orbit runs on a hand-in. A handover stops it with Paused. */
  private async runCheck(task: Task, cwd: string, cmd: string): Promise<git.CheckRun> {
    const { deps } = this;
    const run = await git.runCheck(
      cwd,
      cmd,
      task.id,
      deps.checkMinutes,
      deps.reload.checkSignal,
      (what) => deps.onWait(task, what),
      await deps.sandboxPaths(task.id),
      this.checkSets.get(task),
    );
    this.sayRefused(task, cmd, run);
    return run;
  }

  /** The diff check backstop and the done checks, then the build stages' own checks. */
  private async check(task: Task, stageChecks: string[], extra: string[], judge?: Judge): Promise<Checked> {
    const { checkRuns, rebased, workflow } = this.deps;
    const worktree = task.worktree!;
    const problems: string[] = [];
    // Only commits: each turn already put back what it changed, so other uncommitted files aren't the worker's.
    const changed = await git.committedFiles(worktree, this.deps.base(task));
    const allowed = [...extra, ...(await rebased.unchecked(task)), ...(await rebased.resolvedOutside(task))];
    const owned = this.deps.owned(task);
    const outside = changed.filter((f) => !isOwned(worktree, f, owned) && !allowed.includes(f));
    if (outside.length) problems.push("These files are outside your owned paths. Revert them: " + outside.join(", "));

    const ran: CheckResult[] = [];
    const add = (result: CheckResult) => {
      ran.push(result);
      if (!result.ok) problems.push(checkText(result));
    };
    const done = workflow.done.checks;
    // The worker's passing run_checks stands for the done checks while no file has changed since.
    const reused = done.length ? await checkRuns.passed(task.id, worktree) : undefined;
    if (reused) {
      log("check", "reused", { commands: done, tree: reused.tree }, task.id);
      ran.push(...reused.ran);
    } else {
      // This run says more than an earlier run_checks.
      checkRuns.forget(task.id);
      for (const cmd of done) {
        const run = await this.runCheck(task, worktree, cmd);
        add({ cmd, ...(run.ok || !judge ? run : await judge(cmd, run)) });
      }
    }
    for (const cmd of stageChecks) add({ cmd, ...(await this.runCheck(task, worktree, cmd)) });

    const files = `${outside.length} file${outside.length === 1 ? "" : "s"}`;
    const cause = outside.length ? `${files} changed outside the owned paths: ${outside.join(", ")}` : undefined;
    await this.saveFailure(task, ran, cause);
    return { problems, refused: refusedIn(ran) };
  }

  /** Saves the check that failed, with its first error lines, on the task. A run that passes clears it. */
  private async saveFailure(task: Task, ran: CheckResult[], cause?: string) {
    const failure = failureOf(ran, cause);
    if (!failure && !task.failure) return;
    await this.deps.change(task, { failure });
  }

  /**
   * A done check failed after a worker's build. Before any fix round, Orbit finds out whether that's the task's doing:
   * it reruns the command, then tries it on a clean checkout of the task's base commit. One that fails there too goes to
   * the main-fix task and counts as passed here (onBase). The orchestrator and the thread hear which it was.
   */
  private async judgeFailure(
    task: Task,
    cmd: string,
    first: git.CheckRun,
  ): Promise<{ run: git.CheckRun; onBase?: boolean }> {
    const { reload, repo, workflow } = this.deps;
    // A quit stops the running check, which says nothing about the code.
    if (reload.closing) return { run: first };
    let last = first;
    const retries = workflow.done.checkRetries ?? 1;
    for (let n = 0; n < retries; n++) {
      const run = await this.runCheck(task, task.worktree!, cmd);
      if (reload.closing) return { run: last };
      if (run.ok) {
        this.sayFailure(task, cmd, last, "It passed on a rerun, so it counts as passed. No fix round.");
        this.deps.flakes.passedOnRerun({ task: task.id, check: cmd, output: last.output, passedOutput: run.output });
        return { run };
      }
      last = run;
    }
    const next = (task.rounds ?? 0) >= MAX_ROUNDS ? "No fix rounds are left, so it comes to the user." : "Fix round.";
    const countsAsFailed = (why: string, refused?: string) => {
      this.sayFailure(task, cmd, last, `${why} ${next}`, refused);
      return { run: last };
    };
    // A main-fix task's checks fail on the base by definition.
    if (task.mainFix) return countsAsFailed("It fails on the task's branch, and this task is the one fixing the base.");
    const base = this.deps.base(task);
    const there = await this.checkOnBase(task, cmd, base);
    if (reload.closing) return { run: last };
    if (!there) return countsAsFailed("Orbit couldn't run it on the base commit, so it's taken as the task's.");
    if (there.ok) return countsAsFailed("It fails only on the task's branch: it passes on the base commit.");
    // The base's code may be fine: outside the sandbox, the same check could pass there.
    if (there.refused) {
      log("engine", "check_fails_on_base", { cmd, base, sandbox: there.refused }, task.id);
      return countsAsFailed(
        "It fails on the base commit too, but the sandbox may be why, so Orbit created no task to fix the base.",
        there.refused,
      );
    }
    const branch = await git.defaultBranch(repo).catch(() => "main");
    const fix = await this.deps.fixMain(task, branch, base, cmd);
    if (!fix) return countsAsFailed("It fails on the base commit too, but Orbit couldn't create a task to fix it.");
    log("engine", "check_fails_on_base", { cmd, base, fix: fix.id }, task.id);
    this.sayFailure(
      task,
      cmd,
      last,
      `It fails on the base commit too, so it isn't this task's. ${fix.id} fixes it. No fix round for it.`,
    );
    return { run: { ...last, ok: true }, onBase: true };
  }

  /** One update to the orchestrator and one thread line about a check that failed after a build. */
  private sayFailure(task: Task, cmd: string, run: git.CheckRun, outcome: string, refused = run.refused) {
    const text = [`\`${cmd}\` failed. ${outcome}`, ...errorLines(run.output)].join("\n");
    this.deps.say(task, text);
    // The thread has been told what the sandbox refused.
    this.deps.update(`${task.id}: ${text}${refused ? `\n${refused}` : ""}`, false, task.id);
  }

  /** Runs a check on a clean checkout of the base commit. Undefined when it couldn't be run. */
  private async checkOnBase(task: Task, cmd: string, base: string): Promise<git.CheckRun | undefined> {
    try {
      return await this.onBase(task, base, (path) => this.runCheck(task, path, cmd));
    } catch (e) {
      // A reload stopped it, which says nothing about the base.
      if (this.deps.reload.paused(e)) throw e;
      logError("engine", "check_on_base", e, task.id);
      return undefined;
    }
  }

  /** Runs f in a clean checkout of the task's base commit, set up with the worktreeSetup hooks. The checkout goes afterwards. */
  private onBase<T>(task: Task, base: string, f: (path: string) => Promise<T>): Promise<T> {
    const { repo, workflow } = this.deps;
    const path = join(repo, ".orbit/state/worktrees", `${task.id}-base`);
    return git.withCheckout(repo, path, base, async () => {
      const failures: string[] = [];
      await runHooks(
        path,
        "worktreeSetup",
        workflow.hooks.worktreeSetup ?? [],
        { task: task.id, title: task.title },
        (text) => failures.push(text),
      );
      if (failures.length) throw new Error(failures.join("\n\n"));
      return f(path);
    });
  }

  /** Commits a worker's round, and records whether it changed anything. A retry can reach the review cap after a restart. */
  private async commitRound(task: Task) {
    const { store } = this.deps;
    const first = await this.savedRound(task);
    // Closing between the commit and the record leaves no record, never a stale one.
    await this.forgetRound(task);
    const committed = await this.commit(task);
    const round: Round = { changed: committed || !!(first.stopped && first.changed) };
    await store.write(task.id, ROUND, JSON.stringify(round));
    await buildWalkthrough(store, task);
  }

  private async savedRound(task: Task): Promise<Round> {
    return JSON.parse((await this.deps.store.read(task.id, ROUND)) || "{}");
  }

  /**
   * Red-green proof of the task's new and changed tests, on its latest commit, when workflow.yaml turns it on. Saves the
   * result in the task's folder and says it in the thread. A proof already saved as passed or exempt for this commit
   * stands, so a reload or retry doesn't run it again.
   */
  private async proveTests(task: Task): Promise<Checked> {
    const { reload, store, workflow } = this.deps;
    const nothingFailed: Checked = { problems: [], refused: [] };
    const config = workflow.proof;
    const { worktree } = task;
    if (!config || !worktree) return nothingFailed;
    const head = await git.revParse(worktree, "HEAD");
    const saved = parseProof(await store.read(task.id, PROOF_FILE));
    if (saved && saved.head === head && saved.status !== "fail") return nothingFailed;
    const base = this.deps.base(task);
    const branchRuns: git.CheckRun[] = [];
    let result: ProofResult;
    try {
      result = await prove({
        config,
        commits: workflow.commits,
        task,
        worktree,
        head,
        base,
        onBase: (f) => this.onBase(task, base, f),
        run: async (cwd, cmd) => {
          const run = await this.runCheck(task, cwd, cmd);
          // The base's run is meant to fail.
          if (cwd === worktree) branchRuns.push(run);
          return { ok: run.ok, output: run.refused ? `${run.output}\n${run.refused}` : run.output };
        },
      });
    } catch (e) {
      // The round is committed already, so running it again commits nothing. Its first record is kept.
      if (reload.handedOver(e))
        await store.write(task.id, ROUND, JSON.stringify({ ...(await this.savedRound(task)), stopped: true }));
      throw e;
    }
    // A quit stopped the runs, which says nothing about the tests.
    if (reload.closing) return nothingFailed;
    await store.write(task.id, PROOF_FILE, JSON.stringify(result, null, 2));
    const files = result.files.map((f) => ({ file: f.file, ok: f.ok }));
    log("engine", "proof", { status: result.status, head, files, reason: result.reason }, task.id);
    this.deps.say(task, proofLine(result));
    if (result.status !== "fail") return nothingFailed;
    return {
      problems: [
        `Red-green proof failed. Your new and changed tests must fail on the base commit for a real reason and pass on your branch, every time.\n${result.reason}`,
      ],
      refused: refusedIn(branchRuns),
    };
  }
}

function failed(by: "checks" | "proof", { problems, refused }: Checked): HandInResult {
  return { kind: "failed", by, problems: problems.join("\n\n"), refused };
}
