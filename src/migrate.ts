import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

// The one place that still knows Orbit's old name, Ratchet (ADR 0029). It moves a repo's .ratchet/ and the user's
// ~/.config/ratchet/ to their new names, once, on start. Nothing else reads an old folder.

const OLD = "ratchet";
const NEW = "orbit";

/** The two folders of one kind: the repo's state folder, or the user's config folder. */
export type Folder = { kind: "repo" | "config"; old: string; now: string };

export const folders = (repo: string, home: string): Folder[] => [
  { kind: "repo", old: join(repo, `.${OLD}`), now: join(repo, `.${NEW}`) },
  { kind: "config", old: join(home, ".config", OLD), now: join(home, ".config", NEW) },
];

/** Where a folder stands: nothing to do, a move waiting, or both there. */
export type FolderState = "clean" | "old-only" | "both";

export function folderState(f: Folder): FolderState {
  const old = existsSync(f.old);
  if (!old) return "clean";
  return existsSync(f.now) ? "both" : "old-only";
}

const bothError = (f: Folder) =>
  `Both ${f.old} and ${f.now} exist. Orbit used to be called Ratchet and now keeps this in ${f.now}. Merge what you need from ${f.old} into ${f.now}, then remove ${f.old}.`;

/** A process a file in the old state folder names that is still running: a Ratchet serve, or the supervisor of one. */
export function liveOldPid(repo: string): number | undefined {
  const state = join(repo, `.${OLD}`, "state");
  const pids: unknown[] = [];
  const read = (file: string) => { try { return readFileSync(join(state, file), "utf8"); } catch { return undefined; } };
  const serve = read("serve.json");
  if (serve) { try { pids.push((JSON.parse(serve) as { pid?: unknown }).pid); } catch {} }
  const pid = read(`${OLD}.pid`);
  if (pid) pids.push(Number(pid.trim()));
  for (const p of pids) {
    if (typeof p !== "number" || !Number.isInteger(p) || p <= 0 || p === process.pid) continue;
    try { process.kill(p, 0); return p; }
    catch (e) { if ((e as { code?: string }).code === "EPERM") return p; }
  }
  return undefined;
}

function note(repo: string, f: Folder) {
  try {
    const file = join(repo, `.${NEW}`, "state", "log.jsonl");
    mkdirSync(join(repo, `.${NEW}`, "state"), { recursive: true });
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), src: "engine", event: "migrated", folder: f.kind, from: f.old, to: f.now }) + "\n");
  } catch {}
}

/**
 * Moves an old folder to its new name when only the old one exists, and logs it once in the repo's log. Both there
 * is an error, and so is an old Ratchet still running in the repo, which is never adopted. Returns the error, or
 * undefined. Run it before anything else reads the repo's state.
 */
export function migrate(repo: string, home: string): string | undefined {
  const all = folders(repo, home);
  for (const f of all) if (folderState(f) === "both") return bothError(f);
  const pid = folderState(all[0]!) === "old-only" ? liveOldPid(repo) : undefined;
  if (pid !== undefined) return `A Ratchet is still running in this repo (pid ${pid}). Orbit didn't move ${all[0]!.old}. Stop that Ratchet first, then start Orbit again.`;
  const moved: Folder[] = [];
  for (const f of all) {
    if (folderState(f) !== "old-only") continue;
    try {
      mkdirSync(join(f.now, ".."), { recursive: true });
      renameSync(f.old, f.now);
      moved.push(f);
    } catch (e) {
      return `Couldn't move ${f.old} to ${f.now}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  for (const f of moved) note(repo, f);
  return undefined;
}
