import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AGENTS, repairInstall } from "../agents/registry.ts";
import { ALLOWED_SITES, SANDBOX_ALLOWS } from "../config/sandbox-settings.ts";
import { accessOf, type Build, type Start } from "./access.ts";
import type { OutsideReason } from "./decide.ts";
import type { Box, Env } from "./interface.ts";
import { machine } from "./machine.ts";
import { watchRefusals, type Refusals } from "./refusals.ts";
import { sandboxSystem } from "./systems.ts";

export { repoFolders, repoOf, type Build } from "./access.ts";
export { removeSandboxes } from "./folders.ts";

/**
 * The sandbox around every agent that only reads (ADRs 0069, 0070 and 0074), the orchestrator included (ADR 0081), and around
 * a worker and the checks Orbit runs on a task's code (ADR 0075). The operating system then stops their writes and requests,
 * whatever the agent's own lock does. One that can reach GitHub reads it and changes nothing there (ADR 0076). What an agent
 * needs inside it is data on its guard. One with no lock of its own never starts without it (ADR 0072). Which sessions go
 * inside is decided in decide.ts (ADR 0094), and how each system holds one is behind interface.ts (ADR 0097).
 */

/** Orbit's own logins, which nothing that builds a task gets. */
const GITHUB_LOGINS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "HOMEBREW_GITHUB_API_TOKEN",
  "SSH_AUTH_SOCK",
];

/** Takes these variables out of a process's environment. */
const without = (names: string[]): Env => Object.fromEntries(names.map((name) => [name, undefined]));

/** Where shells and package managers keep what they'd put in the home folder or `/tmp`, all in the task's temp folder. */
const buildEnv = (tmp: string) => ({
  // zsh puts each heredoc here.
  TMPPREFIX: join(tmp, "zsh"),
  BUN_INSTALL_CACHE_DIR: join(tmp, "cache/bun"),
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(tmp, "cache/bun-transpiler"),
  npm_config_cache: join(tmp, "cache/npm"),
  // npm looks up a site by itself to say there's a newer npm.
  npm_config_update_notifier: "false",
  PIP_CACHE_DIR: join(tmp, "cache/pip"),
  PYTHONPYCACHEPREFIX: join(tmp, "cache/pycache"),
  CARGO_HOME: join(tmp, "cache/cargo"),
  GOPATH: join(tmp, "cache/go"),
  GOCACHE: join(tmp, "cache/go-build"),
  GOMODCACHE: join(tmp, "cache/go-mod"),
  // `git status` tries to write the repo's index each time. It works without.
  GIT_OPTIONAL_LOCKS: "0",
});

/** The names in a folder. None when it isn't there or can't be read. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Makes the orchestrator's own cache folder in its temp folder, and returns its path. `gh` saves a CI log in its cache before
 * it prints it, and has no setting for where. XDG_CACHE_HOME moves every other tool's cache too, so each entry of the user's
 * real one is linked here. The sandbox goes by real paths, so a link opens nothing.
 */
function makeCacheFolder(tmp: string, cwd: string): string {
  const userCache = resolve(cwd, process.env.XDG_CACHE_HOME || join(homedir(), ".cache"));
  const cache = join(tmp, "cache");
  mkdirSync(cache);
  for (const name of namesIn(userCache)) {
    if (name !== "gh") symlinkSync(join(userCache, name), join(cache, name));
  }
  return cache;
}

/** Why an agent that only the sandbox holds can't start here, and what to do about it. */
export function cantHold(agent: string, outside: { reason: OutsideReason; why: string; fix?: string }): string {
  if (outside.reason === "role" || outside.reason === "agent") return `${agent} can't start: ${outside.why}.`;
  const problem = `${agent} can't start, because only the sandbox holds it and ${outside.why}.`;
  return outside.fix ? `${problem} ${outside.fix}` : problem;
}

export type Sandboxed = Pick<Box, "command" | "env" | "tmp" | "agentNote" | "isStale"> & {
  /** What the sandbox refused it, when the user can open more. */
  refusals?: Refusals;
  /** Cleans up. Runs once the process has exited. */
  remove(): void;
};

/** Watches what the sandbox refuses this process, for whoever can open more to it. */
function watch(box: Box, start: Start & { onRefused?: () => void }, folder: string): Refusals | undefined {
  const { needs, build, orchestrator, githubClosed, onRefused } = start;
  const shared = {
    githubClosed: githubClosed && `${githubClosed}. ${repairInstall(machine.root)}`,
    onNew: onRefused,
  };
  if (build) return watchRefusals(box, { ...shared, build: folder, without: needs.worksWithout });
  if (orchestrator) {
    const opens = {
      folders: `${SANDBOX_ALLOWS}.writableFolders`,
      sockets: `${SANDBOX_ALLOWS}.unixSockets`,
      ports: `${SANDBOX_ALLOWS}.localPorts`,
      ...(start.sites === "any" ? {} : { sites: ALLOWED_SITES }),
    };
    return watchRefusals(box, { ...shared, opens, without: needs.worksWithout });
  }
  return needs.widenIn ? watchRefusals(box, { ...shared, widenIn: needs.widenIn }) : undefined;
}

/**
 * Puts a session's command in a sandbox of its own. env: the one it starts with, which has to be the one decideSandbox was
 * given. onRefused runs on each new refusal.
 */
export function sandboxed(command: string[], env: Env, start: Start & { onRefused?: () => void }): Sandboxed {
  const access = accessOf(start);
  const box = sandboxSystem().start(command, access, env);
  try {
    const orchestratorEnv = start.orchestrator ? { XDG_CACHE_HOME: makeCacheFolder(box.tmp, access.folder) } : {};
    const forBuild = start.build ? { ...buildEnv(box.tmp), ...without(GITHUB_LOGINS) } : {};
    const refusals = watch(box, start, access.folder);
    return {
      command: box.command,
      env: { ...box.env, ...orchestratorEnv, ...forBuild },
      tmp: box.tmp,
      ...(box.agentNote ? { agentNote: box.agentNote } : {}),
      isStale: box.isStale,
      ...(refusals ? { refusals } : {}),
      remove: box.close,
    };
  } catch (e) {
    box.close();
    throw e;
  }
}

/** The variables a sandboxed check never gets: the logins for GitHub and for every agent Orbit knows. */
export const checkLeavesOut = () => [
  ...new Set([...GITHUB_LOGINS, ...Object.values(AGENTS).flatMap((a) => a.guard.logins ?? [])]),
];

/**
 * Puts a check in a sandbox. It may write and reach what the task's worker may, but not the agent's own sites or where its
 * sessions are saved. The sandbox can exit 0 when SIGTERM ends its command, so a shell in between turns that into a failure.
 */
export function sandboxedCheck(command: string, cwd: string, build: Build, env: Env): Sandboxed {
  const box = sandboxed(["sh", "-c", 'unset SRT_DEBUG; sh -c "$1"; exit $?', "sh", command], env, {
    needs: { sites: [] },
    cwd,
    build,
    check: true,
    lock: {},
  });
  return { ...box, env: { ...box.env, ...without(checkLeavesOut()) } };
}
