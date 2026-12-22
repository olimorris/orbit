// The done checks a worker runs with run_checks (ADR 0023). Kept in memory, so a reload forgets them,
// and stops a run still going.

import * as git from "./git.ts";
import { Paused } from "./reload.ts";

/**
 * How long one run_checks call holds before it says the checks are still running. Claude Code's MCP tool-call timeout
 * is about 27.8 hours (1e8 ms), so 30 minutes is far under it. Codex stops a call at 60 seconds, so its sessions use
 * a shorter limit (toolCallWaitMs in src/acp/session.ts). See docs/findings.md, "MCP tool-call timeouts".
 */
export const RUN_CHECKS_WAIT_MS = 30 * 60_000;

export type CheckResult = { cmd: string; ok: boolean; output: string };

/** tree: the worktree's files as the run started. */
type Run = { done: Promise<{ tree: string; ran: CheckResult[] }>; settled: boolean };

/** Each task's latest run_checks run. */
export class CheckRuns {
  private latest = new Map<string, Run>();

  /** stop: aborted to stop every run (Reload.checkSignal). A stopped run rejects with its reason. */
  constructor(private minutes?: number, private stop?: AbortSignal) {}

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
   * flight first, so two never run in one worktree. A run a reload stopped is thrown on as Paused.
   */
  async passed(task: string, worktree: string): Promise<{ tree: string; ran: CheckResult[] } | undefined> {
    const got = await this.latest.get(task)?.done.catch((e) => { if (e instanceof Paused) throw e; return undefined; });
    if (!got || !got.ran.every((r) => r.ok)) return undefined;
    return got.tree === (await git.worktreeTree(worktree)) ? got : undefined;
  }

  forget(task: string) { this.latest.delete(task); }

  private start(task: string, worktree: string, commands: string[]): Run {
    const run = { settled: false } as Run;
    run.done = (async () => {
      const tree = await git.worktreeTree(worktree);
      const ran: CheckResult[] = [];
      for (const cmd of commands) ran.push({ cmd, ...(await git.runCheck(worktree, cmd, task, this.minutes, this.stop)) });
      return { tree, ran };
    })().finally(() => { run.settled = true; });
    // A call that stopped waiting leaves nobody to hear a failure.
    run.done.catch(() => {});
    return run;
  }
}
