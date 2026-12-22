import { $ } from "bun";
import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { log } from "../log.ts";
import * as git from "../tasks/git.ts";

export type SkipReason = "no remote" | "other branch" | "diverged" | "fetch failed" | "merge failed";
/** A stash left behind because your changes conflicted when Orbit put them back. */
export type Kept = { ref: string; sha: string; message: string; files: string[] };
/** Roadmap files left with conflict markers, which you resolve. */
export type Synced = ({ moved: true; files: string[]; renames: git.Rename[] } | { moved: false; skipped?: SkipReason }) & { kept?: Kept; marked?: string[] };

/** The src/ folder of the Orbit that's running. */
export const SOURCE = join(import.meta.dir, "..");

/**
 * Brings your local copy of a merged PR's base branch up to origin. It only fast-forwards the checked-out branch.
 * Changes to tracked files are stashed first and put back after. When it skips, the repo stays as it was, and the log
 * says why.
 */
export async function syncBase(repo: string, base: string, task?: string, roadmap?: string): Promise<Synced> {
  const skip = (reason: SkipReason, error?: string): Synced => {
    log("engine", "base_sync_skipped", { base, reason, ...(error ? { error } : {}) }, task);
    return { moved: false, skipped: reason };
  };
  if (!(await git.hasRemote(repo))) return skip("no remote");
  // The slow part comes first, so a checkout or an edit you make during it is seen by the checks below.
  if (!(await git.fetchBranch(repo, base))) return skip("fetch failed");
  if ((await git.currentBranch(repo)) !== base) return skip("other branch");

  const forward = async (): Promise<Synced> => {
    const r = await git.fastForward(repo, base);
    if ("skipped" in r) return skip(r.skipped, r.error);
    // Already there, such as when you updated it yourself.
    if (r.from === r.to) return { moved: false };
    log("engine", "base_synced", { base, from: r.from, to: r.to }, task);
    return { moved: true, files: r.files, renames: r.renames };
  };
  if (!(await git.trackedChanges(repo))) return forward();
  // Nothing to update, so your files aren't touched.
  if ((await git.revParse(repo, "HEAD")) === (await git.revParse(repo, `refs/remotes/origin/${base}`))) return { moved: false };
  if (await git.midOperation(repo)) return skip("merge failed", "a merge, cherry-pick or revert is in progress");

  const message = `orbit: your changes, set aside to update ${base} (${[task, Date.now()].filter(Boolean).join(" ")})`;
  const stash = await git.stashTracked(repo, message);
  if (stash.error) return skip("merge failed", stash.error);
  if (!stash.sha) return forward();
  let synced: Synced;
  let back: Awaited<ReturnType<typeof git.restoreStash>>;
  try {
    synced = await forward();
  } finally {
    back = await git.restoreStash(repo, stash.sha, roadmap);
    if (back.kept) log("engine", "base_sync_stash_kept", { base, ref: back.kept, message, files: back.files }, task);
  }
  return { ...synced, ...(back.kept ? { kept: { ref: back.kept, sha: stash.sha, message, files: back.files ?? [] } } : {}), ...(back.marked?.length ? { marked: back.marked } : {}) };
}

/** Whether any of these files, named from the repo's top folder, is under the running Orbit's src/. */
export async function changedSource(repo: string, files: string[], source = SOURCE): Promise<boolean> {
  const top = (await $`git rev-parse --show-toplevel`.cwd(repo).quiet().text()).trim();
  const dir = relative(realpathSync(top), realpathSync(source)).split(sep).join("/");
  if (!dir || dir === ".." || dir.startsWith("../")) return false;
  return files.some((f) => f.startsWith(dir + "/"));
}
