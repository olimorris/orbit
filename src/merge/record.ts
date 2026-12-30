import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const mergesFile = (repo: string) => join(repo, ".orbit/state/merges.jsonl");

/** A merge Orbit made. by is "gate" when the gate allowed it, "user" when you approved a held PR. */
export type MergeRecord = { task: string; pr: string; sha: string; by: "gate" | "user"; at: string };

/** Written after each merge, so a restart keeps the history. */
export function recordMerge(repo: string, m: Omit<MergeRecord, "at">, now = Date.now()): void {
  mkdirSync(dirname(mergesFile(repo)), { recursive: true });
  appendFileSync(mergesFile(repo), JSON.stringify({ ...m, at: new Date(now).toISOString() }) + "\n");
}

/** Every merge Orbit made, oldest first. Damaged lines are skipped. */
export function allMerges(repo: string): MergeRecord[] {
  if (!existsSync(mergesFile(repo))) return [];
  return readFileSync(mergesFile(repo), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as MergeRecord];
      } catch {
        return [];
      }
    });
}

/** The times of the gate's own merges since `since`. A merge you approved never counts toward the cooldown. Undefined when a line is damaged. */
export function runMerges(repo: string, since: number): number[] | undefined {
  try {
    if (!existsSync(mergesFile(repo))) return [];
    const lines = readFileSync(mergesFile(repo), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as MergeRecord);
    const times = lines.filter((m) => m.by === "gate").map((m) => Date.parse(m.at));
    return times.some(Number.isNaN) ? undefined : times.filter((t) => t >= since);
  } catch {
    return undefined;
  }
}
