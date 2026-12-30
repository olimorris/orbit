import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../log.ts";

/** A terminal under 126 columns is small, any other wide. Each has its own choice. */
export type RailSize = "small" | "wide";
/** Whether you chose to show the rail at each size. A size with no choice takes its default. */
export type RailChoice = Partial<Record<RailSize, boolean>>;
export type RailStore = { load(): RailChoice; save(choice: RailChoice): void };

/** Keeps the choice in .orbit/state/rail.json. A file that can't be read is no choice, and one that can't be written only loses it. */
export function fileRail(repo: string): RailStore {
  const file = join(repo, ".orbit/state/rail.json");
  return {
    load() {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as RailChoice;
        const choice: RailChoice = {};
        for (const size of ["small", "wide"] as const)
          if (typeof saved?.[size] === "boolean") choice[size] = saved[size];
        return choice;
      } catch {
        return {};
      }
    },
    save(choice) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(choice) + "\n");
      } catch (e) {
        log("tui", "rail_unsaved", { error: String(e) });
      }
    },
  };
}
