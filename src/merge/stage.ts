// The merge stage: from a task's committed work to its PR merged, held for you or blocked.
import { $ } from "bun";
import * as git from "../tasks/git.ts";
import { log, logError } from "../log.ts";
import { combine, latestVerdicts, trim, verdictText, type Verdict } from "../tasks/results/review.ts";
import { taskLifecycle, type Workflow } from "../config/workflow.ts";
import type { Listener } from "../tasks/engine.ts";
import type { FailedPrCheck, Flakes } from "../tasks/results/flakes.ts";
import type { MergeFlow } from "../tasks/live.ts";
import type { Moves } from "../tasks/moves.ts";
import type { Rebase, RebaseRejoin } from "../tasks/rebase.ts";
import type { Reload } from "../tasks/reload.ts";
import {
  lifecycleOf,
  type GateEvidence,
  type PrChecks,
  type PrChecksFile,
  type Task,
  type TaskStore,
} from "../tasks/store.ts";
import { attemptMerge, type Attempt } from "./deliver.ts";
import { githubSlug, shotsSection } from "./shots.ts";
import { filledTemplate, linkOrbit, placeReview, placeShots, sameBody, WRITTEN } from "../tasks/results/pr-template.ts";
import { readShots } from "../tasks/results/shots.ts";
import { currentWalkthrough } from "../tasks/results/walkthrough.ts";
import { join } from "node:path";
import { BOT_FILE, botComments, botFailure, parseBotRecord, type ReviewBot } from "./bot.ts";
import type { Forge, PrState, PrView, ThreadComment } from "./forge.ts";
import { pastReviewReasons, reasonText, type Change } from "./gate.ts";
import { failing, MainWatch, sinceWhen, type MainBreakage } from "./main-watch.ts";

/** Why a task comes to the merge stage. */
export type MergeWhy =
  /** Its work is committed. The PR opens or updates, then goes through the gate. joined: a worker's turn in this merge's rebase outlived a reload. */
  | { why: "deliver"; verdicts?: Verdict[]; joined?: Joined }
  /** You approved its held PR. The gate is skipped, but a halt still stops it. */
  | { why: "approved" };

/** A worker's turn in this merge's rebase that outlived a reload, with how the merge got there. */
export type Joined = RebaseRejoin & { merge: MergeFlow };

/** A held PR that Orbit is checking or rebasing now, and your approval if it lands meanwhile. */
type HeldCheck = {
  /** finishing: it's merged on GitHub. rebasing: it conflicts. gate: its rebase ended and it's back at the gate. */
  at: "finishing" | "rebasing" | "gate";
  /** The copy the rebase works on, from when the task shows as working. An approval is saved on it. */
  task?: Task;
  /** You approved it before there was a copy to save that on. Tried again when the check ends. */
  approved?: boolean;
  /** You approved it and the rebase has that: it merges the PR or is spent, and is never tried again. Kept here, as a change to the copy can clear one not saved yet. */
  given?: boolean;
};

/** What the merge stage asks of the engine: the task's moves outside the merge. */
export type MergeWork = {
  /** Orbit's own send-back for a required check that still fails after its reruns. */
  sendBack(task: Task, checks: string[], output: string): Promise<void>;
  /** Orbit's own send-back for the review bot's failed check on the PR's head. */
  sendBackForBot(task: Task, head: string, comments: ThreadComment[], bot: ReviewBot): Promise<void>;
  /** The task can't go on without you. */
  block(task: Task, note: string): Promise<void>;
  /** The error is the worker's usage limit, and the task now waits for its reset. False when it isn't, or it can't wait. */
  waits(task: Task, error: unknown): Promise<boolean>;
  /** The task gives up its worker slot. */
  release(taskId: string): void;
  createTask(input: { title: string; brief: string; owned: string[] }, mark: Partial<Task>): Promise<Task>;
  /** The task is done without a merge: its taskDone commands run and what it holds is freed. */
  done(task: Task): Promise<void>;
  /** Orbit merged the task's PR: the local base branch is updated or postMerge runs, then the task is freed. */
  merged(task: Task, base: string, sha: string): Promise<void>;
};

/**
 * What the merge stage registers with the reload: the task's flow reaching merge, a PR opening or rebasing, and the
 * tidy after a merge. A reload waits for the last two, not for CI.
 */
export type MergeReload = Pick<
  Reload,
  "begin" | "around" | "atMerge" | "draining" | "closing" | "stopIfDraining" | "paused"
>;

export type MergeDeps = {
  repo: string;
  store: TaskStore;
  moves: Moves;
  forge: Forge;
  workflow: Workflow;
  on: Pick<Listener, "task" | "notice" | "thread" | "answered" | "update">;
  /** How long to wait for checks and for GitHub's mergeable answer, and how often to look. */
  checkWait?: { total: number; every: number };
  /** The task's worker-resolved rebase. */
  rebase: Pick<Rebase, "commit" | "onto" | "checks" | "update" | "unchecked" | "originKept">;
  work: MergeWork;
  reload: MergeReload;
  /** Where a check that passes on a rerun is recorded. */
  flakes: Pick<Flakes, "prChecksRerun" | "prChecksNotRerun" | "prSeen">;
};

/** What found a check that fails on the base branch: a task's PR, its build's done.checks, or the watch after merges. */
export type BreakageFinder = { pr: Task } | { build: Task } | { merges: MainBreakage };

/** How often the waiting PRs' states are asked for. */
export const STATE_CHECK_EVERY_MS = 15_000;

/** A task with a PR that waits at merge, for you or for a usage limit. A halted one isn't waiting: it carries on when the halt is lifted. */
const waitsAtMerge = (t: Task) =>
  t.stage === "merge" &&
  !!t.pr &&
  (t.status === "needs-you" || (t.status === "blocked" && !t.halted) || (t.status === "queued" && !!t.limited));

/** A reading's checks, counted for the task list. None to show counts as undefined. */
const countChecks = (checks: PrState["checks"] = []): PrChecks | undefined => {
  const of = (state: string) => checks.filter((c) => c.state === state).length;
  return checks.length ? { passed: of("pass"), failed: of("fail"), total: checks.length } : undefined;
};

/** After this many failed finishes, a merged PR's task waits for your retry. Each try runs your taskDone hooks and wakes the orchestrator. */
const MAX_FINISHES = 2;

const message = (e: unknown) => String(e instanceof Error ? e.message : e);

/** The fix task's brief, and how the notice about it opens, for whatever found the breakage. */
function fixWording(finder: BreakageFinder, base: string, sha: string, checks: string[]) {
  const names = checks.join(", ");
  const plural = checks.length > 1;
  const heading = `# Fix the broken ${base}\n\n`;
  const ask = `Fix ${base} so ${plural ? "they pass" : "it passes"} again, with the smallest change that does. Don't add features.`;
  if ("merges" in finder) {
    const { merges, lastGood } = finder.merges;
    const ids = merges.map(({ task }) => task).join(", ");
    return {
      brief:
        `${heading}Required ${failing(checks)} on \`${base}\`, at ${sha}. Orbit saw it after a merge. ` +
        `These PRs merged ${sinceWhen(lastGood)}:\n\n` +
        merges.map(({ task, pr }) => `- ${task}: ${pr}`).join("\n") +
        `\n\nAny of them may have broken it, alone or together. ${ask}`,
      notice: `Required ${failing(checks)} on ${base}. Merged ${lastGood ? "since it last passed" : "since Orbit began watching"}: ${ids}.`,
    };
  }
  const fromBuild = "build" in finder;
  const found = fromBuild ? finder.build : finder.pr;
  const what = `${fromBuild ? "" : "required "}${plural ? "checks" : "check"} ${names}`;
  return {
    brief:
      `${heading}The ${what} fail on \`${base}\` itself, at ${sha}. ` +
      `${found.id}'s ${fromBuild ? "build" : "PR"} found it, and fails them for the same reason. ${ask}`,
    notice: `${found.id}'s ${what} fail on ${base} too.`,
  };
}

