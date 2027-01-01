// A saved prompt's set time (ADR 0088): when Orbit's code starts it by itself, once or every week. Times are wall-clock
// times on this machine, so 9am stays 9am when the clocks change.
import { log, logError } from "../log.ts";
import {
  listSavedPrompts,
  readSavedPrompt,
  savedPromptNames,
  writeSavedPrompt,
  type SavedPrompt,
} from "./saved-prompts.ts";

/** In the order of Date.getDay(). */
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
/** The days as people list them, for the tool and for the words. */
export const WEEK = [...DAYS.slice(1), DAYS[0]!];
const MONTHS = "January February March April May June July August September October November December".split(" ");

/** date is "2027-01-31" and time is "14:00". days has at least one day, in WEEK's order. */
export type SetTime = { date: string; time: string } | { days: string[]; time: string };

/**
 * The `runAt` field of a saved prompt's file. Every set time up to usedUntil (an ISO time) has had its start, or was
 * never owed one. It's missing only on a time someone added by hand.
 */
type RunAt = { setTime: SetTime; usedUntil?: string };

export type TimeChange =
  { action: "set-time"; name: string; setTime: SetTime } | { action: "remove-time"; name: string };

const CAN_DO =
  "A saved prompt can run once, with date and time, or every week on one or more days, with days and time. All seven days make it daily. Nothing else works, such as monthly or every 2 hours.";

// Reading a time

const isRealDate = (date: string) => {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const made = new Date(year, month - 1, day);
  return made.getMonth() === month - 1 && made.getDate() === day;
};

/** Reads a set time, from the tool or from a file. Throws with what's wrong. */
function parseSetTime({ date, days, time }: Record<string, unknown>): SetTime {
  if ((date === undefined) === (days === undefined)) throw new Error(`Give either date or days. ${CAN_DO}`);
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error('time must be a 24-hour time, like "09:00" or "14:30".');
  if (date !== undefined) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRealDate(date))
      throw new Error('date must be a real date, like "2027-01-31".');
    return { date, time };
  }
  const isDayList = Array.isArray(days) && days.length > 0 && days.every((day) => WEEK.includes(day));
  if (!isDayList) throw new Error(`days must be a list with at least one of: ${WEEK.join(", ")}. ${CAN_DO}`);
  return { days: WEEK.filter((day) => days.includes(day)), time };
}

/** The saved prompt's `runAt` field. Undefined when it has none. Throws when it can't be read. */
function readRunAt({ name, otherFields: { runAt } }: SavedPrompt): RunAt | undefined {
  if (runAt === undefined || runAt === null) return undefined;
  try {
    const fields = runAt as Record<string, unknown>;
    const { usedUntil } = fields;
    const isTime = typeof usedUntil === "string" && !Number.isNaN(Date.parse(usedUntil));
    if (usedUntil !== undefined && !isTime) throw new Error("usedUntil isn't a time.");
    return { setTime: parseSetTime(fields), usedUntil: usedUntil as string | undefined };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`The saved prompt "${name}" can't start by itself, because its runAt can't be read: ${why}`);
  }
}

/** Writes the saved prompt with this set time, or with none. Nothing up to usedUntilMs will start it. */
function writeRunAt(repo: string, saved: SavedPrompt, setTime: SetTime | undefined, usedUntilMs: number) {
  const { runAt: _, ...otherFields } = saved.otherFields;
  const runAt = setTime && { ...setTime, usedUntil: new Date(usedUntilMs).toISOString() };
  writeSavedPrompt(repo, { ...saved, otherFields: { ...otherFields, ...(runAt ? { runAt } : {}) } });
}

// Working out the next one

