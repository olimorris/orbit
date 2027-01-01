// The orbit view (ADR 0026): the whole run as rings around the orchestrator. Geometry is in orbit-geometry.ts.
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { BoxRenderable } from "@opentui/core";
import { TextAttributes } from "@opentui/core";
import type { StageKind } from "../config/lifecycle.ts";
import type { Task } from "../tasks/store.ts";
import { colour, mix, stageColour } from "./theme.ts";
import { currentKind, defaultLifecycleName, repoLifecycle, stageAt, type LifecycleChoice } from "./stages.ts";
import { askColour, askMark, markColour, statusMark, type Groups } from "./rail.tsx";
import { ago } from "./lines.tsx";
import { icons, padIcon, stateWidth } from "./icons.ts";
import { clip } from "./tools.ts";
import {
  CELL_ASPECT,
  angleFor,
  cellOf,
  fits,
  placeLabels,
  plotRing,
  pointAt,
  toBraille,
  type Dot,
  type Ring,
  type RingStage,
  type Span,
  type Size,
  ringStages,
  ringsFor,
} from "./orbit-geometry.ts";

/** How long a finished task drifts out past the outer ring before it disappears, in ms. */
export const DONE_DRIFT_MS = 5000;
/** The tail behind a working task, in degrees along its ring. */
const TAIL_DEGREES = 30;
/** Tasks move once a second. */
const MOVE_MS = 1000;
/** How far past the outer ring a leaving task drifts, in rows. It keeps inside the right margin. */
const DRIFT_ROWS = 2;
/** The rows under the rings: the card's title and stage line. An ask adds one row, and the counts line is one more. */
const CARD_ROWS = 2;
/** How much of its colour a ring with no task on it keeps, for its dots and its label. */
const EMPTY_DOTS = 0.2;
const EMPTY_LABEL = 0.4;
export const TOO_SMALL = "Make the terminal larger to see the orbit";

/** One column. A two-cell glyph is its cell, marked wide, then an empty one. */
type Cell = { ch: string; fg?: string; bg?: string; bold?: boolean; wide?: boolean };
const segments = new Intl.Segmenter();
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
  /** The default lifecycle's stages, which always get a ring. Defaults to the repo's. */
  stages?: readonly RingStage[];
  /** The spinner frame a running task's label shows in place of the working icon. */
  spin?: string;
};

/** The kind of ring a task is on: the kind of the stage it's in, by its saved stages. */
export const ringKind = (t: Task): StageKind => currentKind(t) as StageKind;

/** A kind's colour, dimmed toward the background. */
const shade = (c: string, t: number) => mix(colour.background ?? "#1e1e1e", c, t);

/** Tasks that are done or dropped and still drifting out. */
export function leaving(groups: Groups, drift: number, doneAt: FrameInput["doneAt"]): Task[] {
  return groups.finished.filter((t) => {
    const at = doneAt(t);
    return at !== undefined && drift - at >= 0 && drift - at < DONE_DRIFT_MS;
  });
}

/** The ring a task is on: its stage's own, by name and kind, else the first of that kind. A kind with no ring at all goes on the first build ring. */
export function ringOf(t: Task, rings: readonly Ring[]): Ring | undefined {
  // A task that saved no stages is on the default lifecycle, whose stages are the rings that weren't added.
  const list = t.lifecycle ?? rings.filter((r) => !r.added);
  const stage = list[stageAt(t, list)];
  const kind = stage?.kind ?? ringKind(t);
  return (
    rings.find((r) => r.kind === kind && r.name === stage?.name) ??
    rings.find((r) => r.kind === kind) ??
    rings.find((r) => r.kind === "build")
  );
}

/** Where a task is drawn: the middle of its label on a ring. */
export type OrbitSpot = { id: string; row: number; col: number };

/** Extra columns kept while a task is leaving: it drifts past the outer ring. */
const DRIFT_SLACK = 6;
/** A label's columns: its mark, a space, then the ID. */
const labelWidth = (id: string) => stateWidth() + 1 + id.length;
/** The widest label on the rings. */
const widestLabel = (groups: Groups) =>
  Math.max(0, ...[...groups.waiting, ...groups.running, ...groups.finished].map((t) => labelWidth(t.id)));
