// The orbit view (ADR 0026): the whole run as rings around the orchestrator. Geometry is in orbit.ts.
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { BoxRenderable } from "@opentui/core";
import { TextAttributes } from "@opentui/core";
import type { StageKind } from "../config/lifecycle.ts";
import type { Task } from "../tasks/store.ts";
import { colour, mix, stageColour } from "./theme.ts";
import { kindOf, repoLifecycle } from "./stages.ts";
import { askColour, askMark, markColour, statusMark, type Groups } from "./panel.tsx";
import { ago } from "./thread.tsx";
import { clip } from "./tools.ts";
import { CELL_ASPECT, angleFor, cellOf, fits, halfWidth, placeLabels, plotRing, pointAt, toBraille, type Dot, type Ring, type RingStage, type Span, type Size, ringsFor } from "./orbit.ts";

/** How long a finished task drifts out past the outer ring before it folds into "✓ N left", in ms. */
export const DONE_DRIFT_MS = 5000;
/** The tail behind a working task, in degrees along its ring. */
const TAIL_DEGREES = 30;
/** Tasks move once a second. */
const MOVE_MS = 1000;
/** How far past the outer ring a leaving task drifts, in rows. It keeps inside the right margin. */
const DRIFT_ROWS = 2;
/** The rows under the rings: the selected task's card. The counts line is one more. */
const CARD_ROWS = 3;
/** How much of its colour a ring with no task on it keeps, for its dots and its label. */
const EMPTY_DOTS = 0.2;
const EMPTY_LABEL = 0.4;
export const TOO_SMALL = "Make the terminal larger to see the orbit";

type Cell = { ch: string; fg?: string; bg?: string; bold?: boolean };
export type Run = { text: string; fg?: string; bg?: string; bold?: boolean };

export type FrameInput = {
  size: Size;
  groups: Groups;
  selected?: string;
  /** The time tasks are drawn at: moves once a second. */
  now: number;
  /** The time done tasks drift by: it can move faster. */
  drift: number;
  /** When each done task finished, in ms, by ID. A task with none has already left. */
  doneAt: (t: Task) => number | undefined;
  /** The stages that get a ring. Defaults to the repo's lifecycle. */
  stages?: readonly RingStage[];
};

/** The kind of ring a task is on: the kind of the stage or step it's in. */
export const ringKind = (t: Task): StageKind => kindOf(t, t.step ?? t.stage) as StageKind;

/** A kind's colour, dimmed toward the background. */
const shade = (c: string, t: number) => mix(colour.background ?? "#1e1e1e", c, t);

/** Tasks that are done or dropped and still drifting out. */
export function leaving(groups: Groups, drift: number, doneAt: FrameInput["doneAt"]): Task[] {
  return groups.finished.filter((t) => { const at = doneAt(t); return at !== undefined && drift - at >= 0 && drift - at < DONE_DRIFT_MS; });
}

/** The ring a task is on: the one named for its step or stage. A task on another lifecycle goes on the first ring of its kind, else the first build ring. */
export function ringOf(t: Task, rings: readonly Ring[]): Ring | undefined {
  const name = t.step ?? t.stage;
  return rings.find((r) => r.name === name) ?? rings.find((r) => r.kind === ringKind(t)) ?? rings.find((r) => r.kind === "build");
}

/** Where a task is drawn: the middle of its label on a ring, or its row in the Queued list. */
export type OrbitSpot = { id: string; row: number; col: number; queued: boolean };

/** Extra columns kept for the list while a task is leaving: it drifts past the outer ring and pushes the list right by about this much. */
const DRIFT_SLACK = 6;
/** The widest label on the rings or in the list: an ID with its mark and a space. */
const widestLabel = (groups: Groups) => Math.max(0, ...[...groups.queued, ...groups.waiting, ...groups.running, ...groups.finished].map((t) => t.id.length)) + 2;
/** The label clearance between the outer ring and the Queued list: half the widest label, plus 2. */
const clearanceOf = (groups: Groups) => Math.ceil(widestLabel(groups) / 2) + 2;