/** The first set time after afterMs, in ms. Undefined when a one-off time isn't after it. */
export function nextRunAfter(setTime: SetTime, afterMs: number): number | undefined {
  const [hour, minute] = setTime.time.split(":").map(Number) as [number, number];
  if ("date" in setTime) {
    const [year, month, day] = setTime.date.split("-").map(Number) as [number, number, number];
    const at = new Date(year, month - 1, day, hour, minute).getTime();
    return at > afterMs ? at : undefined;
  }
  const from = new Date(afterMs);
  // Today counts, and so does the same day next week. Each day is made from its date, since days aren't all 24 hours.
  for (let ahead = 0; ahead <= 7; ahead++) {
    const at = new Date(from.getFullYear(), from.getMonth(), from.getDate() + ahead, hour, minute);
    if (at.getTime() > afterMs && setTime.days.includes(DAYS[at.getDay()]!)) return at.getTime();
  }
  return undefined;
}

// Saying it in plain words

const capitalised = (word: string) => word[0]!.toUpperCase() + word.slice(1);

/** "9:00am" */
const clockText = (at: Date) => {
  const minutes = String(at.getMinutes()).padStart(2, "0");
  return `${at.getHours() % 12 || 12}:${minutes}${at.getHours() < 12 ? "am" : "pm"}`;
};

/** "Monday 4 January 2027 at 9:00am" */
export function momentText(ms: number): string {
  const at = new Date(ms);
  const day = capitalised(DAYS[at.getDay()]!);
  return `${day} ${at.getDate()} ${MONTHS[at.getMonth()]} ${at.getFullYear()} at ${clockText(at)}`;
}

const nowText = (now: number) => `It's now ${momentText(now)} on this machine.`;

/** "every Monday and Friday at 9:00am", or "once, on Monday 4 January 2027 at 9:00am" */
export function setTimeText(setTime: SetTime): string {
  if ("date" in setTime) return `once, on ${momentText(nextRunAfter(setTime, -Infinity)!)}`;
  const names = setTime.days.map(capitalised);
  const last = names.pop()!;
  const listed = names.length ? `${names.join(", ")} and ${last}` : last;
  const days = setTime.days.length === WEEK.length ? "day" : listed;
  const [hour, minute] = setTime.time.split(":").map(Number) as [number, number];
  return `every ${days} at ${clockText(new Date(2027, 0, 1, hour, minute))}`;
}

/** When the saved prompt runs next, for a list of them. Undefined when it has no time. */
export function nextRunText(saved: SavedPrompt): string | undefined {
  let runAt: RunAt | undefined;
  try {
    runAt = readRunAt(saved);
  } catch (e) {
    return (e as Error).message;
  }
  if (!runAt) return undefined;
  const next = nextRunAfter(runAt.setTime, runAt.usedUntil ? Date.parse(runAt.usedUntil) : Date.now());
  if (next === undefined) return undefined;
  const repeats = "days" in runAt.setTime ? ` (${setTimeText(runAt.setTime)})` : "";
  const paused = saved.paused ? ", but it won't start while it's paused" : "";
  return `runs next on ${momentText(next)}${repeats}${paused}`;
}

/** So the orchestrator can turn "tomorrow at 2pm" into a date, and check the one it gave. */
export const machineTimeText = () => nowText(Date.now());

// Changing one

/** What the orchestrator asked for. Throws with what to fix. */
export function parseTimeChange(repo: string, args: Record<string, unknown>): TimeChange {
  const { name: rawName, remove, ...timeFields } = args;
  const name = String(rawName ?? "").trim();
  const saved = readSavedPrompt(repo, name);
  if (!saved) throw new Error(`No saved prompt is called "${name}". ${savedPromptNames(repo)}`);
  if (remove === true) {
    if (Object.keys(timeFields).length)
      throw new Error("remove goes alone, with no date, days or time. Nothing was changed.");
    if (!saved.otherFields.runAt) throw new Error(`The saved prompt "${name}" has no time to remove.`);
    return { action: "remove-time", name };
  }
  const setTime = parseSetTime(timeFields);
  const now = Date.now();
  if (nextRunAfter(setTime, now) === undefined)
    throw new Error(`That time has already passed. ${nowText(now)} Nothing was changed.`);
  return { action: "set-time", name, setTime };
}

/** The set time a saved prompt has, in plain words. Undefined when it has none that can be read. */
function currentTimeText(saved: SavedPrompt | undefined): string | undefined {
  try {
    const runAt = saved && readRunAt(saved);
    return runAt && setTimeText(runAt.setTime);
  } catch {
    return undefined;
  }
}