/** The label clearance right of the outer ring: half the widest label, plus 2. */
const clearanceOf = (groups: Groups) => Math.ceil(widestLabel(groups) / 2) + 2;

/** The columns kept free right of the rings: the label clearance, plus drift slack while a done task leaves. Queued tasks don't count: they aren't drawn here. */
export function reserveFor(groups: Groups, leavingNow = false): number {
  return clearanceOf(groups) + (leavingNow ? DRIFT_SLACK : 0);
}

/** The orbit as a grid of rows, each a list of same-style runs. Undefined when the rings don't fit. Pass `spots` to collect where each selectable task is drawn. `spin` is the spinner frame a running task wears in place of the working icon. */
export function orbitRows(input: FrameInput, spots?: OrbitSpot[]): Run[][] | undefined {
  const { size, groups } = input;
  const active = [...groups.waiting, ...groups.running];
  const stages = ringStages(input.stages ?? repoLifecycle(), active);
  if (!fits(size, stages)) return undefined;
  const grid: Cell[][] = Array.from({ length: size.rows }, () =>
    Array.from({ length: size.cols }, () => ({ ch: " " })),
  );
  const put = (row: number, col: number, cell: Cell) => {
    if (row < 0 || row >= size.rows || col < 0 || col >= size.cols) return;
    const line = grid[row]!;
    // Writing over half of a two-cell glyph blanks its other half, so the row keeps its width.
    if (line[col]!.ch === "" && col > 0) line[col - 1] = { ch: " " };
    if (line[col]!.wide && col + 1 < size.cols) line[col + 1] = { ch: " " };
    line[col] = cell;
  };
  const write = (row: number, col: number, text: string, style: Omit<Cell, "ch">) => {
    let at = col;
    for (const { segment: ch } of segments.segment(text)) {
      const width = Bun.stringWidth(ch);
      // One that would hang over an edge is left blank.
      if (width === 2 && (at < 0 || at + 1 >= size.cols)) put(row, at, { ch: " " });
      else if (width === 2) {
        put(row, at + 1, { ...style, ch: "" });
        put(row, at, { ...style, ch, wide: true });
      } else put(row, at, { ...style, ch });
      at += width;
    }
  };
  /** Blank a span of cells, so a ring never touches the text on it. */
  const clear = (row: number, from: number, to: number) => {
    for (let c = from; c < to; c++) put(row, c, { ch: " " });
  };

  const reserve = reserveFor(groups, leaving(groups, input.drift, input.doneAt).length > 0);
  const rings = ringsFor(size, stages, reserve);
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
  for (const ring of rings)
    add(plotRing(ring), 0, shade(stageColour[ring.kind], onRing.get(ring)!.length ? 0.45 : EMPTY_DOTS));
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
    for (let c = col - 1; c <= col + Bun.stringWidth(label); c++) {
      const cur = grid[row]?.[c];
      if (cur) grid[row]![c] = { ...cur, bg: colour.band ?? colour.faint };
    }
  };
  const taskLabel = (t: Task, row: number, col: number) => {
    const markOf = asked.has(t.id) ? askMark(t) : t.status === "working" && input.spin ? input.spin : statusMark(t);
    const markFg = asked.has(t.id) ? askColour(t) : markColour(t);
    const needs = asked.has(t.id);
    const width = labelWidth(t.id);
    const lead = padIcon(markOf, stateWidth()) + " ";
    clear(row, col - 1, col + 1 + width);
    spots?.push({ id: t.id, row, col: col + width / 2 });
    write(row, col, lead, { fg: markFg });
    write(row, col + Bun.stringWidth(lead), t.id, { fg: needs ? markFg : (colour.text ?? undefined), bold: true });
    select(lead + t.id, row, col, t.id);
  };
  const takenSpans: Span[] = [];
  for (const ring of rings) {
    const here = onRing
      .get(ring)!
      .map((t) => ({ t, angle: angleFor(t.stepAt, input.now) }))
      .sort((a, b) => a.angle - b.angle);
    const name = ring.name;
    const spots = placeLabels(
      ring,
      [{ angle: 0, width: name.length }, ...here.map(({ t, angle }) => ({ angle, width: labelWidth(t.id) }))],
      takenSpans,
    );
    const [title, ...at] = spots;
    if (title) {
      clear(title.row, title.col - 1, title.col + name.length + 1);
      write(title.row, title.col, name, { fg: shade(stageColour[ring.kind], here.length ? 0.7 : EMPTY_LABEL) });
    }
    here.forEach(({ t }, i) => {
      const s = at[i];
      if (s) taskLabel(t, s.row, s.col);
    });
  }

  // The orchestrator in the middle.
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
export function nearestSpot(
  spots: readonly OrbitSpot[],
  from: OrbitSpot,
  dir: "left" | "right" | "up" | "down",
): OrbitSpot | undefined {
  let best: OrbitSpot | undefined;
  let bestCost = Infinity;
  for (const s of spots) {
    if (s.id === from.id) continue;
    const dx = s.col - from.col,
      dy = (s.row - from.row) * CELL_ASPECT;
    const along = dir === "right" ? dx : dir === "left" ? -dx : dir === "down" ? dy : -dy;
    const aside = Math.abs(dir === "left" || dir === "right" ? dy : dx);
    if (along <= 0) continue;
    const cost = along + 2 * aside;
    if (cost < bestCost) {
      best = s;
      bestCost = cost;
    }
  }
  return best;
}