/** The columns kept free right of the rings: the label clearance, plus the Queued list's widest row when anything is queued. Every queued task counts, so the rings don't change width as the selection moves. */
export function reserveFor(groups: Groups, leavingNow = false): number {
  const { queued } = groups;
  if (!queued.length) return clearanceOf(groups);
  const rows = [Bun.stringWidth("Queued"), Bun.stringWidth("+" + queued.length + " more"), ...queued.map((t) => t.id.length + 1 + Bun.stringWidth(t.title))];
  return clearanceOf(groups) + (leavingNow ? DRIFT_SLACK : 0) + Math.max(...rows);
}

/** The orbit as a grid of rows, each a list of same-style runs. Undefined when the rings don't fit. Pass `spots` to collect where each selectable task is drawn. */
export function orbitRows(input: FrameInput, spots?: OrbitSpot[]): Run[][] | undefined {
  const { size, groups } = input;
  const stages = input.stages ?? repoLifecycle();
  if (!fits(size, stages)) return undefined;
  const grid: Cell[][] = Array.from({ length: size.rows }, () => Array.from({ length: size.cols }, () => ({ ch: " " })));
  const put = (row: number, col: number, cell: Cell) => { if (row >= 0 && row < size.rows && col >= 0 && col < size.cols) grid[row]![col] = cell; };
  const write = (row: number, col: number, text: string, style: Omit<Cell, "ch">) => { [...text].forEach((ch, i) => put(row, col + i, { ch, ...style })); };
  /** Blank a span of cells, so a ring never touches the text on it. */
  const clear = (row: number, from: number, to: number) => { for (let c = from; c < to; c++) put(row, c, { ch: " " }); };

  const reserve = reserveFor(groups, leaving(groups, input.drift, input.doneAt).length > 0);
  const rings = ringsFor(size, stages, reserve);
  const active = [...groups.waiting, ...groups.running];
  const onRing = new Map(rings.map((r) => [r, active.filter((t) => ringOf(t, rings) === r)]));
  const asked = new Set(groups.waiting.map((t) => t.id));

  // Rings: braille, with the tail of each working task brighter over it.
  const cells = new Map<string, { mask: number; level: number; fg: string }>();
  const add = (dots: Dot[], level: number, fg: string) => {
    for (const [key, ch] of toBraille(dots)) {
      const cur = cells.get(key);
      const mask = (cur?.mask ?? 0) | (ch.charCodeAt(0) - 0x2800);
      cells.set(key, !cur || level >= cur.level ? { mask, level, fg } : { ...cur, mask });
    }
  };
  for (const ring of rings) add(plotRing(ring), 0, shade(stageColour[ring.kind], onRing.get(ring)!.length ? 0.45 : EMPTY_DOTS));
  for (const t of active) {
    if (t.status !== "working" || asked.has(t.id)) continue;
    const ring = ringOf(t, rings);
    if (!ring) continue;
    const a = angleFor(t.stepAt, input.now);
    // Thirds of the tail, far to near: dimmer the further back.
    const thirds: Dot[][] = [[], [], []];
    for (let d = 0; d < TAIL_DEGREES; d += 0.4) {
      const p = pointAt(ring, a - d);
      thirds[Math.floor((d / TAIL_DEGREES) * 3)]!.push({ x: Math.round(p.x), y: Math.round(p.y) });
    }
    thirds.forEach((dots, i) => add(dots, 3 - i, shade(stageColour[ring.kind], [1, 0.75, 0.6][i]!)));
  }
  for (const [key, { mask, fg }] of cells) {
    const [row, col] = key.split(",").map(Number) as [number, number];
    put(row, col, { ch: String.fromCharCode(0x2800 + mask), fg });
  }

  // Labels last: each clears one cell either side.
  const select = (label: string, row: number, col: number, id: string) => {
    if (id !== input.selected) return;
    for (let c = col - 1; c <= col + Bun.stringWidth(label); c++) { const cur = grid[row]?.[c]; if (cur) put(row, c, { ...cur, bg: colour.band ?? colour.faint }); }
  };
  const taskLabel = (t: Task, row: number, col: number) => {
    const markOf = asked.has(t.id) ? askMark(t) : statusMark(t);
    const markFg = asked.has(t.id) ? askColour(t) : markColour(t);
    const needs = asked.has(t.id);
    clear(row, col - 1, col + 1 + t.id.length + 2);
    spots?.push({ id: t.id, row, col: col + (t.id.length + 2) / 2, queued: false });
    write(row, col, markOf + " ", { fg: markFg });
    write(row, col + 2, t.id, { fg: needs ? markFg : t.status === "queued" ? colour.dim : (colour.text ?? undefined), bold: true });
    select(markOf + " " + t.id, row, col, t.id);
  };
  const takenSpans: Span[] = [];
  for (const ring of rings) {
    const here = onRing.get(ring)!.map((t) => ({ t, angle: angleFor(t.stepAt, input.now) })).sort((a, b) => a.angle - b.angle);
    const name = ring.name;
    const spots = placeLabels(ring, [{ angle: 0, width: name.length }, ...here.map(({ t, angle }) => ({ angle, width: t.id.length + 2 }))], takenSpans);
    const [title, ...at] = spots;
    if (title) { clear(title.row, title.col - 1, title.col + name.length + 1); write(title.row, title.col, name, { fg: shade(stageColour[ring.kind], here.length ? 0.7 : EMPTY_LABEL) }); }
    here.forEach(({ t }, i) => { const s = at[i]; if (s) taskLabel(t, s.row, s.col); });
  }

  // The orchestrator in the middle. Queued tasks are listed on the right, further down.
  const centre = cellOf({ x: size.cols, y: size.rows * 2 });
  put(centre.row, centre.col, { ch: "◉", fg: stageColour.plan });

  // Done tasks drift out past the outer ring on a short spiral, then fade.
  const outer = rings[rings.length - 1] ?? ringsFor(size, [{ name: "merge", kind: "merge" }], reserve)[0]!;
  for (const t of leaving(groups, input.drift, input.doneAt)) {
    const k = (input.drift - input.doneAt(t)!) / DONE_DRIFT_MS;
    const at = pointAt({ ...outer, radius: outer.radius + k * DRIFT_ROWS }, 40 + k * 60);
    const { row, col } = cellOf(at);
    const text = statusMark(t) + " " + t.id;
    const left = Math.max(0, Math.min(size.cols - Bun.stringWidth(text), col - 2));
    write(row, left, text, { fg: shade(t.status === "done" ? stageColour.merge : colour.blocked, 1 - k * 0.7) });
  }

  // The queued list: in the columns right of the outer ring, its labels and the leaving tasks, from the top down.
  const queued = groups.queued;
  if (queued.length) {
    let listCol = centre.col + Math.ceil(halfWidth(outer)) + clearanceOf(groups);
    for (const t of leaving(groups, input.drift, input.doneAt)) {
      const w = Bun.stringWidth(statusMark(t) + " " + t.id);
      for (let k = 0; k <= 1; k += 0.1) {
        const { col } = cellOf(pointAt({ ...outer, radius: outer.radius + k * DRIFT_ROWS }, 40 + k * 60));
        listCol = Math.max(listCol, Math.min(size.cols - w, Math.max(0, col - 2)) + w + 1);
      }
    }
    const room = size.cols - listCol;
    const longest = Math.max(...queued.map((t) => t.id.length));
    if (room >= longest && size.rows >= 2) {
      write(0, listCol, "Queued", { fg: colour.dim });
      const cap = queued.length <= size.rows - 1 ? queued.length : Math.max(1, size.rows - 2);
      const at = queued.findIndex((t) => t.id === input.selected);
      const shown = queued.length <= cap ? queued : at >= cap ? [...queued.slice(0, cap - 1), queued[at]!] : queued.slice(0, cap);
      const band = (row: number, from: number, to: number) => { for (let c = from; c <= to; c++) { const cur = grid[row]?.[c]; if (cur) put(row, c, { ...cur, bg: colour.band ?? colour.faint }); } };
      shown.forEach((t, i) => {
        const row = 1 + i;
        write(row, listCol, t.id, { fg: colour.dim, bold: true });
        spots?.push({ id: t.id, row, col: listCol + t.id.length / 2, queued: true });
        const space = room - t.id.length - 1;
        let end = listCol + t.id.length;
        if (space >= 1) {
          const title = clip(t.title, space);
          write(row, listCol + t.id.length + 1, title, { fg: colour.dim });
          end = listCol + t.id.length + 1 + Bun.stringWidth(title);
        }
        if (t.id === input.selected) band(row, listCol - 1, end);
      });
      if (shown.length < queued.length) {
        const text = clip("+" + (queued.length - shown.length) + " more", room);
        write(1 + shown.length, listCol, text, { fg: colour.dim });
      }
    }
  }

  return grid.map((row) => {
    const runs: Run[] = [];
    for (const c of row) {
      const last = runs[runs.length - 1];
      if (last && last.fg === c.fg && last.bg === c.bg && last.bold === c.bold) last.text += c.ch;
      else runs.push({ text: c.ch, fg: c.fg, bg: c.bg, bold: c.bold });
    }
    return runs;
  });
}

