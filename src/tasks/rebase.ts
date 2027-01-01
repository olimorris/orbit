// A worker-resolved rebase: a task's own commits replayed onto origin's branch, conflicts handed to its worker, then the checks.
import { $ } from "bun";
import * as git from "./git.ts";
import { isOwned } from "../guard/owned.ts";
import { log } from "../log.ts";
import type { Listener } from "./engine.ts";
import { ChecksStillFail, type Checked } from "./results/hand-in.ts";
import type { RebaseFlow, TurnMarks } from "./live.ts";
import type { Moves } from "./moves.ts";
import type { Reload } from "./reload.ts";
import type { Task, TaskStore } from "./store.ts";

/** The task file naming what a worker resolved in a rebase, until the checks pass. */
const UNCHECKED = "rebase.json";
/** The task file naming files outside the owned paths that a rebase resolved. They're part of the task's diff from then on. */
const RESOLVED = "resolved.json";
/** The task file there while a rebase runs, naming what was already uncommitted before it. */
const REBASING = "rebasing.json";

/** Most times a rebase can stop on a conflict before Orbit gives up. */
const MAX_CONFLICTS = 10;

/** A worker's turn in a rebase that outlived a reload, as it was saved. The rebase carries on from it. */
export type RebaseRejoin = RebaseFlow & TurnMarks;

/** One turn for the task's worker. */
export type RebaseTurn = {
  prompt: string;
  /** Files outside the owned paths this turn may change. */
  extra: string[];
  /** Where the turn sits in the rebase, saved with it so a reload can rejoin it. */
  flow: RebaseRejoin;
  /** The turn outlived a reload: nothing is sent, and the running turn is waited for. */
  joined: boolean;
};

/**
 * What the rebase asks of the task's worker. The engine supplies it.
 * A conflict turn is taken as it is: the rebase checks the worktree after it. A rebaseCheck turn is a build turn,
 * with the owned-paths check every build turn gets.
 */
export type RebaseWorker = {
  /** Gives the worker one turn and returns the summary it handed in. */
  turn(task: Task, turn: RebaseTurn): Promise<string>;
};

/** What a rebase asks of the reload: whether a worker can take a turn, and whether an error is a handover pausing it. */
export type RebaseReload = Pick<Reload, "noTurns" | "handedOver">;

export type RebaseDeps = {
  store: TaskStore;
  moves: Pick<Moves, "change">;
  on: Pick<Listener, "notice" | "thread">;
  worker: RebaseWorker;
  /** Keeps the files that match owned.alsoEditable, adding them to the task's owned paths. Returns the rest. */
  widen(task: Task, files: string[]): Promise<string[]>;
  /** The done checks and the commit of the worker's changes (HandIns). extra: files outside the owned paths they allow. */
  checks: {
    run(task: Task, extra: string[]): Promise<Checked>;
    commit(task: Task, extra: string[]): Promise<unknown>;
  };
  reload: RebaseReload;
  /** Most fix turns after the checks fail. */
  maxRounds: number;
};

/**
 * Rebases a task's own commits onto origin's branch. A conflict in any file goes to the worker to resolve, and Orbit
 * carries the rebase on. Then the checks run, and the worker fixes what fails. A failure leaves the branch as it was and
 * throws, so the task blocks. It owns rebase.json, resolved.json and rebasing.json.
 */
export class Rebase {
  constructor(private d: RebaseDeps) {}

  /** Files outside the owned paths that a rebase had to resolve. The owned-paths check lets them through. */
  async resolvedOutside(task: Task): Promise<string[]> {
    return JSON.parse((await this.d.store.read(task.id, RESOLVED)) || "[]");
  }

  /** The files the worker resolved in a rebase whose checks haven't passed yet. Empty when none are waiting. */
  async unchecked(task: Task): Promise<string[]> {
    return JSON.parse((await this.d.store.read(task.id, UNCHECKED)) || "[]");
  }

