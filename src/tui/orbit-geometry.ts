// Pure geometry for the orbit view (ADR 0026). No OpenTUI: the view draws from this.
import { stageKinds, type StageKind } from "../config/lifecycle";

/** Cell height / cell width, tuned so rings look round in a typical mono font. It can't be read from the terminal. */
export const CELL_ASPECT = 2.2;
/** Time constant of the angle on a step, the same for every kind. */
export const ANGLE_TAU_MS = 10 * 60 * 1000;

const INNER_ROWS = 2.5;
const RIGHT_MARGIN_COLS = 8;
export const MIN_RING_GAP_ROWS = 1.5;

export type Size = { cols: number; rows: number };
/** A stage as a ring sees it: its name and its kind. `added` marks a ring for a kind the default lifecycle lacks. */
export type RingStage = { name: string; kind: StageKind; added?: boolean };
export type Ring = {
  /** The stage's name, drawn at 12 o'clock. */
  name: string;
  kind: StageKind;
  added?: boolean;
  /** Radius in rows. */
  radius: number;
  /** Horizontal stretch over the round ring, 1 or more. The same for every ring. Missing means 1. */
  stretch?: number;
  cx: number;
  cy: number;
};
/** A dot in dot space: x = col * 2 + dx, y = row * 4 + dy. */
export type Dot = { x: number; y: number };

/** The outer radius in rows: bounded by the height and by the right margin. */
const outerRadius = ({ cols, rows }: Size) => Math.min(rows / 2 - 0.5, (cols / 2 - RIGHT_MARGIN_COLS) / CELL_ASPECT);

/**
 * The stages that get a ring (ADR 0054): each of the default lifecycle's, then one for each kind it lacks that a live
 * task's saved stages have. An added one is named for its kind, and goes before the first ring of a later kind.
 */
export function ringStages(
  defaults: readonly RingStage[],
  live: readonly { lifecycle?: readonly RingStage[] }[],
): RingStage[] {
  const out = [...defaults];
  stageKinds.forEach((kind, i) => {
    if (defaults.some((s) => s.kind === kind) || !live.some((t) => t.lifecycle?.some((s) => s.kind === kind))) return;
    const later = out.findIndex((s) => stageKinds.indexOf(s.kind) > i);
    out.splice(later < 0 ? out.length : later, 0, { name: kind, kind, added: true });
  });
  return out;
}

/** One ring per stage it's given, from the centre out, in lifecycle order. */
export function ringsFor(size: Size, stages: readonly RingStage[], reserve: number): Ring[] {
  const outer = outerRadius(size);
  const step = stages.length > 1 ? (outer - INNER_ROWS) / (stages.length - 1) : 0;
  const stretch = stretchFor(size, reserve);
  return stages.map(({ name, kind, added }, i) => ({
    name,
    kind,
    ...(added ? { added } : {}),
    radius: INNER_ROWS + step * i,
    stretch,
    cx: size.cols,
    cy: size.rows * 2,
  }));
}

/** How far the rings stretch sideways: the outer ring's half-width grows to the width left after the right reserve (columns from the right edge), never below round. */
function stretchFor(size: Size, reserve: number): number {
  const round = outerRadius(size) * CELL_ASPECT;
  if (!(round > 0)) return 1;
  return Math.max(1, (Math.floor(size.cols / 2) - reserve) / round);
}

/** A ring's half-width in columns. */
export const halfWidth = (ring: Ring) => ring.radius * CELL_ASPECT * (ring.stretch ?? 1);

/** Whether the rings fit: each neighbouring pair is at least 1.5 rows apart, and all sit inside the area. */
export function fits(size: Size, stages: readonly RingStage[]): boolean {
  const n = stages.length;
  if (n === 0) return true;
  const outer = outerRadius(size);
  if (!(outer >= INNER_ROWS)) return false;
  return n === 1 || (outer - INNER_ROWS) / (n - 1) >= MIN_RING_GAP_ROWS;
}

/** The point on a ring at an angle (degrees clockwise from 12 o'clock), in dot space, unrounded. */
export function pointAt(ring: Ring, degrees: number): Dot {
  const a = (degrees * Math.PI) / 180;
  const r = ring.radius * 4;
  return { x: ring.cx + r * Math.sin(a) * (CELL_ASPECT / 2) * (ring.stretch ?? 1), y: ring.cy - r * Math.cos(a) };
}

/** The cell a point falls in. */
export const cellOf = (dot: Dot) => ({ col: Math.floor(dot.x / 2), row: Math.floor(dot.y / 4) });

/** The dots of a ring: the dot nearest each point, stepped finely, with no repeats. */
export function plotRing(ring: Ring): Dot[] {
  const stepDeg = Math.min(0.4, 20 / (ring.radius * 4 * Math.max(1, (CELL_ASPECT / 2) * (ring.stretch ?? 1))));
  const seen = new Set<string>();
  const out: Dot[] = [];
  for (let d = 0; d < 360; d += stepDeg) {
    const p = pointAt(ring, d);
    const dot = { x: Math.round(p.x), y: Math.round(p.y) };
    const key = `${dot.x},${dot.y}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(dot);
    }
  }
  return out;
}

// Braille bit for each dot in a cell, standard order.
const BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/** Turn dots into braille cells, keyed `"row,col"`. */
export function toBraille(dots: Iterable<Dot>): Map<string, string> {
  const masks = new Map<string, number>();
  for (const { x, y } of dots) {
    if (x < 0 || y < 0) continue;
    const col = Math.floor(x / 2);
    const row = Math.floor(y / 4);
    const key = `${row},${col}`;
    masks.set(key, (masks.get(key) ?? 0) | BITS[y - row * 4]![x - col * 2]!);
  }
  return new Map([...masks].map(([k, m]) => [k, String.fromCharCode(0x2800 + m)]));
}

/** Degrees clockwise from 12 o'clock for a task, from the time since it entered its step. */
export function angleFor(stepAt: number | undefined, now: number): number {
  if (stepAt === undefined) return 30;
  const t = Math.max(0, now - stepAt);
  return Math.min(329.999, 30 + 300 * (1 - Math.exp(-t / ANGLE_TAU_MS)));
}

export type LabelIn = { angle: number; width: number };
export type LabelOut = { col: number; row: number; angle: number };

export type Span = { row: number; from: number; to: number };

/** Place labels on a ring in order. A clash moves the later label clockwise. Each label clears one cell each side.
 *  `taken` holds the spans of labels already placed on other rings: labels clash with them too, and each one placed is added. */
export function placeLabels(ring: Ring, labels: LabelIn[], taken: Span[] = []): LabelOut[] {
  const out: LabelOut[] = [];
  const padded = taken;
  let floor = -Infinity;
  for (const label of labels) {
    const start = Math.max(label.angle, floor);
    let angle = start;
    let spot = at(ring, angle, label.width);
    while (angle < start + 360 && padded.some((p) => clash(p, spot))) {
      angle += 0.5;
      spot = at(ring, angle, label.width);
    }
    padded.push({ row: spot.row, from: spot.col - 1, to: spot.col + label.width + 1 });
    out.push({ col: spot.col, row: spot.row, angle });
    floor = angle;
  }
  return out;
}

const at = (ring: Ring, angle: number, width: number) => {
  const { col, row } = cellOf(pointAt(ring, angle));
  return { col: col - Math.floor(width / 2), row, width };
};
const clash = (p: { row: number; from: number; to: number }, s: { col: number; row: number; width: number }) =>
  p.row === s.row && s.col - 1 < p.to && p.from < s.col + s.width + 1;
