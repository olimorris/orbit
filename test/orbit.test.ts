import { describe, expect, test } from "bun:test";
import { stageKinds, type StageKind } from "../src/config/lifecycle";
import { angleFor, fits, placeLabels, plotRing, ringsFor, toBraille } from "../src/tui/orbit-geometry.ts";

const stages = stageKinds.map((k) => ({ name: k, kind: k }));
const named = (...list: [string, StageKind][]) => list.map(([name, kind]) => ({ name, kind }));
const size = { cols: 130, rows: 36 };
const cellKey = (d: { x: number; y: number }) => `${Math.floor(d.x / 2)},${Math.floor(d.y / 4)}`;

const RESERVE = 26;

describe("rings", () => {
  test("one per stage, in lifecycle order, centre out, with no task needed", () => {
    const rings = ringsFor(size, named(["spec", "spec"], ["build", "build"], ["merge", "merge"]), RESERVE);
    expect(rings.map((r) => r.name)).toEqual(["spec", "build", "merge"]);
    expect(rings[0]!.radius).toBeLessThan(rings[1]!.radius);
    expect(rings[1]!.radius).toBeLessThan(rings[2]!.radius);
    expect(ringsFor(size, stages, RESERVE).map((r) => r.kind)).toEqual([...stageKinds]);
  });

  test("two report stages are two rings", () => {
    const rings = ringsFor(
      size,
      named(["spec", "spec"], ["research", "report"], ["design", "report"], ["build", "build"], ["merge", "merge"]),
      RESERVE,
    );
    expect(rings.map((r) => r.name)).toEqual(["spec", "research", "design", "build", "merge"]);
    expect(rings[1]!.kind).toBe("report");
    expect(rings[2]!.kind).toBe("report");
    expect(rings[2]!.radius).toBeGreaterThan(rings[1]!.radius);
  });

  test("a ring plots a closed loop", () => {
    for (const ring of ringsFor(size, stages, RESERVE)) {
      const dots = plotRing(ring);
      const set = new Set(dots.map((d) => `${d.x},${d.y}`));
      for (const d of dots) {
        let neighbours = 0;
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++) if ((dx || dy) && set.has(`${d.x + dx},${d.y + dy}`)) neighbours++;
        expect(neighbours).toBeGreaterThanOrEqual(2);
      }
      // Connected: flood fill from the first dot reaches all.
      const seen = new Set([`${dots[0]!.x},${dots[0]!.y}`]);
      const todo = [dots[0]!];
      while (todo.length) {
        const d = todo.pop()!;
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++) {
            const k = `${d.x + dx},${d.y + dy}`;
            if (set.has(k) && !seen.has(k)) {
              seen.add(k);
              todo.push({ x: d.x + dx, y: d.y + dy });
            }
          }
      }
      expect(seen.size).toBe(set.size);
    }
  });

  test("rings never touch where the area fits", () => {
    for (const s of [
      { cols: 130, rows: 36 },
      { cols: 170, rows: 45 },
      { cols: 100, rows: 30 },
      { cols: 90, rows: 24 },
    ]) {
      if (!fits(s, stages)) continue;
      const rings = ringsFor(s, stages, RESERVE);
      const cells = rings.map((r) => new Set(plotRing(r).map(cellKey)));
      for (let i = 0; i < rings.length; i++) {
        for (const c of cells[i]!) for (let j = i + 1; j < rings.length; j++) expect(cells[j]!.has(c)).toBe(false);
        if (i) expect(rings[i]!.radius - rings[i - 1]!.radius).toBeGreaterThanOrEqual(1.5);
      }
    }
  });
});

describe("fits", () => {
  test("accepts 130x36 with all five kinds", () => expect(fits(size, stages)).toBe(true));
  test("rejects small areas", () => {
    expect(fits({ cols: 40, rows: 10 }, stages)).toBe(false);
    expect(fits({ cols: 130, rows: 14 }, stages)).toBe(false);
    expect(fits({ cols: 20, rows: 36 }, named(["spec", "spec"]))).toBe(false);
  });
  test("eight stages fit at 130x36 and 170x45, and not in a short area", () => {
    const eight = named(
      ["spec", "spec"],
      ["research", "report"],
      ["threat-model", "report"],
      ["build", "build"],
      ["notes", "report"],
      ["security", "review"],
      ["review", "review"],
      ["merge", "merge"],
    );
    expect(fits(size, eight)).toBe(true);
    expect(fits({ cols: 170, rows: 45 }, eight)).toBe(true);
    expect(fits({ cols: 130, rows: 20 }, eight)).toBe(false);
  });
  test("fewer stages fit where five don't", () =>
    expect(fits({ cols: 130, rows: 14 }, named(["spec", "spec"], ["merge", "merge"]))).toBe(true));
});

describe("braille", () => {
  test("bit order", () => {
    expect(toBraille([{ x: 0, y: 0 }]).get("0,0")).toBe("⠁");
    expect(toBraille([{ x: 1, y: 3 }]).get("0,0")).toBe("⢀");
    expect(toBraille([{ x: 3, y: 5 }]).get("1,1")).toBe("⠐");
    expect(
      toBraille([
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ]).get("0,0"),
    ).toBe("⠋");
  });
});

describe("angleFor", () => {
  const now = 10_000_000_000;
  test("30 degrees at t=0 and with no stepAt", () => {
    expect(angleFor(now, now)).toBe(30);
    expect(angleFor(undefined, now)).toBe(30);
  });
  test("rises and stays under 330", () => {
    let prev = 30;
    for (const m of [1, 5, 10, 60, 600]) {
      const a = angleFor(now - m * 60_000, now);
      expect(a).toBeGreaterThan(prev);
      prev = a;
    }
    for (const t of [1e9, 1e12, Number.MAX_SAFE_INTEGER]) expect(angleFor(now - t, now)).toBeLessThan(330);
    expect(angleFor(-1e15, now)).toBeLessThan(330);
  });
});

describe("placeLabels", () => {
  const ring = ringsFor(size, stages, RESERVE)[2]!;
  const span = (l: { col: number }, w: number) => [l.col - 1, l.col + w + 1];
  test("never overlap and keep order, even at the same angle", () => {
    const labels = [8, 12, 5, 9, 7, 10].map((width) => ({ angle: 30, width }));
    const out = placeLabels(ring, labels);
    expect(out.length).toBe(labels.length);
    for (let i = 1; i < out.length; i++) expect(out[i]!.angle).toBeGreaterThanOrEqual(out[i - 1]!.angle);
    for (let i = 0; i < out.length; i++)
      for (let j = i + 1; j < out.length; j++) {
        if (out[i]!.row !== out[j]!.row) continue;
        const [a0, a1] = span(out[i]!, labels[i]!.width);
        const [b0, b1] = span(out[j]!, labels[j]!.width);
        expect(a1! <= b0! || b1! <= a0!).toBe(true);
      }
  });
  test("a lone label stays at its angle", () => {
    expect(placeLabels(ring, [{ angle: 90, width: 6 }])[0]!.angle).toBe(90);
  });
});