  /**
   * Whether the task's branch has everything its PR branch has on origin, so a rebase and push lose nothing. If not, the
   * thread says why.
   */
  async originKept(task: Task): Promise<boolean> {
    const wt = task.worktree!,
      branch = task.branch!;
    const pushed = await git.remoteHead(wt, branch);
    const head = await git.headSha(wt);
    if (!pushed || !head || pushed === head) return true;
    const contains = async (a: string, b: string) =>
      (await $`git merge-base --is-ancestor ${a} ${b}`.cwd(wt).quiet().nothrow()).exitCode === 0;
    await $`git fetch -q --refmap= origin ${branch}`.cwd(wt).quiet().nothrow();
    if (await contains(pushed, head)) return true;
    this.d.on.thread?.(
      task.id,
      `${branch} on origin has commits the task's branch lacks, so Orbit didn't rebase the PR or push to it. It stays as it was.`,
      task.stage,
    );
    return false;
  }

  /** Commits the worker's changes before the PR opens or updates. A rebase a closed Orbit left part way is dropped first. */
  async commit(task: Task) {
    // With a PR open, only one Orbit started.
    if (!task.pr || (await this.d.store.read(task.id, REBASING))) await this.drop(task);
    await this.d.checks.commit(task, await this.unchecked(task));
  }

  /**
   * Before the PR opens: rebases onto origin's branch, then runs the checks a rebase owes. False when origin's branch
   * couldn't be fetched, so nothing was rebased.
   */
  async onto(task: Task, branch: string, rejoin?: RebaseRejoin): Promise<boolean> {
    const rebased = rejoin?.then === "rebaseCheck" || (await this.replay(task, branch, rejoin));
    await this.checks(task, rejoin);
    return rebased;
  }

  /**
   * An open PR's branch: commits the worker's changes, rebases onto origin's branch, runs the checks and pushes.
   * Returns the new head, or undefined when origin's branch couldn't be fetched.
   */
  async update(task: Task, branch: string, rejoin?: RebaseRejoin): Promise<string | undefined> {
    if (!rejoin) {
      await this.drop(task);
      await this.d.checks.commit(task, await this.unchecked(task));
    }
    if (rejoin?.then !== "rebaseCheck" && !(await this.replay(task, branch, rejoin))) return undefined;
    await this.checks(task, rejoin);
    await git.push(task.worktree!, task.branch!);
    return await git.headSha(task.worktree!);
  }

  /**
   * A build that's sent back or retried: commits the worker's changes and rebases onto origin's branch, then runs the
   * checks a rebase owes. With a PR open, the rewritten branch is pushed too, so the merge can still update it. A PR
   * branch with commits the task lacks isn't rebased.
   */
  async beforeBuild(task: Task, branch: string, rejoin?: RebaseRejoin) {
    // The base before the rebase, which changes it on the task.
    const wt = task.worktree!,
      from = task.base;
    if (!rejoin) {
      await this.drop(task);
      // A rebase whose checks never passed rewrote the branch itself, so origin's different commits are the old ones.
      if (task.pr && !(await this.unchecked(task)).length && !(await this.originKept(task))) return;
      await this.d.checks.commit(task, await this.unchecked(task));
    }
    await this.onto(task, branch, rejoin);
    if (!task.pr || (!rejoin && task.base === from) || !(await git.remoteHead(wt, task.branch!))) return;
    await git.push(wt, task.branch!);
    // The PR changed, so what the gate saw about it is stale.
    await this.d.moves.change(task, { gate: undefined });
  }

