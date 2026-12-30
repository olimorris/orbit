import { expect, test } from "bun:test";
import { canKeepAwake, createAwake } from "../src/awake.ts";
import type { Task } from "../src/tui/model.ts";

const tasks = (...status: Task["status"][]) => status.map((s) => ({ status: s }));

function fake(opts: { on?: boolean; supported?: boolean } = {}) {
  const started: string[][] = [];
  let killed = 0;
  const awake = createAwake({
    on: opts.on ?? true,
    supported: opts.supported ?? true,
    start: (cmd) => {
      started.push(cmd);
      return { kill: () => void killed++ };
    },
  });
  return { awake, started, killed: () => killed };
}

test("the first working task starts caffeinate, tied to this process", () => {
  const f = fake();
  f.awake.update(tasks("queued", "blocked", "needs-you", "done", "dropped"));
  expect(f.started).toEqual([]);
  f.awake.update(tasks("queued", "working"));
  expect(f.started).toEqual([["caffeinate", "-is", "-w", String(process.pid)]]);
});

test("several working tasks share one process, which stops when none is working", () => {
  const f = fake();
  f.awake.update(tasks("working"));
  f.awake.update(tasks("working", "working"));
  f.awake.update(tasks("done", "working"));
  expect(f.started.length).toBe(1);
  expect(f.killed()).toBe(0);
  f.awake.update(tasks("done", "needs-you"));
  f.awake.update(tasks("done", "done"));
  expect(f.killed()).toBe(1);
  f.awake.update(tasks("working"));
  expect(f.started.length).toBe(2);
});

test("stop releases the hold, and later task changes don't take it again", () => {
  const f = fake();
  f.awake.update(tasks("working"));
  f.awake.stop();
  expect(f.killed()).toBe(1);
  f.awake.update(tasks("working"));
  f.awake.stop();
  expect(f.started.length).toBe(1);
  expect(f.killed()).toBe(1);
});

test("with the setting off, or on a platform that can't, nothing starts", () => {
  for (const f of [fake({ on: false }), fake({ supported: false })]) {
    f.awake.update(tasks("working"));
    f.awake.stop();
    expect(f.started).toEqual([]);
  }
});

test("only macOS with caffeinate can keep the machine awake", () => {
  const found = () => "caffeinate";
  expect(canKeepAwake("darwin", found)).toBe(true);
  expect(canKeepAwake("darwin", () => null)).toBe(false);
  expect(canKeepAwake("linux", found)).toBe(false);
});
