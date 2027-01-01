// The trigger that runs a saved prompt after a number of merged PRs (ADR 0089). GitHub says which PRs merged, and each
// prompt's count is worked out again at every look, so nothing missed while Orbit was closed is lost.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../config/change.ts";
import { log, logError } from "../log.ts";
import type { Forge, MergedPull } from "../merge/forge.ts";
import * as git from "./git.ts";
import type { Reload } from "./reload.ts";
import { lastRunRecord, listSavedPrompts, savedPromptsDir, type SavedPrompt } from "./saved-prompts.ts";
import type { Task } from "./store.ts";

/** How often GitHub is asked while a saved prompt has this trigger. */
const LOOK_EVERY_MS = 60_000;

/** What counts toward a saved prompt's next run. */
type MergeCount = {
  /** PRs merged after this count: when the trigger was saved, or when the last run started. */
  since: string;
  /** The last run when the count began. Another one on record means a run has started, so the count begins again. */
  lastRun?: string;
  /** The PRs counted at the last look, by number. */
  prs: number[];
  /** The PRs of the count before this one. They never count again, even when this machine's clock is behind GitHub's. */
  earlierPrs: number[];
};

const countFile = (repo: string, name: string) => join(repo, savedPromptsDir, `${name}.merged-prs.json`);
const taskPrsFile = (repo: string, name: string) => join(repo, savedPromptsDir, `${name}.task-prs.json`);

/** Undefined when there's no such file. Throws on one that can't be read. */
function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return undefined;
    throw e;
  }
}
const writeJson = (file: string, value: unknown) => replaceFile(file, JSON.stringify(value, null, 2) + "\n");

// The count

/** Starts a saved prompt's count at none, from now. */
export function restartMergeCount(repo: string, name: string): MergeCount {
  const count: MergeCount = {
    since: new Date().toISOString(),
    lastRun: lastRunRecord(repo, name)?.id,
    prs: [],
    earlierPrs: readJson<MergeCount>(countFile(repo, name))?.prs ?? [],
  };
  writeJson(countFile(repo, name), count);
  return count;
}

export const removeMergeCount = (repo: string, name: string) => rmSync(countFile(repo, name), { force: true });

/**
 * The count as it stands. A run that started since the last look begins it again, whoever started it. The run's own
 * record says so, so no crash can leave a run started and its count still full. Undefined when none has begun.
 */
function mergeCount(repo: string, name: string): MergeCount | undefined {
  const count = readJson<MergeCount>(countFile(repo, name));
  const run = lastRunRecord(repo, name);
  if (!count || !run || run.id === count.lastRun) return count;
  return { since: run.startedAt, lastRun: run.id, prs: [], earlierPrs: count.prs };
}

/** How many more PRs must merge before this saved prompt runs, as of the last look. 0 when its run is due. */
export function mergedPrsLeft(repo: string, { name, runEveryMergedPrs = 0 }: SavedPrompt): number {
  const counted = mergeCount(repo, name)?.prs.length ?? 0;
  return Math.max(0, runEveryMergedPrs - counted);
}

// The PRs of a saved prompt's own tasks

const prNumber = (url: string) => Number(/\/(\d+)\/?$/.exec(url)?.[1]);

/** Keeps the PR of a saved prompt's task, for when the task is pruned. Called at each save of a task, so a failure is only logged. */
export function recordTaskPr(repo: string, { id, pr, savedPromptRun }: Task) {
  if (!savedPromptRun || !pr) return;
  const file = taskPrsFile(repo, savedPromptRun.name);
  try {
    const urls = readJson<string[]>(file) ?? [];
    if (!urls.includes(pr)) writeJson(file, [...urls, pr]);
  } catch (e) {
    logError("engine", "record_task_pr", e, id);
  }
}

export const removeTaskPrs = (repo: string, name: string) => rmSync(taskPrsFile(repo, name), { force: true });

// The trigger

/** Whether Release Please opened it. */
const isRelease = ({ head, labels }: MergedPull) =>
  head.startsWith("release-please--") || labels.some((label) => label.startsWith("autorelease:"));

