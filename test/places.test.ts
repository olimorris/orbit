// The places shared by every open Orbit (ADR 0060): one Orbit against another, and separate processes for races and kills.
import { expect, onTestFinished, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCheck, setCheckSlots } from "../src/tasks/git.ts";
import { Places, placesDir } from "../src/tasks/places.ts";
import type { Options } from "./fixtures/places.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const temp = () => tempDir("orbit-places-");
const open = (home: string, repo: string, max: number, owner?: number) => Places.open({ home, repo, max, owner });

function spawn(command: string, o: Options) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/places.ts"), command, JSON.stringify(o)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  onTestFinished(() => p.kill("SIGKILL"));
  let out = "";
  void (async () => {
    for await (const chunk of p.stdout) out += new TextDecoder().decode(chunk);
  })();
  return {
    p,
    said: async (what: RegExp) => {
      await pollUntil(() => what.test(out), 20_000);
      return what.exec(out)!;
    },
  };
}

/** The newest state in the folder. */
const newest = (home: string) => {
  const n = Math.max(...readdirSync(placesDir(home)).flatMap((f) => (f.endsWith(".json") ? [parseInt(f, 10)] : [])));
  return {
    n,
    state: JSON.parse(readFileSync(join(placesDir(home), `${n}.json`), "utf8")) as { orbits: Record<string, any> },
  };
};
const entry = (repo: string, pid: number, started: string) => ({
  repo,
  owner: { pid, started },
  runner: { pid, started },
  rev: "x",
  tasks: { held: ["T1"], line: [{ id: "worker", ticket: 1, limit: 1 }] },
  checks: { held: ["c1"], line: [{ id: "c2", ticket: 1, limit: 1 }] },
});

test("separate processes never hold more places or check slots than the limit, and all of them get their turns", async () => {
  const [home, held] = [temp(), temp()];
  const go = join(held, "go");
  const racers = Array.from({ length: 5 }, (_, i) =>
    spawn("race", { home, repo: `/r${i}`, max: 2, times: 15, held, go }),
  );
  await Bun.sleep(300);
  writeFileSync(go, "");
  expect(await Promise.all(racers.map((r) => r.p.exited))).toEqual([0, 0, 0, 0, 0]);
  const seen = readFileSync(join(held, "seen"), "utf8").trim().split("\n");
  const most = (kind: string) =>
    Math.max(...seen.filter((l) => l.startsWith(kind)).map((l) => Number(l.split(" ")[1])));
  expect(seen).toHaveLength(5 * 15 * 2);
  expect(most("task")).toBe(2);
  expect(most("check")).toBe(1);
  // Each took itself off as it closed.
  expect(newest(home).state.orbits).toEqual({});
});

test("an Orbit killed with its supervisor gives back its places, check slots and spots in line", async () => {
  const home = temp();
  const other = spawn("supervise", { home, repo: "/a", max: 1 });
  const child = Number((await other.said(/child (\d+)/))[1]);
  expect((await other.said(/held (.*)/))[1]).toBe("true true false false");
  const b = await open(home, "/b", 1);
  await b.refresh();
  expect([b.take("T1"), b.takeCheck("c", 1)]).toEqual([false, false]);

  other.p.kill("SIGKILL");
  process.kill(child, "SIGKILL");
  await pollUntil(() => b.free());
  expect([b.take("T1"), b.takeCheck("c", 1)]).toEqual([true, true]);
  expect(Object.values(newest(home).state.orbits).map((o) => o.repo)).toEqual(["/b"]);
});

test("while only the reloadable part is gone, tasks keep their places, and its checks and spots in line don't count", async () => {
  const home = temp();
  const other = spawn("supervise", { home, repo: "/a", max: 2 });
  const child = Number((await other.said(/child (\d+)/))[1]);
  await other.said(/held true true true false/);
  const b = await open(home, "/b", 2);
  // The fixture ends with its child, so it's stopped first.
  other.p.kill("SIGSTOP");
  process.kill(child, "SIGKILL");
  await pollUntil(async () => {
    await b.refresh();
    return b.takeCheck("c", 1);
  });
  expect(b.take("T1")).toBe(false);
});

