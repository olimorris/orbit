import { expect, test } from "bun:test";
import { clampSelection, foldKey, foldLine, foldName, isOpen, setOpen } from "../src/tui/thread/fold.ts";
import { createModel } from "../src/tui/model.ts";
import { threadItems, type ThreadItem } from "../src/tui/thread/thread.tsx";

type Spec = Extract<ThreadItem, { kind: "spec" }>;
const ofKind = <K extends ThreadItem["kind"]>(items: ThreadItem[], kind: K) =>
  items.filter((i) => i.kind === kind) as Extract<ThreadItem, { kind: K }>[];
const events = [
  { kind: "brief", at: 1, text: "Do a." },
  { kind: "result", at: 2, stage: "spec", role: "spec", text: "## What to build\nOne." },
  { kind: "result", at: 3, stage: "spec", role: "spec", text: "## What to build\nTwo." },
  { kind: "move", at: 4, stage: "build", text: "Moved to build" },
  { kind: "result", at: 5, stage: "build", role: "implement", text: "Built." },
  { kind: "move", at: 6, stage: "review", text: "Moved to review" },
  {
    kind: "result",
    at: 7,
    stage: "review",
    role: "review",
    reviewer: "codex",
    verdict: "approve",
    risk: "low",
    text: "Good.",
  },
] as const;
const items = threadItems([...events], [], []);

test("a fold line counts what's hidden, and says less when open", () => {
  expect(foldLine(1, false)).toBe("▸ 1 more line");
  expect(foldLine(12, false)).toBe("▸ 12 more lines");
  expect(foldLine(12, true)).toBe("▾ less");
});

test("each item that folds has a name and a key of its own, and nothing else has either", () => {
  const folds = items.filter((i) => foldKey(i));
  expect(folds.map(foldName)).toEqual(["Brief", "Spec v1", "Spec v2", "Build", "Review"]);
  expect(new Set(folds.map(foldKey)).size).toBe(5);
  for (const other of items.filter((i) => !folds.includes(i))) expect(foldName(other)).toBeUndefined();
});

test("items start folded and stay as you leave them, each on its own and by task", () => {
  const model = createModel();
  const [v1, v2] = ofKind(items, "spec") as [Spec, Spec];
  expect(isOpen(model, "T1", v1)).toBe(false);
  setOpen(model, "T1", v1, true);
  expect(isOpen(model, "T1", v1)).toBe(true);
  expect(isOpen(model, "T1", v2)).toBe(false);
  expect(isOpen(model, "T2", v1)).toBe(false);
});

test("a waiting spec starts open, can be closed, and folds once it's answered however it was left", () => {
  const model = createModel();
  const answered = ofKind(items, "spec")[1]!,
    waiting: Spec = { ...answered, waiting: true };
  expect(isOpen(model, "T1", waiting)).toBe(true);
  setOpen(model, "T1", waiting, false);
  expect(isOpen(model, "T1", waiting)).toBe(false);
  setOpen(model, "T1", waiting, true);
  expect(isOpen(model, "T1", waiting)).toBe(true);
  expect(isOpen(model, "T1", answered)).toBe(false);
});

test("a selection keeps to the rows that show", () => {
  const drag = (a: number, b: number) => ({ anchor: { x: 4, y: a }, focus: { x: 9, y: b } });
  expect(clampSelection(drag(5, 6), 5, 8)).toEqual(drag(5, 6));
  expect(clampSelection(drag(8, 12), 5, 8)).toBeUndefined();
  expect(clampSelection(drag(1, 4), 5, 8)).toBeUndefined();
  // One that runs past an edge takes the whole row there, from either end.
  expect(clampSelection(drag(6, 12), 5, 8)).toEqual({ anchor: { x: 4, y: 6 }, focus: { x: 100_000, y: 7 } });
  expect(clampSelection(drag(12, 2), 5, 8)).toEqual({ anchor: { x: 100_000, y: 7 }, focus: { x: -1, y: 5 } });
});