  /**
   * After a rebase the worker had to resolve, runs the checks. Failures go back to the worker, at most maxRounds times.
   * These turns aren't the task's rounds or send-backs. Nothing runs when no checks are owed.
   */
  async checks(task: Task, rejoin?: RebaseRejoin) {
    const extra = await this.unchecked(task);
    if (!extra.length) return;
    let from = 0;
    if (rejoin?.then === "rebaseCheck") {
      await this.d.worker.turn(task, { prompt: "", extra: rejoin.extra ?? [], flow: rejoin, joined: true });
      from = rejoin.round + 1;
    }
    for (let round = from; ; round++) {
      const { problems, refused } = await this.d.checks.run(task, extra);
      await this.d.checks.commit(task, extra);
      if (!problems.length) break;
      if (round >= this.d.maxRounds)
        throw new ChecksStillFail(
          `Checks still fail after rebasing ${task.branch} and ${this.d.maxRounds} fix rounds:\n${problems.join("\n\n")}`,
          refused,
        );
      const prompt =
        "Orbit rebased your branch, and its checks now fail. Fix these. Don't run git: Orbit commits for you. Finish with submit_build:\n\n" +
        problems.join("\n\n");
      await this.d.worker.turn(task, { prompt, extra, flow: { then: "rebaseCheck", round }, joined: false });
    }
    await this.d.store.write(task.id, UNCHECKED, "[]");
  }

  /**
   * Replays the task's own commits onto origin's branch. The worker resolves each conflict. If that fails, the rebase is
   * aborted and this throws, with the branch as it was. False when there was nothing to rebase onto.
   */
  private async replay(task: Task, branch: string, rejoin?: RebaseRejoin): Promise<boolean> {
    const wt = task.worktree!;
    const onto = "origin/" + branch;
    const at = rejoin?.then === "conflict" ? rejoin : undefined;
    // Without origin's base branch there's nothing to rebase onto. The PR opens as it is, and GitHub says what's wrong.
    if (!at && !(await git.fetchBranch(wt, branch))) {
      log("engine", "rebase_skipped", { onto, why: "fetch failed" }, task.id);
      this.d.on.notice(
        `${task.id}'s branch wasn't rebased onto ${onto}, because fetching it failed. Its PR may conflict or include stale history, and GitHub will show it. Check the PR before you merge it.`,
        "bad",
      );
      return false;
    }
    const resolved = new Set(await this.unchecked(task));
    // The base hasn't moved, so git has nothing to replay.
    const still = !at && (await git.revParse(wt, onto)) === task.base && (await git.sitsOn(wt, task.base));
    if (!at && !still) await this.d.store.write(task.id, REBASING, JSON.stringify(await git.dirtyFiles(wt)));
    try {
      let r = at ? { conflicts: at.files } : still ? { conflicts: [] } : await git.rebaseOnto(wt, onto, task.base!);
      for (let round = at?.round ?? 0; r.conflicts.length; round++) {
        if (round >= MAX_CONFLICTS)
          throw new Error(
            `Rebasing ${task.branch} onto ${onto} kept conflicting in ${r.conflicts.join(", ")}. Orbit left the branch as it was.`,
          );
        log("engine", "rebase_conflict", { onto, files: r.conflicts }, task.id);
        for (const f of r.conflicts) resolved.add(f);
        // Kept on disk until the checks pass, so a retry or a reload still runs them. Written before the rebase can finish.
        await this.d.store.write(task.id, UNCHECKED, JSON.stringify([...resolved]));
        // No worker can take a turn now. The task blocks, so the next Orbit doesn't run the rebase again by itself.
        const rejoined = at && round === at.round ? at : undefined;
        if (this.d.reload.noTurns(!!rejoined))
          throw new Error(
            `Rebasing ${task.branch} onto ${onto} conflicts in ${r.conflicts.join(", ")}, and Orbit was stopping, so no worker could resolve it. Orbit left the branch as it was.`,
          );
        const edited = await this.resolve(task, onto, r.conflicts, round, rejoined);
        const left = await git.withMarkers(wt, r.conflicts);
        if (left.length)
          throw new Error(
            `The worker left conflict markers in ${left.join(", ")} while rebasing onto ${onto}. Orbit left the branch as it was. Retry, or resolve it by hand.`,
          );
        r = await git.rebaseContinue(wt, [...new Set([...r.conflicts, ...edited])]);
      }
    } catch (e) {
      if (!this.d.reload.handedOver(e)) await this.drop(task);
      throw e;
    }
    await this.d.store.write(task.id, REBASING, "");
    const owned = await this.owned(task);
    const outside = [...resolved].filter((f) => !isOwned(wt, f, owned));
    if (outside.length)
      await this.d.store.write(
        task.id,
        RESOLVED,
        JSON.stringify([...new Set([...(await this.resolvedOutside(task)), ...outside])]),
      );
    const base = still ? task.base! : await git.revParse(wt, onto);
    await this.d.moves.change(task, { base });
    log("engine", "rebased", { onto, base: base.slice(0, 7) }, task.id);
    return true;
  }

