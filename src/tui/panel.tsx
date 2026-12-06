import { For, Show, createSignal, onCleanup, type Accessor } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { colour, stageColour, stages, type Stage } from "./theme.ts";
import type { Task, TaskStatus } from "./model.ts";

export const mark: Record<TaskStatus, string> = { queued: "◌", working: "●", "needs-you": "◆", blocked: "■", done: "✓", dropped: "✗" };
export const markColour = (t: Task) =>
  t.status === "needs-you" ? colour.needsYou
  : t.status === "blocked" || t.status === "dropped" ? colour.blocked
  : t.status === "done" ? stageColour.merge
  : t.status === "queued" ? colour.dim
  : stageColour[t.stage];

/** Finished and dropped tasks leave the line, so it shows only work in progress. */
const finished = (t: Task) => t.status === "done" || t.status === "dropped";

/** Lays chips out in rows: tasks waiting on you first, at most two rows, then "+N". */
export function chipRows(tasks: Task[], perRow: number): { rows: Task[][]; more: number } {
  const rank = (t: Task) => (t.status === "needs-you" ? 0 : t.status === "blocked" ? 1 : t.status === "queued" ? 3 : 2);
  const sorted = [...tasks].sort((a, b) => rank(a) - rank(b));
  const max = perRow * 2;
  const shown = sorted.length > max ? sorted.slice(0, max - 1) : sorted;
  const rows: Task[][] = [];
  for (let i = 0; i < shown.length; i += perRow) rows.push(shown.slice(i, i + perRow));
  return { rows, more: sorted.length - shown.length };
}

/** Shortens s to n columns with an ellipsis. */
const clip = (s: string, n: number) => (n <= 0 ? "" : s.length > n ? s.slice(0, n - 1) + "…" : s);

/** The panel's text width: its 40 columns less the rule and the padding. */
const ROOM = 37;

/** The IDs that fit in room columns, one space apart, and how many are left over for "+N". */
export function fitIds(ids: string[], room: number): { shown: string[]; more: number } {
  const width = (n: number) => ids.slice(0, n).join(" ").length;
  let n = ids.length;
  // Showing "+N" takes room too, so it counts once anything is left out.
  while (n > 0 && (width(n) + (n < ids.length ? 1 + String(ids.length - n).length + 1 : 0) > room)) n--;
  return { shown: ids.slice(0, n), more: ids.length - n };
}

/** A worker is on it now. Spec work is the orchestrator's, so it doesn't count. */
export const beingWorked = (t: Task) => t.status === "working" && t.stage !== "spec";
const spin = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const CHIP = 6;
/** Node, space, stage name padded to the longest ("review"), two spaces. */
const LABEL = 2 + 6 + 2;

/** The ID's colour: tasks waiting on you and blocked tasks stand out, queued ones recede. */
const idColour = (t: Task) =>
  t.status === "needs-you" ? colour.needsYou : t.status === "blocked" ? colour.blocked : t.status === "queued" ? colour.dim : colour.text;

function Chip(props: { task: Task; selected?: string; frame: Accessor<number>; onOpen?: (id: string) => void }) {
  // The selected chip sits on a band, as the selected task does in the Tasks tab.
  const bg = () => (props.selected === props.task.id ? (colour.band ?? colour.faint) : undefined);
  return (
    <text wrapMode="none" onMouseDown={() => props.onOpen?.(props.task.id)}>
      {/* A task being worked spins, so you can see at a glance what's moving. */}
      <span style={{ fg: markColour(props.task), bg: bg() }}>{beingWorked(props.task) ? spin[props.frame() % spin.length] : mark[props.task.status]}</span>
      <span style={{ fg: bg() ? colour.text : idColour(props.task), bg: bg(), attributes: bg() ? TextAttributes.BOLD : 0 }}>{" " + props.task.id}</span>
      <span>{"".padEnd(Math.max(1, CHIP - 2 - props.task.id.length))}</span>
    </text>
  );
}

/** How many chips fit on a station's row. */
const perRow = (width: number) => Math.max(1, Math.floor((width - LABEL) / CHIP));

/** The tasks you can select, row by row as the panel shows them: each station's chip rows in the Factory, one task a row in the Dashboard. */
export function panelGrid(tasks: Task[], view: "factory" | "dashboard", width: number): string[][] {
  if (view === "dashboard") return tasks.map((t) => [t.id]);
  return stages.flatMap((s) => chipRows(tasks.filter((t) => t.stage === s && !finished(t)), perRow(width)).rows.map((r) => r.map((t) => t.id)));
}

/**
 * Moves the selection on the grid. Left and right go along the row and on to the next or previous row; up and down
 * go to the row above or below, keeping the column where they can.
 */
