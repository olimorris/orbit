import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { TaskList } from "../src/tui/thread.tsx";
import type { Task } from "../src/tui/model.ts";

type Name = "waiting" | "running" | "queued" | "finished";
const titles: [Name, string][] = [["waiting", "◆ Needs you"], ["running", "Running"], ["queued", "Queued"], ["finished", "Done"]];
const status = { waiting: "needs-you", running: "working", queued: "queued", finished: "done" } as const;

/** A TaskList in a panel of a given height. `move` puts tasks in groups, `check` compares the frame to them. */
async function setup(height: number) {
  const [groups, setGroups] = createStore<Record<Name, Task[]>>({ waiting: [], running: [], queued: [], finished: [] });
  const [selected, select] = createSignal<string | null>(null);
  const [showDone, setShowDone] = createSignal(true);
  const t = await testRender(
    () => <box height={height} flexDirection="column"><TaskList groups={groups} selected={selected()} showDone={showDone()} width={30} onOpen={() => {}} /></box>,
    { width: 30, height },
  );
  const move = (ids: Partial<Record<Name, string[]>>) => {
    for (const [name] of titles) setGroups(name, (ids[name] ?? []).map((id) => ({ id, title: "title " + id, status: status[name] }) as Task));
  };
  const frame = async () => {
    await t.renderOnce();
    await t.renderOnce();
    return t.captureCharFrame().split("\n").map((l) => l.trimEnd());
  };
  /** The whole list, from the top, with nothing missing, blank or out of order. */
  const check = async () => {
    const want = titles.flatMap(([name, title]) =>
      groups[name].length ? ["", `${title}  ${groups[name].length}${name === "finished" ? " · d to hide" : ""}`, ...groups[name].map((x) => x.id)] : []).slice(1);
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
  const t = await setup(8);
  const done = Array.from({ length: 12 }, (_, i) => "T" + (i + 1));
  t.move({ waiting: ["T30"], queued: ["T31"], finished: done });
  // The top of the list shows whole: no blank header, no skipped row.
  const top = ["◆ Needs you  1", "◆ T30  title T30", "", "Queued  1", "◌ T31  title T31", "", "Done  12 · d to hide", "✓ T1   title T1"];
  expect((await t.frame()).slice(0, 8)).toEqual(top);

  t.select("T12");
  expect((await t.frame())[7]).toBe("✓ T12  title T12");
  // Back to the first task, its header comes back with it.
  t.select("T30");
  expect((await t.frame()).slice(0, 8)).toEqual(top);
  t.renderer.destroy();
});

test("selecting a folded task leaves the list where it is", async () => {
  const t = await setup(8);
  t.setShowDone(false);
  const queued = Array.from({ length: 12 }, (_, i) => "T" + (i + 20));
  t.move({ queued, finished: ["T1"] });
  t.select("T31");
  const before = await t.frame();
  expect(before).toContain("◌ T31  title T31");
  t.select("T1");
  expect(await t.frame()).toEqual(before);
  t.renderer.destroy();
});
