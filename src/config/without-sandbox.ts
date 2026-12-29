import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The two settings about the sandbox, both from the personal config only. reposWithoutSandbox lists the repos whose agents run
 * with their own lock alone (ADR 0070). The other limits the sites that agents which look things up can reach (ADR 0074).
 * They're apart from settings.ts because src/acp/session.ts needs them too, and the supervisor loads that.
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

export const ALLOWED_SITES = "allowedSitesForSpecReportAndHelperAgents";

/** A host name, or every host under one: `*.example.com`. srt takes no scheme, port or path. */
const SITE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
export const isSite = (v: unknown): v is string => typeof v === "string" && SITE.test(v) && (!v.startsWith("*.") || v.split(".").length > 2);

/** What the personal config says now. No file or no setting is any site. One that can't be read allows none, so a slip never opens more. */
export function allowedSitesNow(home = homedir()): string[] | "any" {
  let list: unknown;
  try { list = JSON.parse(readFileSync(join(home, ".config/orbit/config.json"), "utf8"))?.[ALLOWED_SITES]; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "any" : []; }
  return list === undefined || list === null ? "any" : Array.isArray(list) ? list.filter(isSite) : [];
}
