import { expect, test } from "bun:test";
import type { AgentEvent } from "../src/acp/session";
import { RepeatWatch } from "../src/tasks/repeats";

type Tool = Extract<AgentEvent, { kind: "tool" }>;
let n = 0;
const call = (title: string, input?: unknown, extra: Partial<Tool> = {}): Tool => ({
  kind: "tool",
  id: `c${n++}`,
  title,
  status: "completed",
  ...(input !== undefined ? { input } : {}),
  ...extra,
});
const run = (w: RepeatWatch, times: number, make: () => Tool) =>
  Array.from({ length: times }, () => w.feed(make())?.act);

test("the same call 4 times asks for a nudge, 8 for a stop", () => {
  const w = new RepeatWatch();
  const acts = run(w, 8, () => call("bun test", { b: 1, a: 2 }));
  expect(acts).toEqual([undefined, undefined, undefined, "nudge", undefined, undefined, undefined, "stop"]);
});

test("a different title or input counts apart, and input key order doesn't matter", () => {
  const w = new RepeatWatch();
  run(w, 3, () => call("bun test", { a: 1 }));
  expect(w.feed(call("bun test", { a: 2 }))).toBeUndefined();
  expect(w.feed(call("bun run typecheck", { a: 1 }))).toBeUndefined();
  expect(w.feed(call("bun test", { a: 1 }))?.act).toBe("nudge");
  const v = new RepeatWatch();
  run(v, 3, () => call("x", { a: 1, b: 2 }));
  expect(v.feed(call("x", { b: 2, a: 1 }))?.act).toBe("nudge");
});

test("a call with no input is keyed by its title", () => {
  const w = new RepeatWatch();
  expect(run(w, 4, () => call("Read a.ts")).at(-1)).toBe("nudge");
});

test("a call ID counts once, however many updates it gets", () => {
  const w = new RepeatWatch();
  for (let i = 0; i < 3; i++) w.feed({ kind: "tool", id: "x", title: "bun test", status: "pending" });
  for (let i = 0; i < 6; i++) expect(w.feed({ kind: "tool", id: "x", title: "", status: "completed" })).toBeUndefined();
  // The first update's title and a later update's input are both used.
  const v = new RepeatWatch();
  for (let i = 0; i < 4; i++) {
    v.feed({ kind: "tool", id: `a${i}`, title: "bun test", status: "pending" });
    const hit = v.feed({ kind: "tool", id: `a${i}`, title: "", status: "failed", input: { c: 1 } });
    expect(hit?.act).toBe(i === 3 ? "nudge" : undefined);
  }
});

test("a completed edit resets the counts, and is not counted itself", () => {
  const w = new RepeatWatch();
  expect(run(w, 4, () => call("bun test")).at(-1)).toBe("nudge");
  w.feed(call("Edit a.ts", undefined, { toolKind: "edit" }));
  const acts = run(w, 4, () => call("bun test"));
  expect(acts).toEqual([undefined, undefined, undefined, "nudge"]);
  expect(acts).not.toContain("stop");
  // Runs split by an edit never reach 8.
  const v = new RepeatWatch();
  const all = [
    ...run(v, 7, () => call("t")),
    v.feed(call("e", undefined, { toolKind: "delete" }))?.act,
    ...run(v, 7, () => call("t")),
  ];
  expect(all).not.toContain("stop");
});

test("a call that only waited isn't counted, and one that got its answer is", () => {
  let waiting = true;
  const w = new RepeatWatch((title) => title === "orbit: run_checks" && waiting);
  const checks = (status: string) => () => call("orbit: run_checks", {}, { status });
  expect([...run(w, 10, checks("completed")), ...run(w, 10, checks("failed"))].filter(Boolean)).toEqual([]);
  // Another tool counts as ever meanwhile.
  expect(run(w, 4, () => call("bun test")).at(-1)).toBe("nudge");
  waiting = false;
  expect(run(w, 8, checks("completed"))).toEqual([
    undefined,
    undefined,
    undefined,
    "nudge",
    undefined,
    undefined,
    undefined,
    "stop",
  ]);
});

test("a changed file starts only that call's count over, with the call as its first", () => {
  let changed = false;
  const w = new RepeatWatch(undefined, (title) => title === "orbit: run_checks" && changed);
  const checks = () => call("orbit: run_checks", {});
  run(w, 3, () => call("bun test"));
  expect(run(w, 7, checks)).not.toContain("stop");
  changed = true;
  expect(run(w, 10, checks).filter(Boolean)).toEqual([]);
  changed = false;
  // The last of those was the first of the new count.
  expect(run(w, 7, checks)).toEqual([undefined, undefined, "nudge", undefined, undefined, undefined, "stop"]);
  // The other tool's count carried on.
  expect(w.feed(call("bun test"))?.act).toBe("nudge");
});

test("a failed edit does not reset the counts", () => {
  const w = new RepeatWatch();
  run(w, 3, () => call("bun test"));
  w.feed(call("Edit a.ts", undefined, { toolKind: "edit", status: "failed" }));
  expect(w.feed(call("bun test"))?.act).toBe("nudge");
});

test("a repeat stop is never read as an outside error, whatever the call's title says", async () => {
  const { outsideError } = await import("../src/tasks/outside-errors");
  expect(
    outsideError(
      `The worker ran "curl: Could not resolve host" 8 times with the same input, so Orbit stopped the build stage.`,
    ),
  ).toBeUndefined();
});
