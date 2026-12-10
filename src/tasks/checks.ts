import { $ } from "bun";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../log.ts";
import { runCheck } from "./git.ts";

/** How many check runs go at once when config.json doesn't say. One, so two tasks never run two test suites side by side. */
export const CHECK_CONCURRENCY = 1;
/** How long a run_checks call waits before it says the checks are still running. Short, so no agent's tool call times out. */
export const WORKER_WAIT_MS = 45_000;

export type Ran = { cmd: string; ok: boolean; output: string };

/** A fixed number of places. take() waits for a free one, and the function it returns gives it back. */
export class Slots {
  private busy = 0;
  private waiting: (() => void)[] = [];
  constructor(readonly size: number) {}
  async take(): Promise<() => void> {
    if (this.busy < this.size) this.busy++;
    else await new Promise<void>((r) => this.waiting.push(r));
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.waiting.shift();
      if (next) next(); else this.busy--;
    };
  }
}

let indexes = 0;
/**
 * What a worktree holds, as one git tree: tracked and untracked files, without ignored ones. It's built in an index of
 * its own, so the worktree's index is never touched. Undefined when git can't read the worktree.
 */
export async function worktreeTree(cwd: string): Promise<string | undefined> {
  const index = join(tmpdir(), `ratchet-index-${process.pid}-${++indexes}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    await $`git read-tree HEAD`.cwd(cwd).env(env).quiet();
    await $`git add -A`.cwd(cwd).env(env).quiet();
    return (await $`git write-tree`.cwd(cwd).env(env).quiet().text()).trim() || undefined;
  } catch { return undefined; }
  finally { rmSync(index, { force: true }); }
}

/** What a passing run is good for: the worktree's files and the commands that ran on them. */
const stamp = async (cwd: string, commands: string[]) => {
  const tree = await worktreeTree(cwd);
  return tree && [tree, ...commands].join("\n");
};

/**
 * Every check Ratchet runs goes through here: the spec's, a build step's, the done checks at hand-in and a worker's
 * run_checks. Only `concurrency` run at once, across all tasks, so CPU doesn't grow with the number of workers. A worker's
 * passing run is remembered, and the hand-in skips the commands when the worktree hasn't changed since.
 */
export class Checks {
  private slots: Slots;
  /** A worker's run_checks that's still going, by task. A second call waits on it. */
  private live = new Map<string, Promise<string>>();
  /** The stamp of each task's last passing run_checks. */
  private passed = new Map<string, string>();

  constructor(private o: { minutes?: number; concurrency?: number; waitMs?: number } = {}) {
    this.slots = new Slots(o.concurrency ?? Infinity);
  }

  /** Runs the commands in order, each in a free slot. */
  async run(cwd: string, commands: string[], task?: string): Promise<Ran[]> {
    const ran: Ran[] = [];
    for (const cmd of commands) {
      const asked = Date.now();
      const free = await this.slots.take();
      const waited = Date.now() - asked;
      if (waited > 100) log("check", "waited", { command: cmd, ms: waited }, task);
      try { ran.push({ cmd, ...(await runCheck(cwd, cmd, task, this.o.minutes)) }); }
      finally { free(); }
    }
    return ran;
  }

  /** A worker's run_checks: starts a run, or waits on the one going. Says the checks are still running when they take longer than a tool call should. */
  async forWorker(task: string, cwd: string, commands: string[]): Promise<string> {
    if (!commands.length) return "This repo sets no checks (done.checks), so there's nothing to run. Hand in when you're done.";
    let run = this.live.get(task);
    if (!run) {
      run = this.workerRun(task, cwd, commands);
      this.live.set(task, run);
      const done = () => { if (this.live.get(task) === run) this.live.delete(task); };
      run.then(done, done);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), this.o.waitMs ?? WORKER_WAIT_MS); });
    try { return (await Promise.race([run, late])) ?? "The checks are still running. Call run_checks again to wait for the result."; }
    finally { clearTimeout(timer); }
  }

  private async workerRun(task: string, cwd: string, commands: string[]): Promise<string> {
    this.passed.delete(task);
    try {
      const before = await stamp(cwd, commands);
      const ran = await this.run(cwd, commands, task);
      const failed = ran.filter((r) => !r.ok);
      if (failed.length) return `${failed.length} of ${ran.length} checks failed.\n\n` + failed.map((r) => `\`${r.cmd}\` failed:\n${r.output}`).join("\n\n");
      // A file changed during the run means the run checked something else.
      if (before && before === (await stamp(cwd, commands))) this.passed.set(task, before);
      return `All ${ran.length} checks passed: ${ran.map((r) => "`" + r.cmd + "`").join(", ")}. Change nothing more and Ratchet won't run them again when you hand in.`;
    } catch (e) {
      return "Ratchet couldn't run the checks: " + (e instanceof Error ? e.message : String(e));
    }
  }

  /** Whether the task's last run_checks passed on exactly what the worktree holds now, with these commands. Asking uses it up. */
  async stillPassing(task: string, cwd: string, commands: string[]): Promise<boolean> {
    const was = this.passed.get(task);
    this.passed.delete(task);
    return !!was && was === (await stamp(cwd, commands));
  }
}
