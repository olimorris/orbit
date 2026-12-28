// The machine's readings, and when it's short of memory or CPU (ADR 0061).
import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { systemReadings, unreadable, waitedFor, waitNote, type MemoryReading } from "../src/machine.ts";
import { fakeMachine } from "./fixtures/machine.ts";

test("CPU is short from 90% over 15 seconds, and has room again only at 70%", async () => {
  const { machine, is, pass } = fakeMachine({ cpu: 0.2 });
  await pass(30_000);
  is.cpu = 1;
  // 12 of the last 15 seconds: 84%.
  await pass(12_000);
  expect(machine.isShort("CPU")).toBe(false);
  await pass(3_000);
  expect(machine.isShort("CPU")).toBe(true);
  is.cpu = 0.75;
  await pass(60_000);
  expect(machine.isShort("CPU")).toBe(true);
  is.cpu = 0.69;
  await pass(12_000);
  expect(machine.isShort("CPU")).toBe(true);
  await pass(3_000);
  expect(machine.isShort("CPU")).toBe(false);
  is.cpu = 0.89;
  await pass(60_000);
  expect(machine.isShort("CPU")).toBe(false);
  expect(machine.isShort("memory")).toBe(false);
});

for (const [kind, room, low, between] of [["level", 1, 2, undefined], ["pressure", 2, 10, 5], ["available", 20.1, 9.9, 15]] as const) {
  test(`memory (${kind}) is short after 15 seconds of low readings, and has room again after 30 seconds of fine ones`, async () => {
    const { machine, is, pass } = fakeMachine({ memory: { kind, value: room } });
    const short = () => machine.isShort("memory");
    const set = (value: number) => { is.memory = { kind, value } as MemoryReading; };
    await pass(3_000);
    set(low);
    // The first low reading, then 12 seconds more: a spike holds nothing.
    await pass(15_000);
    expect(short()).toBe(false);
    set(room);
    await pass(3_000);
    set(low);
    await pass(15_000);
    expect(short()).toBe(false);
    await pass(3_000);
    expect(short()).toBe(true);
    set(room);
    await pass(30_000);
    expect(short()).toBe(true);
    if (between !== undefined) {
      // Neither low nor fine, so the 30 seconds start again.
      set(between);
      await pass(60_000);
      expect(short()).toBe(true);
      set(room);
      await pass(30_000);
      expect(short()).toBe(true);
    }
    await pass(3_000);
    expect(short()).toBe(false);
  });
}

test("with no readings yet there's room, and the first ones are judged by what there is", async () => {
  const { machine, pass } = fakeMachine({ cpu: 1, memory: { kind: "level", value: 4 } });
  expect([machine.isShort("memory"), machine.isShort("CPU")]).toEqual([false, false]);
  await pass(3_000);
  expect([machine.isShort("memory"), machine.isShort("CPU")]).toEqual([true, false]);
  await pass(3_000);
  expect(machine.isShort("CPU")).toBe(true);
});

test("a reading that fails or hangs counts as room and is logged once, and the other one still counts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-machine-"));
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  onTestFinished(() => stopLog());
  const { machine, is, pass, level } = fakeMachine({ cpu: 1, memory: { kind: "level", value: 2 } });
  await pass(18_000);
  expect([machine.isShort("memory"), machine.isShort("CPU")]).toEqual([true, true]);
  is.memory = () => new Promise(() => {});
  await pass(9_000);
  expect([machine.isShort("memory"), machine.isShort("CPU")]).toEqual([false, true]);
  is.cpu = new Error("no times");
  level(2);
  await pass(18_000);
  expect([machine.isShort("memory"), machine.isShort("CPU")]).toEqual([true, false]);
  is.memory = async () => { throw new Error("gone"); };
  await pass(9_000);
  expect(machine.isShort("memory")).toBe(false);
  flushLog();
  const failures = readFileSync(file, "utf8").trim().split("\n").filter((l) => l.includes("read_"));
  expect(failures).toHaveLength(2);
  expect(failures[0]).toContain("No answer in 20 ms");
  expect(failures[1]).toContain("no times");
});

test("start() reads at once, not again for a few seconds however many wait, and stop() ends it", async () => {
  const { machine, is } = fakeMachine();
  machine.start();
  machine.start();
  onTestFinished(() => machine.stop());
  await Promise.all([machine.nextReading(), machine.nextReading(), machine.nextReading()]);
  await Bun.sleep(300);
  expect(is.reads).toBe(1);
  machine.stop();
  await Bun.sleep(3_100);
  expect(is.reads).toBe(1);
});

test("waiting for a reading ends when it's stopped", async () => {
  const { machine } = fakeMachine();
  const stop = new AbortController();
  const next = machine.nextReading(stop.signal);
  stop.abort();
  await next;
  await machine.nextReading(stop.signal);
});

const files = (all: Record<string, string>) => async (path: string) => { if (!(path in all)) throw new Error("ENOENT"); return all[path]!; };
const PRESSURE = "some avg10=12.34 avg60=1.00 avg300=0.10 total=123\nfull avg10=99.00 avg60=0.00 avg300=0.00 total=1\n";
const MEMINFO = "MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:    4000000 kB\n";

test("Linux memory is the pressure file's some avg10, or what's available when there's no such file", async () => {
  const linux = (all: Record<string, string>) => systemReadings({ platform: "linux", file: files(all) }).memory();
  expect(await linux({ "/proc/pressure/memory": PRESSURE, "/proc/meminfo": MEMINFO })).toEqual({ kind: "pressure", value: 12.34 });
  expect(await linux({ "/proc/meminfo": MEMINFO })).toEqual({ kind: "available", value: 25 });
  await expect(linux({ "/proc/meminfo": "MemTotal: 16 kB\n" })).rejects.toThrow("MemAvailable");
  await expect(linux({})).rejects.toThrow();
});

test("macOS memory is the kernel's pressure level, and any other system can't be read", async () => {
  const mac = (out: string) => systemReadings({ platform: "darwin", run: async () => out }).memory();
  expect(await mac("4\n")).toEqual({ kind: "level", value: 4 });
  await expect(mac("")).rejects.toThrow("Couldn't read");
  await expect(mac("0\n")).rejects.toThrow();
  await expect(systemReadings({ platform: "win32" }).memory()).rejects.toThrow("win32");
});

test("CPU is every core's time, busy and in all, and no cores is a failure", () => {
  const core = { times: { user: 5, nice: 1, sys: 2, idle: 10, irq: 2 } };
  expect(systemReadings({ cores: () => [core, core] }).cpu()).toEqual({ busy: 20, total: 40 });
  expect(() => systemReadings({ cores: () => [] }).cpu()).toThrow();
});

test("unreadable names what can't be read, and this machine can be", async () => {
  expect(await unreadable()).toEqual([]);
  const broken = systemReadings({ platform: "linux", file: files({}), cores: () => [] });
  expect(await unreadable(broken)).toEqual(["CPU", "memory"]);
  expect(await unreadable({ cpu: () => ({ busy: 0, total: 1 }), memory: () => new Promise(() => {}) }, 20)).toEqual(["memory"]);
});

test("only a machine wait's own note is read back as one", () => {
  for (const what of ["memory", "CPU"] as const) expect(waitedFor(waitNote(what))).toBe(what);
  for (const note of [undefined, "", "Waiting for T3 to finish.", "Waiting for a free worker. 3 are busy."]) expect(waitedFor(note)).toBeUndefined();
});
