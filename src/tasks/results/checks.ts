// The done checks a worker runs with run_checks (ADR 0023). Kept in memory, so a reload forgets them,
// and stops a run still going. Only the reload after a config change hands on the ones still of use (ADR 0079).

import * as git from "../git.ts";
import { Paused, type CheckSet } from "../reload.ts";
import type { Short } from "../../machine.ts";

/**
 * How long one run_checks call holds before it says the checks are still running. An agent that ends a call sooner has
 * a shorter limit (toolCallWaitMs in src/acp/session.ts), and the call answers at that.
 */
export const RUN_CHECKS_WAIT_MS = 30 * 60_000;

export type CheckResult = { cmd: string } & git.CheckRun;

/** tree: the worktree's files as the run started. */
export type Result = { tree: string; ran: CheckResult[] };

/** A run the next Orbit takes over. owed: no call has had its result yet. */
export type HandedOn = Result & { owed: boolean };

/** result: set once the run ends without an error. owed: the last call on it ended with no result, so the next one gets it. */
type Run = { done: Promise<Result>; settled: boolean; owed: boolean; result?: Result };

/**
 * A worker's run_checks calls. open: held here now. left: how many of those the agent has given up on. got: answered
 * with results, and not yet heard of from the agent.
 */
type Calls = { open: number; left: number; got: number };

/** Each task's latest run_checks run. */
export class CheckRuns {
  private latest = new Map<string, Run>();
  private calls = new Map<string, Calls>();
  /**
   * The files each task's last run started with, and whether they changed since a call last got a result. Apart from
   * latest, so it outlives forget: the same worker can carry on after a hand-in.
   */
  private files = new Map<string, { tree: string; changed: boolean }>();

  /**
   * stop: aborted to stop every run (Reload.checkSignal). A stopped run rejects with its reason.
   * onWait: told when a task's check waits for the machine, and when that ends (git.runCheck).
   * build: what the task's checks may write, for the sandbox.
   * set: registers a run as one set of checks, so a reload after a config change waits for the whole of it.
   */
  constructor(
    private minutes?: number,
    private stop?: AbortSignal,
    private onWait?: (task: string, what: Short | undefined) => Promise<void>,
    private build?: (task: string) => Promise<git.CheckBuild | undefined>,
    private set?: (task: string) => CheckSet,
  ) {}

  /**
   * Waits up to `wait` ms for the task's run in flight, starting one if there's none. Returns its results, or undefined
   * when it's still going. It carries on either way. A run that ended between two calls answers the second, unless the
   * worktree's files have changed since it started.
   */
  async run(task: string, worktree: string, commands: string[], wait: number): Promise<CheckResult[] | undefined> {
    const calls = this.calls.get(task) ?? { open: 0, left: 0, got: 0 };
    this.calls.set(task, calls);
    calls.open++;
    const late = Promise.withResolvers<undefined>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let got: Result | undefined;
    try {
      const run = await this.current(task, worktree, commands);
      run.owed = false;
      timer = setTimeout(() => late.resolve(undefined), wait);
      got = await Promise.race([run.done, late.promise]);
      if (!got) run.owed = true;
      return got?.ran;
    } finally {
      clearTimeout(timer);
      calls.open--;
      if (calls.left) calls.left--;
      else if (got) calls.got++;
    }
  }

  /**
   * A run_checks call ended on the agent's side. Says whether it got a finished run's results. One that didn't was told
   * the run was still going, was given up on by the agent, or was refused while Orbit reloaded. A call replayed after a
   * reload didn't either, since this Orbit never answered it.
   */
  gotResults(task: string): boolean {
    const calls = this.calls.get(task);
    if (calls?.got) {
      calls.got--;
      return true;
    }
    if (calls && calls.open > calls.left) calls.left++;
    const run = this.latest.get(task);
    if (run && !run.settled) run.owed = true;
    return false;
  }

  /** A new worker session starts, so it never reports the last one's calls. */
  forgetCalls(task: string) {
    this.calls.delete(task);
  }

  /**
   * Whether the worktree's files changed between runs since the last call that got results, however they changed. It
   * says so once, so ask only for a call that got results.
   */
  changed(task: string): boolean {
    const files = this.files.get(task);
    if (!files?.changed) return false;
    files.changed = false;
    return true;
  }

  /**
   * The latest run's results, when it passed and the worktree's files are still as it found them. It waits for a run in
   * flight first, so two never run in one worktree. A run a reload stopped is thrown on as Paused.
   */
  async passed(task: string, worktree: string): Promise<{ tree: string; ran: CheckResult[] } | undefined> {
    const got = await this.latest.get(task)?.done.catch((e) => {
      if (e instanceof Paused) throw e;
      return undefined;
    });
    if (!got || !got.ran.every((r) => r.ok)) return undefined;
    return got.tree === (await git.worktreeTree(worktree)) ? got : undefined;
  }

  forget(task: string) {
    this.latest.delete(task);
    this.calls.delete(task);
  }

  /** Each task's latest run that the next Orbit has a use for: it passed, so a hand-in can reuse it, or its result is still owed to a call. */
  toHandOn(): [task: string, run: HandedOn][] {
    return [...this.latest].flatMap(([task, { result, owed }]) =>
      result && (owed || result.ran.every((r) => r.ok)) ? [[task, { ...result, owed }] as [string, HandedOn]] : [],
    );
  }

  /** Puts back a run the last Orbit handed on. The next run_checks call gets its result if it's owed, and starts a new run if not. */
  restore(task: string, { owed, ...result }: HandedOn) {
    this.latest.set(task, { done: Promise.resolve(result), settled: true, owed, result });
  }

  /** The run a call waits on: the one in flight, one whose result nobody got, or a new one. */
  private async current(task: string, worktree: string, commands: string[]): Promise<Run> {
    const last = this.latest.get(task);
    if (last && !last.settled) return last;
    if (last?.owed && last.result && last.result.tree === (await git.worktreeTree(worktree))) return last;
    // Another call may have started one while the files were compared.
    const now = this.latest.get(task);
    if (now && now !== last) return now;
    const run = this.start(task, worktree, commands);
    this.latest.set(task, run);
    return run;
  }

  private start(task: string, worktree: string, commands: string[]): Run {
    const run = { settled: false, owed: false } as Run;
    const set = this.set?.(task);
    run.done = (async () => {
      const tree = await git.worktreeTree(worktree);
      const was = this.files.get(task);
      this.files.set(task, { tree, changed: !!was && (was.changed || was.tree !== tree) });
      const build = await this.build?.(task);
      const ran: CheckResult[] = [];
      for (const cmd of commands)
        ran.push({
          cmd,
          ...(await git.runCheck(
            worktree,
            cmd,
            task,
            this.minutes,
            this.stop,
            async (what) => this.onWait?.(task, what),
            build,
            set,
          )),
        });
      return (run.result = { tree, ran });
    })().finally(() => {
      run.settled = true;
      set?.end();
    });
    // A call that stopped waiting leaves nobody to hear a failure.
    run.done.catch(() => {});
    return run;
  }
}
