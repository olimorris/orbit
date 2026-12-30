import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * The debug log: one JSON object per line in .orbit/state/log.jsonl, so you can read exactly what happened after a
 * run. Writing never throws and never waits: lines are buffered and appended in the background. Until initLog runs
 * (in tests, the demo), log does nothing.
 */
export type Src = "engine" | "acp" | "mcp" | "tui" | "git" | "check";

const MAX = 2000;
let path: string | undefined;
let buffer: string[] = [];
let writing: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Cuts long strings, and anything nested too deep, so one line stays readable. */
export function clip(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > MAX ? v.slice(0, MAX) + `… (+${v.length - MAX} chars)` : v;
  if (v === null || typeof v !== "object")
    return typeof v === "bigint" || typeof v === "function" || typeof v === "symbol" ? String(v) : v;
  if (depth >= 6) return "[deep]";
  if (v instanceof Error) return { message: clip(v.message, depth + 1), stack: clip(v.stack, depth + 1) };
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, depth + 1));
  return Object.fromEntries(
    Object.entries(v)
      .slice(0, 50)
      .map(([k, x]) => [k, clip(x, depth + 1)]),
  );
}

function flush() {
  timer = undefined;
  if (!path || !buffer.length || writing) return;
  const text = buffer.join("");
  buffer = [];
  writing = appendFile(path, text)
    .catch(() => {})
    .finally(() => {
      writing = undefined;
      if (buffer.length) schedule();
    });
}

function schedule() {
  if (!timer) timer = setTimeout(flush, 50);
}

/** Starts logging to <repo>/.orbit/state/log.jsonl, and writes the launch line first. */
export function initLog(repo: string, launch: Record<string, unknown>, file = join(repo, ".orbit/state/log.jsonl")) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    path = file;
    buffer = [];
    log("engine", "launch", launch);
  } catch {
    path = undefined;
  }
}

/** Adds one line: { ts, src, task?, event, ...data }. */
export function log(src: Src, event: string, data: Record<string, unknown> = {}, task?: string) {
  if (!path) return;
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      src,
      ...(task ? { task } : {}),
      event,
      ...(clip(data) as object),
    });
    buffer.push(line + "\n");
    schedule();
  } catch {
    // A value that can't be written is dropped. The log must never break a run.
  }
}

/** Logs a caught error with its stack. */
export function logError(src: Src, where: string, e: unknown, task?: string) {
  log(
    src,
    "error",
    { where, ...(e instanceof Error ? { message: e.message, stack: e.stack } : { message: String(e) }) },
    task,
  );
}

/** Writes what's still buffered, synchronously. For exit, when a timer would never fire. */
export function flushLog() {
  if (!path || !buffer.length) return;
  try {
    appendFileSync(path, buffer.join(""));
  } catch {}
  buffer = [];
}

/** Stops logging. Tests use it. */
export function stopLog() {
  flushLog();
  path = undefined;
  clearTimeout(timer);
  timer = undefined;
}

process.on("exit", flushLog);

/** A stall is the event loop not running for this long, in ms. Idle never gets near it. */
export const STALL_MS = 50;
const TICK_MS = 20;
const SLOW_STEP_MS = 10;
/** The slowest tagged step that ended since the last stall check, so a stall can say what was running. */
let slowest: { label: string; ms: number } | undefined;

/** Runs fn and, if it took a while, remembers its label so a stall line can name it. Two clock reads: cheap. */
export function timed<T>(label: string, fn: () => T): T {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    if (ms >= SLOW_STEP_MS && (!slowest || ms > slowest.ms)) slowest = { label, ms };
  }
}

/**
 * Watches the event loop: a timer that should fire every 20ms, and when it comes late by over 50ms the loop was blocked,
 * so it logs `tui stall { ms, during? }`. `during` is the slowest `timed` step in that window. Returns a stop function.
 */
export function watchStalls(): () => void {
  let last = performance.now();
  slowest = undefined;
  const t = setInterval(() => {
    const now = performance.now();
    const late = now - last - TICK_MS;
    last = now;
    const step = slowest;
    slowest = undefined;
    if (late < STALL_MS) return;
    log("tui", "stall", { ms: Math.round(late), ...(step ? { during: step.label, stepMs: Math.round(step.ms) } : {}) });
  }, TICK_MS);
  t.unref?.();
  return () => clearInterval(t);
}
