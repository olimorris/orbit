// The /model picker's state and the lines it draws. Pure: the runtime fills it in, the App draws it and handles its keys.
import { clip } from "./tools.ts";

/** A model or an effort the agent offers: its value, its name (the value when it has none) and a short description. */
export type PickChoice = { value: string; name: string; desc?: string };

/** One registered agent's group. checking: its probe hasn't answered. unavailable: it can't be picked, and reason says why. */
export type PickGroup = {
  agent: string;
  label: string;
  state: "ready" | "checking" | "unavailable";
  reason?: string;
  models: PickChoice[];
  efforts: PickChoice[];
  /** The effort the agent has now: the running session's, or the probe's. */
  effort?: string;
};

export type PickerState = {
  groups: PickGroup[];
  /** The row under the cursor, by agent and model value, so rows that arrive later don't move it. */
  cursor?: { agent: string; model: string };
  /** Efforts you've set with ←/→, by agent. */
  efforts: Record<string, string>;
  /** What the orchestrator runs now. */
  running: { agent: string; model?: string; effort?: string };
};

/** What enter applies. */
export type Pick = { agent: string; model: string; effort?: string };

export type Row = { agent: string; model: PickChoice };

/** The rows that can be picked, in group order. */
export const rowsOf = (p: PickerState): Row[] => p.groups.flatMap((g) => (g.state === "ready" ? g.models.map((model) => ({ agent: g.agent, model })) : []));

/** The cursor's index in the rows. A cursor on a row that isn't there is the first row. */
export const cursorAt = (p: PickerState) => Math.max(0, rowsOf(p).findIndex((r) => r.agent === p.cursor?.agent && r.model.value === p.cursor?.model));

export const effortOf = (p: PickerState, agent: string) => p.efforts[agent] ?? p.groups.find((g) => g.agent === agent)?.effort;

/** The pick enter makes, when the cursor is on a row. */
export function pickOf(p: PickerState): Pick | undefined {
  const row = rowsOf(p)[cursorAt(p)];
  if (!row) return undefined;
  const effort = effortOf(p, row.agent);
  return { agent: row.agent, model: row.model.value, ...(effort ? { effort } : {}) };
}

/** Whether a row is what the orchestrator runs now. */
export const isCurrent = (p: PickerState, row: Row) => row.agent === p.running.agent && row.model.value === p.running.model;

/** The glyph for an effort by where it sits among the agent's: the lowest ○, the highest ●, the rest ◐. */
export function effortGlyph(efforts: PickChoice[], value: string) {
  const i = efforts.findIndex((e) => e.value === value);
  return i <= 0 ? "○" : i === efforts.length - 1 ? "●" : "◐";
}

/** The effort line for the cursor's agent: `◐ Medium effort (default) ←/→ to adjust`. Undefined when the agent has no effort option. */
export function effortLine(p: PickerState): { glyph: string; text: string } | undefined {
  const row = rowsOf(p)[cursorAt(p)];
  const group = p.groups.find((g) => g.agent === row?.agent);
  const value = row && effortOf(p, row.agent);
  if (!group || !value || !group.efforts.length) return undefined;
  const e = group.efforts.find((c) => c.value === value) ?? { value, name: value };
  // "(default)" marks the effort the orchestrator runs now.
  const now = group.agent === p.running.agent && value === p.running.effort;
  const name = e.name.charAt(0).toUpperCase() + e.name.slice(1);
  return { glyph: effortGlyph(group.efforts, value), text: `${name} effort${now ? " (default)" : ""}${group.efforts.length > 1 ? " ←/→ to adjust" : ""}` };
}

/** One model row's pieces, cut to the width: cursor, number, name, ✓ and description. */
export function rowLine(p: PickerState, row: Row, n: number, width: number, nameWidth: number, numberWidth: number) {
  const under = rowsOf(p)[cursorAt(p)];
  const at = under?.agent === row.agent && under.model.value === row.model.value;
  const lead = `${at ? "❯" : " "} ${String(n).padStart(numberWidth)}. `;
  const name = clip(row.model.name, nameWidth).padEnd(nameWidth);
  const check = isCurrent(p, row) ? " ✓  " : "    ";
  const room = Math.max(0, width - Bun.stringWidth(lead + name + check));
  return { at, lead, name, check, desc: row.model.desc ? clip(row.model.desc, room) : "" };
}
