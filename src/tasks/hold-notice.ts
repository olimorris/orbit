// Tells the user, once per spell, that work is held because the machine is short of memory or CPU (ADR 0061).

import type { Machine, Short } from "../machine.ts";

/** How long work is held before the user is told. */
export const TELL_AFTER_MS = 60_000;

const andList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);

/**
 * The line in the chat. The machine comes first, because the chat joins two of these that differ only by their task:
 * "T1, T2: This machine is short of memory, so it is waiting to start." (noticeShape in src/tui/model.ts).
 */
export function holdText(what: Short, tasks: string[], checks: string[]): string {
  const waiting = [
    ...(tasks.length ? [`${andList(tasks)} ${tasks.length > 1 ? "are" : "is"} waiting to start`] : []),
    ...(checks.length
      ? [checks.length > 1 ? `the checks for ${andList(checks)} are waiting` : `${checks[0]}'s check is waiting`]
      : []),
  ];
  const starts = tasks.length + checks.length > 1 ? "they start" : "it starts";
  return `This machine is short of ${what}, so ${waiting.join(", and ")}. Free some up and ${starts}. (holdNewWorkWhenMachineBusy)`;
}

/**
 * Counts how long work has been held, and says so once per spell. A spell begins when work is first held, and ends once
 * the machine is short of neither memory nor CPU. The engine says what's held. Nothing is saved, so a reload starts afresh.
 */
export class HoldNotice {
  private tasks: string[] = [];
  private checks = new Set<string>();
  /** Since when at least one thing has been held, by the machine's clock. */
  private since?: number;
  /** Set once this spell's notice is out. */
  private said = false;
  /** Stops listening to the machine. */
  readonly stop: () => void;

  /** waits: whether a task, or its check, that was held can still start. One that was dropped can't. */
  constructor(
    private machine: Machine,
    private say: (text: string) => void,
    private waits: (id: string, held: "task" | "check") => boolean,
  ) {
    this.stop = machine.onReading(() => this.look());
  }

  /** The queued tasks that low memory holds now, in place of the ones before. */
  holdTasks(ids: string[]) {
    this.tasks = ids;
    this.count();
  }

  /** A task's check waits for the machine, or no longer does. */
  holdCheck(id: string, held: boolean) {
    if (held) this.checks.add(id);
    else this.checks.delete(id);
    this.count();
  }

  /** What's held now, and what for. Memory comes first when both are short, as on the task's row. CPU holds no task. */
  private held() {
    const what: Short | undefined = this.machine.isShort("memory")
      ? "memory"
      : this.machine.isShort("CPU")
        ? "CPU"
        : undefined;
    if (!what) return undefined;
    const tasks = what === "memory" ? this.tasks.filter((id) => this.waits(id, "task")) : [];
    const checks = [...this.checks].filter((id) => this.waits(id, "check"));
    return { what, tasks, checks };
  }

  /** Starts the minute with the first thing held, and drops it with the last. Returns what's held, if anything is. */
  private count() {
    // Once it's said, only the end of the spell matters.
    if (this.said) return undefined;
    const held = this.held();
    if (!held || !(held.tasks.length || held.checks.length)) {
      this.since = undefined;
      return undefined;
    }
    this.since ??= this.machine.now();
    return held;
  }

  private look() {
    if (!this.machine.isShort("memory") && !this.machine.isShort("CPU")) this.said = false;
    const held = this.count();
    if (!held || this.machine.now() - this.since! < TELL_AFTER_MS) return;
    this.said = true;
    this.since = undefined;
    this.say(holdText(held.what, held.tasks, held.checks));
  }
}
