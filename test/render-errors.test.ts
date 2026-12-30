import { CliRenderEvents, type CliRenderer } from "@opentui/core";
import { afterEach, beforeEach, expect, jest, onTestFinished, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { handleRenderErrors } from "../src/tui/run.tsx";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

/** handleRenderErrors on a fake renderer: fail sends it an error, logged reads the messages logged and draws counts the redraws. */
function handler() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-render-"));
  initLog(dir, {});
  onTestFinished(() => {
    stopLog();
    rmSync(dir, { recursive: true, force: true });
  });
  const on = new Map<string, (e?: unknown) => void>();
  let draws = 0;
  handleRenderErrors({
    on: (name: string, fn: (e?: unknown) => void) => on.set(name, fn),
    requestRender: () => {
      draws++;
    },
  } as unknown as Pick<CliRenderer, "on" | "requestRender">);
  return {
    fail: (message: string) => on.get(CliRenderEvents.RENDER_ERROR)!({ error: new Error(message) }),
    draws: () => draws,
    logged: () => {
      flushLog();
      return readFileSync(join(dir, ".orbit/state/log.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((l) => l.event === "error")
        .map((l) => l.message);
    },
  };
}

test("each different error while a redraw is pending is logged once", () => {
  const t = handler();
  for (const m of ["one", "one", "two", "one", "two", "three"]) t.fail(m);
  expect(t.logged()).toEqual(["one", "two", "three"]);
  jest.advanceTimersByTime(100);
  // The redraw failed the same way, so it's logged again.
  t.fail("two");
  t.fail("two");
  expect(t.logged()).toEqual(["one", "two", "three", "two"]);
});

test("another error while a redraw is pending starts no second timer and doesn't lengthen the wait", () => {
  const t = handler();
  t.fail("one");
  jest.advanceTimersByTime(60);
  t.fail("two");
  jest.advanceTimersByTime(39);
  expect(t.draws()).toBe(0);
  jest.advanceTimersByTime(1);
  expect(t.draws()).toBe(1);
  jest.advanceTimersByTime(1000);
  expect(t.draws()).toBe(1);
  // The next wait has doubled once, not once for each error.
  t.fail("one");
  jest.advanceTimersByTime(199);
  expect(t.draws()).toBe(1);
  jest.advanceTimersByTime(1);
  expect(t.draws()).toBe(2);
});
