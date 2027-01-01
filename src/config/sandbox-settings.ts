import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The settings about the sandbox, all from the personal config only. Two list the repos it's off in, and neither touches the
 * other. reposWithoutSandbox: every agent but a worker runs with its own lock alone (ADR 0070). reposWithoutWorkerSandbox: so do
 * the workers, and Orbit runs their checks outside it (ADR 0075). The third limits the sites that the orchestrator and the agents
 * which look things up can reach (ADR 0074). The last opens more to the orchestrator's own tools (ADR 0081).
 * They're apart from settings.ts because src/acp/session.ts needs them too, and the supervisor loads that.
 */
export type SandboxList = "reposWithoutSandbox" | "reposWithoutWorkerSandbox";

/** Why the sandbox is off in a listed repo, for the log and doctor. */
export const offBy = (list: SandboxList) => `this repo is in ${list} in ~/.config/orbit/config.json`;

/** Whether an entry names a folder in full: absolute, or from the home folder. */
export const isFullFolder = (v: unknown): v is string =>
  typeof v === "string" && (v.startsWith("/") || v.startsWith("~/"));

const real = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/** Whether the repo is one of these folders, by real path. A folder that isn't there matches nothing. */
export function isListed(repo: string, folders: string[], home = homedir()): boolean {
  const at = real(repo);
  return at !== undefined && folders.some((f) => real(f.startsWith("~/") ? join(home, f.slice(2)) : f) === at);
}

/** Whether the personal config lists the repo now. One that can't be read lists nothing, so the sandbox stays on. */
export function listedNow(repo: string, name: SandboxList = "reposWithoutSandbox", home = homedir()): boolean {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(join(home, ".config/orbit/config.json"), "utf8"))?.[name];
  } catch {}
  return Array.isArray(list) && isListed(repo, list.filter(isFullFolder), home);
}

export const ALLOWED_SITES = "allowedSitesForAllButWorkersAndReviewers";

export const SANDBOX_ALLOWS = "orchestrator.sandboxAllows";
/** What the user opened for the tools and MCP servers the orchestrator starts. Paths are as they wrote them. Each unix socket is one socket, never a folder of them. */
export type SandboxAllows = { writableFolders?: string[]; unixSockets?: string[]; localPorts?: number[] };

/** A host name, or every host under one: `*.example.com`. srt takes no scheme, port or path. */
const SITE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
export const isSite = (v: unknown): v is string =>
  typeof v === "string" && SITE.test(v) && (!v.startsWith("*.") || v.split(".").length > 2);

/** What the personal config says now. No file or no setting is any site. One that can't be read allows none, so a slip never opens more. */
export function allowedSitesNow(home = homedir()): string[] | "any" {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(join(home, ".config/orbit/config.json"), "utf8"))?.[ALLOWED_SITES];
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "any" : [];
  }
  return list === undefined || list === null ? "any" : Array.isArray(list) ? list.filter(isSite) : [];
}