test("a dead Orbit's places go back when its pid is another process's now, this one's included", async () => {
  const home = temp();
  const sleeper = Bun.spawn(["sleep", "60"]);
  onTestFinished(() => sleeper.kill());
  mkdirSync(placesDir(home), { recursive: true });
  const old = {
    a: entry("/a", sleeper.pid, "Mon Jan  1 00:00:00 2001"),
    b: entry("/b", process.pid, "Mon Jan  1 00:00:00 2001"),
  };
  writeFileSync(join(placesDir(home), "7.json"), JSON.stringify({ orbits: old }));
  const c = await open(home, "/c", 1);
  await c.refresh();
  expect([c.take("T1"), c.takeCheck("c", 1)]).toEqual([true, true]);
  expect(newest(home)).toMatchObject({ n: 9 });
  expect(Object.values(newest(home).state.orbits).map((o) => o.repo)).toEqual(["/c"]);
});

test("Orbits killed while they write don't block the others", async () => {
  const home = temp();
  const b = await open(home, "/b", 1);
  for (let i = 0; i < 4; i++) {
    const churner = spawn("churn", { home, repo: `/a${i}`, max: 1 });
    await churner.said(/churning/);
    await Bun.sleep(20 + i * 7);
    churner.p.kill("SIGKILL");
    await churner.p.exited;
    await b.refresh();
    expect(b.take("T1")).toBe(true);
    b.give("T1");
  }
  // One cut off in the middle of a file.
  writeFileSync(join(placesDir(home), "1-half.tmp"), '{ "orbits": { "x');
  expect(b.take("T1")).toBe(true);
  // Past states are cleared away.
  expect(readdirSync(placesDir(home)).filter((f) => f.endsWith(".json")).length).toBeLessThanOrEqual(10);
});

test("the Orbit that has waited longest goes first, and goes to the back once it's served", async () => {
  const home = temp();
  const [a, b, c] = [await open(home, "/a", 1), await open(home, "/b", 1), await open(home, "/c", 1)];
  expect(a.take("T1")).toBe(true);
  expect([b.take("T1"), c.take("T1"), a.take("T2")]).toEqual([false, false, false]);
  a.give("T1");
  expect([await a.free(), await c.free(), await b.free()]).toEqual([false, false, true]);
  expect([a.take("T2"), c.take("T1"), b.take("T1"), b.take("T2")]).toEqual([false, false, true, false]);
  b.give("T1");
  expect([b.take("T2"), a.take("T2"), c.take("T1")]).toEqual([false, false, true]);
  c.give("T1");
  // a has nothing left to start.
  expect(await b.free()).toBe(false);
  a.leave();
  expect(b.take("T2")).toBe(true);
});

test("places that free up together all go out, one to each Orbit in line", async () => {
  const home = temp();
  const [a, b, c] = [await open(home, "/a", 2), await open(home, "/b", 2), await open(home, "/c", 2)];
  a.put(["T1", "T2"]);
  expect([b.take("T1"), c.take("T1")]).toEqual([false, false]);
  a.hold([]);
  // c doesn't have to wait for b to take its own.
  expect([c.take("T1"), b.take("T1")]).toEqual([true, true]);
});

