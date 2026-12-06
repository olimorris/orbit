import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * The debug log: one JSON object per line in .ratchet/state/log.jsonl, so you can read exactly what happened after a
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
  if (v === null || typeof v !== "object") return typeof v === "bigint" || typeof v === "function" || typeof v === "symbol" ? String(v) : v;
  if (depth >= 6) return "[deep]";
  if (v instanceof Error) return { message: clip(v.message, depth + 1), stack: clip(v.stack, depth + 1) };
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, depth + 1));
  return Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, clip(x, depth + 1)]));
}

function flush() {
  timer = undefined;
  if (!path || !buffer.length || writing) return;
  const text = buffer.join("");
  buffer = [];
  writing = appendFile(path, text).catch(() => {}).finally(() => { writing = undefined; if (buffer.length) schedule(); });
}

function schedule() {
  if (!timer) timer = setTimeout(flush, 50);
}

/** Starts logging to <repo>/.ratchet/state/log.jsonl, and writes the launch line first. */
export function initLog(repo: string, launch: Record<string, unknown>, file = join(repo, ".ratchet/state/log.jsonl")) {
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
    const line = JSON.stringify({ ts: new Date().toISOString(), src, ...(task ? { task } : {}), event, ...(clip(data) as object) });
    buffer.push(line + "\n");
    schedule();
  } catch {
    // A value that can't be written is dropped. The log must never break a run.
  }
}

/** Logs a caught error with its stack. */
export function logError(src: Src, where: string, e: unknown, task?: string) {
  log(src, "error", { where, ...(e instanceof Error ? { message: e.message, stack: e.stack } : { message: String(e) }) }, task);
}

/** Writes what's still buffered, synchronously. For exit, when a timer would never fire. */
export function flushLog() {
  if (!path || !buffer.length) return;
  try { appendFileSync(path, buffer.join("")); } catch {}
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
