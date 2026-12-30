// Whether this machine is short of CPU or memory (ADR 0061), or quiet (ADR 0062). It knows nothing about tasks or checks:
// it reads, and says which. Only made with holdNewWorkWhenMachineBusy or workers.maxAcrossReposWhenQuiet set.

import { cpus } from "node:os";
import { readFile } from "node:fs/promises";
import { log, logError } from "./log.ts";

/** What the machine can be short of. */
export type Short = "memory" | "CPU";

/** How often the machine is read. */
export const READ_EVERY_MS = 3_000;
/** A reading that takes longer than this has failed. */
export const READ_TIMEOUT_MS = 2_000;
/** What CPU use is averaged over, and how long memory must be low for. */
export const WINDOW_MS = 15_000;
/** How long memory must be fine for before there's room again. */
export const ROOM_MS = 30_000;
/** How long anything is held. After this, one thing starts anyway. */
export const HOLD_MS = 5 * 60_000;
/** The busy share of all the cores, 0 to 1. */
export const CPU_HOLDS = 0.9;
export const CPU_ROOM = 0.7;
/** How long every reading must show clear room before the machine is quiet. */
export const QUIET_MS = 60_000;
/** Clear room: the busy share of all the cores, and the percentage of memory that's available. */
export const CPU_QUIET = 0.5;
export const MEMORY_QUIET = 40;

/** CPU time since the machine started, over every core. */
export type CpuTimes = { busy: number; total: number };
/**
 * One look at memory.
 * - level: macOS's pressure level. 1 is normal, 2 is warn, 4 is critical.
 * - pressure: the percentage of the last 10 seconds that something on Linux waited for memory.
 * - available: the percentage of memory that's available, on a Linux with no pressure file.
 *
 * available, beside a level or a pressure: the same percentage, for telling whether the machine is quiet. Unset when it
 * can't be read.
 */
export type MemoryReading = { kind: "level" | "pressure" | "available"; value: number; available?: number };
/** The readings that say the machine is quiet: the busy share of all the cores, and memory. */
export type Quiet = { cpu: number; memory: MemoryReading };

const availableOf = (r: MemoryReading): number | undefined => (r.kind === "available" ? r.value : r.available);

/** When each kind of reading is low, and when it's fine again. Between the two, nothing changes. */
export const MEMORY: Record<MemoryReading["kind"], { low: (v: number) => boolean; fine: (v: number) => boolean }> = {
  level: { low: (v) => v >= 2, fine: (v) => v <= 1 },
  pressure: { low: (v) => v >= 10, fine: (v) => v <= 2 },
  available: { low: (v) => v < 10, fine: (v) => v > 20 },
};

/** Where the readings come from. Each throws when it can't be read. Tests pass a fake. */
export type Readings = { cpu(): CpuTimes; memory(): Promise<MemoryReading> };

/** What the readings are taken from. Tests pass fakes. */
type System = {
  platform: string;
  cores: () => { times: Record<string, number> }[];
  file: (path: string) => Promise<string>;
  run: (cmd: string[]) => Promise<string>;
};

const system: System = {
  platform: process.platform,
  cores: cpus,
  file: (path) => readFile(path, "utf8"),
  async run(cmd) {
    const p = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: READ_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error(`${cmd.join(" ")} failed.`);
    return out;
  },
};

/** A number from text, or an error that names what couldn't be read. */
function number(text: string | undefined, what: string): number {
  const n = text?.trim() ? Number(text) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Couldn't read ${what}.`);
  return n;
}

/** The percentage of memory available, or nothing when it can't be read: only quiet needs it, so the rest of the reading still counts. */
function percentage(read: () => number): { available?: number } {
  try {
    return { available: read() };
  } catch {
    return {};
  }
}

