import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * reposWithoutSandbox: the repos whose reviewers run with their own lock alone (ADR 0070). It's apart from settings.ts
 * because src/acp/session.ts needs it too, and the supervisor loads that.
 */

/** Why the sandbox is off in a listed repo, for the session's log and doctor. */
export const WITHOUT_SANDBOX = "this repo is in reposWithoutSandbox in ~/.config/orbit/config.json";

/** Whether an entry names a folder in full: absolute, or from the home folder. */
export const isFullFolder = (v: unknown): v is string => typeof v === "string" && (v.startsWith("/") || v.startsWith("~/"));

const real = (path: string) => { try { return realpathSync.native(path); } catch { return undefined; } };

/** Whether the repo is one of these folders, by real path. A folder that isn't there matches nothing. */
export function isListed(repo: string, folders: string[], home = homedir()): boolean {
  const at = real(repo);
  return at !== undefined && folders.some((f) => real(f.startsWith("~/") ? join(home, f.slice(2)) : f) === at);
}

/** Whether the personal config lists the repo now. One that can't be read lists nothing, so the sandbox stays on. */
export function listedNow(repo: string, home = homedir()): boolean {
  let list: unknown;
  try { list = JSON.parse(readFileSync(join(home, ".config/orbit/config.json"), "utf8"))?.reposWithoutSandbox; } catch {}
  return Array.isArray(list) && isListed(repo, list.filter(isFullFolder), home);
}
