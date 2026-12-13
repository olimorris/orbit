import { describe, expect, test } from "bun:test";
import { stageKinds } from "../src/config/lifecycle";
import { ANGLE_TAU_MS, CELL_ASPECT, angleFor, fits, placeLabels, plotRing, ringsFor, toBraille } from "../src/tui/orbit.ts";

const size = { cols: 130, rows: 36 };
const cellKey = (d: { x: number; y: number }) => `${Math.floor(d.x / 2)},${Math.floor(d.y / 4)}`;

describe("constants", () => {
  test("values", () => {
    expect(CELL_ASPECT).toBe(2.0);
    expect(ANGLE_TAU_MS).toBe(600_000);
  });
});

describe("rings", () => {
  test("one per kind in use, in stage-kind order, centre out", () => {
    const rings = ringsFor(size, ["merge", "build", "spec"]);
    expect(rings.map((r) => r.kind)).toEqual(["spec", "build", "merge"]);
    expect(rings[0]!.radius).toBeLessThan(rings[1]!.radius);
    expect(rings[1]!.radius).toBeLessThan(rings[2]!.radius);
    expect(ringsFor(size, stageKinds).map((r) => r.kind)).toEqual([...stageKinds]);
  });

  test("a ring plots a closed loop", () => {
    for (const ring of ringsFor(size, stageKinds)) {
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
    for (const s of [{ cols: 130, rows: 36 }, { cols: 170, rows: 45 }, { cols: 100, rows: 30 }, { cols: 90, rows: 24 }]) {
      if (!fits(s, stageKinds)) continue;
      const rings = ringsFor(s, stageKinds);
      const cells = rings.map((r) => new Set(plotRing(r).map(cellKey)));
      for (let i = 0; i < rings.length; i++) {
        for (const c of cells[i]!) for (let j = i + 1; j < rings.length; j++) expect(cells[j]!.has(c)).toBe(false);
        if (i) expect(rings[i]!.radius - rings[i - 1]!.radius).toBeGreaterThanOrEqual(1.5);
      }
    }
  });
});

describe("fits", () => {
  test("accepts 130x36 with all five kinds", () => expect(fits(size, stageKinds)).toBe(true));
  test("rejects small areas", () => {
    expect(fits({ cols: 40, rows: 10 }, stageKinds)).toBe(false);
    expect(fits({ cols: 130, rows: 14 }, stageKinds)).toBe(false);
    expect(fits({ cols: 20, rows: 36 }, ["spec"])).toBe(false);
  });
  test("fewer kinds fit where five don't", () => expect(fits({ cols: 130, rows: 14 }, ["spec", "merge"])).toBe(true));
});

describe("braille", () => {
  test("bit order", () => {
    expect(toBraille([{ x: 0, y: 0 }]).get("0,0")).toBe("⠁");
    expect(toBraille([{ x: 1, y: 3 }]).get("0,0")).toBe("⢀");
    expect(toBraille([{ x: 3, y: 5 }]).get("1,1")).toBe("⠐");
    expect(toBraille([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }]).get("0,0")).toBe("⠋");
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
  const ring = ringsFor(size, stageKinds)[2]!;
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
