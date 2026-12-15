import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { haltCommand } from "../src/commands/halt.ts";
import { halt, haltFile, haltRefusal, lift, loadHalt } from "../src/halt/state.ts";

const dirs: string[] = [];
const repo = async () => { const d = await mkdtemp(join(tmpdir(), "orbit-halt-")); dirs.push(d); return d; };
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

test("nothing is halted until orbit halt writes halt.json", async () => {
  const dir = await repo();
  expect(loadHalt(dir)).toBeUndefined();
  expect(haltRefusal(dir)).toBeUndefined();
  halt(dir, new Date("2026-12-05T10:00:00Z"));
  expect(await Bun.file(haltFile(dir)).json()).toEqual({ at: "2026-12-05T10:00:00.000Z" });
  expect(haltRefusal(dir)).toContain("since");
});

test("lift removes the halt and says whether there was one", async () => {
  const dir = await repo();
  expect(lift(dir)).toBe(false);
  halt(dir);
  expect(lift(dir)).toBe(true);
  expect(haltRefusal(dir)).toBeUndefined();
});

test("a halt file that can't be read still halts", async () => {
  const dir = await repo();
  halt(dir);
  await Bun.write(haltFile(dir), "{not json");
  expect(haltRefusal(dir)).toContain("an unknown time");
});

test("a halt file holding null, 0 or false still halts", async () => {
  const dir = await repo();
  for (const body of ["null", "0", "false"]) {
    await Bun.write(haltFile(dir), body);
    expect(loadHalt(dir)).toEqual({ at: "an unknown time" });
    expect(haltRefusal(dir)).toContain("an unknown time");
  }
});

test("orbit halt and orbit halt --lift print what happened", async () => {
  const dir = await repo();
  expect(haltCommand(dir, []).join("\n")).toContain("Halted Orbit");
  expect(haltCommand(dir, []).join("\n")).toContain("already halted");
  expect(haltCommand(dir, ["--lift"]).join("\n")).toContain("Lifted the halt");
  expect(haltCommand(dir, ["--lift"]).join("\n")).toContain("nothing to lift");
  expect(loadHalt(dir)).toBeUndefined();
});
