import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { Rail, track } from "../src/tui/panel.tsx";
import type { Task } from "../src/tui/model.ts";

type Name = "waiting" | "running" | "queued" | "finished";
const titles: [Name, string][] = [
  ["waiting", "◆ Needs you"],
  ["running", "Running"],
  ["queued", "Queued"],
  ["finished", "Done"],
];
const status = { waiting: "needs-you", running: "working", queued: "queued", finished: "done" } as const;

/** A Rail in a panel of a given height. `move` puts tasks in groups, `check` compares the frame to them. */
async function setup(height: number) {
  const [groups, setGroups] = createStore<Record<Name, Task[]>>({ waiting: [], running: [], queued: [], finished: [] });
  const [selected, select] = createSignal<string | null>(null);
  const [showDone, setShowDone] = createSignal(true);
  const t = await testRender(
    () => (
      <box height={height} flexDirection="column">
        <Rail
          groups={groups}
          helpers={[]}
          tasks={[]}
          asks={{}}
          selected={selected()}
          showDone={showDone()}
          width={30}
          wide={false}
          onOpen={() => {}}
        />
      </box>
    ),
    { width: 30, height },
  );
  const move = (ids: Partial<Record<Name, string[]>>) => {
    for (const [name] of titles)
      setGroups(
        name,
        (ids[name] ?? []).map((id) => ({ id, title: "title " + id, status: status[name], stage: "build" }) as Task),
      );
  };
  const frame = async () => {
    await t.renderOnce();
    await t.renderOnce();
    return t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.trimEnd());
  };
  /** The whole list, from the top, with nothing missing, blank or out of order. */
  const check = async () => {
    const want = titles
      .flatMap(([name, title]) =>
        groups[name].length
          ? [
              "",
              `${title}  ${groups[name].length}${name === "finished" ? " · ctrl+g to hide" : ""}`,
              ...groups[name].flatMap((x) => [x.id, "  Title " + x.id]),
            ]
          : [],
      )
      .slice(1);
    const got = (await frame()).slice(0, want.length).map((l) => l.match(/^\S (T\d+)/)?.[1] ?? l);
    expect(got).toEqual(want);
  };
  return { ...t, move, check, frame, select, setShowDone };
}

test("every header and row shows as tasks move between groups", async () => {
  const t = await setup(30);
  const done = ["T1", "T2"];
  for (const ids of [
    { queued: ["T30"], finished: done },
    { running: ["T30"], finished: done },
    { waiting: ["T30"], finished: done },
    { finished: [...done, "T30"] },
    { queued: ["T31"], finished: done },
    { queued: ["T31", "T32"], finished: done },
    { waiting: ["T32"], running: ["T31"], queued: ["T33"], finished: done },
  ]) {
    t.move(ids);
    await t.check();
  }
  t.renderer.destroy();
});

test("a list taller than the panel keeps its lines and scrolls to the selected task", async () => {
  const t = await setup(14);
  const done = Array.from({ length: 12 }, (_, i) => "T" + (i + 1));
  t.move({ waiting: ["T30"], queued: ["T31"], finished: done });
  // The top of the list shows whole: no blank header, no skipped row.
  const top = [
    "◆ Needs you  1",
    "◆ T30                     ━◆○○",
    "  Title T30",
    "",
    "Queued  1",
    "◌ T31                     ━◌○○",
    "  Title T31",
    "",
    "Done  12 · ctrl+g to hide",
    "✓ T1                      ━✓○○",
    "  Title T1",
    "✓ T2                      ━✓○○",
    "  Title T2",
  ];
  expect((await t.frame()).slice(0, 13)).toEqual(top);

  t.select("T12");
  expect((await t.frame()).join("\n")).toContain("✓ T12                     ━✓○○\n  Title T12");
  // Back to the first task, its header comes back with it.
  t.select("T30");
  expect((await t.frame()).slice(0, 13)).toEqual(top);
  t.renderer.destroy();
});

const ids = (prefix: string, n: number, from = 1) => Array.from({ length: n }, (_, i) => prefix + (i + from));

test("a tall rail shows every Running and Queued row, with no +N more", async () => {
  const t = await setup(40);
  t.move({ running: ids("T", 3), queued: ids("T", 8, 20), finished: ["T90"] });
  const f = (await t.frame()).join("\n");
  for (const id of [...ids("T", 3), ...ids("T", 8, 20)]) expect(f).toContain("  Title " + id);
  expect(f).not.toContain("more");
  t.renderer.destroy();
});

test("a short rail folds Queued first, then Running, and keeps the Done header inside the panel", async () => {
  const t = await setup(20);
  t.move({ running: ids("T", 3), queued: ids("T", 8, 20), finished: ["T90"] });
  // Done header 2 + Running header 1 + Queued header 2: 15 lines left. Running takes 6, Queued gets 9: 4 rows and the fold.
  let f = await t.frame();
  let text = f.join("\n");
  expect(text).toContain("  Title T3");
  expect(text).toContain("  Title T23");
  expect(text).not.toContain("  Title T24");
  expect(text).toContain("+ 4 more T24 T25 T26 T27");
  expect(f.slice(0, 20).some((l) => l.startsWith("Done  1"))).toBe(true);
  expect(f.slice(20).join("").trim()).toBe("");

  // Shorter: Queued shows no rows and Running folds only then.
  const s = await setup(10);
  s.move({ running: ids("T", 3), queued: ids("T", 8, 20), finished: ["T90"] });
  f = await s.frame();
  text = f.join("\n");
  expect(text).toContain("+ 8 more T20 T21");
  expect(text).not.toContain("Title T20");
  expect(text).toContain("  Title T1");
  expect(text).toContain("+ 2 more T2 T3");
  expect(f.slice(0, 10).some((l) => l.startsWith("Done  1"))).toBe(true);
  s.renderer.destroy();
  t.renderer.destroy();
});

test("Needs you is never folded, and the selected task has a row even past the fold", async () => {
  const t = await setup(16);
  t.move({ waiting: ["T50", "T51"], running: ids("T", 5), queued: ["T20"] });
  let text = (await t.frame()).join("\n");
  expect(text).toContain("  Title T50");
  expect(text).toContain("  Title T51");
  expect(text).toContain("more");
  expect(text).not.toContain("  Title T5\n");
  // T5 is past the fold: it takes the last place.
  t.select("T5");
  const shown = (await t.frame()).join("\n");
  expect(shown).toContain("  Title T5");
  expect(shown).toMatch(/\+ \d more T/);
  expect(shown).not.toContain("  Title T3\n  ");
  t.renderer.destroy();
});

test("the track has a cell for each stage: passed, the task's mark, and to come", () => {
  const T = (stage: Task["stage"], status: Task["status"]) =>
    ({ id: "T1", title: "x", stage, status, owned: [] }) as Task;
  expect(track(T("review", "needs-you"), "◆")).toBe("━━◆○");
  expect(track(T("merge", "done"), "✓")).toBe("━━━✓");
  expect(track(T("spec", "queued"), "◌")).toBe("◌○○○");
  expect(track(T("spec", "dropped"), "✗")).toBe("✗○○○");
});
