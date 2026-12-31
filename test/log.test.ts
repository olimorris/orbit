import { afterEach, expect, onTestFinished, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clip, flushLog, initLog, log, logError, stopLog, timed, watchStalls } from "../src/log.ts";
import { holdBackgroundWrites, releaseHeldWrites } from "./fixtures/hold-writes.ts";
import { tempDir } from "./temp.ts";

afterEach(() => stopLog());

const lines = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("writes the launch line first, then one JSON object per line", () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "state/log.jsonl");
  initLog(dir, { version: "1", cwd: dir }, file);
  log("acp", "prompt", { text: "hi" }, "T1");
  log("git", "cmd", { code: 0 });
  flushLog();
  const [a, b, c] = lines(file);
  expect(a).toMatchObject({ src: "engine", event: "launch", version: "1", cwd: dir });
  expect(b).toMatchObject({ src: "acp", task: "T1", event: "prompt", text: "hi" });
  expect(c.task).toBeUndefined();
  expect(typeof b.ts).toBe("string");
});

test("appends in the background without a flush", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  log("tui", "send", { text: "x" });
  // The append lands on its own, with no flush. Wait for it rather than a fixed time: a busy CI runner is slow.
  const read = () => {
    try {
      return lines(file).map((l) => l.event);
    } catch {
      return [];
    }
  };
  for (const end = Date.now() + 10_000; !read().includes("send") && Date.now() < end; ) await Bun.sleep(20);
  // The log is one sink for the whole process, so a git command still finishing from an earlier test file can add its own line.
  const events = read();
  expect(events[0]).toBe("launch");
  expect(events.filter((e) => e === "send")).toEqual(["send"]);
});

for (const [name, finish] of [
  ["flushLog", flushLog],
  ["stopLog", stopLog],
] as const)
  test(`${name} waits for a background write, and each line is there once and in order`, async () => {
    const dir = tempDir("orbit-log-");
    const file = join(dir, "log.jsonl");
    initLog(dir, {}, file);
    flushLog();
    onTestFinished(holdBackgroundWrites(dir, file, '{"event":"other"}'));
    log("tui", "first");
    log("tui", "second", { text: "é".repeat(100) });
    // Past the log's 50 ms timer, so the write has begun. It can't finish until the other process lets it.
    await Bun.sleep(100);
    const events = () => lines(file).map((l) => l.event);
    expect(events()).toEqual(["launch"]);
    log("tui", "third");
    releaseHeldWrites(dir);
    finish();
    const whole = ["launch", "other", "first", "second", "third"];
    expect(events()).toEqual(whole);
    // Room for a late write to add a line again.
    await Bun.sleep(200);
    expect(events()).toEqual(whole);
  });

test("a process that exits during a background write leaves every line in the log, once and in order", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  const from = (path: string) => JSON.stringify(join(import.meta.dir, path));
  const script = `
    import { flushLog, initLog, log } from ${from("../src/log.ts")};
    import { holdBackgroundWrites, releaseHeldWrites } from ${from("fixtures/hold-writes.ts")};
    const [dir, file] = ${JSON.stringify([dir, file])};
    initLog(dir, {}, file);
    flushLog();
    holdBackgroundWrites(dir, file, '{"event":"other"}');
    log("tui", "first");
    // Past the log's 50 ms timer, so the write has begun.
    await Bun.sleep(100);
    log("tui", "second");
    releaseHeldWrites(dir);
    process.exit(0);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stderr: "inherit" });
  // A script that fails before it releases its writes may never exit. Once it's gone, so is the process it started.
  onTestFinished(() => child.kill());
  expect(await child.exited).toBe(0);
  expect(lines(file).map((l) => l.event)).toEqual(["launch", "other", "first", "second"]);
});

test("flushLog doesn't wait for a write that can't land because its folder is gone", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "logs/log.jsonl");
  initLog(dir, {}, file);
  onTestFinished(holdBackgroundWrites(dir, join(dir, "other.jsonl"), "{}"));
  await Bun.sleep(100);
  rmSync(join(dir, "logs"), { recursive: true });
  releaseHeldWrites(dir);
  const start = performance.now();
  flushLog();
  expect(performance.now() - start).toBeLessThan(1_000);
});

test("cuts long text to about 2000 chars, nested too", () => {
  const out = clip({ a: "x".repeat(5000), b: { c: ["y".repeat(3000)] } }) as any;
  expect(out.a.length).toBeLessThan(2100);
  expect(out.a).toContain("+3000 chars");
  expect(out.b.c[0].length).toBeLessThan(2100);
});

test("logs an error with its stack", () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  logError("engine", "build", new Error("boom"), "T2");
  flushLog();
  const e = lines(file)[1];
  expect(e).toMatchObject({ event: "error", where: "build", message: "boom", task: "T2" });
  expect(e.stack).toContain("boom");
});

test("never throws, whatever it's given, and does nothing before init", () => {
  log("tui", "early");
  const dir = tempDir("orbit-log-");
  initLog(dir, {}, join(dir, "log.jsonl"));
  const cycle: any = {};
  cycle.self = cycle;
  expect(() => log("engine", "cycle", cycle)).not.toThrow();
  expect(() => log("engine", "big", { n: 10n })).not.toThrow();
  const bad = join(dir, "a-file");
  writeFileSync(bad, "");
  expect(() => initLog(join(bad, "x"), {}, join(bad, "x/log.jsonl"))).not.toThrow();
  expect(() => log("engine", "after-bad-init")).not.toThrow();
  flushLog();
  // The bad init turned logging off, so nothing was written to either log.
  const written = existsSync(join(dir, "log.jsonl")) ? readFileSync(join(dir, "log.jsonl"), "utf8") : "";
  expect(written).not.toContain("after-bad-init");
  expect(existsSync(join(bad, "x/log.jsonl"))).toBe(false);
});

test("a blocked event loop logs a stall with its length and what was running", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  const stop = watchStalls();
  await Bun.sleep(30);
  timed("busy step", () => {
    const end = performance.now() + 150;
    while (performance.now() < end);
  });
  // Under load, the sleep timer can fire before the watcher's next tick, so wait for the busy step's stall line
  // instead of a fixed time. Stalls that name no step come from load outside the step, so they are ignored.
  const named = () => {
    flushLog();
    return lines(file).filter((l) => l.event === "stall" && l.during === "busy step");
  };
  for (let i = 0; i < 100 && !named().length; i++) await Bun.sleep(20);
  await Bun.sleep(60); // room for a wrongly repeated line to show up
  stop();
  const stalls = named();
  expect(stalls).toHaveLength(1);
  expect(stalls[0]).toMatchObject({ src: "tui", during: "busy step" });
  expect(stalls[0].ms).toBeGreaterThanOrEqual(100);
});

test("an idle loop logs no stall", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  // A fake clock and timer make this deterministic: a real 400ms wait can itself stall under parallel load.
  const realNow = performance.now.bind(performance);
  const realSetInterval = globalThis.setInterval;
  let clock = 0;
  let tick: () => void = () => {};
  performance.now = () => clock;
  globalThis.setInterval = ((fn: () => void) => {
    tick = fn;
    return 0;
  }) as unknown as typeof setInterval;
  try {
    const stop = watchStalls();
    for (let i = 0; i < 20; i++) {
      clock += 20;
      tick();
    }
    stop();
  } finally {
    performance.now = realNow;
    globalThis.setInterval = realSetInterval;
  }
  flushLog();
  expect(lines(file).filter((l) => l.event === "stall")).toHaveLength(0);
});
