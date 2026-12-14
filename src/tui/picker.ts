// The /model and /agents picker's state and the lines it draws. Pure: the runtime fills it in, the App draws it and handles its keys.
// One picker, two views: the agents, and the models of one agent.
import { clip } from "./tools.ts";

/** A model or an effort the agent offers: its value, its name (the value when it has none) and a short description. */
export type PickChoice = { value: string; name: string; desc?: string };

/** One registered agent. checking: its probe hasn't answered. unavailable: it can't be opened, and reason says why. */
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
  view: "agents" | "models";
  /** The agent under the cursor in the agents view, and the agent whose models the models view shows. */
  agent: string;
  /** The cursor's row in the models view. Unset: the running model, or the first row. */
  row?: number;
  /** "More models" has been unfolded. */
  more?: boolean;
  /** Efforts you've set with tab, by agent. */
  efforts: Record<string, string>;
  /** What the orchestrator runs now. */
  running: { agent: string; model?: string; effort?: string };
};

/** What enter applies. */
export type Pick = { agent: string; model: string; effort?: string };

/** A row of the models view: a model, or the one "More models" row. */
export type ModelRow = { kind: "model"; model: PickChoice } | { kind: "more"; hidden: number };

/** How many models the models view shows before "More models". */
export const MAIN_MODELS = 5;

export const groupFor = (p: PickerState, agent: string) => p.groups.find((g) => g.agent === agent);

/** The agents view's cursor, as an index. An agent that isn't there is the first. */
export const agentAt = (p: PickerState) => Math.max(0, p.groups.findIndex((g) => g.agent === p.agent));

/** The models view's rows: the agent's first few models and the running one, then "More models" until it's unfolded. */
export function modelRows(p: PickerState): ModelRow[] {
  const g = groupFor(p, p.agent);
  if (!g || g.state !== "ready") return [];
  const all = g.models;
  const shown = p.more ? all : all.slice(0, MAIN_MODELS);
  const running = p.running.agent === g.agent ? all.find((m) => m.value === p.running.model) : undefined;
  const list = running && !shown.includes(running) ? [...shown, running] : shown;
  const rows: ModelRow[] = list.map((model) => ({ kind: "model", model }));
  if (list.length < all.length) rows.push({ kind: "more", hidden: all.length - list.length });
  return rows;
}

/** Whether the model is what the orchestrator runs now. */
export const isCurrent = (p: PickerState, agent: string, model: PickChoice) => agent === p.running.agent && model.value === p.running.model;

/** The models view's cursor, as an index into its rows. */
export function modelAt(p: PickerState) {
  const rows = modelRows(p);
  const at = p.row ?? rows.findIndex((r) => r.kind === "model" && isCurrent(p, p.agent, r.model));
  return Math.min(Math.max(0, at), Math.max(0, rows.length - 1));
}

/** How many rows the view's list has, and where its cursor is. */
export const listSize = (p: PickerState) => (p.view === "agents" ? p.groups.length : modelRows(p).length);
export const cursorOf = (p: PickerState) => (p.view === "agents" ? agentAt(p) : modelAt(p));

export const effortOf = (p: PickerState, agent: string) => p.efforts[agent] ?? groupFor(p, agent)?.effort;

/** The pick enter makes in the models view, when the cursor is on a model. */
export function pickOf(p: PickerState): Pick | undefined {
  if (p.view !== "models") return undefined;
  const row = modelRows(p)[modelAt(p)];
  if (row?.kind !== "model") return undefined;
  const effort = effortOf(p, p.agent);
  return { agent: p.agent, model: row.model.value, ...(effort ? { effort } : {}) };
}

/** The glyph for an effort by where it sits among the agent's: the lowest ○, the highest ●, the rest ◐. */
export function effortGlyph(efforts: PickChoice[], value: string) {
  const i = efforts.findIndex((e) => e.value === value);
  return i <= 0 ? "○" : i === efforts.length - 1 ? "●" : "◐";
}

/** The effort line for the agent shown: `◐ Medium effort (default) tab to adjust`. Undefined when the agent has no effort option. */
export function effortLine(p: PickerState): { glyph: string; text: string } | undefined {
  const group = groupFor(p, p.agent);
  const value = effortOf(p, p.agent);
  if (p.view !== "models" || !group || group.state !== "ready" || !value || !group.efforts.length) return undefined;
  const e = group.efforts.find((c) => c.value === value) ?? { value, name: value };
  // "(default)" marks the effort the orchestrator runs now.
  const now = group.agent === p.running.agent && value === p.running.effort;
  const name = e.name.charAt(0).toUpperCase() + e.name.slice(1);
  return { glyph: effortGlyph(group.efforts, value), text: `${name} effort${now ? " (default)" : ""}${group.efforts.length > 1 ? " tab to adjust" : ""}` };
}

export const heading = (p: PickerState) => (p.view === "agents" ? "Select agent" : "Select model");
export function subtitle(p: PickerState) {
  return p.view === "agents" ? "Pick the orchestrator's agent for this session." : `Pick the orchestrator's model on ${groupFor(p, p.agent)?.label ?? p.agent} for this session.`;
}
export function footer(p: PickerState) {
  return p.view === "agents" ? "↑/↓ navigate · →/enter models · esc close" : "↑/↓ navigate · enter use · tab effort · ← agents · esc close";
}

/** One row of the list: its pieces, cut to the width. `pad` fills the rest of the line, so the cursor's highlight spans it. */
export type Line = { at: boolean; lead: string; name: string; check: string; gap: string; desc: string; pad: string };

/** The list's rows as lines, numbered from 1. `width` is the line's whole width, a space of margin included. */
export function listLines(p: PickerState, width: number): Line[] {
  const cursor = cursorOf(p);
  const items = p.view === "agents"
    ? p.groups.map((g) => ({
        name: g.label,
        current: g.agent === p.running.agent,
        desc: g.state === "checking" ? "checking…" : g.state === "unavailable" ? (g.reason ?? "can't run") : g.models.length === 1 ? "1 model" : `${g.models.length} models`,
      }))
    : modelRows(p).map((r) => (r.kind === "more" ? { name: "More models", current: false, desc: `${r.hidden} more` } : { name: r.model.name, current: isCurrent(p, p.agent, r.model), desc: r.model.desc ?? "" }));
  const numberWidth = String(items.length).length;
  const nameWidth = Math.min(32, Math.max(4, ...items.map((i) => Bun.stringWidth(i.name))));
  return items.map((it, i) => {
    const at = i === cursor;
    const lead = ` ${at ? "❯" : " "} ${String(i + 1).padStart(numberWidth)}. `;
    const name = clip(it.name, nameWidth);
    const check = it.current ? " ✓" : "";
    const cell = Math.max(0, nameWidth + 2 - Bun.stringWidth(name + check));
    const head = lead + name + check + " ".repeat(cell) + "  ";
    const room = Math.max(0, width - Bun.stringWidth(head));
    const desc = it.desc ? clip(it.desc, room) : "";
    return { at, lead, name, check, gap: " ".repeat(cell + 2), desc, pad: " ".repeat(Math.max(0, room - Bun.stringWidth(desc))) };
  });
}

/** The slice of `total` rows that fits `room` rows with the cursor in it, as the first index. */
export function windowStart(total: number, room: number, cursor: number) {
  if (total <= room) return 0;
  return Math.min(total - room, Math.max(0, cursor - Math.floor(room / 2)));
}
