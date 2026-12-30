import type { ProgramStatus } from "@opentui/core";

/**
 * What Orbit reports to the terminal with OSC 7501 (the Program Status Protocol), so a terminal like Rex can show
 * it in its tab. A task waiting on you wins over work in progress. waits counts what's in Needs you with no signal
 * (a held PR at hands-off): it signals once nothing is running.
 */
export function programStatus(r: {
  busy: boolean;
  working: number;
  waiting: number;
  plan?: boolean;
  waits?: number;
}): ProgramStatus {
  const app = "orbit";
  r = { ...r, waiting: r.waiting + (!r.busy && r.working === 0 ? (r.waits ?? 0) : 0) };
  const plural = (n: number) => (n === 1 ? "task" : "tasks");
  if (r.plan && !r.waiting) return { state: "blocked", kind: "question", app, message: "a plan question needs you" };
  if (r.waiting > 0)
    return {
      state: "blocked",
      kind: "question",
      app,
      message: `${r.waiting} ${plural(r.waiting)} need${r.waiting === 1 ? "s" : ""} you`,
    };
  if (r.working > 0) return { state: "working", app, message: `${r.working} ${plural(r.working)} running` };
  if (r.busy) return { state: "working", app, message: "thinking" };
  return { state: "idle", app };
}

/** Sends a report only when it differs from the last one. */
export function statusReporter(send: (s: ProgramStatus) => void) {
  let last = "";
  return (s: ProgramStatus) => {
    const key = JSON.stringify(s);
    if (key === last) return;
    last = key;
    send(s);
  };
}