type Deps = {
  repo: string;
  forge: Pick<Forge, "mergedPulls">;
  reload: Pick<Reload, "draining" | "closing">;
  /**
   * Starts a run unless the saved prompt is paused or its last run isn't over. Returns whether it started. why: what the
   * chat says set it off. Undefined while nothing can start one.
   */
  startRun(): ((name: string, why: string) => boolean) | undefined;
};

export class MergedPrTrigger {
  private looking = false;

  constructor(private d: Deps) {}

  /** Looks now, and then every minute. Returns how to stop. allowed: false while nothing may start. */
  watch(allowed: () => boolean): () => void {
    let isStopped = false;
    const look = () => void this.look(() => !isStopped && allowed());
    const timer = setInterval(look, LOOK_EVERY_MS);
    timer.unref?.();
    look();
    return () => {
      isStopped = true;
      clearInterval(timer);
    };
  }

  /** Counts the merged PRs once, and runs each saved prompt that has reached its number. Never throws. */
  async look(allowed: () => boolean = () => true): Promise<void> {
    const mayAct = () => !this.d.reload.draining && !this.d.reload.closing && allowed();
    if (this.looking || !mayAct()) return;
    this.looking = true;
    try {
      await this.countAndRun(mayAct);
    } catch (e) {
      logError("engine", "merged_pr_trigger", e);
    } finally {
      this.looking = false;
    }
  }

  /** mayAct is asked again after each slow call, since a reload or a halt can land during it. */
  private async countAndRun(mayAct: () => boolean) {
    const { repo, forge } = this.d;
    if (!forge.mergedPulls || !this.d.startRun()) return;
    const starts = this.triggered().flatMap(({ name }) => this.countStart(name) ?? []);
    if (!starts.length) return;
    const branch = await git.defaultBranch(repo);
    if (!mayAct()) return;
    const merged = await forge.mergedPulls(repo, branch, Math.min(...starts));
    if (!merged) return log("engine", "merged_prs_unread", { branch });
    if (!mayAct()) return;
    // Read again, as one can be changed, run or deleted during the calls above. Nothing below waits.
    for (const saved of this.triggered()) this.runIfDue(saved, merged, branch);
  }

  private triggered(): SavedPrompt[] {
    return listSavedPrompts(this.d.repo).prompts.filter((saved) => saved.runEveryMergedPrs !== undefined);
  }

  /** When the saved prompt's count began, in ms. A trigger written into its file by hand begins one now. Undefined when its files can't be read. */
  private countStart(name: string): number | undefined {
    try {
      const { since } = mergeCount(this.d.repo, name) ?? restartMergeCount(this.d.repo, name);
      return Date.parse(since);
    } catch (e) {
      logError("engine", "read_merge_count", e);
      return undefined;
    }
  }

  /** The count is saved before the run starts, so the PRs that set it off are on record as used. */
  private runIfDue({ name, runEveryMergedPrs }: SavedPrompt, merged: MergedPull[], branch: string) {
    const { repo } = this.d;
    try {
      const count = mergeCount(repo, name);
      // Its trigger was added during the look.
      if (!count) return;
      const ownPrs = (readJson<string[]>(taskPrsFile(repo, name)) ?? []).map(prNumber);
      const uncounted = new Set([...ownPrs, ...count.earlierPrs]);
      const counts = (pull: MergedPull) =>
        pull.mergedAt > Date.parse(count.since) && !isRelease(pull) && !uncounted.has(pull.number);
      const prs = merged.filter(counts).map((pull) => pull.number);
      writeJson(countFile(repo, name), { ...count, prs });
      if (prs.length < runEveryMergedPrs!) return;
      const merges = prs.length === 1 ? "1 PR has" : `${prs.length} PRs have`;
      const isStarted = this.d.startRun()?.(name, `${merges} merged into ${branch}`);
      if (isStarted) log("engine", "merged_pr_trigger_ran", { name, prs });
    } catch (e) {
      logError("engine", "merged_pr_trigger", e);
    }
  }
}