test("an extra task's place is counted across Orbits, waits after any start, and that wait outlives a reload", async () => {
  const home = temp();
  const quiet = (repo: string, startGap?: number, owner?: number, max?: number) =>
    Places.open({ home, repo, max, maxAcrossReposWhenQuiet: 3, startGap, owner });
  const [a, b] = [await quiet("/a", undefined, process.ppid), await quiet("/b")];
  expect(a.takeExtra("T1")).toBe(true);
  // Neither of them may take another for 2 minutes.
  expect([a.takeExtra("T2"), b.takeExtra("T1"), await b.freeExtra()]).toEqual([false, false, false]);
  a.close(true);
  const next = await quiet("/a", undefined, process.ppid);
  expect([next.has("T1"), next.takeExtra("T2")]).toEqual([true, false]);
  next.put(["T1"]);
  // With the wait over, the ceiling is what's left. A normal task isn't held by it.
  const c = await quiet("/c", 0);
  expect([c.takeExtra("T1"), c.takeExtra("T2"), c.takeExtra("T3")]).toEqual([true, true, false]);
  expect([c.take("T3"), await c.freeExtra()]).toEqual([true, false]);
  c.hold([]);
  expect(await c.freeExtra()).toBe(true);
});

test("a normal start and one that goes back to work make extras wait, and one that carries on doesn't", async () => {
  for (const [max, start, waits] of [
    [undefined, (p: Places) => p.take("T1"), true],
    [5, (p: Places) => p.take("T1"), true],
    [5, (p: Places) => p.put(["T1"], true), true],
    [5, (p: Places) => p.put(["T1"]), false],
  ] as const) {
    const home = temp();
    const [a, b] = [
      await Places.open({ home, repo: "/a", max, maxAcrossReposWhenQuiet: 9 }),
      await Places.open({ home, repo: "/b", max, maxAcrossReposWhenQuiet: 9 }),
    ];
    start(a);
    expect(b.takeExtra("T1")).toBe(!waits);
  }
});

test("without a ceiling nothing about starts is written, and no extra is given", async () => {
  const home = temp();
  const a = await open(home, "/a", 1);
  a.take("T1");
  expect(Object.keys(Object.values(newest(home).state.orbits)[0]).sort()).toEqual([
    "checks",
    "owner",
    "repo",
    "rev",
    "runner",
    "tasks",
  ]);
  expect(a.takeExtra("T2")).toBe(false);
});

test("an extra doesn't take a normal place another Orbit is in line for, and keeps its own Orbit's spot", async () => {
  const home = temp();
  const quiet = (repo: string) => Places.open({ home, repo, max: 2, maxAcrossReposWhenQuiet: 6, startGap: 0 });
  const [a, b, c] = [await quiet("/a"), await quiet("/b"), await quiet("/c")];
  a.put(["T1", "T2"]);
  expect(b.take("T1")).toBe(false);
  // Every normal place is taken, so an extra uses none up.
  expect(a.takeExtra("T3")).toBe(true);
  a.hold(["T1"]);
  expect([a.takeExtra("T4"), await a.freeExtra()]).toEqual([false, false]);
  expect(b.take("T1")).toBe(true);
  expect([b.take("T2"), c.take("T1")]).toEqual([false, false]);
  expect(b.takeExtra("T2")).toBe(true);
  a.hold([]);
  b.give("T2");
  expect([c.take("T1"), b.take("T3")]).toEqual([false, true]);
});

test("a check with a lower limit isn't passed for ever by those with a higher one", async () => {
  const home = temp();
  const [one, two] = [await open(home, "/a", 9), await open(home, "/b", 9)];
  expect(two.takeCheck("x", 2)).toBe(true);
  expect(one.takeCheck("y", 1)).toBe(false);
  expect(two.takeCheck("z", 2)).toBe(false);
  two.giveCheck("x");
  expect([two.takeCheck("z", 2), one.takeCheck("y", 1), two.takeCheck("z", 2)]).toEqual([false, true, true]);
});

test("tasks that already run take places over the limit, and nothing starts until the total is under it", async () => {
  const home = temp();
  const [a, b] = [await open(home, "/a", 2), await open(home, "/b", 2)];
  a.put(["T1", "T2", "T3"]);
  expect(b.take("T1")).toBe(false);
  a.give("T1");
  expect(b.take("T1")).toBe(false);
  a.give("T2");
  expect(b.take("T1")).toBe(true);
});

