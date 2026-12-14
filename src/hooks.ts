import { closeSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log, logError } from "./log.ts";

export type HookEvent = "postMerge" | "taskDone" | "taskBlocked" | "worktreeSetup";

/** What a hook hears about, each set as an environment variable when it applies. */
export type HookVars = { task: string; title?: string; branch?: string; pr?: string; base?: string; sha?: string; note?: string };

const NAMES: Record<keyof HookVars, string> = {
  task: "ORBIT_TASK", title: "ORBIT_TITLE", branch: "ORBIT_BRANCH", pr: "ORBIT_PR", base: "ORBIT_BASE", sha: "ORBIT_SHA", note: "ORBIT_NOTE",
};
/** The old product's names for the same variables, set too for one release. They go in a later release. */
const legacy = (name: string) => name.replace(/^ORBIT_/, "RATCHET_");
/** The most output read back from a hook. Only its end is shown and logged. */
const READ = 16_000;

function envFor(event: HookEvent, vars: HookVars) {
  const env: Record<string, string | undefined> = { ...process.env, ORBIT_EVENT: event, [legacy("ORBIT_EVENT")]: event };
  // A value the parent happens to have, as when a hook starts Orbit, never stands in for one that doesn't apply.
  for (const [key, name] of Object.entries(NAMES)) {
    delete env[name];
    delete env[legacy(name)];
    const value = vars[key as keyof HookVars];
    if (value !== undefined) env[name] = env[legacy(name)] = value;
  }
  return env;
}

/**
 * Runs one command with sh -c. Its stdout and stderr go to one file, so they keep their order, and a process it leaves
 * running can't hold Orbit by keeping a pipe open.
 */
async function run(cwd: string, command: string, env: Record<string, string | undefined>): Promise<{ code: number; output: string }> {
  const file = join(tmpdir(), `orbit-hook-${crypto.randomUUID()}`);
  const fd = openSync(file, "w+", 0o600);
  try {
    const code = await Bun.spawn(["sh", "-c", command], { cwd, env, stdin: "ignore", stdout: fd, stderr: fd }).exited;
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, READ));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return { code, output: buffer.toString() };
  } finally {
    closeSync(fd);
    rmSync(file, { force: true });
  }
}

/** The red line in the chat: the event, the command, how it ended and the last 10 lines of output. */
function failureText(event: HookEvent, command: string, ended: string, output: string): string {
  const tail = output.trimEnd().split("\n").slice(-10).join("\n");
  return `The ${event} hook failed: ${command}\n${ended}${tail ? "\n" + tail : ""}`;
}

/**
 * Runs an event's commands in order in cwd: the repo root, or the task's worktree for worktreeSetup. A command that
 * fails or can't start is reported. The rest still run, except after a failed worktreeSetup command. It never throws.
 */
export async function runHooks(cwd: string, event: HookEvent, commands: string[], vars: HookVars, failed: (text: string) => void): Promise<void> {
  const env = envFor(event, vars);
  for (const command of commands) {
    try {
      log("engine", "hook_started", { hook: event, command }, vars.task);
      let code: number | undefined, output = "", error: string | undefined;
      try { ({ code, output } = await run(cwd, command, env)); } catch (e) { error = e instanceof Error ? e.message : String(e); }
      // The log cuts a long string from the end, so keep the end of the output here.
      log("engine", code === 0 ? "hook_done" : "hook_failed", { hook: event, command, code, output: output.slice(-2000), ...(error ? { error } : {}) }, vars.task);
      if (code !== 0) {
        failed(failureText(event, command, error ? `It couldn't start: ${error}` : `Exit code ${code}.`, output));
        // A later setup command, such as one using what this one installs, would only fail too.
        if (event === "worktreeSetup") return;
      }
    } catch (e) {
      logError("engine", "hook", e, vars.task);
    }
  }
}
