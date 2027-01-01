import { Index } from "solid-js";
import { colour, stageColour } from "./theme.ts";
import { shortTokens } from "./thread/dock.ts";
import { icons } from "./icons.ts";

export type HeaderState = {
  /** The run's counted tokens, and the run's budget when one is set. */
  tokens: number;
  budget?: number;
  halted: boolean;
  reloading: boolean;
  restoring?: boolean;
  outOfDate: boolean;
  /** The frame of the spinner beside "reloading" and "restoring tasks". */
  spinner: string;
};

export type HeaderPart = { text: string; fg: string };

/** A state that stops work, in the order that wins when more than one is true. Its short form is for when room runs out. */
export function stopState(
  s: Pick<HeaderState, "halted" | "reloading" | "restoring" | "outOfDate" | "tokens" | "budget" | "spinner">,
): { long: string; short: string; fg: string } | undefined {
  if (s.reloading) return { long: s.spinner + " reloading", short: s.spinner + " reloading", fg: stageColour.plan };
  if (s.restoring)
    return { long: s.spinner + " restoring tasks", short: s.spinner + " restoring tasks", fg: stageColour.plan };
  if (s.halted) return { long: icons.blocked + " halted", short: icons.blocked + " halted", fg: colour.blocked };
  if (s.budget && s.tokens >= s.budget)
    return { long: icons.blocked + " budget spent", short: icons.blocked + " spent", fg: colour.blocked };
  if (s.outOfDate)
    return {
      long: icons.needsYou + " supervisor out of date",
      short: icons.needsYou + " restart",
      fg: colour.needsYou,
    };
  return undefined;
}

const SEP = " · ";

export const headerWidth = (parts: HeaderPart[]) => parts.reduce((w, p) => w + Bun.stringWidth(p.text), 0);

/**
 * The header's run state, for `room` columns: the state that stops work, if any, then the run's tokens against its budget.
 * Counts of running and queued tasks live on the rail. When room runs out it drops the tokens first, then the
 * stopping state goes short, then it shows nothing.
 */
export function headerRun(room: number, s: HeaderState): HeaderPart[] {
  const stop = stopState(s);
  const tokens = shortTokens(s.tokens) + (s.budget ? " / " + shortTokens(s.budget).replace(".0", "") : "") + " tokens";
  const build = (o: { tokens: boolean; short: boolean }): HeaderPart[] => {
    const parts: HeaderPart[] = [];
    if (stop) parts.push({ text: o.short ? stop.short : stop.long, fg: stop.fg });
    if (o.tokens) {
      if (parts.length) parts.push({ text: SEP, fg: colour.faint });
      parts.push({ text: tokens, fg: colour.dim });
    }
    return parts;
  };
  const steps = [
    { tokens: true, short: false },
    { tokens: false, short: false },
    { tokens: false, short: true },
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