/** The failed checks of a held PR, with the head they ran on. The review bot's isn't one: it has its own reason. */
function failedChecks(result: Attempt): { checks: string[]; head: string } | undefined {
  if ("error" in result || "findings" in result || result.merged || !result.head) return undefined;
  const failed = result.reasons.find((r) => r.why === "failed-checks");
  return failed?.why === "failed-checks" ? { checks: failed.checks, head: result.head } : undefined;
}

/**
 * Takes a task from its committed work to a merged PR, a PR held for you, or a block. attemptMerge stays the only code
 * that merges (ADR 0011). Every change to a task goes through Moves.
 */
export class MergeStage {
  /** How each task's merge got where it is, so a worker's turn in its rebase can be carried on after a reload. */
  private flows = new Map<string, MergeFlow>();
  /** When this run began. merge.cooldownMinutes counts the gate's merges since. */
  private runStart = Date.now();
  /** Merges run one at a time, so two PRs finishing together can't both pass the cooldown. */
  private merging: Promise<unknown> = Promise.resolve();
  /** Each held PR's base branch, with origin's sha for it at the last check. */
  private bases = new Map<string, string>();
  /** Tasks a check, your approval or a starting merge has in hand, so two can't take the same one. */
  private claimed = new Set<string>();
  /** Held PRs being checked or rebased. Each stays until the gate after its rebase ends, so an approval waits its turn. */
  private heldChecks = new Map<string, HeldCheck>();
  /** Tasks whose merged PR has been finished, so it's done once. */
  private finished = new Set<string>();
  /** How often finishing a task's merged PR has failed. */
  private failedFinishes = new Map<string, number>();
  /** Tasks being finished together. The one check of the held PRs comes after all of them. */
  private batched = new Set<string>();
  /** Batches of merged PRs are finished one at a time. */
  private finishing: Promise<unknown> = Promise.resolve();
  /** Orbit's own merges being tidied up. They check the held PRs themselves. */
  private tidying = 0;
  /** Main-fix tasks are found or created one at a time. */
  private fixing: Promise<unknown> = Promise.resolve();
  /** Follows the base branch's checks after a merge. */
  private mainWatch: MainWatch;

  constructor(private d: MergeDeps) {
    this.mainWatch = new MainWatch({
      repo: d.repo,
      forge: d.forge,
      reload: d.reload,
      openFix: () => this.openFix(),
      fixMain: (breakage) => this.fixMain({ merges: breakage }, breakage.branch, breakage.sha, breakage.checks),
      wakeOrchestrator: (text) => d.on.update?.(text, true),
    });
  }

  /** The one way in for a task: its committed work, or your approval of its held PR. */
  run(task: Task, why: MergeWhy = { why: "deliver" }): Promise<void> {
    return why.why === "approved" ? this.approved(task) : this.deliver(task, why.verdicts, why.joined);
  }

