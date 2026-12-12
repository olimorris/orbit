import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { Rail, track } from "../src/tui/panel.tsx";
import type { Task } from "../src/tui/model.ts";

type Name = "waiting" | "running" | "queued" | "finished";
const titles: [Name, string][] = [["waiting", "◆ Needs you"], ["running", "Running"], ["queued", "Queued"], ["finished", "Done"]];
const status = { waiting: "needs-you", running: "working", queued: "queued", finished: "done" } as const;

/** A Rail in a panel of a given height. `move` puts tasks in groups, `check` compares the frame to them. */
async function setup(height: number) {
  const [groups, setGroups] = createStore<Record<Name, Task[]>>({ waiting: [], running: [], queued: [], finished: [] });
  const [selected, select] = createSignal<string | null>(null);
  const [showDone, setShowDone] = createSignal(true);
  const t = await testRender(
    () => <box height={height} flexDirection="column"><Rail groups={groups} tasks={[]} asks={{}} selected={selected()} showDone={showDone()} width={30} wide={false} onOpen={() => {}} /></box>,
    { width: 30, height },
  );
  const move = (ids: Partial<Record<Name, string[]>>) => {
    for (const [name] of titles) setGroups(name, (ids[name] ?? []).map((id) => ({ id, title: "title " + id, status: status[name], stage: "build" }) as Task));
  };
  const frame = async () => {
    await t.renderOnce();
    await t.renderOnce();
    return t.captureCharFrame().split("\n").map((l) => l.trimEnd());
  };
  /** The whole list, from the top, with nothing missing, blank or out of order. */
  const check = async () => {
    const want = titles.flatMap(([name, title]) =>
      groups[name].length ? ["", `${title}  ${groups[name].length}${name === "finished" ? " · d to hide" : ""}`, ...groups[name].flatMap((x) => [x.id, "  Title " + x.id])] : []).slice(1);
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
  const top = ["◆ Needs you  1", "◆ T30                     ━◆··", "  Title T30", "", "Queued  1", "◌ T31                     ━◌··", "  Title T31", "", "Done  12 · d to hide", "✓ T1                      ━✓··", "  Title T1", "✓ T2                      ━✓··", "  Title T2"];
  expect((await t.frame()).slice(0, 13)).toEqual(top);

  t.select("T12");
  expect((await t.frame()).join("\n")).toContain("✓ T12                     ━✓··\n  Title T12");
  // Back to the first task, its header comes back with it.
  t.select("T30");
  expect((await t.frame()).slice(0, 13)).toEqual(top);
  t.renderer.destroy();
});

test("Running shows 6 and Queued 2, then +N more with the IDs that fit, and the selected task always has a row", async () => {
  const t = await setup(30);
  t.move({ running: Array.from({ length: 9 }, (_, i) => "T" + (i + 1)), queued: ["T20", "T21", "T22", "T23"] });
  let f = (await t.frame()).join("\n");
  expect(f).toContain("Running  9");
  expect(f).toContain("  Title T6");
  expect(f).toContain("+ 3 more T7 T8 T9");
  expect(f).toContain("+ 2 more T22 T23");
  expect(f).not.toContain("  Title T22");
  // T9 is past the cap: it takes the sixth place, so its row shows.
  t.select("T9");
  f = (await t.frame()).join("\n");
  expect(f).toContain("  Title T9");
  expect(f).not.toContain("  Title T6");
  expect(f).toContain("+ 3 more T6 T7 T8");
  t.renderer.destroy();
});

test("the track has a cell for each stage: passed, the task's mark, and to come", () => {
  const T = (stage: Task["stage"], status: Task["status"]) => ({ id: "T1", title: "x", stage, status, owned: [] }) as Task;
  expect(track(T("review", "needs-you"), "◆")).toBe("━━◆·");
  expect(track(T("merge", "done"), "✓")).toBe("━━━✓");
  expect(track(T("spec", "queued"), "◌")).toBe("◌···");
  expect(track(T("spec", "dropped"), "✗")).toBe("✗···");
});
