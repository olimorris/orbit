// Checks that wait while the machine is short of memory or CPU (ADR 0061).
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { initLog, stopLog } from "../src/log.ts";
import type { Short } from "../src/machine.ts";
import { runCheck, setCheckSlots, stopChecks } from "../src/tasks/git.ts";
import { fakeMachine } from "./fixtures/machine.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

afterEach(() => setCheckSlots(1));

const temp = () => tempDir("orbit-mc-");
/** Records what a check is told it waits for, once for each change. */
function told() {
  const said: (Short | undefined)[] = [];
  return {
    said,
    onWait: async (what: Short | undefined) => {
      if (!said.length || said.at(-1) !== what) said.push(what);
    },
  };
}

test("a check with its slot waits for memory, then CPU, and starts once both have room", async () => {
  const dir = temp();
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  m.is.cpu = 1;
  await m.lowMemory();
  const { said, onWait } = told();
  const first = runCheck(dir, "echo a >> order", "T1", undefined, undefined, onWait);
  const second = runCheck(dir, "echo b >> order", "T2");
  await m.pass(6_000);
  expect(said).toEqual(["memory"]);
  m.level(1);
  await m.pass(36_000);
  expect(said).toEqual(["memory", "CPU"]);
  expect(existsSync(join(dir, "order"))).toBe(false);
  m.is.cpu = 0;
  await m.pass(18_000);
  expect([(await first).ok, (await second).ok]).toEqual([true, true]);
  expect(said).toEqual(["memory", "CPU", undefined]);
  expect(readFileSync(join(dir, "order"), "utf8")).toBe("a\nb\n");
});

test("with room, or no machine to ask, a check starts at once and is told nothing", async () => {
  const dir = temp();
  const { said, onWait } = told();
  expect((await runCheck(dir, "true", "T1", undefined, undefined, onWait)).ok).toBe(true);
  setCheckSlots(1, undefined, fakeMachine().machine);
  expect((await runCheck(dir, "true", "T1", undefined, undefined, onWait)).ok).toBe(true);
  expect(said).toEqual([]);
});

test("the wait doesn't count towards the check's time", async () => {
  const dir = temp();
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  await m.lowMemory();
  // 0.02 minutes is 1.2 seconds, less than it waits.
  const run = runCheck(dir, "echo done", "T1", 0.02);
  await Bun.sleep(1_500);
  await m.roomy();
  expect(await run).toEqual({ ok: true, output: "done\n" });
});

test("a reload rejects a check waiting for the machine and gives its slot back", async () => {
  const dir = temp();
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  await m.lowMemory();
  const stop = new AbortController();
  const reason = new Error("reloading");
  const { said, onWait } = told();
  const run = Promise.allSettled([runCheck(dir, "touch ran", "T1", undefined, stop.signal, onWait)]);
  await pollUntil(() => said.length === 1);
  stop.abort(reason);
  expect(await run).toEqual([{ status: "rejected", reason }]);
  expect(said).toEqual(["memory", undefined]);
  await m.roomy();
  expect((await runCheck(dir, "true")).ok).toBe(true);
  expect(existsSync(join(dir, "ran"))).toBe(false);
});

test("after a quit, a check waiting for the machine never starts, even once there's room", async () => {
  const dir = temp();
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  await m.lowMemory();
  let ended = false;
  void runCheck(dir, "touch ran").finally(() => {
    ended = true;
  });
  await m.pass(3_000);
  stopChecks();
  await m.roomy();
  expect((await runCheck(dir, "true")).ok).toBe(true);
  expect(existsSync(join(dir, "ran"))).toBe(false);
  expect(ended).toBe(false);
});

test("each check waits 5 minutes at most, and each forced start is logged", async () => {
  const dir = temp();
  const file = join(dir, "log.jsonl");
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  await m.lowMemory();
  initLog(dir, {}, file);
  try {
    const first = runCheck(dir, "touch a", "T1");
    const second = runCheck(dir, "touch b", "T2");
    await m.pass(5 * 60_000 - 3_000);
    expect(existsSync(join(dir, "a"))).toBe(false);
    await m.pass(3_000);
    expect((await first).ok).toBe(true);
    // The second one's own 5 minutes begin when it gets the slot.
    await m.pass(5 * 60_000 - 3_000);
    expect(existsSync(join(dir, "b"))).toBe(false);
    await m.pass(3_000);
    expect((await second).ok).toBe(true);
  } finally {
    stopLog();
  }
  const forced = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "forced_start");
  expect(forced).toMatchObject([
    { src: "check", task: "T1", what: "memory" },
    { src: "check", task: "T2", what: "memory" },
  ]);
});

test("a check that's running is left alone when the machine runs short", async () => {
  const dir = temp();
  const m = fakeMachine();
  setCheckSlots(1, undefined, m.machine);
  const run = runCheck(dir, "touch on; while [ ! -f go ]; do sleep 0.05; done; echo done");
  await pollUntil(() => existsSync(join(dir, "on")));
  m.is.cpu = 1;
  await m.lowMemory();
  await Bun.write(join(dir, "go"), "");
  expect(await run).toEqual({ ok: true, output: "done\n" });
});