/** This machine's own readings, on macOS and Linux. */
export function systemReadings(over: Partial<System> = {}): Readings {
  const { platform, cores, file, run } = { ...system, ...over };
  return {
    cpu() {
      let busy = 0,
        total = 0;
      for (const { times } of cores()) {
        const all = Object.values(times).reduce((a, b) => a + b, 0);
        total += all;
        busy += all - times.idle!;
      }
      if (!(total > 0)) throw new Error("The system gives no CPU times.");
      return { busy, total };
    },
    async memory() {
      if (platform === "darwin") {
        // One line each. -i leaves out one this macOS doesn't have, so the level is still read without the percentage.
        const [first, second] = (
          await run(["/usr/sbin/sysctl", "-i", "-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level"])
        ).split("\n");
        const level = number(first, "the memory pressure level");
        if (level < 1) throw new Error(`The memory pressure level is ${level}.`);
        return { kind: "level", value: level, ...percentage(() => number(second, "the memory available")) };
      }
      if (platform !== "linux") throw new Error(`Orbit can't read memory on ${platform}.`);
      // The file is missing, or refuses to be read, when the kernel has pressure turned off.
      const pressure = /^some avg10=([\d.]+)/m.exec(await file("/proc/pressure/memory").catch(() => ""))?.[1];
      const info = await file("/proc/meminfo").catch((e) => {
        if (pressure === undefined) throw e;
        return "";
      });
      const kb = (key: string) =>
        number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(info)?.[1], `${key} in /proc/meminfo`);
      const available = () => (kb("MemAvailable") / kb("MemTotal")) * 100;
      if (pressure !== undefined)
        return { kind: "pressure", value: number(pressure, "the memory pressure"), ...percentage(available) };
      return { kind: "available", value: available() };
    },
  };
}