  /**
   * Every `every` ms, checks whether origin moved a held PR's base without an Orbit merge, such as a PR you merged on
   * GitHub. Returns how to stop. allowed: false while nothing may start.
   */
  watch(every: number, allowed: () => boolean): () => void {
    let busy = false,
      stopped = false;
    const timer = setInterval(async () => {
      if (busy || this.tidying || this.d.reload.draining || !allowed()) return;
      busy = true;
      try {
        const moved = await this.movedBases();
        // Not waited for: a rebase and its gate can take many checks' time.
        if (moved.size && !stopped) void this.rebaseHeld({ moved }).catch((e) => logError("engine", "rebase_held", e));
      } catch (e) {
        logError("engine", "check_bases", e);
      } finally {
        busy = false;
      }
    }, every);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /**
   * Now, and then every `every` ms, finishes each waiting task whose PR was merged on GitHub. Returns how to stop.
   * allowed: false while nothing may start.
   */
  watchStates(every: number, allowed: () => boolean): () => void {
    let busy = false,
      stopped = false;
    const check = async () => {
      if (busy || stopped || this.tidying || this.d.reload.draining || !allowed()) return;
      busy = true;
      try {
        const merged = await this.finishMerged();
        if (merged && !stopped)
          void this.rebaseHeld({ merged }, true).catch((e) => logError("engine", "rebase_held", e));
      } catch (e) {
        logError("engine", "check_states", e);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(check, every);
    timer.unref?.();
    void check();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /**
   * Every `every` ms, while a merge waits to be judged, reads the required checks on the base branch's newest commit.
   * Returns how to stop. allowed: false while nothing may start.
   */
  watchMain(every: number, allowed: () => boolean): () => void {
    return this.mainWatch.watch(every, allowed);
  }

  /** Finishes every waiting task whose PR is merged, after any batch already under way. Returns the first it finished. */
  private finishMerged(): Promise<Task | undefined> {
    const next = this.finishing.then(() => this.finishBatch());
    this.finishing = next.catch(() => {});
    return next;
  }

  private async finishBatch(): Promise<Task | undefined> {
    const { forge, repo, store, reload } = this.d;
    if (!forge.states) return undefined;
    const waiting = (await store.list()).filter(
      (t) => waitsAtMerge(t) && (this.failedFinishes.get(t.id) ?? 0) < MAX_FINISHES,
    );
    if (!waiting.length) return undefined;
    const states = await forge.states(
      repo,
      waiting.map((t) => t.pr!),
    );
    for (const { id, pr } of waiting) {
      const now = store.current(id);
      // Orbit may have taken it on during the call. Then its merge reads the checks itself.
      const state = states?.get(pr!);
      if (!state || !now || !waitsAtMerge(now)) continue;
      this.sawChecks(id, state);
      this.d.flakes.prSeen(id, state);
    }
    let first: Task | undefined;
    for (const { id, pr } of waiting) {
      if (states?.get(pr!)?.state !== "MERGED" || reload.draining || reload.closing || this.taken(id)) continue;
      const check = this.startCheck(id, "finishing");
      this.batched.add(id);
      try {
        const task = await store.load(id);
        // Someone may have acted on it during the call.
        if (!task || !waitsAtMerge(task)) continue;
        // A reload waits for this, so it can't stop Orbit between the task being done and its cleanup.
        await reload.around("tidy", id, () =>
          this.guard(
            task,
            "merged_outside",
            (m) => "Couldn't finish the merged PR. " + m,
            () => this.gate(task, ""),
          ),
        );
        if (this.finished.has(id)) first ??= task;
      } finally {
        this.batched.delete(id);
        this.endCheck(id, check);
      }
    }
    return first;
  }

  /**
   * Keeps what GitHub just said of a PR's checks, for the task list. An answer about a head that a push replaced is
   * ignored. With no checks readable, a result for an earlier head goes, and one for this head stays.
   */
  private sawChecks(id: string, { sha, checks }: Pick<PrState, "sha" | "checks">) {
    if (!sha) return;
    this.keepChecks(id, (c) => {
      if (c.old?.includes(sha) || (!checks && c.sha === sha)) return;
      c.sha = sha;
      c.counts = countChecks(checks);
    });
  }

  /**
   * Takes the checks of the commits before Orbit's last push off the task. head is what it just pushed, when the caller
   * knows. Otherwise it's origin's branch as git here has it, which a push updates, so one made during the build counts.
   */
  private async pushed(task: Task, head?: string) {
    const at =
      head ??
      (task.branch &&
        (await git
          .revParse(task.worktree ?? this.d.repo, `refs/remotes/origin/${task.branch}`)
          .catch(() => undefined)));
    if (!at) return;
    this.keepChecks(task.id, (c) => {
      if (c.pushed === at) return;
      c.old = [...new Set([...(c.old ?? []), c.sha, c.pushed])].filter((s): s is string => !!s && s !== at);
      if (c.sha !== at) {
        c.sha = undefined;
        c.counts = undefined;
      }
      c.pushed = at;
    });
  }

  /** Changes a task's saved checks and shows the task when they differ. The merge never depends on it, so a failure is only logged. */
  private keepChecks(id: string, change: (c: PrChecksFile) => void) {
    try {
      const task = this.d.store.patchPrChecks(id, change) && this.d.store.current(id);
      if (task) this.d.on.task(task);
    } catch (e) {
      logError("engine", "pr_checks", e, id);
    }
  }

  /** The tasks whose PR is held for you, with what a rebase needs. */
  private async heldTasks(): Promise<Task[]> {
    return (await this.d.store.list()).filter(
      (t) => t.stage === "merge" && t.status === "needs-you" && t.pr && t.worktree && t.branch && t.base,
    );
  }

  private async baseOf(task: Task): Promise<string> {
    return task.prBase ?? (await git.defaultBranch(task.worktree!));
  }

  /**
   * Fetches each held PR's base. Returns those that moved since the last check, each with what's now at its tip. A base
   * seen for the first time has moved when a held task didn't start from where it is.
   */
  private async movedBases(): Promise<Map<string, string>> {
    const byBase = new Map<string, Task[]>();
    for (const t of await this.heldTasks()) {
      const base = await this.baseOf(t);
      byBase.set(base, [...(byBase.get(base) ?? []), t]);
    }
    const moved = new Map<string, string>();
    for (const [base, tasks] of byBase) {
      if (!(await git.fetchBranch(this.d.repo, base))) continue;
      const sha = await git.revParse(this.d.repo, `refs/remotes/origin/${base}`);
      const last = this.bases.get(base);
      this.bases.set(base, sha);
      if (last === undefined ? tasks.every((t) => t.base === sha) : last === sha) continue;
      const tip = (await $`git log -1 --format=${'%h "%s"'} ${sha}`.cwd(this.d.repo).quiet().text()).trim();
      log("engine", "base_moved", { base, sha: sha.slice(0, 7) });
      moved.set(base, tip);
    }
    return moved;
  }

  /** A main-fix task is done or dropped: each PR held for it is brought up to the new base and goes through the gate again. */
  async release(fix: Task) {
    const held = (await this.d.store.list()).filter(
      (t) => t.heldBy === fix.id && t.status !== "done" && t.status !== "dropped",
    );
    if (!held.length) return;
    log("engine", "holds_released", { fix: fix.id, tasks: held.map((t) => t.id), fixStatus: fix.status });
    for (const t of held) {
      await this.guard(
        t,
        "release_held",
        (m) => "Couldn't merge the PR. " + m,
        async () => {
          this.line(
            t,
            `${fix.id} ${fix.status === "done" ? "merged" : "was dropped"}. Bringing this PR up to ${t.prBase ?? "the base"} and running the merge gate again.`,
          );
          await this.d.moves.change(t, { heldBy: undefined, status: "working", note: undefined });
          this.toGate(t.id, []);
          const head = fix.status === "done" ? await this.unconflict(t, t.prBase) : undefined;
          await this.gate(t, "", false, head);
        },
      );
    }
  }

  /** How the task's merge got where it is. It's saved with a worker's turn in the rebase. */
  flow(taskId: string): MergeFlow | undefined {
    return this.flows.get(taskId);
  }

  /** Resolves once the merge in its turn now is finished. */
  async idle(): Promise<void> {
    await this.merging;
  }

  /**
   * The branch a task's PR targets. A task built on one other task whose PR is still open stacks on that branch.
   * Otherwise it's the repo's base branch, and the task's own commits are rebased onto it first: a parent's squash merge
   * put its work there as a different commit, and the parent's branch may be gone.
   */
  async target(task: Task): Promise<{ branch: string; rebase: boolean }> {
    const wt = task.worktree!;
    const deps = (await Promise.all((task.after ?? []).map((d) => this.d.store.load(d)))).filter((d): d is Task => !!d);
    const unmerged: Task[] = [];
    for (const d of deps) if (!(await this.landed(d))) unmerged.push(d);
    if (unmerged.length === 1 && deps.length === 1 && unmerged[0]!.branch)
      return { branch: unmerged[0]!.branch, rebase: false };
    const branch = await git.defaultBranch(wt);
    // With some of several parents still unmerged, their commits stay on the branch, so it isn't rebased.
    return { branch, rebase: unmerged.length === 0 };
  }

  /** given: the verdicts the caller has. Without them, every review stage's latest. */
  private async deliver(task: Task, given?: Verdict[], joined?: Joined) {
    const { reload, work, moves, rebase } = this.d;
    // A check found its PR merged and is finishing it, such as just as you retried it. Or another run is taking it.
    if (this.claimed.has(task.id) || this.finished.has(task.id)) return;
    const opened = reload.begin("opening", task.id);
    reload.atMerge(task.id);
    try {
      await this.guard(
        task,
        "open_pr",
        (m) => `Couldn't ${task.pr ? "update the" : "open a"} PR. ` + m,
        async () => {
          // Until it's saved as working it still looks like it waits, so a check of merged PRs could take it too.
          this.claimed.add(task.id);
          try {
            // A push during the build replaced the commit its checks are for.
            await this.pushed(task);
            await moves.change(task, { stage: "merge", status: "working" });
          } finally {
            this.claimed.delete(task.id);
          }
          const verdicts = given ?? (await latestVerdicts(this.d.store, task.id));
          const spec = (await this.d.store.read(task.id, "spec.md")) ?? "";
          const deps = await Promise.all((task.after ?? []).map((d) => this.d.store.load(d)));
          const builds = deps.length
            ? "Builds on " + deps.map((d) => d!.id + (d!.pr ? ` (${d!.pr})` : ` (${d!.branch})`)).join(", ") + "."
            : "";
          const review = verdicts.map((v) => `- ${v.reviewer}: ${v.verdict}, ${v.risk} risk. ${v.summary}`);
          /** The new PR's body: the repo's template as the worker filled it in, or else the spec, with Orbit's own evidence. */
          const newBody = async (shotsText: string) => {
            const filled = await filledTemplate(this.d.store, task);
            const body = filled
              ? placeReview(linkOrbit(filled), builds, review)
              : [builds, spec, "## Review", ...review].filter(Boolean).join("\n\n");
            if (!shotsText) return body;
            return filled ? placeShots(body, shotsText) : body + "\n\n" + shotsText;
          };
          const reviewed = verdicts.length ? "\n\nReviewers:\n" + trim(verdictText(verdicts), 3000) : "";
          // Whatever path led here (review passed, an overrule, you opening it past failed checks), the work is committed first.
          if (task.worktree && !joined) await rebase.commit(task);
          // A repo with no remote has nowhere to open a PR, so the task finishes with its work on the branch.
          if (!(await git.hasRemote(task.worktree!))) {
            const news = `${await this.outcome(task)}. The repo has no remote, so the work is on branch ${task.branch}.${reviewed}`;
            await moves.done(task, `No remote, so no PR. The work is on ${task.branch}.`, {
              notice: `${task.id} is done. There's no remote to open a PR on, so the work is on branch ${task.branch}.`,
              tone: "good",
              news,
            });
            return work.done(task);
          }
          let head: string | undefined;
          // The shots go to origin first, so the body can link them. A PR body with no image still opens the PR.
          const shots = readShots(join(this.d.store.dir(task.id), "shots"));
          const withShots = async () => {
            if (!shots.length) return "";
            const url = (await $`git config --get remote.origin.url`.cwd(task.worktree!).quiet().nothrow()).stdout
              .toString()
              .trim();
            return shotsSection(task.worktree!, task.id, shots, githubSlug(url));
          };
          this.flows.set(task.id, joined?.merge ?? { path: task.pr ? "update" : "open", verdicts });
          if (joined && joined.merge.path === "gate") {
            const r = await this.rebased(
              task,
              joined.merge.branch,
              "merge_conflict",
              "Couldn't merge the PR. ",
              joined,
            );
            if (!r) return;
            head = r.head;
          } else if (joined && joined.merge.path !== "open") {
            head = await this.unconflict(task, joined.merge.branch, joined);
            if (joined.merge.path === "update") await this.redescribe(task, newBody, withShots, !!shots.length);
          } else if (!task.pr) {
            const target = joined
              ? { branch: joined.merge.branch!, rebase: joined.then === "conflict" }
              : await this.target(task);
            // A base branch origin hasn't got can't be targeted either, so GitHub's default is used instead.
            let base: string | undefined = target.branch;
            if (!target.rebase) await rebase.checks(task, joined);
            else if (!(await rebase.onto(task, this.onto(task.id, target.branch), joined))) base = undefined;
            const body = await newBody(await withShots());
            const pr = await this.d.forge.open(
              task.worktree ?? this.d.repo,
              task.branch!,
              git.taskMessage(task, this.d.workflow.commits),
              body,
              base,
            );
            // Dropped while the PR was opening: the drop saw no PR, so it's closed here.
            if ((await this.d.store.load(task.id))?.status === "dropped") return moves.closePr({ ...task, pr });
            await moves.change(task, { pr, prBase: base });
            await this.pushed(task);
            await this.keepBody(task, body).catch((e) => logError("engine", "pr_body_unsaved", e, task.id));
            this.d.on.notice(`${task.id} draft PR opened: ${pr}`);
          } else {
            head = await this.updatePr(task);
            await this.redescribe(task, newBody, withShots, !!shots.length);
            // The held PR changed, so what the gate saw about it is stale.
            if (head && task.gate) await moves.change(task, { gate: undefined });
          }
          opened();
          // An approval is only on the task here when Orbit stopped during its merge, maybe just after a push.
          if (task.approved) head ??= await this.originHead(task);
          await this.gate(task, reviewed, task.approved, head, joined?.merge.path === "gate");
        },
      );
    } finally {
      opened();
    }
  }

  /**
   * Brings an open PR's description up to date. The body Orbit last wrote is replaced by what a new PR would get now.
   * Anyone else's text stays, and only its Screenshots section changes. A failure is only logged.
   */
  private async redescribe(
    task: Task,
    newBody: (shots: string) => Promise<string>,
    withShots: () => Promise<string>,
    hasShots: boolean,
  ) {
    const { forge, repo, store } = this.d;
    if (!forge.describe || !forge.body) return;
    const failed = (error: string) => log("engine", "pr_describe_failed", { pr: task.pr, error }, task.id);
    try {
      const written = await store.read(task.id, WRITTEN);
      if (written === undefined && !hasShots) return;
      // A merged PR keeps its body.
      const state = (await forge.view(repo, task.pr!))?.state;
      if (!state) return failed("couldn't read the PR");
      if (state !== "OPEN") return;
      const cwd = task.worktree ?? repo;
      const current = await forge.body(cwd, task.pr!);
      if (current === undefined) return failed("couldn't read the PR's body");
      const ours = written !== undefined && sameBody(written, current);
      if (!ours && !hasShots) return;
      const body = ours ? await newBody(await withShots()) : placeShots(current, await withShots());
      const err = await forge.describe(cwd, task.pr!, body);
      if (err) return failed(err);
      // Never after a Screenshots-only update: that body holds someone else's text.
      if (ours) await this.keepBody(task, body);
    } catch (e) {
      failed(message(e));
    }
  }

  /** Keeps the PR's body as Orbit wrote the whole of it, so a later rework can tell whether anyone edited it. */
  private keepBody(task: Task, body: string) {
    return this.d.store.write(task.id, WRITTEN, body);
  }

  private async approved(task: Task) {
    if (this.finished.has(task.id)) return;
    const check = this.heldChecks.get(task.id);
    if (check) return this.approvedDuring(task.id, check);
    // An earlier approval is merging it already.
    if (this.claimed.has(task.id)) return;
    this.sayMerging(task);
    this.claimed.add(task.id);
    try {
      await this.guard(
        task,
        "merge_held",
        (m) => "Couldn't merge the PR. " + m,
        async () => {
          await this.d.moves.change(task, { stage: "merge", status: "working", approved: true });
          this.toGate(task.id, []);
          await this.gate(task, "", true);
        },
      );
    } finally {
      this.claimed.delete(task.id);
    }
  }

  private sayMerging(task: Task) {
    this.d.on.notice(`Merging ${task.id}'s PR as you asked.`);
  }

  /** You approved a held PR that Orbit is checking or rebasing. The approval waits for that to end, and the chat says so. */
  private async approvedDuring(id: string, check: HeldCheck) {
    if (check.approved || check.given) return;
    log("engine", "approval_waits", { at: check.at }, id);
    // The gate is already deciding without it, and a held PR needs a new approval.
    if (check.at === "gate")
      return this.d.on.notice(
        `${id}'s PR was rebased and is at the merge gate again. If the gate holds it, approve it again.`,
      );
    this.d.on.notice(
      check.at === "finishing"
        ? `${id}'s PR is already merged on GitHub. Orbit is finishing the task.`
        : `Orbit is rebasing ${id}'s PR. It merges once that's done, as you asked.`,
    );
    if (check.task) await this.keepApproval(check, check.task);
    else check.approved = true;
  }

  /** Gives the rebase your approval, and saves it so a reload keeps it. Given at once, as the rebase may end during the save. */
  private async keepApproval(check: HeldCheck, task: Task) {
    check.given = true;
    try {
      await this.d.moves.change(task, { approved: true });
    } catch (e) {
      logError("engine", "approval_unsaved", e, task.id);
    }
  }

  /** Takes a waiting task for a check of its PR. */
  private startCheck(id: string, at: HeldCheck["at"]): HeldCheck {
    const check: HeldCheck = { at };
    this.claimed.add(id);
    this.heldChecks.set(id, check);
    return check;
  }

  /** The check is over. An approval it didn't use is tried now, if the PR is still held. */
  private endCheck(id: string, check: HeldCheck) {
    this.claimed.delete(id);
    this.heldChecks.delete(id);
    if (!check.approved) return;
    // Not waited for: a merge finishes other merged PRs too, and this may be one of those.
    void this.d.store
      .load(id)
      .then((t) => (t?.stage === "merge" && t.status === "needs-you" ? this.approved(t) : undefined))
      .catch((e) => logError("engine", "merge_held", e, id));
  }

  /** Whether a check, a rebase or your approval has the task. A rebase gives up its claim early, but not its check. */
  private taken(id: string): boolean {
    return this.claimed.has(id) || this.heldChecks.has(id);
  }

  /** Whether a check can take the task: it's held for you, and nothing else has it. */
  private free(task: Task): boolean {
    return task.stage === "merge" && task.status === "needs-you" && !this.taken(task.id);
  }

  /** Runs one way into the merge for a task. A reload's pause leaves it for the next Orbit, and a worker's usage limit makes it wait. Any other error blocks it. */
  private async guard(task: Task, event: string, note: (message: string) => string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (e) {
      if (this.d.reload.paused(e)) return void log("engine", "paused_for_reload", { stage: "merge" }, task.id);
      if (await this.d.work.waits(task, e)) return;
      logError("engine", event, e, task.id);
      await this.d.work.block(task, note(message(e)));
    }
  }

  /** The task's merge is at the gate now. A worker's turn in a rebase from here goes back to the gate. */
  private toGate(taskId: string, verdicts = this.flows.get(taskId)?.verdicts ?? []) {
    this.flows.set(taskId, { path: "gate", verdicts });
  }

  /**
   * Rebases a PR that conflicts with its base. Returns its new head, if any. A failure blocks the task, or makes it wait
   * for a usage limit, and returns undefined. A reload's pause is thrown on.
   */
  private async rebased(
    task: Task,
    base: string | undefined,
    event: string,
    note: string,
    joined?: Joined,
  ): Promise<{ head?: string } | undefined> {
    try {
      return { head: await this.unconflict(task, base, joined) };
    } catch (e) {
      if (this.d.reload.paused(e)) throw e;
      if (await this.d.work.waits(task, e)) return undefined;
      logError("engine", event, e, task.id);
      await this.d.work.block(task, note + message(e));
      return undefined;
    }
  }

  /**
   * Rebases a PR that conflicts with its base, runs the checks if the worker had to resolve anything, and updates the PR.
   * Returns its new head, or undefined when Orbit can't rebase this branch. Throws when the rebase or the checks fail.
   */
  private async unconflict(task: Task, base: string | undefined, joined?: Joined): Promise<string | undefined> {
    const { reload } = this.d;
    // Without a worktree git would run in whatever folder Orbit is in.
    if (!task.worktree || !task.base || !task.branch) return undefined;
    // Left for the next Orbit, which tries the merge again.
    if (!joined) reload.stopIfDraining();
    // A reload waits for this, as it does for a PR opening.
    const opened = reload.begin("opening", task.id);
    try {
      const branch = base ?? (await git.defaultBranch(task.worktree));
      // With one of several parents unmerged, its commits are only on this branch, and a rebase would drop them.
      if (!joined) {
        const target = await this.target(task);
        if (!target.rebase && !(task.after?.length === 1 && target.branch === branch)) return undefined;
        this.d.on.notice(`${task.id}'s PR conflicts with ${branch}. Rebasing it.`);
      }
      const head = await this.d.rebase.update(
        task,
        joined?.then === "rebaseCheck" ? branch : this.onto(task.id, branch),
        joined,
      );
      if (head) await this.pushed(task, head);
      return head;
    } finally {
      opened();
    }
  }

  /** The branch a rebase goes onto, recorded on the merge's flow so a worker's turn in it is saved with it. */
  private onto(taskId: string, branch: string): string {
    const flow = this.flows.get(taskId);
    if (flow) flow.branch = branch;
    return branch;
  }

  /**
   * Rebases an open PR that conflicts with its base, before the gate sees it. The same goes for an earlier rebase whose
   * checks never passed. Otherwise it pushes any commits the PR lacks, such as from a send-back. Returns the new head
   * when it pushed one.
   */
  private async updatePr(task: Task): Promise<string | undefined> {
    const view = await this.d.forge.view(this.d.repo, task.pr!).catch(() => undefined);
    if (view && view.state !== "OPEN") return undefined;
    if (view && (view.mergeable === "CONFLICTING" || (await this.d.rebase.unchecked(task)).length))
      return this.unconflict(task, view.base ?? task.prBase);
    return this.pushNew(task);
  }

  /**
   * Pushes the branch only when origin's head is behind it. A branch that's ahead, say after GitHub's Update branch, is
   * left alone, and so is one that's gone. Throws when each has commits the other lacks, so neither side is lost.
   */
  private async pushNew(task: Task): Promise<string | undefined> {
    const wt = task.worktree,
      branch = task.branch;
    if (!wt || !branch || (await this.d.rebase.unchecked(task)).length) return undefined;
    const pushed = await git.remoteHead(wt, branch);
    const head = await git.headSha(wt);
    if (!pushed || !head || pushed === head) return undefined;
    const contains = async (a: string, b: string) =>
      (await $`git merge-base --is-ancestor ${a} ${b}`.cwd(wt).quiet().nothrow()).exitCode === 0;
    if (await contains(pushed, head)) {
      // No force, so git rejects the push if someone else pushed since the check.
      const sent = await $`git push -u origin ${branch}`.cwd(wt).quiet().nothrow();
      log("git", "cmd", { cmd: `git push -u origin ${branch}`, cwd: wt, exit: sent.exitCode }, task.id);
      if (sent.exitCode !== 0) throw new Error(`Orbit couldn't push ${branch}: ${sent.stderr.toString().trim()}`);
      await this.pushed(task, head);
      return head;
    }
    // Someone else's commits may not be here yet. The empty refmap leaves origin/<branch>, which push's lease trusts, as it was.
    const fetched = await $`git fetch -q --refmap= origin ${branch}`.cwd(wt).quiet().nothrow();
    log("git", "cmd", { cmd: `git fetch --refmap= origin ${branch}`, cwd: wt, exit: fetched.exitCode }, task.id);
    if (await contains(head, pushed)) {
      this.line(
        task,
        `${branch} on origin has commits the task's branch lacks, so Orbit pushed nothing. The PR is used as it is on origin.`,
      );
      return undefined;
    }
    throw new Error(
      `${branch} on origin has commits the task's branch lacks, and the task has commits origin lacks. Orbit pushed nothing. Bring the two together by hand, then retry.`,
    );
  }

  /** The head of the task's branch on origin. Undefined when it's gone or can't be read. */
  private async originHead(task: Task): Promise<string | undefined> {
    if (!task.branch) return undefined;
    const head = await git.remoteHead(this.d.repo, task.branch).catch(() => undefined);
    return head || undefined;
  }

  /** Whether a task's work is on the base branch: its PR merged, or its branch is gone from origin. */
  async landed(dep: Task): Promise<boolean> {
    if (dep.pr) {
      const view = await this.d.forge.view(this.d.repo, dep.pr).catch(() => undefined);
      if (view) return view.state === "MERGED";
    }
    return !!dep.branch && (await git.remoteHead(this.d.repo, dep.branch)) === "";
  }

  /**
   * Runs the merge gate on the task's PR. Orbit's code merges it when the gate allows. Otherwise the PR waits
   * on you, with a message in the task's thread naming each rule that held it. `byUser` skips the gate: you said merge it.
   * A PR that conflicts with its base is rebased and tried once more.
   */
  private async gate(task: Task, reviewed: string, byUser = false, pushed?: string, rebased = false) {
    let changed: Change[] | undefined;
    const bot = this.policy(task)?.reviewBot;
    /** The bot's unresolved comments, as the gate last read them. */
    let left: { comments?: ThreadComment[] } | undefined;
    // GitHub can still show the last head, with the bot's result for it, so the gate is told which one to expect.
    if (bot && !byUser) pushed ??= await this.originHead(task);
    const attempt = async (head?: string) => {
      left = undefined;
      let lastView: PrView | undefined;
      const result = await attemptMerge({
        repo: this.d.repo,
        task: task.id,
        pr: task.pr!,
        base: task.prBase,
        merge: this.policy(task),
        lifecycle: task.lifecycleName,
        forge: this.d.forge,
        risk: task.risk,
        overruled: task.overruled,
        reviewsRanOut: task.reviewsRanOut,
        // A PR no reviewer gave a verdict on is held for you.
        reviewed: (await latestVerdicts(this.d.store, task.id)).length > 0,
        hasReviewStage: this.hasReviewStage(task),
        changes: async () => (changed = await git.prChanges(this.d.repo, task.base!, task.branch!)),
        runStart: this.runStart,
        byUser,
        head,
        ...(this.d.checkWait ? { wait: this.d.checkWait } : {}),
        // While a main-fix task is open, only its own PR merges. Your approval merges anyway.
        ...(byUser ? {} : { waitFor: () => this.fixFirst(task) }),
        ...(bot
          ? {
              botFailed: async (on: string) => {
                left = { comments: await this.unresolved(task, bot) };
                return botFailure(bot, on, task.botSentBack ?? [], left.comments);
              },
            }
          : {}),
        onView: (view) => {
          lastView = view;
          this.sawChecks(task.id, view);
        },
        serial: <T>(f: () => Promise<T>) => {
          const next = this.merging.then(f, f);
          this.merging = next.catch(() => {});
          return next;
        },
      });
      // Only the last reading, when the checks have had their time, so one rerun's flakes are recorded together.
      if (lastView) this.d.flakes.prSeen(task.id, lastView);
      return result;
    };
    let result = await attempt(pushed);
    if ("error" in result && result.conflict && !rebased) {
      this.toGate(task.id);
      const r = await this.rebased(task, result.conflict.base, "merge_conflict", "Couldn't merge the PR. ");
      if (!r) return;
      if (r.head) result = await attempt(r.head);
    }
    if (!byUser) {
      const r = await this.rerun(task, result, attempt);
      result = r.result;
      // A check that still fails after its reruns: main may be broken, else the worker gets it back once.
      const failed = r.spent ? failedChecks(result) : undefined;
      if (failed) {
        if (!task.mainFix && (await this.mainBroken(task, failed.checks))) return;
        const output = task.checkSentBack
          ? undefined
          : await this.d.forge.failures?.(this.d.repo, task.pr!, failed.checks);
        if (output) return this.d.work.sendBack(task, failed.checks, output);
      }
    }
    if ("findings" in result) return this.d.work.sendBackForBot(task, result.head, result.findings, bot!);
    if ("error" in result && result.waitsFor) return this.holdForFix(task, result.waitsFor);
    if ("error" in result) return this.d.work.block(task, "Couldn't merge the PR. " + result.error);
    if (result.merged) return this.merged(task, result, reviewed, byUser, !!result.outside);
    // Read before the PR shows as held. A check that passed can still leave comments.
    if (bot) await this.keepLeft(task, left ?? { comments: await this.unresolved(task, bot) });
    return this.held(task, result, changed, !!bot);
  }

  /** The review bot's own comments in the PR's unresolved threads. Undefined when they can't be read. */
  private async unresolved(task: Task, bot: ReviewBot): Promise<ThreadComment[] | undefined> {
    try {
      const all = await this.d.forge.unresolved?.(this.d.repo, task.pr!);
      if (!all) log("engine", "bot_comments_unread", { pr: task.pr }, task.id);
      return all && botComments(bot, all);
    } catch (e) {
      logError("engine", "bot_comments_unread", e, task.id);
      return undefined;
    }
  }

  /** Saves what the bot has left for the held PR's message, so a restart builds the same one. */
  private async keepLeft(task: Task, { comments }: { comments?: ThreadComment[] }) {
    const { rounds } = parseBotRecord(await this.d.store.read(task.id, BOT_FILE));
    await this.d.store.write(task.id, BOT_FILE, JSON.stringify({ rounds, left: comments }, null, 2));
  }

  /** The PR must wait for this open main-fix task, unless it's that task's own. */
  private async fixFirst(task: Task) {
    const fix = await this.openFix();
    return fix && fix.id !== task.id
      ? { task: fix.id, why: `Waiting for ${fix.id}, which fixes the broken main` }
      : undefined;
  }

  /** The merge policy of the task's own lifecycle. Undefined when no lifecycle has its name. */
  private policy(task: Task) {
    return taskLifecycle(this.d.workflow, task.lifecycleName)?.merge;
  }

  /** Whether the task's saved stages have a review stage, whatever its named lifecycle has now. */
  private hasReviewStage(task: Task) {
    return lifecycleOf(task, this.d.workflow).some((s) => s.kind === "review");
  }

  /** Reruns the PR's failed required checks, up to merge.checkRetries for its head. spent: the reruns ran out. */
  private async rerun(
    task: Task,
    result: Attempt,
    attempt: (head?: string) => Promise<Attempt>,
  ): Promise<{ result: Attempt; spent: boolean }> {
    const retries = this.policy(task)?.checkRetries ?? 0;
    for (;;) {
      const failed = failedChecks(result);
      if (!failed) return { result, spent: false };
      const used = task.checkReruns?.head === failed.head ? task.checkReruns.count : 0;
      if (used >= retries) return { result, spent: true };
      if (!this.d.forge.rerun) return { result, spent: false };
      // Read and kept first: a rerun replaces the output on GitHub, and can pass after Orbit restarts.
      this.d.flakes.prChecksRerun(task.id, failed.head, await this.failedOutputs(task, failed.checks));
      const err = await this.d.forge.rerun(this.d.repo, task.pr!, failed.checks);
      if (err) {
        this.d.flakes.prChecksNotRerun(task.id, failed.checks);
        log("engine", "check_rerun_failed", { pr: task.pr, checks: failed.checks, error: err }, task.id);
        return { result, spent: false };
      }
      await this.d.moves.change(task, { checkReruns: { head: failed.head, count: used + 1 } });
      log("engine", "check_rerun", { pr: task.pr, checks: failed.checks, head: failed.head, count: used + 1 }, task.id);
      this.line(
        task,
        `Reran failed ${failed.checks.length > 1 ? "checks" : "check"} ${failed.checks.join(", ")} (rerun ${used + 1} of ${retries}).`,
      );
      result = await attempt(failed.head);
    }
  }

  /** Each failed check with its output. Read one check at a time, as a long output is cut and could lose another check's. */
  private failedOutputs(task: Task, checks: string[]): Promise<FailedPrCheck[]> {
    const { forge, repo } = this.d;
    return Promise.all(
      checks.map(async (name) => {
        try {
          return { name, output: await forge.failures?.(repo, task.pr!, [name]) };
        } catch (e) {
          logError("engine", "check_output_unread", e, task.id);
          return { name };
        }
      }),
    );
  }

  /** Finishes a task whose PR is merged, once. One that fails part way can be finished again, by a retry or the next state check. */
  private async merged(
    task: Task,
    result: { base: string; sha: string },
    reviewed: string,
    byUser: boolean,
    outside = false,
  ) {
    if (this.finished.has(task.id)) return;
    this.finished.add(task.id);
    try {
      await this.finish(task, result, reviewed, byUser, outside);
    } catch (e) {
      this.finished.delete(task.id);
      this.failedFinishes.set(task.id, (this.failedFinishes.get(task.id) ?? 0) + 1);
      throw e;
    }
  }

  private async finish(
    task: Task,
    result: { base: string; sha: string },
    reviewed: string,
    byUser: boolean,
    outside: boolean,
  ) {
    // Its cards are about a PR that waited, so they're closed. A merge of Orbit's own has closed them already.
    if (outside) this.d.on.answered?.(task.id, "The PR was merged outside Orbit.", "orbit");
    const news = outside
      ? `${await this.outcome(task)} and its PR was merged outside Orbit: ${task.pr}`
      : `${await this.outcome(task)} and Orbit merged its PR: ${task.pr}${reviewed}`;
    await this.d.moves.done(
      task,
      outside
        ? "The PR was merged outside Orbit."
        : byUser
          ? "Merged by Orbit, as you approved."
          : "Merged by Orbit: the merge gate passed.",
      {
        notice: outside
          ? `${task.id} done: its PR was merged outside Orbit: ${task.pr}`
          : `${task.id} merged: ${task.pr}`,
        tone: "good",
        news,
      },
      { gate: undefined, walkthrough: undefined, question: undefined },
    );
    const policy = this.policy(task);
    this.mainWatch.merged(
      { task: task.id, pr: task.pr!, base: result.base, head: result.sha },
      { requiredChecks: policy?.required, checkRetries: policy?.checkRetries ?? 0 },
    );
    // A reload waits for all of this, so it can't stop Orbit part way through the update or the cleanup.
    await this.d.reload.around("tidy", task.id, async () => {
      this.tidying++;
      try {
        await this.d.work.merged(task, result.base, result.sha);
        // This merge's move of the base is checked here, not again by the timer.
        await this.movedBases().catch((e) => logError("engine", "check_bases", e, task.id));
      } finally {
        this.tidying--;
      }
      // One of a batch leaves the held PRs until the whole batch is finished.
      if (!this.batched.has(task.id)) await this.rebaseHeld({ merged: task });
    });
  }

  private async held(
    task: Task,
    result: Extract<Attempt, { merged: false }>,
    changed: Change[] | undefined,
    bot = false,
  ) {
    this.d.work.release(task.id);
    const why = result.reasons.map(reasonText).join("; ");
    // What the gate saw, kept for the dock. The size is from this attempt, so a gate that held before it listed the changes has none.
    const lines = changed?.reduce((n, c) => n + (c.lines ?? 0), 0);
    const commits = await this.unreviewed(task);
    const gate: GateEvidence = {
      ...(changed ? { files: changed.length, lines } : {}),
      checks: result.checks ?? [],
      reasons: result.reasons,
      ...(commits ? { commits } : {}),
      ...(bot ? { bot: true as const } : {}),
    };
    const walkthrough = await currentWalkthrough(
      this.d.store,
      task,
      async () => result.head ?? (await this.d.forge.view(this.d.repo, task.pr!))?.sha,
    );
    if (walkthrough || task.walkthrough) await this.d.moves.change(task, { walkthrough });
    await this.markReady(task);
    // Read first, so nothing waits between the task showing as held and its message.
    const text = await this.d.moves.heldMessage(task, gate);
    const news = `${await this.outcome(task)} and its PR is open: ${task.pr}. Orbit's merge gate held it for the user. The task's thread shows them why. Say one line only about this PR: merge, or don't and why.`;
    await this.d.moves.hold(task, { note: trim(why, 200), gate, text, news });
  }

  /** Marks a held PR ready for review, so it doesn't look unfinished on GitHub. A failure is only logged: the PR is held either way. */
  private async markReady(task: Task) {
    let error: string | undefined;
    try {
      error = await this.d.forge.ready?.(this.d.repo, task.pr!);
    } catch (e) {
      error = message(e);
    }
    if (error) log("engine", "pr_ready_failed", { pr: task.pr, error }, task.id);
  }

  /** The held PR's commits no reviewer saw. Undefined with no reviewed commit on record, or when git can't tell. */
  private async unreviewed(task: Task): Promise<string[] | undefined> {
    const { worktree, branch, reviewedHead } = task;
    if (!worktree || !branch || !reviewedHead) return undefined;
    try {
      const base = await this.baseOf(task);
      // The base may have moved on GitHub, say before its Update branch merged it into the PR.
      await git.fetchBranch(worktree, base);
      return await git.commitsSince(worktree, reviewedHead, branch, [
        `refs/remotes/origin/${base}`,
        ...(task.base ? [task.base] : []),
      ]);
    } catch (e) {
      logError("engine", "commits_since_review", e, task.id);
      return undefined;
    }
  }

  /** How a note about a finished build opens: the review the task actually got. Read from the task, as callers may hold none. */
  private async outcome(task: Task): Promise<string> {
    const verdicts = await latestVerdicts(this.d.store, task.id);
    if (!verdicts.length) return `${task.id} had no review`;
    if (!combine(verdicts).pass) return `${task.id}'s reviewers wanted changes`;
    return pastReviewReasons(task).length ? `${task.id}'s last changes had no review` : `${task.id} passed review`;
  }

  /** The open main-fix task: one that's not done or dropped. */
  private async openFix(): Promise<Task | undefined> {
    return (await this.d.store.list()).find((t) => t.mainFix && t.status !== "done" && t.status !== "dropped");
  }

  /**
   * After reruns, a required check still fails on the PR. If the same check fails on the base branch's latest commit
   * on GitHub, main is broken: the task waits behind the one fix task, and isn't sent back. Returns whether it held.
   * Anything else, such as a check that passes there or a state that can't be read, returns false.
   */
  private async mainBroken(task: Task, checks: string[]): Promise<boolean> {
    const { forge, repo } = this.d;
    if (!forge.branchChecks) return false;
    try {
      const base = (await forge.view(repo, task.pr!))?.base ?? task.prBase ?? (await git.defaultBranch(repo));
      const there = await forge.branchChecks(repo, base);
      const broken = there ? checks.filter((n) => there.checks.some((c) => c.name === n && c.state === "fail")) : [];
      if (!there || !broken.length) return false;
      log("engine", "main_broken", { base, sha: there.sha, checks: broken }, task.id);
      const fix = await this.fixMain({ pr: task }, base, there.sha, broken);
      if (!fix) return false;
      await this.holdForFix(task, fix.id);
      return true;
    } catch (e) {
      logError("engine", "main_broken", e, task.id);
      return false;
    }
  }

  /**
   * The open main-fix task, or a new one. One at a time, even when several tasks find the breakage together. Undefined
   * when it couldn't be created. A build's caller writes the thread line itself, and a merged task gets none.
   */
  fixMain(finder: BreakageFinder, base: string, sha: string, checks: string[]): Promise<Task | undefined> {
    const foundBy = "pr" in finder ? finder.pr.id : "build" in finder ? finder.build.id : undefined;
    const next = this.fixing
      .then(async () => {
        const open = await this.openFix();
        if (open) return open;
        const names = checks.join(", ");
        const { brief, notice } = fixWording(finder, base, sha, checks);
        const fix = await this.d.work.createTask(
          { title: `Fix the broken ${base}: ${names}`, brief, owned: [] },
          { mainFix: true, priority: Date.now() },
        );
        log("engine", "main_fix_created", { fix: fix.id, base, sha, checks }, foundBy);
        this.d.on.notice(`${notice} Orbit created ${fix.id} to fix it, first in line.`, "bad");
        if ("pr" in finder)
          this.line(
            finder.pr,
            `${names} fail on ${base} as well, so ${base} is broken. Orbit created ${fix.id} to fix it. This PR waits for it.`,
          );
        return fix;
      })
      .catch((e) => {
        logError("engine", "fix_main", e, foundBy);
        return undefined;
      });
    this.fixing = next;
    return next;
  }

  /** The PR waits for the fix task. It isn't needs-you, raises no card and isn't sent back. */
  private async holdForFix(task: Task, fixId: string) {
    this.d.work.release(task.id);
    const note = `Waiting for ${fixId}, which fixes the broken main`;
    log("engine", "main_hold", { fix: fixId, pr: task.pr }, task.id);
    if (task.heldBy !== fixId) this.line(task, note + ".");
    await this.d.moves.change(task, { stage: "merge", status: "working", note, heldBy: fixId });
  }

  /**
   * After a merge, or origin moving a base some other way, rebases each held PR that GitHub says now conflicts. The
   * worker resolves the conflicts, and the PR goes back through the gate. A PR that doesn't conflict, or whose answer is
   * still UNKNOWN after the wait, is left as it is. So is one whose branch on origin has commits the task's lacks.
   * Every merged PR is finished first. finished: that's already been done.
   * moved: only the PRs on these bases, each with what's now at its tip. When that finishes a merged PR, every held PR is
   * checked, since its merge may have moved another base.
   */
  private async rebaseHeld(cause: { merged: Task } | { moved: Map<string, string> }, finished = false) {
    const { store, moves } = this.d;
    const moved = "moved" in cause ? cause.moved : undefined;
    let merged = "merged" in cause ? cause.merged : undefined;
    let tasks: Task[];
    if (!finished) {
      try {
        const first = await this.finishMerged();
        merged ??= first;
      } catch (e) {
        logError("engine", "check_states", e, merged?.id);
      }
    }
    try {
      tasks = await this.heldTasks();
    } catch (e) {
      return logError("engine", "rebase_held", e, merged?.id);
    }
    for (const held of tasks) {
      if (held.id === merged?.id) continue;
      try {
        if (this.d.reload.draining) return;
        const on = moved ? await this.baseOf(held) : "";
        const tip = moved?.get(on);
        if (!merged && !tip) continue;
        const view = await this.mergeableView(held.pr!);
        // GitHub didn't answer, so the next check asks again.
        if (!view && tip) this.bases.set(on, "");
        if (view?.state === "MERGED") {
          const t = (await store.load(held.id)) ?? held;
          if (!this.free(t)) continue;
          const check = this.startCheck(t.id, "finishing");
          try {
            await this.gate(t, "", false);
          } finally {
            this.endCheck(t.id, check);
          }
          continue;
        }
        if (!view || view.state !== "OPEN" || view.mergeable !== "CONFLICTING" || this.d.reload.draining) continue;
        const task = (await store.load(held.id)) ?? held;
        // Someone may have acted on it during the wait.
        if (!this.free(task)) continue;
        const after = tip ? `origin/${on} moved` : "another merge";
        const check = this.startCheck(task.id, "rebasing");
        try {
          if (!(await this.d.rebase.originKept(task))) continue;
          this.toGate(task.id);
          // Checked again, as origin was asked in between.
          if (
            !(await moves.change(
              task,
              { status: "working" },
              (saved) => saved.stage === "merge" && saved.status === "needs-you",
            ))
          )
            continue;
          this.claimed.delete(task.id);
          // From here an approval goes on the task. One saved while it was still needs-you would be cleared.
          check.task = task;
          if (check.approved) {
            check.approved = false;
            await this.keepApproval(check, task);
          }
          this.d.on.answered?.(task.id, `Orbit is rebasing the PR after ${after}.`, "orbit");
          const r = await this.rebased(
            task,
            view.base ?? task.prBase,
            "rebase_held",
            `Couldn't rebase the PR after ${after}. `,
          );
          if (!r) continue;
          if (r.head) {
            const why = tip
              ? `origin/${on} moved to ${tip}, so this PR conflicted with its base.`
              : `${merged!.id}'s merge made this PR conflict with its base.`;
            this.line(task, `${why} Orbit rebased it and pushed it.`);
            await moves.change(task, { gate: undefined });
          } else if (!check.given) {
            // Nothing was rebased. The task is held again, so an approval from here is tried when the check ends.
            check.task = undefined;
            await moves.change(task, { status: "needs-you" });
            continue;
          }
          check.at = "gate";
          if (check.given) this.sayMerging(task);
          await this.gate(task, "", check.given, r.head, true);
        } finally {
          this.endCheck(task.id, check);
        }
      } catch (e) {
        if (this.d.reload.paused(e)) {
          log("engine", "paused_for_reload", { stage: "merge" }, held.id);
          continue;
        }
        logError("engine", "rebase_held", e, held.id);
      }
    }
  }

  /** The PR's view once GitHub has worked out `mergeable`. Still UNKNOWN after the wait comes back as it is. */
  private async mergeableView(pr: string) {
    const { forge, repo } = this.d;
    const wait = this.d.checkWait ?? { total: 30_000, every: 2_000 };
    let view = await forge.view(repo, pr).catch(() => undefined);
    for (
      let waited = 0;
      view && view.state !== "MERGED" && view.mergeable === "UNKNOWN" && waited < wait.total;
      waited += wait.every
    ) {
      await new Promise((r) => setTimeout(r, wait.every));
      view = (await forge.view(repo, pr).catch(() => undefined)) ?? view;
    }
    return view;
  }

  /** A line in the task's thread, under the stage it's at. */
  private line(task: Task, text: string) {
    this.d.on.thread?.(task.id, text, task.stage);
  }
}
