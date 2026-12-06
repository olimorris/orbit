import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../log.ts";

/** ratchet halt writes this. While it exists nothing starts and nothing merges. */
export type Halt = { at: string };

export const haltFile = (repo: string) => join(repo, ".ratchet/state/halt.json");

export function loadHalt(repo: string): Halt | undefined {
  try {
    return JSON.parse(readFileSync(haltFile(repo), "utf8")) as Halt;
  } catch {
    // A halt file Ratchet can't read still means the user asked it to stop.
    return existsSync(haltFile(repo)) ? { at: "an unknown time" } : undefined;
  }
}

const when = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
};

/** Why nothing may start or merge, or undefined when the run isn't halted. */
export function haltRefusal(repo: string): string | undefined {
  const h = loadHalt(repo);
  return h && `since ${when(h.at)}`;
}

/** Writes the halt file first, so a running Ratchet reads it before its next start or merge. */
export function halt(repo: string, now = new Date()): Halt {
  mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
  const h = { at: now.toISOString() };
  writeFileSync(haltFile(repo), JSON.stringify(h) + "\n");
  log("engine", "halt", h);
  return h;
}

/** Lifts a halt. Returns whether there was one. */
export function lift(repo: string): boolean {
  const was = loadHalt(repo) !== undefined;
  rmSync(haltFile(repo), { force: true });
  if (was) log("engine", "halt_lift");
  return was;
}
