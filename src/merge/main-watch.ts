// The watch on the base branch after a merge: two PRs can each pass their checks alone and break main together.
import { $ } from "bun";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log, logError } from "../log.ts";
import * as git from "../tasks/git.ts";
import type { Reload } from "../tasks/reload.ts";
import type { Task } from "../tasks/store.ts";
import type { BranchCheck, Forge } from "./forge.ts";
import type { Check } from "./gate.ts";

export const mainWatchFile = (repo: string) => join(repo, ".orbit/state/main-watch.json");

/** How often the base branch's checks are read while a merge is being watched. */
export const MAIN_CHECK_EVERY_MS = 60_000;

/** How long a required check gets to appear on a commit, and a merge to appear on the branch. */
const APPEARS_WITHIN_MS = 15 * 60_000;

/** A task's merged PR, as the fix task's brief and the orchestrator's update name it. */
export type MergedPr = { task: string; pr: string };

/** A required check that fails on the base branch, and the merges that may have broken it. */
export type MainBreakage = {
  branch: string;
  sha: string;
  checks: string[];
  merges: MergedPr[];
  /** The last commit whose required checks passed. Missing when Orbit has seen none. */
  lastGood?: string;
};

/** The parts of the merged task's lifecycle policy that the watch follows. */
export type WatchPolicy = { requiredChecks?: string[]; checkRetries: number };

type WatchedMerge = MergedPr &
  WatchPolicy & {
    /** The branch the PR merged into. */
    base: string;
    /** The PR's last commit before it merged. */
    head: string;
    mergedAt: number;
    /** The commit the merge made on the base. Missing until GitHub says. */
    mergeCommit?: string;
    /** The newest base commit seen to contain this merge. */
    seenOn?: string;
    /** Its commit has been judged, so nothing more is read for it. It stays listed until a commit passes. */
    judged?: boolean;
  };

type WatchState = {
  /** Every merge since the last good commit, oldest first. */
  merges: WatchedMerge[];
  /** The branch that lastGood, judged and reported are about. */
  branch?: string;
  lastGood?: string;
  judged?: { sha: string; passed: boolean };
  /** What the orchestrator was last told, and the fix task it named. */
  reported?: { fix: string; checks: string[] };
  /** What is known while at least one merge waits to be judged. */
  current?: {
    /** The default branch, read once per watch. */
    branch?: string;
    /** The checks GitHub requires, read once per watch. null when they couldn't be read. */
    requiredByGitHub?: string[] | null;
    commit?: { sha: string; firstSeenAt: number; reruns: number };
  };
};

export type MainWatchDeps = {
  repo: string;
  forge: Pick<Forge, "view" | "required" | "branchChecks" | "rerunWorkflows">;
  reload: Pick<Reload, "draining" | "closing">;
  /** The open main-fix task, whoever created it. */
  openFix(): Promise<Pick<Task, "id"> | undefined>;
  /** The open main-fix task, or a new one. Undefined when it couldn't be created. */
  fixMain(breakage: MainBreakage): Promise<Pick<Task, "id"> | undefined>;
  wakeOrchestrator(text: string): void;
  now?: () => number;
};

const isPending = (merge: WatchedMerge) => !merge.judged;
const keyOf = (merge: MergedPr) => `${merge.task} ${merge.pr}`;

/** "check ci fails" or "checks ci, lint fail". */
export function failing(checks: string[]): string {
  const names = checks.join(", ");
  return checks.length > 1 ? `checks ${names} fail` : `check ${names} fails`;
}

/** One check name can have several runs on a commit, say from two workflows. */
function stateOf(name: string, checks: Check[]): Check["state"] | "missing" {
  const states = checks.filter((check) => check.name === name).map((check) => check.state);
  if (!states.length) return "missing";
  if (states.includes("pending")) return "pending";
  return states.includes("fail") ? "fail" : "pass";
}

/**
 * Follows the required checks on the base branch's newest commit after a merge. The state is in one file, read afresh
 * at each step, so a merge recorded during a slow call is never lost and the next Orbit carries on from it.
 */
export class MainWatch {
  private looking = false;

  constructor(private d: MainWatchDeps) {}