export function moveOnGrid(grid: string[][], from: string | undefined, dir: "left" | "right" | "up" | "down"): string | undefined {
  const flat = grid.flat();
  if (!flat.length) return undefined;
  const r = grid.findIndex((row) => row.includes(from ?? ""));
  if (r === -1) return flat[0];
  const c = grid[r]!.indexOf(from!);
  if (dir === "left" || dir === "right") {
    const i = flat.indexOf(from!) + (dir === "right" ? 1 : -1);
    return flat[Math.max(0, Math.min(flat.length - 1, i))];
  }
  const row = grid[r + (dir === "down" ? 1 : -1)];
  return row ? row[Math.min(c, row.length - 1)] : from;
}

function Station(props: { stage: Stage; tasks: Task[]; width: number; selected?: string; last: boolean; frame: Accessor<number>; onOpen?: (id: string) => void }) {
  const layout = () => chipRows(props.tasks, perRow(props.width));
  const active = () => props.tasks.length > 0;
  const rail = () => (props.last ? " " : "│");
  return (
    <box flexDirection="column">
      <box flexDirection="row">
      <text wrapMode="none">
        <span style={{ fg: active() ? stageColour[props.stage] : colour.faint }}>{active() ? "●" : "○"}</span>
        <span style={{ fg: active() ? stageColour[props.stage] : colour.dim, attributes: active() ? TextAttributes.BOLD : 0 }}>{" " + props.stage.padEnd(8)}</span>
      </text>
        <For each={layout().rows[0] ?? []}>{(t) => <Chip task={t} selected={props.selected} frame={props.frame} onOpen={props.onOpen} />}</For>
        <Show when={layout().rows.length === 1 && layout().more > 0}><text fg={colour.dim} wrapMode="none">{"+" + layout().more}</text></Show>
      </box>
      <Show when={layout().rows[1]}>
        {(row) => (
          <box flexDirection="row">
            <text fg={colour.faint} wrapMode="none">{rail().padEnd(LABEL)}</text>
            <For each={row()}>{(t) => <Chip task={t} selected={props.selected} frame={props.frame} onOpen={props.onOpen} />}</For>
            <Show when={layout().more > 0}><text fg={colour.dim} wrapMode="none">{"+" + layout().more}</text></Show>
          </box>
        )}
      </Show>
    </box>
  );
}

export function Factory(props: { tasks: Task[]; width: number; selected?: string; onOpen?: (id: string) => void }) {
  // One timer for every spinning chip.
  const [frame, setFrame] = createSignal(0);
  const timer = setInterval(() => { if (props.tasks.some(beingWorked)) setFrame((n) => n + 1); }, 80);
  onCleanup(() => clearInterval(timer));
  const done = () => props.tasks.filter((t) => t.status === "done");
  const dropped = () => props.tasks.filter((t) => t.status === "dropped");
  // The footer is one line: the IDs that fit, then "+N".
  const ids = (ts: Task[]) => { const f = fitIds(ts.map((t) => t.id), ROOM - 10); return f.shown.join(" ") + (f.more ? " +" + f.more : ""); };
  return (
    <box flexDirection="column">
      <For each={stages}>
        {(s, i) => <Station stage={s} tasks={props.tasks.filter((t) => t.stage === s && !finished(t))} width={props.width} selected={props.selected} last={i() === stages.length - 1} frame={frame} onOpen={props.onOpen} />}
      </For>
      <Show when={done().length || dropped().length}>
        <box flexDirection="column" marginTop={1}>
          <Show when={done().length}>
            <text><span style={{ fg: stageColour.merge }}>{"✓ "}</span><span style={{ fg: colour.dim }}>{"done".padEnd(8) + ids(done())}</span></text>
          </Show>
          <Show when={dropped().length}>
            <text><span style={{ fg: colour.blocked }}>{"✗ "}</span><span style={{ fg: colour.dim }}>{"dropped".padEnd(8) + ids(dropped())}</span></text>
          </Show>
        </box>
      </Show>
    </box>
  );
}

export function Dashboard(props: { tasks: Task[]; width: number; selected?: string; onOpen?: (id: string) => void }) {
  // ID 5, stage 8, status 11 ("◆ needs-you") and a space, then the title takes what's left.
  const titleWidth = () => Math.max(6, Math.min(props.width, ROOM) - 25);
  return (
    <box flexDirection="column">
      <text fg={colour.dim} wrapMode="none">{"ID   STAGE   STATUS      TASK"}</text>
      <For each={props.tasks}>
        {(t) => (
          <text fg={colour.text} wrapMode="none" onMouseDown={() => props.onOpen?.(t.id)}>
            <span >{t.id.padEnd(5)}</span>
            <span style={{ fg: stageColour[t.stage] }}>{t.stage.padEnd(8)}</span>
            <span style={{ fg: markColour(t) }}>{(mark[t.status] + " " + t.status).padEnd(12)}</span>
            <span >{clip(t.title, titleWidth())}</span>
          </text>
        )}
      </For>
      <Show when={props.tasks.length === 0}>
        <text fg={colour.dim}>No tasks yet. Plan with the orchestrator.</text>
      </Show>
    </box>
  );
}