/** What the plan question about a change asks. */
export function timeQuestionText(repo: string, change: TimeChange): string {
  const { name } = change;
  const saved = readSavedPrompt(repo, name);
  const current = currentTimeText(saved);
  if (change.action === "remove-time") {
    const runs = current ? ` It runs ${current}.` : "";
    return `Remove the time from the saved prompt "${name}"?${runs} The prompt itself stays, and /run ${name} still runs it.`;
  }
  const replaces = current ? ` This replaces the time it has: ${current}.` : "";
  const paused = saved?.paused ? " It's paused, so it won't start by itself until it's unpaused." : "";
  return `Run the saved prompt "${name}" ${setTimeText(change.setTime)}?${replaces} Each run may create tasks without asking you first.${paused}`;
}

/** Makes the change the user said yes to, and returns the line that says so. */
export function applyTimeChange(repo: string, change: TimeChange): string {
  const { name } = change;
  const saved = readSavedPrompt(repo, name);
  if (!saved) return `Orbit changed nothing: the saved prompt "${name}" is gone.`;
  const now = Date.now();
  if (change.action === "remove-time") {
    writeRunAt(repo, saved, undefined, now);
    return `Orbit removed the time from the saved prompt "${name}". Run it with /run ${name}.`;
  }
  const words = setTimeText(change.setTime);
  if (nextRunAfter(change.setTime, now) === undefined)
    return `Orbit set no time for the saved prompt "${name}": its time passed before the yes (${words}).`;
  writeRunAt(repo, saved, change.setTime, now);
  return `Orbit set the saved prompt "${name}" to run ${words}. Orbit has to be open then, or orbit serve running.`;
}

// Watching the clock

/** How often the wall clock is compared. One long timer would stop while the machine sleeps. */
const TICK_MS = 15_000;
/** A start this long after its set time is said to be late. */
const LATE_MS = 2 * 60_000;

/** A set time that came. when: in plain words. isLate: it came while Orbit was closed, held or asleep. */
export type DueTime = { when: string; isLate: boolean };

/**
 * Starts each saved prompt whose set time has come, now and on every tick. However many times passed, it starts once.
 * While isHeld says so, a time that comes is left as it is, for a later tick or the next Orbit.
 */
export function watchSavedPromptTimes({
  repo,
  isHeld,
  start,
  notice,
  now = Date.now,
  tickMs = TICK_MS,
}: {
  repo: string;
  isHeld: () => boolean;
  start: (name: string, due: DueTime) => void;
  notice: (text: string) => void;
  /** Tests pass a clock and a short tick. */
  now?: () => number;
  tickMs?: number;
}) {
  const toldProblems = new Set<string>();

  const startIfDue = (saved: SavedPrompt) => {
    const runAt = readRunAt(saved);
    if (!runAt) return;
    const { setTime, usedUntil } = runAt;
    const time = now();
    // Added by hand, so it counts from now.
    if (usedUntil === undefined) return writeRunAt(repo, saved, setTime, time);
    const dueAt = nextRunAfter(setTime, Date.parse(usedUntil));
    if (dueAt === undefined || dueAt > time) return;
    // On disk before the run is handed on: a crash here loses the run, and never starts it twice.
    writeRunAt(repo, saved, "days" in setTime ? setTime : undefined, time);
    const isLate = time - dueAt > LATE_MS;
    log("engine", "saved_prompt_due", { name: saved.name, dueAt: new Date(dueAt).toISOString(), isLate });
    start(saved.name, { when: setTimeText(setTime), isLate });
  };

  const check = () => {
    if (isHeld()) return;
    for (const saved of listSavedPrompts(repo).prompts) {
      try {
        startIfDue(saved);
      } catch (e) {
        const problem = e instanceof Error ? e.message : String(e);
        if (toldProblems.has(problem)) continue;
        toldProblems.add(problem);
        logError("engine", "start_saved_prompt_at_its_time", e);
        notice(problem);
      }
    }
  };

  check();
  const timer = setInterval(check, tickMs);
  return { stop: () => clearInterval(timer) };
}
