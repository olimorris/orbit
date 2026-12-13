import { rm } from "node:fs/promises";
import { git } from "./git.ts";
import { prepareRepo } from "./repo.ts";
import { ROOT } from "./run-env.ts";
import { scoreTree } from "./score.ts";
import type { Task } from "./tasks.ts";

export type Verified = { id: string; failsAtParent: boolean; passesAtMerge: boolean; parentTail: string; mergeTail: string };

const tail = (s: string) => s.split("\n").slice(-6).join("\n");

/**
 * Checks one task without a model: its hidden tests must fail at the parent commit and pass at the merge commit. Uses a
 * fresh temp repo like a run does, then moves it to the merge commit.
 */
export async function verifyTask(task: Task, source = ROOT): Promise<Verified> {
  const run = await prepareRepo(task, `rb-v${task.id.slice(0, 8)}-${Math.random().toString(36).slice(2, 6)}`, source);
  try {
    const atParent = await scoreTree(task, run.repo);
    await git(run.repo, "checkout", "-q", "-f", "--detach", "HEAD");
    await git(run.repo, "fetch", "-q", "--depth", "1", source, task.merge);
    await git(run.repo, "checkout", "-q", "-f", "FETCH_HEAD");
    const atMerge = await scoreTree(task, run.repo);
    return { id: task.id, failsAtParent: !atParent.resolved, passesAtMerge: atMerge.resolved, parentTail: tail(atParent.output), mergeTail: tail(atMerge.output) };
  } finally {
    await rm(run.dir, { recursive: true, force: true });
  }
}
