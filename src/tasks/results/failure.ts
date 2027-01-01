import type { CheckFailure } from "../store.ts";

/** Error lines kept per failure. The dock shows 3 and counts the rest. */
export const MAX_ERROR_LINES = 12;
const ERROR =
  /\berror\b|\bfail(ed|ure|s)?\b|✗|\(fail\)|not ok|\bTS\d{4}\b|exception|panic|expected|cannot|can't|unexpected/i;
/** Colour codes and the like, which have no place in a saved line. */
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * The lines of a check's output that say what went wrong, in order. Lines that look like errors win. A command that
 * prints none gets the last lines of its output instead.
 */
export function errorLines(output: string): string[] {
  const lines = output
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const errors = lines.filter((l) => ERROR.test(l));
  return (errors.length ? errors : lines.slice(-MAX_ERROR_LINES))
    .slice(0, MAX_ERROR_LINES)
    .map((l) => (l.length > 300 ? l.slice(0, 299) + "…" : l));
}

/** The failure to save for a run of checks: the first command that failed, or undefined when none did. What the sandbox refused goes first, and whole. */
export function failureOf(
  results: { cmd: string; ok: boolean; output: string; refused?: string }[],
  cause?: string,
): CheckFailure | undefined {
  const bad = results.find((r) => !r.ok);
  if (bad)
    return {
      cmd: bad.cmd,
      lines: [...(bad.refused ? [bad.refused] : []), ...errorLines(bad.output)].slice(0, MAX_ERROR_LINES),
      ...(cause ? { cause } : {}),
    };
  return cause ? { lines: [], cause } : undefined;
}
