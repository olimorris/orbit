import { expect, onTestFinished, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAwake, hasAwakeTool, type AwakeSystem } from "../src/awake.ts";
import { initLog, stopLog } from "../src/log.ts";
import type { Task } from "../src/tui/model.ts";
import { tempDir } from "./temp.ts";

const tasks = (...status: Task["status"][]) => status.map((s) => ({ status: s }));

const mac: AwakeSystem = {
  platform: "darwin",
  which: (cmd) => (cmd === "caffeinate" ? cmd : null),
  run: () => Promise.reject(new Error("a Mac runs nothing first")),
};

function fake(opts: { on?: boolean; system?: AwakeSystem } = {}) {
  const started: string[][] = [];
  let killed = 0;
  let endEarly = () => {};
  const awake = createAwake({
    on: opts.on ?? true,
    system: opts.system ?? mac,
    start: (cmd) => {
      started.push(cmd);
      const exited = new Promise<void>((resolve) => {
        endEarly = resolve;
      });
      return { kill: () => void killed++, exited };
    },
  });
  return { awake, started, killed: () => killed, endEarly: () => endEarly() };
}

/** A Linux machine whose systemd allows only these locks. `tried` lists each lock asked for, in order. */
function linux(allowedLocks: string[], opts: { neverAskOption?: boolean } = {}) {
  const tried: string[][] = [];
  const system: AwakeSystem = {
    platform: "linux",
    which: (cmd) => (cmd === "systemd-inhibit" ? cmd : null),
    async run(cmd) {
      if (cmd.includes("--help")) return { ok: true, out: opts.neverAskOption ? "     --no-ask-password" : "" };
      tried.push(cmd);
      return { ok: allowedLocks.some((lock) => cmd.includes(`--what=${lock}`)), out: "" };
    },
  };
  return { system, tried };
}

/** Lets the hold's background steps finish. The fakes answer at once. */
const settle = () => Bun.sleep(0);

const holdOf = (lock: string, neverAsk: string[] = []) => [
  "systemd-inhibit",
  ...neverAsk,
  `--what=${lock}`,
  "--mode=block",
  "--who=Orbit",
  "--why=A task is working",
];
// It ends when this process does, which ends the hold with it.
const untilOrbitEnds = ["tail", `--pid=${process.pid}`, "-f", "/dev/null"];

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
  for (const f of [fake({ on: false }), fake({ system: { ...mac, which: () => null } })]) {
    f.awake.update(tasks("working"));
    f.awake.stop();
    expect(f.started).toEqual([]);
  }
});

test("macOS needs caffeinate, Linux needs systemd-inhibit, and nothing else can keep awake", () => {
  const only = (tool: string) => (cmd: string) => (cmd === tool ? cmd : null);
  expect(hasAwakeTool({ platform: "darwin", which: only("caffeinate") })).toBe(true);
  expect(hasAwakeTool({ platform: "darwin", which: only("systemd-inhibit") })).toBe(false);
  expect(hasAwakeTool({ platform: "linux", which: only("systemd-inhibit") })).toBe(true);
  expect(hasAwakeTool({ platform: "linux", which: only("caffeinate") })).toBe(false);
  expect(hasAwakeTool({ platform: "win32", which: (cmd) => cmd })).toBe(false);
});

test("on Linux, working tasks share one hold, released when none works and taken again when one does", async () => {
  const f = fake({ system: linux(["sleep:idle", "idle"]).system });
  f.awake.update(tasks("queued"));
  await settle();
  expect(f.started).toEqual([]);
  f.awake.update(tasks("working"));
  f.awake.update(tasks("working", "working"));
  await settle();
  f.awake.update(tasks("done", "working"));
  await settle();
  expect(f.started).toEqual([[...holdOf("sleep:idle"), ...untilOrbitEnds]]);
  expect(f.killed()).toBe(0);
  f.awake.update(tasks("done", "done"));
  expect(f.killed()).toBe(1);
  f.awake.update(tasks("working"));
  await settle();
  expect(f.started.length).toBe(2);
  f.awake.stop();
  expect(f.killed()).toBe(2);
});

test("on Linux, a refused sleep lock falls back to an idle one", async () => {
  const machine = linux(["idle"]);
  const f = fake({ system: machine.system });
  f.awake.update(tasks("working"));
  await settle();
  expect(machine.tried).toEqual([
    [...holdOf("sleep:idle"), "true"],
    [...holdOf("idle"), "true"],
  ]);
  expect(f.started).toEqual([[...holdOf("idle"), ...untilOrbitEnds]]);
});

test("on Linux, two refusals are logged, and not retried until tasks stop and start again", async () => {
  const dir = tempDir("orbit-awake-");
  initLog(dir, {});
  onTestFinished(stopLog);
  const machine = linux([]);
  const f = fake({ system: machine.system });
  f.awake.update(tasks("working"));
  await settle();
  f.awake.update(tasks("working", "working"));
  await settle();
  expect(machine.tried.length).toBe(2);
  expect(f.started).toEqual([]);
  f.awake.update(tasks("done"));
  stopLog();
  const events = readFileSync(join(dir, ".orbit/state/log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).event);
  expect(events).toEqual(["launch", "awake_refused"]);
  f.awake.update(tasks("working"));
  await settle();
  expect(machine.tried.length).toBe(4);
});

test("on Linux, every attempt says never to ask for a password when systemd-inhibit has the option", async () => {
  const machine = linux(["idle"], { neverAskOption: true });
  const f = fake({ system: machine.system });
  f.awake.update(tasks("working"));
  await settle();
  expect(machine.tried.length).toBe(2);
  for (const cmd of [...machine.tried, ...f.started]) expect(cmd).toContain("--no-ask-password");
});

test("on Linux, nothing is tried when systemd-inhibit can't say whether it has the option", async () => {
  const ran: string[][] = [];
  const system: AwakeSystem = {
    ...linux([]).system,
    async run(cmd) {
      ran.push(cmd);
      return { ok: false, out: "" };
    },
  };
  const f = fake({ system });
  f.awake.update(tasks("working"));
  await settle();
  expect(ran).toEqual([["systemd-inhibit", "--help"]]);
  expect(f.started).toEqual([]);
});

test("on Linux, a release while the lock is still being asked for starts no hold", async () => {
  for (const end of ["none working", "stop"]) {
    const f = fake({ system: linux(["sleep:idle"]).system });
    f.awake.update(tasks("working"));
    if (end === "stop") f.awake.stop();
    else f.awake.update(tasks("done"));
    await settle();
    expect(f.started).toEqual([]);
  }
});

test("on Linux, a hold that ends early isn't retried or killed", async () => {
  const f = fake({ system: linux(["sleep:idle"]).system });
  f.awake.update(tasks("working"));
  await settle();
  f.endEarly();
  await settle();
  f.awake.update(tasks("working", "working"));
  await settle();
  expect(f.started.length).toBe(1);
  f.awake.stop();
  expect(f.killed()).toBe(0);
});