  /** The task's owned paths as they're saved now. A file renamed on main can change them during a worker's turn. */
  private async owned(task: Task): Promise<string[]> {
    return (await this.d.store.load(task.id))?.owned ?? task.owned;
  }

  /** Aborts an unfinished rebase and removes what it left behind, such as a new file the worker made, which an abort keeps. */
  private async drop(task: Task) {
    const wt = task.worktree!;
    await git.rebaseAbort(wt);
    const before = await this.d.store.read(task.id, REBASING);
    if (!before) return;
    const had = new Set<string>(JSON.parse(before));
    await git.revertPaths(
      wt,
      (await git.dirtyFiles(wt)).filter((f) => !had.has(f)),
    );
    await this.d.store.write(task.id, REBASING, "");
  }

  /**
   * The worker resolves the conflict markers of a stopped rebase. Returns the other files it changed that it may, to go
   * into the same commit. Changes anywhere else are put back.
   */
  private async resolve(
    task: Task,
    onto: string,
    files: string[],
    round: number,
    rejoined?: Extract<RebaseRejoin, { then: "conflict" }>,
  ): Promise<string[]> {
    const wt = task.worktree!;
    // The replayed commit's own changes are already dirty, so only what's new is the worker's doing.
    const now = rejoined ? { head: undefined, dirty: rejoined.dirty } : await git.headAndDirty(wt);
    const dirty = new Set(now.dirty);
    const before = rejoined ? rejoined.codex : { head: now.head, pushed: await git.remoteHead(wt, task.branch!) };
    const prompt = `Orbit is rebasing your branch onto ${onto} ${task.stage === "build" ? "before you carry on" : task.pr ? "so its PR can merge" : "to open the PR"}. Other changes landed there, so these files have conflict markers: ${files.join(", ")}.\n\nResolve them in place: keep the intent of both sides, and remove every <<<<<<<, ======= and >>>>>>> line. Edit the files only. Never run \`git rebase\`, \`git merge\`, \`git reset\` or \`git checkout\`: Orbit carries the rebase on. Finish with submit_build.`;
    await this.d.worker.turn(task, {
      prompt,
      extra: files,
      flow: { then: "conflict", onto, files, dirty: [...dirty], round, codex: before },
      joined: !!rejoined,
    });
    // Ending the rebase moves HEAD by itself, so then only a push is checked, and the note says what really happened.
    const ended = !(await git.rebasing(wt));
    const left = before
      ? await git.unmoved(wt, task.branch!, ended ? { pushed: before.pushed } : before, task.id)
      : await git.dirtyFiles(wt);
    if (ended)
      throw new Error(
        `The worker ended the rebase of ${task.branch} onto ${onto}, so Orbit couldn't carry it on. Retry, or resolve it by hand.`,
      );
    let owned = await this.owned(task);
    const allowed = (f: string) => isOwned(wt, f, owned) || files.includes(f);
    const outside = await this.d.widen(
      task,
      left.filter((f) => !dirty.has(f) && !allowed(f)),
    );
    // widen may have added to them.
    owned = await this.owned(task);
    if (outside.length) {
      await git.revertPaths(wt, outside);
      log("engine", "reverted_outside_owned", { files: outside, owned }, task.id);
    }
    return (await git.unstagedFiles(wt)).filter(allowed);
  }
}
