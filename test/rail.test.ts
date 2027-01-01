import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileRail } from "../src/tui/rail-choice.ts";
import { railWidth } from "../src/tui/rail.tsx";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-rail-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("with no choice the rail shows from 126 columns", () => {
  expect([60, 96, 125, 126, 200].map((w) => railWidth(w))).toEqual([0, 0, 0, 36, 36]);
});

test("each size has its own choice, and the rail never shows under 96 columns", () => {
  expect([95, 96, 125, 126].map((w) => railWidth(w, { small: true }))).toEqual([0, 36, 36, 36]);
  expect([95, 96, 125, 126].map((w) => railWidth(w, { wide: false }))).toEqual([0, 0, 0, 0]);
  expect([96, 126].map((w) => railWidth(w, { small: false, wide: true }))).toEqual([0, 36]);
});

test("the choice is read back by the next Orbit", () => {
  const dir = repo();
  expect(fileRail(dir).load()).toEqual({});
  fileRail(dir).save({ small: true, wide: false });
  expect(fileRail(dir).load()).toEqual({ small: true, wide: false });
});

test("a file that can't be read, or holds something else, means no choice", () => {
  const dir = repo();
  mkdirSync(join(dir, ".orbit/state"), { recursive: true });
  const file = join(dir, ".orbit/state/rail.json");
  for (const text of ["not json", "null", "[]", '{"small":"yes"}']) {
    writeFileSync(file, text);
    expect(fileRail(dir).load()).toEqual({});
  }
  expect(readFileSync(file, "utf8")).toBe('{"small":"yes"}');
});

test("a file that can't be written costs only the saved choice", () => {
  const dir = repo();
  writeFileSync(join(dir, ".orbit"), "a file where the folder goes");
  expect(() => fileRail(dir).save({ small: true })).not.toThrow();
});