export type CountPart = { text: string; fg: string };
const SEP = " · ";

/** What's there, with its glyphs. It shortens the way the header does: words go, then it's cut. */
export function orbitCounts(groups: Groups, room: number): CountPart[] {
  const needs = groups.waiting.filter((t) => t.status !== "blocked").length;
  const blocked = groups.waiting.length - needs;
  const build = (words: boolean) => {
    const items: [string, number, string, string][] = [
      [icons.needsYou, needs, "needs you", colour.needsYou],
      [icons.blocked, blocked, "blocked", colour.blocked],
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
  const steps = [build(true), build(false)];
  const fit = steps.find((ps) => width(ps) <= room);
  if (fit) return fit;
  // Even the shortest is too wide: cut it.
  const last = steps[1]!;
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

/** The least space between the counts and the lifecycles' names. */
const NAMES_GAP = 2;

/** The loaded lifecycles' names, the default first and marked: `standard (default) · complex`. Cut to `room`. */
export function lifecycleNames(all: readonly LifecycleChoice[], byDefault: string | undefined, room: number): string {
  const names = all.map((l) => l.name);
  const rest = names.filter((n) => n !== byDefault);
  return clip([...(rest.length < names.length ? [`${byDefault} (default)`] : []), ...rest].join(SEP), room);
}

/** The bottom line: the counts, then the lifecycles' names at the right end in what room is left. */
export function bottomLine(
  groups: Groups,
  lifecycles: readonly LifecycleChoice[] | undefined,
  byDefault: string | undefined,
  width: number,
): CountPart[] {
  const counts = orbitCounts(groups, width);
  if (!lifecycles) return counts;
  const used = counts.reduce((n, p) => n + Bun.stringWidth(p.text), 0);
  const names = lifecycleNames(lifecycles, byDefault, width - used - (used ? NAMES_GAP : 0));
  return names
    ? [...counts, { text: " ".repeat(width - used - Bun.stringWidth(names)) + names, fg: colour.dim }]
    : counts;
}

/** The selected task's lifecycle when it's named, then its stage, step and time on the step: `secure · build · implement · 4m`. */
export function selectedLine(t: Task, now: number, lifecycle?: string): string {
  const parts: string[] = [
    ...(lifecycle ? [lifecycle] : []),
    t.status === "queued" || (t.halted && t.status === "blocked") ? "queued" : t.stage,
  ];
  if (t.step && t.step !== t.stage) parts.push(t.step);
  if (t.stepAt !== undefined) parts.push(ago(t.stepAt, now));
  return parts.join(SEP);
}

export type OrbitProps = {
  groups: Groups;
  selected?: string;
  /** What each task that needs you wants, by ID: the rail's ask lines. */
  asks: Record<string, string>;
  /** The repo's lifecycles:. Unset in a repo without them, where nothing names one. */
  lifecycles?: LifecycleChoice[];
  /** A number that changes on the shared redraw timer. */
  tick: number;
  /** The spinner's current frame. */
  spin?: string;
  /** The width and height of the pane, as a first guess. The view measures its own box once it's laid out. */
  width: number;
  height: number;
  doneAt: (t: Task) => number | undefined;
  /** Told where each selectable task is drawn, each time the layout changes. */
  onSpots?: (spots: OrbitSpot[]) => void;
};

/** The Orbit tab: the rings, then a card for the selected task (two rows, three with an ask) and the bottom line. */
export function OrbitView(props: OrbitProps) {
  // Tasks move once a second, however often the timer redraws.
  const now = createMemo(() => {
    props.tick;
    return Math.floor(Date.now() / MOVE_MS) * MOVE_MS;
  });
  // Done tasks drift on every redraw, only while one is.
  const drift = createMemo(() => {
    props.tick;
    return leaving(props.groups, Date.now(), props.doneAt).length ? Date.now() : now();
  });
  let box: BoxRenderable | undefined;
  const [measured, setMeasured] = createSignal<{ width: number; height: number }>();
  const area = () => measured() ?? props;
  const selected = () => [...props.groups.waiting, ...props.groups.running].find((t) => t.id === props.selected);
  const need = () => {
    const t = selected();
    const ask = t && props.groups.waiting.some((w) => w.id === t.id) ? props.asks[t.id] : undefined;
    return t && ask ? { fg: askColour(t), text: clip(askMark(t) + " " + ask, area().width) } : undefined;
  };
  const size = (): Size => ({
    cols: area().width,
    rows: Math.max(1, area().height - CARD_ROWS - (need() ? 1 : 0) - 1),
  });
  const layout = createMemo(() => {
    const spots: OrbitSpot[] = [];
    const rows = orbitRows(
      {
        size: size(),
        groups: props.groups,
        selected: props.selected,
        now: now(),
        drift: drift(),
        doneAt: props.doneAt,
        spin: props.spin,
      },
      spots,
    );
    return { rows, spots };
  });
  const rows = () => layout().rows;
  createEffect(() => props.onSpots?.(layout().spots));
  const bottom = createMemo(() => bottomLine(props.groups, props.lifecycles, defaultLifecycleName(), area().width));
  const title = () => {
    const t = selected();
    return t ? ([t.id, "  " + clip(t.title, Math.max(1, area().width - t.id.length - 2))] as const) : undefined;
  };
  const stage = () => {
    const t = selected();
    return t ? clip(selectedLine(t, now(), props.lifecycles && t.lifecycleName), area().width) : "";
  };
  return (
    <box
      ref={(el: BoxRenderable) => (box = el)}
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      onSizeChange={() => {
        if (box && box.width > 0 && box.height > 0) setMeasured({ width: box.width, height: box.height });
      }}
    >
      <Show
        when={rows()}
        fallback={
          <box flexGrow={1} alignItems="center" justifyContent="center">
            <text fg={colour.dim} wrapMode="none">
              {clip(TOO_SMALL, area().width)}
            </text>
          </box>
        }
      >
        {(grid) => (
          <>
            <For each={grid()}>
              {(row) => (
                <text wrapMode="none" fg={colour.text}>
                  <For each={row}>
                    {(r) => (
                      <span style={{ fg: r.fg, bg: r.bg, attributes: r.bold ? TextAttributes.BOLD : 0 }}>{r.text}</span>
                    )}
                  </For>
                </text>
              )}
            </For>
            <text wrapMode="none" fg={colour.text}>
              <Show when={title()}>
                {(x) => (
                  <>
                    <span style={{ fg: colour.text, attributes: TextAttributes.BOLD }}>{x()[0]}</span>
                    {x()[1]}
                  </>
                )}
              </Show>
            </text>
            <text wrapMode="none" fg={colour.dim}>
              {stage()}
            </text>
            <Show when={need()}>
              {(n) => (
                <text wrapMode="none" fg={n().fg}>
                  {n().text}
                </text>
              )}
            </Show>
            <text wrapMode="none" fg={colour.dim}>
              <For each={bottom()}>{(p) => <span style={{ fg: p.fg }}>{p.text}</span>}</For>
            </text>
          </>
        )}
      </Show>
    </box>
  );
}
