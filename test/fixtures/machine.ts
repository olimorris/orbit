// A machine whose readings and clock a test sets (src/machine.ts).
import { Machine, READ_EVERY_MS, type MemoryReading } from "../../src/machine.ts";

export type FakeMachine = ReturnType<typeof fakeMachine>;

/** cpu: the busy share from now on. memory: the next readings, or a function that fails or hangs. */
export function fakeMachine(start: { cpu?: number; memory?: MemoryReading } = {}) {
  let now = 0,
    busy = 0,
    total = 1;
  const is = {
    cpu: (start.cpu ?? 0.1) as number | Error,
    memory: (start.memory ?? { kind: "level", value: 1, available: 70 }) as
      | MemoryReading
      | (() => Promise<MemoryReading>),
    reads: 0,
  };
  const machine = new Machine(
    {
      cpu() {
        is.reads++;
        if (is.cpu instanceof Error) throw is.cpu;
        return { busy, total };
      },
      memory: async () => (typeof is.memory === "function" ? is.memory() : is.memory),
    },
    { now: () => now, timeout: 20 },
  );
  /** Lets this much time pass, with a reading every few seconds. Whatever waits on a reading gets a turn after each. */
  const pass = async (ms: number) => {
    // Whatever just began waits from now, not from after the first step.
    await Bun.sleep(1);
    for (let left = ms; left > 0; left -= READ_EVERY_MS) {
      const step = Math.min(left, READ_EVERY_MS);
      now += step;
      total += step;
      if (typeof is.cpu === "number") busy += step * is.cpu;
      await machine.read();
      await Bun.sleep(1);
    }
  };
  /**
   * Keeps taking readings until this settles, as a real machine does, then returns it. No time passes, so nothing that
   * waits is let through for having waited too long. For a check that may not be waiting for its next reading yet.
   */
  const readUntil = async <T>(what: Promise<T>): Promise<T> => {
    let settled = false;
    const end = () => {
      settled = true;
    };
    what.then(end, end);
    while (!settled) {
      await machine.read();
      await Bun.sleep(1);
    }
    return what;
  };
  /** Sets the macOS pressure level. */
  const level = (value: number) => {
    is.memory = { kind: "level", value, available: value === 1 ? 70 : 10 };
  };
  /** Memory has been low for long enough to hold work. */
  const lowMemory = async () => {
    level(2);
    await pass(18_000);
  };
  const roomy = async () => {
    level(1);
    is.cpu = 0.1;
    await pass(33_000);
  };
  /** Clear room for long enough to be quiet. */
  const goQuiet = async () => {
    level(1);
    is.cpu = 0.1;
    await pass(81_000);
  };
  return { machine, is, pass, readUntil, level, lowMemory, roomy, goQuiet };
}