/** The nearest spot from `from` in a direction, judged on screen. Rows count double a column, as a cell is about twice as tall. Straying sideways costs more than distance along. */
export function nearestSpot(spots: readonly OrbitSpot[], from: OrbitSpot, dir: "left" | "right" | "up" | "down"): OrbitSpot | undefined {
  let best: OrbitSpot | undefined;
  let bestCost = Infinity;
  for (const s of spots) {
    if (s.id === from.id) continue;
    const dx = s.col - from.col, dy = (s.row - from.row) * CELL_ASPECT;
    const along = dir === "right" ? dx : dir === "left" ? -dx : dir === "down" ? dy : -dy;
    const aside = Math.abs(dir === "left" || dir === "right" ? dy : dx);
    if (along <= 0) continue;
    const cost = along + 2 * aside;
    if (cost < bestCost) { best = s; bestCost = cost; }
  }
  return best;
}

export type CountPart = { text: string; fg: string };
const SEP = " · ";

/** What's there, with its glyphs. It shortens the way the header does: words go, then queued, then it's cut. */
export function orbitCounts(groups: Groups, left: number, room: number): CountPart[] {
  const working = groups.running.filter((t) => t.status === "working").length;
  const needs = groups.waiting.filter((t) => t.status !== "blocked").length;
  const blocked = groups.waiting.length - needs;
  const queued = groups.queued.length;
  const build = (words: boolean, withQueued: boolean) => {
    const items: [string, number, string, string][] = [
      ["▸", working, "working", stageColour.plan], ["◆", needs, "needs you", colour.needsYou], ["■", blocked, "blocked", colour.blocked],
      ...(withQueued ? [["◌", queued, "queued", colour.dim] as [string, number, string, string]] : []),
      ["✓", left, "left", stageColour.merge],
    ];
    const parts: CountPart[] = [];
    for (const [glyph, n, word, fg] of items) {
      if (!n) continue;
      if (parts.length) parts.push({ text: SEP, fg: colour.faint });
      parts.push({ text: `${glyph} ${n}${words ? " " + word : ""}`, fg });
    }
    return parts;
  };
  const width = (ps: CountPart[]) => ps.reduce((n, p) => n + Bun.stringWidth(p.text), 0);
  const steps = [build(true, true), build(false, true), build(false, false)];
  const fit = steps.find((ps) => width(ps) <= room);
  if (fit) return fit;
  // Even the shortest is too wide: cut it.
  const last = steps[2]!;
  const out: CountPart[] = [];
  let used = 0;
  for (const p of last) {
    const left = room - used;
    if (left <= 0) break;
    const text = clip(p.text, left);
    out.push({ ...p, text });
    used += Bun.stringWidth(text);
  }
  return out;
}