/** Rejects once ms has passed, so a reading that hangs can't hold up the next one. */
async function within<T>(ms: number, reading: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reading,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms.`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What can't be read on this machine, for orbit doctor. quiet: what's needed to tell that it's quiet counts too. */
export async function unreadable(
  from: Readings = systemReadings(),
  timeout = READ_TIMEOUT_MS,
  quiet = false,
): Promise<Short[]> {
  const out: Short[] = [];
  try {
    from.cpu();
  } catch {
    out.push("CPU");
  }
  try {
    const memory = await within(timeout, from.memory());
    if (quiet && availableOf(memory) === undefined) out.push("memory");
  } catch {
    out.push("memory");
  }
  return out;
}

/** The note on what waits for the machine. */
export const waitNote = (what: Short) => `Waiting for ${what}.`;
/** What a note says it waits for, or undefined for any other note. */
export const waitedFor = (note: string | undefined): Short | undefined =>
  (["memory", "CPU"] as const).find((what) => note === waitNote(what));

/**
 * Reads the machine every few seconds, and says what it's short of. What can't be read counts as room. The readings are
 * shared, so any number of callers cost no more than one.
 */
export class Machine {
  private short: Record<Short, boolean> = { memory: false, CPU: false };
  /** CPU times from the last WINDOW_MS, oldest first. */
  private times: (CpuTimes & { at: number })[] = [];
  /** Since when memory has been low, or fine. Neither is set between the two. */
  private lowSince?: number;
  private fineSince?: number;
  /** The last readings in a row that showed clear room, with when the row began. Unset after one that didn't, or that failed. */
  private clearCpu?: { since: number; share: number };
  private clearMemory?: { since: number; reading: MemoryReading };
  private readAt = -Infinity;
  /** Set once memory has been looked at. */
  private looked = false;
  private failed = new Set<Short>();
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  readonly now: () => number;

  /** now: a clock that only goes forward, in ms. Tests pass a fake, and call read() themselves. */
  constructor(
    private from: Readings = systemReadings(),
    private o: { now?: () => number; timeout?: number } = {},
  ) {
    this.now = o.now ?? (() => performance.now());
  }

  /** Reads now, then again every READ_EVERY_MS until stop(). */
  start() {
    if (this.running) return;
    this.running = true;
    const next = async () => {
      await this.read();
      if (!this.running) return;
      this.timer = setTimeout(() => void next(), READ_EVERY_MS);
      // It must never be what keeps Orbit running.
      this.timer.unref();
    };
    void next();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  /** Whether it's short of this now. Before the first readings, it isn't. */
  isShort(what: Short): boolean {
    return this.short[what];
  }

  /** The readings that say the machine is quiet: both have shown clear room for QUIET_MS. Undefined when it isn't, or can't be told. */
  quiet(): Quiet | undefined {
    const now = this.now();
    const { clearCpu: cpu, clearMemory: memory } = this;
    // Readings that stopped coming say nothing about now.
    if (!cpu || !memory || now - this.readAt > WINDOW_MS || now - Math.max(cpu.since, memory.since) < QUIET_MS)
      return undefined;
    return { cpu: cpu.share, memory: memory.reading };
  }

  /** Calls fn after each reading. The returned function stops that. */
  onReading(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Resolves after the next reading, or once stop is aborted. */
  nextReading(stop?: AbortSignal): Promise<void> {
    if (stop?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        off();
        stop?.removeEventListener("abort", done);
        resolve();
      };
      const off = this.onReading(done);
      stop?.addEventListener("abort", done, { once: true });
    });
  }

  /** One look at both. It never throws. */
  async read() {
    // After a gap, as when the machine slept, a row of clear readings begins again.
    if (this.now() - this.readAt > WINDOW_MS) this.clearCpu = this.clearMemory = undefined;
    try {
      this.judgeCpu(this.from.cpu());
    } catch (e) {
      this.times = [];
      this.clearCpu = undefined;
      this.cantRead("CPU", e);
    }
    try {
      this.judgeMemory(await within(this.o.timeout ?? READ_TIMEOUT_MS, this.from.memory()));
    } catch (e) {
      this.lowSince = this.fineSince = undefined;
      this.looked = true;
      this.clearMemory = undefined;
      this.cantRead("memory", e);
    }
    this.readAt = this.now();
    for (const fn of [...this.listeners]) fn();
  }

  private judgeCpu(t: CpuTimes) {
    const now = this.now();
    this.times.push({ ...t, at: now });
    // The oldest one kept is the newest that's a full window old.
    while (this.times.length > 2 && now - this.times[1]!.at >= WINDOW_MS) this.times.shift();
    const first = this.times[0]!;
    const total = t.total - first.total;
    // A core that goes offline takes its time with it.
    if (total < 0) {
      this.times = [{ ...t, at: now }];
      this.clearCpu = undefined;
      return;
    }
    if (total === 0) return;
    const share = (t.busy - first.busy) / total;
    this.clearCpu = share <= CPU_QUIET ? { since: this.clearCpu?.since ?? now, share } : undefined;
    if (share >= CPU_HOLDS) this.set("CPU", true, share);
    else if (share <= CPU_ROOM) this.set("CPU", false, share);
  }

  private judgeMemory(reading: MemoryReading) {
    const now = this.now();
    const { kind, value } = reading;
    const clear = MEMORY[kind].fine(value) && (availableOf(reading) ?? 0) >= MEMORY_QUIET;
    this.clearMemory = clear ? { since: this.clearMemory?.since ?? now, reading } : undefined;
    const { low, fine } = MEMORY[kind];
    // With no reading before it, the first one is all there is to judge by.
    this.lowSince = low(value) ? (this.lowSince ?? (this.looked ? now : -Infinity)) : undefined;
    this.fineSince = fine(value) ? (this.fineSince ?? now) : undefined;
    this.looked = true;
    if (this.lowSince !== undefined && now - this.lowSince >= WINDOW_MS) this.set("memory", true, value);
    else if (this.fineSince !== undefined && now - this.fineSince >= ROOM_MS) this.set("memory", false, value);
  }

  private set(what: Short, short: boolean, value?: number) {
    if (this.short[what] === short) return;
    this.short[what] = short;
    log("engine", short ? "machine_short" : "machine_room", { what, value });
  }

  /** Counts as room. Said once, not on every reading. */
  private cantRead(what: Short, e: unknown) {
    this.set(what, false);
    if (this.failed.has(what)) return;
    this.failed.add(what);
    logError("engine", `read_${what.toLowerCase()}`, e);
  }
}
