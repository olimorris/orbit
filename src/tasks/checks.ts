// The done checks a worker runs with run_checks (ADR 0023). Kept in memory, so a reload forgets them.

import * as git from "./git.ts";

/** How long one run_checks call waits before it says the checks are still running. Under agents' tool-call timeouts. */
export const RUN_CHECKS_WAIT_MS = 45_000;

export type CheckResult = { cmd: string; ok: boolean; output: string };

/** tree: the worktree's files as the run started. */
type Run = { done: Promise<{ tree: string; ran: CheckResult[] }>; settled: boolean };

/** Each task's latest run_checks run. */
export class CheckRuns {
  private latest = new Map<string, Run>();

  constructor(private minutes?: number) {}

  /**
   * Waits up to `wait` ms for the task's run in flight, starting one if there's none. Returns its results, or undefined
   * when it's still going. It carries on either way.
   */
  async run(task: string, worktree: string, commands: string[], wait: number): Promise<CheckResult[] | undefined> {
    let run = this.latest.get(task);
    if (!run || run.settled) this.latest.set(task, (run = this.start(task, worktree, commands)));
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => late.resolve(undefined), wait);
    try {
      return (await Promise.race([run.done, late.promise]))?.ran;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The latest run's results, when it passed and the worktree's files are still as it found them. It waits for a run in
   * flight first, so two never run in one worktree.
   */
  async passed(task: string, worktree: string): Promise<{ tree: string; ran: CheckResult[] } | undefined> {
    const got = await this.latest.get(task)?.done.catch(() => undefined);
    if (!got || !got.ran.every((r) => r.ok)) return undefined;
    return got.tree === (await git.worktreeTree(worktree)) ? got : undefined;
  }

  forget(task: string) { this.latest.delete(task); }

  private start(task: string, worktree: string, commands: string[]): Run {
    const run = { settled: false } as Run;
    run.done = (async () => {
      const tree = await git.worktreeTree(worktree);
      const ran: CheckResult[] = [];
      for (const cmd of commands) ran.push({ cmd, ...(await git.runCheck(worktree, cmd, task, this.minutes)) });
      return { tree, ran };
    })().finally(() => { run.settled = true; });
    // A call that stopped waiting leaves nobody to hear a failure.
    run.done.catch(() => {});
    return run;
  }
}
