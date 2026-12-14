import { Index } from "solid-js";
import { colour, stageColour } from "./theme.ts";
import { shortTokens } from "./app.tsx";

export type HeaderState = {
  /** Tasks being worked, and tasks waiting to start. */
  running: number;
  queued: number;
  /** The run's counted tokens, and the run's budget when one is set. */
  tokens: number;
  budget?: number;
  halted: boolean;
  reloading: boolean;
  outOfDate: boolean;
  /** The frame of the spinner beside the running count. */
  spinner: string;
};

export type HeaderPart = { text: string; fg: string };

/** A state that stops work, in the order that wins when more than one is true. Its short form is for when room runs out. */
export function stopState(s: Pick<HeaderState, "halted" | "reloading" | "outOfDate" | "tokens" | "budget" | "spinner">): { long: string; short: string; fg: string } | undefined {
  if (s.reloading) return { long: s.spinner + " reloading", short: s.spinner + " reloading", fg: stageColour.plan };
  if (s.halted) return { long: "■ halted", short: "■ halted", fg: colour.blocked };
  if (s.budget && s.tokens >= s.budget) return { long: "■ budget spent", short: "■ spent", fg: colour.blocked };
  if (s.outOfDate) return { long: "◆ supervisor out of date", short: "◆ restart", fg: colour.needsYou };
  return undefined;
}

const SEP = " · ";

export const headerWidth = (parts: HeaderPart[]) => parts.reduce((w, p) => w + Bun.stringWidth(p.text), 0);

/**
 * The header's run state, for `room` columns: the state that stops work, if any, then what is running and queued, then the
 * run's tokens against its budget. When room runs out it drops the tokens first, then the queued count, then the
 * words beside the counts, then the stopping state goes short, then the counts go. Empty when even the last form doesn't fit.
 */
export function headerRun(room: number, s: HeaderState): HeaderPart[] {
  const stop = stopState(s);
  const tokens = shortTokens(s.tokens) + (s.budget ? " / " + shortTokens(s.budget).replace(".0", "") : "") + " tokens";
  const build = (o: { tokens: boolean; queued: boolean; words: boolean; short: boolean; counts?: boolean }): HeaderPart[] => {
    const head: HeaderPart[] = [];
    if (stop) head.push({ text: o.short ? stop.short : stop.long, fg: stop.fg });
    if (o.counts !== false) {
      if (s.running) head.push({ text: s.spinner + " " + s.running + (o.words ? " running" : ""), fg: stageColour.plan });
      if (s.queued && o.queued) head.push({ text: "◌ " + s.queued + (o.words ? " queued" : ""), fg: colour.dim });
    }
    const parts: HeaderPart[] = [];
    head.forEach((p, i) => { if (i) parts.push({ text: SEP, fg: colour.faint }); parts.push(p); });
    if (o.tokens) { if (parts.length) parts.push({ text: SEP, fg: colour.faint }); parts.push({ text: tokens, fg: colour.dim }); }
    return parts;
  };
  const steps = [
    { tokens: true, queued: true, words: true, short: false },
    { tokens: false, queued: true, words: true, short: false },
    { tokens: false, queued: false, words: true, short: false },
    { tokens: false, queued: false, words: false, short: false },
    { tokens: false, queued: false, words: false, short: true },
    { tokens: false, queued: false, words: false, short: true, counts: false },
  ];
  return steps.map(build).find((ps) => headerWidth(ps) <= room) ?? [];
}

export function RunState(props: { parts: HeaderPart[] }) {
  return (
    <text wrapMode="none">
      {/* Index, not For: each tick makes new parts, and For would rebuild every span. Index updates them in place. */}
      <Index each={props.parts}>{(p) => <span style={{ fg: p().fg }}>{p().text}</span>}</Index>
    </text>
  );
}