  /** Records a merge for the next look. It asks nothing of GitHub, and a failure is only logged. */
  merged(merge: MergedPr & { base: string; head: string }, policy: WatchPolicy) {
    if (!this.d.forge.branchChecks) return;
    try {
      this.change((state) => {
        // A merged task whose cleanup failed is finished again.
        if (state.merges.some((seen) => keyOf(seen) === keyOf(merge))) return;
        state.merges.push({ ...merge, ...policy, mergedAt: this.now() });
      });
    } catch (e) {
      logError("engine", "main_watch", e, merge.task);
    }
  }

  /** Looks every `every` ms, and reads nothing while no merge waits. Returns how to stop. allowed: false while nothing may start. */
  watch(every: number, allowed: () => boolean): () => void {
    const timer = setInterval(() => void this.look(allowed), every);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** Reads the base branch once and acts on what it says. Never throws. */
  async look(allowed: () => boolean = () => true): Promise<void> {
    const mayAct = () => !this.d.reload.draining && !this.d.reload.closing && allowed();
    if (this.looking || !mayAct()) return;
    this.looking = true;
    try {
      await this.judgeNewest(mayAct);
    } catch (e) {
      logError("engine", "main_watch", e);
    } finally {
      this.looking = false;
    }
  }

  /** mayAct is asked again after each slow call, since a reload or a halt can land during it. */
  private async judgeNewest(mayAct: () => boolean) {
    const { repo, forge } = this.d;
    if (!this.read().merges.some(isPending)) return;
    const branch = await this.watchedBranch();
    const pending = this.read().merges.filter(isPending);
    if (!pending.length || !mayAct()) return;

    const required = await this.requiredFor(pending, branch);
    if (!mayAct()) return;
    if (!required) return this.endWithoutResult("required checks unreadable", pending);
    if (!required.length) return this.endWithoutResult("no required checks", pending, true);

    const reading = await forge.branchChecks?.(repo, branch);
    if (!reading || !(await this.containsMerges(branch, reading.sha)) || !mayAct()) return;

    const { merges, judged } = this.read();
    // One recorded during the calls above may require other checks, so the next look starts with it.
    if (merges.filter(isPending).length !== pending.length) return;
    const onCommit = merges.filter((merge) => merge.judged || merge.seenOn === reading.sha);
    if (judged?.sha === reading.sha) return this.settle(reading.sha, judged.passed, onCommit);

    const commit = this.follow(reading.sha);
    const waitedToAppear = this.now() - commit.firstSeenAt >= APPEARS_WITHIN_MS;
    const states = required.map((name) => ({ name, state: stateOf(name, reading.checks) }));
    const unfinished = states.some(({ state }) => state === "pending" || (state === "missing" && !waitedToAppear));
    if (unfinished) return;
    if (states.every(({ state }) => state === "missing"))
      return this.endWithoutResult("no required check appeared", onCommit);

    const failed = states.filter(({ state }) => state === "fail").map(({ name }) => name);
    if (!failed.length) {
      log("engine", "main_passed", { branch, sha: reading.sha });
      return this.settle(reading.sha, true, onCommit);
    }
    const retries = Math.max(...pending.map((merge) => merge.checkRetries));
    const failedRuns = reading.checks.filter((check) => check.state === "fail" && failed.includes(check.name));
    if (commit.reruns < retries && (await this.rerun(reading.sha, failedRuns))) return;
    if (!mayAct()) return;
    await this.report({ branch, sha: reading.sha, checks: failed }, onCommit, mayAct);
  }

  /** The repo's base branch. Merges into any other branch are taken off the list. */
  private async watchedBranch(): Promise<string> {
    const branch = this.read().current?.branch ?? (await git.defaultBranch(this.d.repo));
    this.change((state) => {
      state.merges = state.merges.filter((merge) => merge.base === branch);
      if (state.branch !== branch) {
        state.lastGood = undefined;
        state.judged = undefined;
        state.reported = undefined;
      }
      state.branch = branch;
      state.current = { ...state.current, branch };
    });
    return branch;
  }

  /**
   * Every check the merges' lifecycles require. One that names none requires what GitHub does. Undefined when that's
   * needed and can't be read.
   */
  private async requiredFor(merges: WatchedMerge[], branch: string): Promise<string[] | undefined> {
    const named = merges.flatMap((merge) => merge.requiredChecks ?? []);
    if (merges.every((merge) => merge.requiredChecks)) return [...new Set(named)];
    const byGitHub = await this.requiredByGitHub(branch);
    if (!byGitHub && !named.length) return undefined;
    return [...new Set([...named, ...(byGitHub ?? [])])];
  }

  private async requiredByGitHub(branch: string): Promise<string[] | undefined> {
    const known = this.read().current?.requiredByGitHub;
    if (known !== undefined) return known ?? undefined;
    let required: string[] | undefined;
    try {
      required = await this.d.forge.required(this.d.repo, branch);
    } catch (e) {
      logError("engine", "main_watch", e);
    }
    this.change((state) => {
      state.current = { ...state.current, requiredByGitHub: required ?? null };
    });
    return required;
  }

  /**
   * Whether the commit has every merge that waits to be judged. Just after a merge, GitHub can still answer with the
   * commit from before it. A merge that still isn't there after APPEARS_WITHIN_MS was taken off the branch, say by a
   * force push, and is no longer watched.
   */
  private async containsMerges(branch: string, sha: string): Promise<boolean> {
    let fetched = false;
    for (const merge of this.read().merges.filter(isPending)) {
      if (merge.seenOn === sha) continue;
      const mergeCommit = merge.mergeCommit ?? (await this.mergeCommitOf(merge));
      // GitHub names no merge commit for a PR whose commits were pushed to the base. Then the PR's head is there.
      const commit = mergeCommit ?? merge.head;
      if (commit !== sha && !fetched) fetched = await git.fetchBranch(this.d.repo, branch);
      // After a fetch, a commit git hasn't got isn't on the branch, such as one a force push replaced before Orbit fetched it.
      const neverArrived = fetched && !(await this.hasCommit(commit));
      const contained = commit === sha || (neverArrived ? false : await this.isAncestor(commit, sha));
      if (contained) {
        this.changeMerge(merge, { mergeCommit, seenOn: sha });
        continue;
      }
      const gone = contained === false && this.now() - merge.mergedAt >= APPEARS_WITHIN_MS;
      if (!gone) return false;
      log("engine", "main_watch_merge_gone", { pr: merge.pr, sha }, merge.task);
      this.change((state) => {
        state.merges = state.merges.filter((seen) => keyOf(seen) !== keyOf(merge));
      });
    }
    // One may have been recorded during the calls above.
    const pending = this.read().merges.filter(isPending);
    return pending.length > 0 && pending.every((merge) => merge.seenOn === sha);
  }

  private async mergeCommitOf(merge: WatchedMerge): Promise<string | undefined> {
    const view = await this.d.forge.view(this.d.repo, merge.pr);
    if (!view) throw new Error(`Couldn't read ${merge.pr} from GitHub, so its merge commit isn't known yet.`);
    return view.mergeCommit;
  }

  private async hasCommit(commit: string): Promise<boolean> {
    const r = await $`git cat-file -e ${`${commit}^{commit}`}`.cwd(this.d.repo).quiet().nothrow();
    return r.exitCode === 0;
  }

  /** Undefined when git can't tell, such as when a commit isn't here yet. */
  private async isAncestor(commit: string, of: string): Promise<boolean | undefined> {
    const r = await $`git merge-base --is-ancestor ${commit} ${of}`.cwd(this.d.repo).quiet().nothrow();
    if (r.exitCode === 0) return true;
    return r.exitCode === 1 ? false : undefined;
  }

  /** The watch's record of this commit. A new one starts with no reruns used. */
  private follow(sha: string) {
    const known = this.read().current?.commit;
    if (known?.sha === sha) return known;
    const commit = { sha, firstSeenAt: this.now(), reruns: 0 };
    log("engine", "main_watch_commit", { sha });
    this.change((state) => {
      state.current = { ...state.current, commit };
    });
    return commit;
  }

  /** Returns false when the checks can't be rerun. True also when their workflow is still running, so the next look tries again. */
  private async rerun(sha: string, failed: BranchCheck[]): Promise<boolean> {
    const { forge, repo } = this.d;
    const checks = failed.map(({ name }) => name);
    const workflowRuns = failed.map(({ workflowRun }) => workflowRun).filter((run) => run !== undefined);
    const canRerun = workflowRuns.length === failed.length;
    if (!forge.rerunWorkflows || !canRerun) return false;
    const rerun = await forge.rerunWorkflows(repo, [...new Set(workflowRuns)]);
    if (rerun.result === "refused") {
      log("engine", "main_rerun_failed", { sha, checks, error: rerun.why });
      return false;
    }
    if (rerun.result === "started") {
      log("engine", "main_rerun", { sha, checks });
      // Saved even when a reload landed during the call, so the next Orbit doesn't rerun them once too often.
      this.change((state) => {
        const commit = state.current?.commit;
        if (commit?.sha === sha) commit.reruns++;
      });
    }
    return true;
  }

  /** Gets the breakage fixed and wakes the orchestrator, unless the open fix task is already for these checks. */
  private async report(
    found: Pick<MainBreakage, "branch" | "sha" | "checks">,
    merges: WatchedMerge[],
    mayAct: () => boolean,
  ) {
    const { reported, lastGood } = this.read();
    const open = await this.d.openFix();
    if (!mayAct()) return;
    const told = reported && open?.id === reported.fix ? reported.checks : [];
    log("engine", "main_broken", { base: found.branch, sha: found.sha, checks: found.checks });
    if (found.checks.every((name) => told.includes(name))) return this.settle(found.sha, false, merges);

    const breakage: MainBreakage = {
      ...found,
      merges: merges.map(({ task, pr }) => ({ task, pr })),
      ...(lastGood ? { lastGood } : {}),
    };
    const fix = await this.d.fixMain(breakage);
    // Nothing is saved as told yet, so the next Orbit tells it and reuses the fix task.
    if (!mayAct()) return;
    this.d.wakeOrchestrator(updateText(breakage, fix?.id));
    const checks = [...new Set([...told, ...found.checks])];
    this.settle(found.sha, false, merges, fix && { fix: fix.id, checks });
  }

  /** Saves the commit's result for the merges it has. One recorded since stays to be judged. */
  private settle(sha: string, passed: boolean, merges: WatchedMerge[], reported?: WatchState["reported"]) {
    const settled = new Set(merges.map(keyOf));
    this.change((state) => {
      state.judged = { sha, passed };
      if (reported) state.reported = reported;
      if (passed) {
        state.lastGood = sha;
        state.merges = state.merges.filter((merge) => !settled.has(keyOf(merge)));
        return;
      }
      for (const merge of state.merges) {
        if (settled.has(keyOf(merge))) merge.judged = true;
      }
    });
  }

  /**
   * These merges need no more readings, and there's nothing to say. With an earlier result on record they stay listed,
   * since a later breakage may be theirs. forget: no result can come, so they go.
   */
  private endWithoutResult(why: string, merges: WatchedMerge[], forget = false) {
    log("engine", "main_watch_ended", { why });
    const ended = new Set(merges.map(keyOf));
    this.change((state) => {
      if (forget || !state.judged) {
        state.merges = state.merges.filter((merge) => !ended.has(keyOf(merge)));
        return;
      }
      for (const merge of state.merges) {
        if (ended.has(keyOf(merge))) merge.judged = true;
      }
    });
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** A missing or damaged file counts as nothing watched. */
  private read(): WatchState {
    try {
      const saved = JSON.parse(readFileSync(mainWatchFile(this.d.repo), "utf8"));
      return Array.isArray(saved?.merges) ? saved : { merges: [] };
    } catch {
      return { merges: [] };
    }
  }

  private changeMerge(merge: MergedPr, fields: Partial<WatchedMerge>) {
    this.change((state) => {
      const saved = state.merges.find((seen) => keyOf(seen) === keyOf(merge));
      if (saved) Object.assign(saved, fields);
    });
  }

  /** Reads, changes and writes the file with nothing in between, so no other change is lost. */
  private change(edit: (state: WatchState) => void) {
    const file = mainWatchFile(this.d.repo);
    const state = this.read();
    edit(state);
    if (!state.merges.some(isPending)) state.current = undefined;
    if (!state.merges.length && !state.judged) return rmSync(file, { force: true });
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
    renameSync(tmp, file);
  }
}

/** "since the last good commit, abc123", or since when Orbit began to watch. */
export const sinceWhen = (lastGood?: string) =>
  lastGood
    ? `since the last good commit, ${lastGood}`
    : "since Orbit began watching, with no good commit on record yet";

function updateText({ branch, sha, checks, merges, lastGood }: MainBreakage, fixId?: string): string {
  const merged = merges.map(({ task, pr }) => `${task} (${pr})`).join(", ");
  const fix = fixId
    ? `${fixId} is the task to fix it.`
    : "Orbit couldn't create a task to fix it, so nothing is fixing it yet.";
  return `${branch} is broken: required ${failing(checks)} on its newest commit, ${sha}. Merged ${sinceWhen(lastGood)}: ${merged}. ${fix}`;
}
