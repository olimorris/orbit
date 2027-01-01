// What a reload says when the supervisor's own files changed (ADR 0019).
import { expect, test } from "bun:test";
import { appendFileSync, cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchFiles } from "../src/supervisor/files.ts";
import { tempDir } from "./temp.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

/** A copy of Orbit's own source, to edit. */
async function copy() {
  const dir = tempDir("orbit-src-");
  for (const path of ["src", "package.json", "bun.lock"])
    cpSync(join(root, path), join(dir, path), { recursive: true });
  return dir;
}

test("nothing changed, or only the reloadable part, lists nothing", async () => {
  const dir = await copy();
  const changed = watchFiles(dir);
  expect(changed()).toEqual([]);
  // wire.ts imports only types from stage-tools.ts, so the supervisor never runs it. The registry points to every guard, so src/agents/ is the supervisor's.
  for (const path of ["src/tui/app.tsx", "src/runtime.ts", "src/tasks/results/stage-tools.ts"])
    appendFileSync(join(dir, path), "\n// edited\n");
  expect(changed()).toEqual([]);
});

test("edits to what the supervisor runs are listed, followed through imports", async () => {
  const dir = await copy();
  const changed = watchFiles(dir);
  const edited = [
    "bun.lock",
    "package.json",
    "src/acp/session.ts",
    "src/agents/claude.ts",
    "src/cli.ts",
    "src/guard/commands.ts",
    "src/guard/owned.ts",
    "src/supervisor/main.ts",
  ];
  for (const path of edited) appendFileSync(join(dir, path), "\n");
  expect(changed()).toEqual(edited);
});

test("added and deleted files are listed", async () => {
  const dir = await copy();
  const changed = watchFiles(dir);
  writeFileSync(join(dir, "src/supervisor/extra.ts"), "export const extra = 1;\n");
  appendFileSync(join(dir, "src/log.ts"), '\nexport { extra } from "./supervisor/extra.ts";\n');
  rmSync(join(dir, "src/halt/state.ts"));
  expect(changed()).toEqual(["src/halt/state.ts", "src/log.ts", "src/supervisor/extra.ts"]);
});