test("a reload keeps the tasks' places and the spot in line for a worker, and no checks. A quit keeps nothing", async () => {
  const home = temp();
  // The parent's pid stands for the supervisor's.
  const old = await open(home, "/a", 1, process.ppid);
  const b = await open(home, "/b", 1);
  expect([old.take("T1"), old.takeCheck("c1", 1), old.takeCheck("c2", 1)]).toEqual([true, true, false]);
  expect([old.take("T2"), b.take("T1")]).toEqual([false, false]);
  old.close(true);
  expect([b.takeCheck("c", 1), b.take("T1")]).toEqual([true, false]);
  // Closed, it changes nothing more.
  old.give("T1");
  expect(old.take("T1")).toBe(false);

  const next = await open(home, "/a", 1, process.ppid);
  expect([next.has("T1"), next.take("T1")]).toEqual([true, true]);
  next.hold([]);
  expect([b.take("T1"), next.take("T2")]).toEqual([false, true]);
  next.close();
  expect(b.take("T1")).toBe(true);
  expect(Object.values(newest(home).state.orbits).map((o) => o.repo)).toEqual(["/b"]);
});

test("an open Orbit puts its places back when the folder is deleted or a file doesn't parse", async () => {
  const home = temp();
  const [a, b] = [await open(home, "/a", 1), await open(home, "/b", 1)];
  expect(a.take("T1")).toBe(true);
  writeFileSync(join(placesDir(home), `${newest(home).n + 1}.json`), "");
  a.put([]);
  expect(b.take("T1")).toBe(false);
  rmSync(placesDir(home), { recursive: true });
  a.put([]);
  expect(b.take("T1")).toBe(false);
});

test("the checks of two Orbits take turns, and a check's time starts when it gets its slot", async () => {
  const [home, dir] = [temp(), temp()];
  const [a, b] = [await open(home, "/a", 9), await open(home, "/b", 9)];
  setCheckSlots(1, a);
  try {
    expect(b.takeCheck("theirs", 1)).toBe(true);
    // 0.02 minutes is 1.2 seconds, less than it waits.
    const mine = runCheck(dir, "sleep 0.2; echo done", "T1", 0.02);
    await Bun.sleep(1_500);
    expect(b.takeCheck("later", 1)).toBe(false);
    b.giveCheck("theirs");
    expect(b.takeCheck("later", 1)).toBe(false);
    expect(await mine).toEqual({ ok: true, output: "done\n" });
    expect(b.takeCheck("later", 1)).toBe(true);
    b.giveCheck("later");
    // Each way a check ends gives its slot back.
    expect((await runCheck(dir, "false")).ok).toBe(false);
    await expect(runCheck(join(dir, "gone"), "true")).rejects.toThrow();
    expect(b.takeCheck("free", 1)).toBe(true);
  } finally {
    setCheckSlots(1);
  }
});

test("a reload's stop signal gives back a running check's shared slot and a waiting one's spot", async () => {
  const [home, dir] = [temp(), temp()];
  const [a, b] = [await open(home, "/a", 9), await open(home, "/b", 9)];
  setCheckSlots(1, a);
  try {
    const stop = new AbortController();
    const reason = new Error("reloading");
    const both = Promise.allSettled([
      runCheck(dir, "touch on; sleep 30", undefined, undefined, stop.signal),
      runCheck(dir, "touch waited", undefined, undefined, stop.signal),
    ]);
    await pollUntil(() => existsSync(join(dir, "on")));
    expect(b.takeCheck("c", 1)).toBe(false);
    stop.abort(reason);
    expect(await both).toEqual([
      { status: "rejected", reason },
      { status: "rejected", reason },
    ]);
    expect(b.takeCheck("c", 1)).toBe(true);
    expect(existsSync(join(dir, "waited"))).toBe(false);
  } finally {
    setCheckSlots(1);
  }
});