/** The selected task's stage, step and time on the step: `build · implement · 4m`. */
export function selectedLine(t: Task, now: number): string {
  const parts: string[] = [t.status === "queued" || (t.halted && t.status === "blocked") ? "queued" : t.stage];
  if (t.step && t.step !== t.stage) parts.push(t.step);
  if (t.stepAt !== undefined) parts.push(ago(t.stepAt, now));
  return parts.join(SEP);
}

export type OrbitProps = {
  groups: Groups;
  selected?: string;
  /** What each task that needs you wants, by ID: the rail's ask lines. */
  asks: Record<string, string>;
  /** A number that changes on the shared redraw timer. */
  tick: number;
  /** The width and height of the pane, as a first guess. The view measures its own box once it's laid out. */
  width: number;
  height: number;
  doneAt: (t: Task) => number | undefined;
  /** Told where each selectable task is drawn, each time the layout changes. */
  onSpots?: (spots: OrbitSpot[]) => void;
};

/** The Orbit tab: the rings, then a card for the selected task (three rows) and the counts. */
export function OrbitView(props: OrbitProps) {
  // Tasks move once a second, however often the timer redraws.
  const now = createMemo(() => { props.tick; return Math.floor(Date.now() / MOVE_MS) * MOVE_MS; });
  // Done tasks drift on every redraw, only while one is.
  const drift = createMemo(() => { props.tick; return leaving(props.groups, Date.now(), props.doneAt).length ? Date.now() : now(); });
  let box: BoxRenderable | undefined;
  const [measured, setMeasured] = createSignal<{ width: number; height: number }>();
  const area = () => measured() ?? props;
  const size = (): Size => ({ cols: area().width, rows: Math.max(1, area().height - CARD_ROWS - 1) });
  const layout = createMemo(() => { const spots: OrbitSpot[] = []; const rows = orbitRows({ size: size(), groups: props.groups, selected: props.selected, now: now(), drift: drift(), doneAt: props.doneAt }, spots); return { rows, spots }; });
  const rows = () => layout().rows;
  createEffect(() => props.onSpots?.(layout().spots));
  const selected = () => [...props.groups.waiting, ...props.groups.running, ...props.groups.queued].find((t) => t.id === props.selected);
  const left = () => props.groups.finished.length - leaving(props.groups, drift(), props.doneAt).length;
  const counts = createMemo(() => orbitCounts(props.groups, left(), area().width));
  const idle = () => (counts().length ? "" : "Nothing running");
  const title = () => { const t = selected(); return t ? [t.id, "  " + clip(t.title, Math.max(1, area().width - t.id.length - 2))] as const : undefined; };
  const stage = () => { const t = selected(); return t ? clip(selectedLine(t, now()), area().width) : ""; };
  const need = () => { const t = selected(); const ask = t && props.groups.waiting.some((w) => w.id === t.id) ? props.asks[t.id] : undefined; return t && ask ? { fg: askColour(t), text: clip(askMark(t) + " " + ask, area().width) } : undefined; };
  return (
    <box ref={(el: BoxRenderable) => (box = el)} flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} onSizeChange={() => { if (box && box.width > 0 && box.height > 0) setMeasured({ width: box.width, height: box.height }); }}>
      <Show when={rows()} fallback={
        <box flexGrow={1} alignItems="center" justifyContent="center">
          <text fg={colour.dim} wrapMode="none">{clip(TOO_SMALL, area().width)}</text>
        </box>
      }>
        {(grid) => (
          <>
            <For each={grid()}>
              {(row) => (
                <text wrapMode="none" fg={colour.text}>
                  <For each={row}>{(r) => <span style={{ fg: r.fg, bg: r.bg, attributes: r.bold ? TextAttributes.BOLD : 0 }}>{r.text}</span>}</For>
                </text>
              )}
            </For>
            <text wrapMode="none" fg={colour.text}>
              <Show when={title()}>{(x) => <><span style={{ fg: colour.text, attributes: TextAttributes.BOLD }}>{x()[0]}</span>{x()[1]}</>}</Show>
            </text>
            <text wrapMode="none" fg={colour.dim}>{stage()}</text>
            <text wrapMode="none" fg={need()?.fg}>{need()?.text ?? ""}</text>
            <text wrapMode="none" fg={colour.dim}>
              <For each={counts()}>{(p) => <span style={{ fg: p.fg }}>{p.text}</span>}</For>
              {idle()}
            </text>
          </>
        )}
      </Show>
    </box>
  );
}
