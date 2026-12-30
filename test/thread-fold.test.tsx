// The long items of a task's thread: folding, opening in place, the mark, and the ways in.
import { afterEach, expect, onTestFinished, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { createModel, type Model } from "../src/tui/model.ts";
import { setKeys } from "../src/tui/keys.ts";

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});

/** `n` list lines, each on a row of its own. */
const lines = (name: string, n: number) => Array.from({ length: n }, (_, i) => `- ${name} ${i + 1}`).join("\n");
const spec = (name: string, n: number) =>
  `## What to build\n${name} thing.\n\n## Acceptance criteria\n${Array.from({ length: n }, (_, i) => `${i + 1}. ${name} ${i + 1}`).join("\n")}\n\n## Out of scope\n${name} end.`;

type Thread = ReturnType<typeof writer>;
function writer(model: Model, id: string) {
  // Each event has a time of its own, as saved ones do.
  let at = Date.now() - 60_000;
  const add = (e: object) => model.addThread(id, { at: (at += 10), ...e } as never);
  const result = (stage: string, role: string, text: string, more = {}) =>
    add({ kind: "result", stage, role, text, ...more });
  return {
    move: (stage: string) => add({ kind: "move", stage, text: "Moved to " + stage }),
    brief: (text: string, skills?: { name: string; roles: string[] }[]) =>
      add({ kind: "brief", text, ...(skills && { skills }) }),
    spec: (text: string) => result("spec", "spec", text, { checks: ["bun test"] }),
    build: (text: string) => result("build", "implement", text),
    review: (reviewer: string, verdict: string, text: string) =>
      result("review", "review", text, { reviewer, verdict, risk: "low" }),
    say: (n: number) => {
      for (let i = 0; i < n; i++) add({ kind: "say", from: "you", text: "said " + i });
    },
  };
}

/** Two spec versions, a build, a lone review, a second build and a review by two. */
const full = (w: Thread) => {
  w.brief(lines("brief", 9));
  w.move("spec");
  w.spec(spec("old", 8));
  w.spec(spec("new", 10));
  w.move("build");
  w.build(lines("built", 7));
  w.move("review");
  w.review("claude/opus", "changes", "Close.\n\n" + lines("src/a.ts:1 first", 6));
  w.move("build");
  w.build(lines("rebuilt", 7));
  w.move("review");
  w.review("claude/opus", "approve", lines("opus", 8));
  w.review("codex/gpt", "approve", lines("codex", 8));
};

async function thread(
  write: (w: Thread) => void,
  { width = 100, height = 40, quiet = false, kitty = false, setup = (_: Model) => {} } = {},
) {
  const model = createModel({ planning: false, quiet });
  model.setTasks([
    { id: "T1", title: "One", stage: "review", status: "working", owned: [] },
    { id: "T2", title: "Two", stage: "build", status: "working", owned: [] },
  ]);
  write(writer(model, "T1"));
  setup(model);
  model.openThread("T1");
  const sent: string[] = [],
    copied: string[] = [],
    switched: string[] = [];
  const t = await render(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onReply={(_, text) => sent.push(text)}
        onCopy={(text) => copied.push(text)}
        onLifecycle={(_, to) => switched.push(to)}
      />
    ),
    { width, height, kittyKeyboard: kitty },
  );
  open.push(t);
  // The rows above and below the thread catch up on a 100ms timer.
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await Bun.sleep(16);
      await t.renderOnce();
    }
  };
  await settle();
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "esc") {
        t.mockInput.pressEscape();
        await Bun.sleep(40);
      } else if (k === "enter") t.mockInput.pressEnter();
      else if (k === "up" || k === "down") t.mockInput.pressArrow(k);
      else t.mockInput.pressKey(k === "space" ? " " : k);
      await settle();
    }
  };
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trimEnd());
  const at = (text: string | RegExp) =>
    rows().findIndex((l) => (typeof text === "string" ? l.includes(text) : text.test(l)));
  /** The row above the thread, which names the item at the top. The body starts under it. */
  const above = () =>
    rows()
      .find((l) => /lines \d+–\d+ of \d+$/.test(l))
      ?.trim();
  const top = () => rows()[at(/lines \d+–\d+ of \d+$/) + 1]!;
  const marked = () =>
    rows()
      .filter((l) => /^ › /.test(l))
      .map((l) => l.slice(3));
  const command = async (name: string) => {
    await press("/");
    await t.mockInput.typeText(name);
    await press("enter");
  };
  const click = async (text: string | RegExp) => {
    const y = at(text);
    expect(y, String(text)).toBeGreaterThan(-1);
    await t.mockMouse.click(8, y);
    await settle();
  };
  return { t, model, sent, copied, switched, settle, press, rows, at, above, top, marked, command, click };
}

// 1. How much shows.
for (const quiet of [true, false])
  test(`every long item shows three lines and a count of the rest (${quiet ? "quiet" : "full"})`, async () => {
    const { rows, at } = await thread(full, { height: 90, quiet });
    const from = (label: string | RegExp) => rows().slice(at(label) + 1);
    expect(from("   Brief").slice(0, 4)).toEqual(["   - brief 1", "   - brief 2", "   - brief 3", "   ▸ 6 more lines"]);
    expect(from("   Spec v2").slice(0, 4)).toEqual([
      "   What to build",
      "   new thing.",
      "   Acceptance criteria",
      expect.stringMatching(/^ {3}▸ \d+ more lines$/),
    ]);
    expect(from("✓ codex/gpt").slice(0, 4)).toEqual([
      "       codex 1",
      "       codex 2",
      "       codex 3",
      "     ▸ 5 more lines",
    ]);
    expect(from("✓ claude/opus").slice(3, 4)).toEqual(["     ▸ 5 more lines"]);
    if (!quiet) {
      expect(from("   Spec v1 ").slice(3, 4)).toEqual([expect.stringMatching(/^ {3}▸ \d+ more lines$/)]);
      const built = at("- built 1");
      expect(rows().slice(built, built + 4)).toEqual([
        "   - built 1",
        "   - built 2",
        "   - built 3",
        "   ▸ 4 more lines",
      ]);
    }
    expect(at("▾ less")).toBe(-1);
  });

test("the count is the lines hidden at this width, 1 is a line, and three lines or fewer have no count", async () => {
  const long = "word ".repeat(70).trim();
  const counts: number[] = [];
  for (const width of [60, 100]) {
    const v = await thread((w) => w.build(long), { width });
    counts.push(Number(/▸ (\d+) more/.exec(v.rows().join("\n"))![1]));
    await v.press("space", "space");
    // What was hidden is what opened: the body is three lines longer than the count.
    expect(v.rows().filter((l) => /word/.test(l))).toHaveLength(counts.at(-1)! + 3);
  }
  expect(counts[0]).toBeGreaterThan(counts[1]!);
  const four = await thread((w) => w.build(lines("built", 4)));
  expect(four.at(/^ {3}▸ 1 more line$/)).toBeGreaterThan(-1);
  const three = await thread((w) => w.build(lines("built", 3)));
  expect(three.at(/more line|less/)).toBe(-1);
  // It can be marked, and space has nothing to do.
  await three.press("space", "space");
  expect(three.marked()).toHaveLength(1);
  expect(three.at(/more line|less/)).toBe(-1);
});

// 2. The brief.
test("the brief is under a spec heading, whether or not the thread saved the move, and only one", async () => {
  for (const saved of [true, false])
    for (const first of [true, false]) {
      const { rows, at } = await thread((w) => {
        if (saved && first) w.move("spec");
        w.brief(lines("brief", 9), [{ name: "pdf", roles: ["worker"] }]);
        if (saved && !first) w.move("spec");
        w.spec(spec("new", 10));
        w.move("build");
      });
      expect(rows().filter((l) => /^ ── spec ─/.test(l))).toHaveLength(1);
      expect(at(/^ ── spec ─/)).toBeLessThan(at(/^ {3}Brief$/));
      // The skills stay in sight, under the fold.
      expect(rows()[at("▸ 6 more lines") + 1] || rows()[at("▸ 6 more lines") + 2]).toBe("   Skills: pdf (worker)");
    }
});

// 3 and 4. What opens.
test("a replaced spec folds and opens like the latest, and an open one shows its headings, marks, paths and checks", async () => {
  const own = "\n\n## Owned paths\n- `src/a.ts`";
  const { model, press, rows, at, marked } = await thread(
    (w) => {
      w.move("spec");
      w.spec(spec("old", 3) + own);
      w.spec(spec("old", 2) + "\n\n## Owned paths\n- `src/b.ts`");
    },
    { height: 60 },
  );
  expect(at(/^ {3}Spec v1 · replaced$/)).toBeGreaterThan(-1);
  expect(at(/^ {3}Spec v2 · .*(added|removed)/)).toBeGreaterThan(-1);
  await press("space", "k", "space");
  expect(marked()).toEqual(["Spec v1 · replaced"]);
  for (const text of [
    "What to build",
    "Acceptance criteria",
    "3. old 3",
    "Out of scope",
    "Owned paths",
    "src/a.ts",
    "Checks",
    "bun test",
  ])
    expect(at(text), text).toBeGreaterThan(-1);
  expect(rows().filter((l) => l === "   ▾ less")).toHaveLength(1);
  await press("j", "space");
  expect(at(/^ {3}- .*3\. old 3|^ {3}- 3\. old 3/)).toBeGreaterThan(-1);
  expect(at(/^ {3}\+ src\/b\.ts/)).toBeGreaterThan(-1);
  expect(Object.values(model.state.opened)).toEqual([true, true]);
});

test("each review of a round folds on its own, and an open one has its notes' places in a column", async () => {
  const { press, rows, at } = await thread((w) => {
    w.move("review");
    w.review(
      "claude/opus",
      "changes",
      "Two things.\n\n- src/a.ts:7: the flag is ignored.\n- src/long/b.ts:120: no test.",
    );
    w.review("codex/gpt", "approve", lines("codex", 8));
  });
  await press("space", "k", "space");
  const a = rows()[at("src/a.ts:7")]!,
    b = rows()[at("src/long/b.ts:120")]!;
  expect(a.indexOf("the flag")).toBe(b.indexOf("no test"));
  expect(rows().filter((l) => /▾ less/.test(l))).toHaveLength(1);
  expect(at("▸ 5 more lines")).toBeGreaterThan(at("✓ codex/gpt"));
});

test("a lone review keeps its verdict on the divider, and opens to its whole text", async () => {
  const { press, at, rows } = await thread((w) => {
    w.move("review");
    w.review("codex", "changes", "Close.\n\n" + lines("note", 6));
  });
  await press("space", "space");
  expect(at(/^ ── review · codex ✗ changes ─/)).toBeGreaterThan(-1);
  expect(at("note 6")).toBeGreaterThan(-1);
  expect(rows().filter((l) => l.includes("codex"))).toHaveLength(1);
});

// 5 and 8. The mark.
test("space marks the newest item, the arrows and j/k move it and stop at the ends, and esc clears it", async () => {
  const { model, press, rows, marked, at } = await thread(full, { height: 24 });
  expect(marked()).toEqual([]);
  await press("space");
  expect(marked()).toEqual(["✓ codex/gpt · approve"]);
  expect(rows().some((l) => l.trim() === "↑/↓ move   space open or close   esc back")).toBe(true);
  await press("j");
  expect(marked()).toEqual(["✓ codex/gpt · approve"]);
  const seen: string[] = [];
  for (const key of ["k", "up", "k", "up", "k", "up", "k", "up"]) {
    await press(key);
    expect(marked(), key).toHaveLength(1);
    seen.push(marked()[0]!);
  }
  expect(seen).toEqual([
    "✓ claude/opus · approve",
    expect.stringContaining("rebuilt 1"),
    "Close.",
    expect.stringContaining("built 1"),
    expect.stringMatching(/^Spec v2/),
    "Spec v1 · replaced",
    "Brief",
    "Brief",
  ]);
  await press("down", "j", "space");
  expect(marked()[0]).toMatch(/^Spec v2/);
  expect(at("new 1")).toBeGreaterThan(-1);
  await press("esc");
  expect(marked()).toEqual([]);
  expect(at("new 1")).toBeGreaterThan(-1);
  expect(model.state.thread).toBe("T1");
  // With no mark, j moves between tasks.
  await press("j");
  expect(model.state.thread).toBe("T2");
});

// 6. The mouse.
test("a click marks an item and opens it, and a second closes it", async () => {
  const { click, marked, at } = await thread((w) => {
    w.move("build");
    w.build(lines("built", 7));
    w.move("review");
    w.review("codex", "approve", lines("note", 7));
  });
  await click("- built 2");
  expect(marked()).toEqual(["- built 1"]);
  expect(at("- built 7")).toBeGreaterThan(-1);
  expect(at("- note 7")).toBe(-1);
  await click("▾ less");
  expect(at("- built 7")).toBe(-1);
  await click("▸ 4 more lines");
  expect(at("- built 7")).toBeGreaterThan(-1);
});

test("a click on an item closes a reply first, and the draft waits for the next one", async () => {
  const { t, click, marked, at, press, model } = await thread((w) => {
    w.move("build");
    w.build(lines("built", 7));
  });
  await press("i");
  await t.mockInput.typeText("half a thou");
  await click("- built 2");
  expect(model.state.replying).toBe(false);
  expect(marked()).toEqual(["- built 1"]);
  expect(at("- built 7")).toBeGreaterThan(-1);
  expect(at("space open or close")).toBeGreaterThan(-1);
  // The keys on the row work: space closes it, and types nothing.
  await press("space");
  expect(at("- built 7")).toBe(-1);
  await press("i");
  expect(marked()).toEqual([]);
  expect(at(/half a thou$/)).toBeGreaterThan(-1);
});

test("a click on an item closes the lifecycle picker, and its keys go back to the thread", async () => {
  const { click, marked, at, press, model, switched } = await thread((w) => w.brief(lines("brief", 9)), {
    // Only a task still at spec can switch.
    setup: (m) => {
      m.upsertTask({ ...m.state.tasks.find((t) => t.id === "T1")!, stage: "spec", lifecycleName: "default" });
      m.setLifecycles([
        { name: "default", when: "Most tasks" },
        { name: "quick", when: "Small tasks" },
      ]);
    },
  });
  await press("s");
  expect(model.state.picking).toBe("T1");
  await click("- brief 2");
  expect(model.state.picking).toBeNull();
  expect(marked()).toEqual(["Brief"]);
  expect(at("- brief 9")).toBeGreaterThan(-1);
  expect(at("space open or close")).toBeGreaterThan(-1);
  await press("1");
  expect(switched).toEqual([]);
  await press("space");
  expect(at("- brief 9")).toBe(-1);
});

test("dragging to select text opens nothing, and copies only what shows", async () => {
  const { t, model, copied, settle, marked, at } = await thread((w) => {
    w.move("build");
    w.build(lines("built", 12));
    w.move("review");
    w.review("codex", "approve", lines("note", 7));
  });
  // A row at a time, as a real mouse does: the selection grows by one level of the layout a step.
  const from = at("- built 1"),
    to = at("note 3");
  await t.mockMouse.pressDown(3, from);
  for (let y = from; y <= to; y++) await t.mockMouse.moveTo(60, y);
  for (let i = 0; i < 6; i++) await t.mockMouse.moveTo(60 + i, to);
  await t.mockMouse.release(66, to);
  await settle();
  expect(marked()).toEqual([]);
  expect(Object.values(model.state.opened)).toEqual([]);
  expect(copied.at(-1)).toContain("built 2");
  expect(copied.at(-1)).toContain("note 1");
  expect(copied.at(-1)).not.toMatch(/built ([4-9]|1\d)/);
});

// 7. Place.
test("opening from the thread's end keeps the item's first line where it was, and closing leaves it in view", async () => {
  const { t, press, at, settle } = await thread(full, { height: 30 });
  await press("space");
  const was = at("› ✓ codex/gpt");
  await press("space");
  // It moves up only as far as shows the whole item.
  expect(at("› ✓ codex/gpt")).toBeGreaterThan(-1);
  expect(at("› ✓ codex/gpt")).toBeLessThanOrEqual(was);
  expect(at("codex 8")).toBeGreaterThan(-1);
  expect(at("▾ less")).toBeGreaterThan(-1);
  await press("space");
  expect(at("› ✓ codex/gpt")).toBeGreaterThan(-1);
  // Read on past the first line, then close: it comes back.
  await press("k", "k", "k", "k", "k", "space");
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 10, "down");
  await settle();
  expect(at("› Spec v2")).toBe(-1);
  await press("space");
  expect(at("› Spec v2")).toBeGreaterThan(-1);
});

// 9. The row above.
test("the row above names the item at the top and the lines shown, and shows at the end too", async () => {
  const { t, settle, above, press, at, command } = await thread(
    (w) => {
      full(w);
      w.say(12);
    },
    { height: 24 },
  );
  const [, to, of] = /^lines \d+–(\d+) of (\d+)$/.exec(above()!)!;
  expect(to).toBe(of!);
  expect(at(/↓ \d+ more/)).toBe(-1);
  await command("spec");
  expect(above()).toMatch(/^Spec v2 · lines \d+–\d+ of \d+$/);
  await press("k");
  expect(above()).toMatch(/^Spec v1 · lines/);
  // The names as the thread goes by, a line at a time. The row stays where it is.
  const y = at(/lines \d+–\d+ of/),
    names = new Set<string>();
  await press("esc");
  t.mockInput.pressKey("HOME");
  // Two turns of the wheel at a time, then a wait for the 100ms timer that names the row.
  for (let i = 0; i < 40 && names.size < 6; i++) {
    for (let n = 0; n < 2; n++) await t.mockMouse.scroll(20, 10, "down");
    await settle();
    expect(at(/lines \d+–\d+ of/)).toBe(y);
    names.add(/^(?:(.*) · )?lines/.exec(above()!)![1] ?? "");
  }
  expect([...names].sort()).toEqual(["", "Brief", "Build", "Review", "Spec v1", "Spec v2"]);
});

// 10. A spec waiting for you.
for (const quiet of [true, false])
  test(`a spec waiting for you is open, can be closed, and folds once answered (${quiet ? "quiet" : "full"})`, async () => {
    const ask = {
      id: "T1-spec-1",
      taskId: "T1",
      stage: "spec" as const,
      from: "Spec agent",
      title: "T1 spec ready",
      summary: "Approve?",
    };
    const { model, press, at, settle } = await thread(
      (w) => {
        w.move("spec");
        w.spec(spec("new", 6));
      },
      { height: 60, quiet, setup: (m) => m.message(ask) },
    );
    expect(at("new end.")).toBeGreaterThan(-1);
    expect(at("▾ less")).toBeGreaterThan(-1);
    await press("space", "space");
    expect(at("new end.")).toBe(-1);
    expect(at(/▸ \d+ more lines/)).toBeGreaterThan(-1);
    await press("space");
    expect(at("new end.")).toBeGreaterThan(-1);
    model.answer("yes", "approved", ask.id);
    await settle();
    expect(at("new end.")).toBe(-1);
    expect(at(/▸ \d+ more lines/)).toBeGreaterThan(-1);
  });

// 11. The keys that went.
test("v and o do nothing in a thread", async () => {
  const { t, press } = await thread(full);
  const before = t.captureCharFrame();
  await press("v", "o");
  expect(t.captureCharFrame()).toBe(before);
});

// 12. The ways in.
for (const quiet of [true, false])
  test(`/spec lands on the latest spec, open, and /review on every review of the newest round (${quiet ? "quiet" : "full"})`, async () => {
    const { model, command, marked, top, at, press } = await thread(full, { height: 24, quiet });
    await command("spec");
    expect(marked()).toEqual([expect.stringMatching(/^Spec v2/)]);
    expect(top()).toMatch(/^ › Spec v2/);
    expect(at("new 4")).toBeGreaterThan(-1);
    // Again: it stays open.
    await command("spec");
    expect(top()).toMatch(/^ › Spec v2/);
    expect(at("new 4")).toBeGreaterThan(-1);
    await press("esc");
    await command("review");
    expect(top()).toBe(" › ✓ claude/opus · approve");
    const open = Object.entries(model.state.opened)
      .filter(([, v]) => v)
      .map(([k]) => k);
    expect(open).toEqual([
      "T1/spec:2",
      expect.stringContaining("claude/opus · approve"),
      expect.stringContaining("codex/gpt"),
    ]);
    expect(at("opus 8")).toBeGreaterThan(-1);
  });

test("a way in to something quiet hides goes to full first, and one it shows stays quiet", async () => {
  // An ask at review: quiet leaves out the spec.
  const ask = {
    id: "T1-review-1",
    taskId: "T1",
    stage: "review" as const,
    from: "Reviewers",
    title: "T1 review ready",
    summary: "Merge?",
  };
  const v = await thread(full, { height: 30, quiet: true, setup: (m) => m.message(ask) });
  expect(v.at("Spec v2")).toBe(-1);
  await v.command("review");
  expect(v.model.state.quiet).toBe(true);
  expect(v.marked()).toEqual(["✓ claude/opus · approve"]);
  await v.press("esc");
  await v.command("spec");
  expect(v.model.state.quiet).toBe(false);
  expect(v.top()).toMatch(/^ › Spec v2/);
});

test("o goes to full too when quiet hides the reviews", async () => {
  // Back in build with an ask open: quiet leaves out the round before.
  const ask = {
    id: "T1-build-1",
    taskId: "T1",
    stage: "build" as const,
    from: "Worker",
    title: "T1 is blocked",
    summary: "Which one?",
  };
  const v = await thread(
    (w) => {
      full(w);
      w.move("build");
      w.build(lines("third", 7));
    },
    {
      height: 24,
      quiet: true,
      setup: (m) => {
        m.message(ask);
        m.selectTask("T1");
      },
    },
  );
  expect(v.at("opus")).toBe(-1);
  v.model.openOrbit();
  await v.settle();
  await v.press("o");
  expect(v.model.state.quiet).toBe(false);
  expect(v.top()).toBe(" › ✓ claude/opus · approve");
  expect(v.at("opus 8")).toBeGreaterThan(-1);
});

test("o on the Orbit tab goes to the selected task's newest reviews, open", async () => {
  const { model, press, marked, settle, top } = await thread(full, { height: 24, setup: (m) => m.selectTask("T1") });
  model.openOrbit();
  await settle();
  await press("o");
  expect(model.state).toMatchObject({ screen: "tasks", thread: "T1" });
  expect(marked()).toEqual(["✓ claude/opus · approve"]);
  expect(top()).toBe(" › ✓ claude/opus · approve");
  expect(Object.values(model.state.opened)).toEqual([true, true]);
});

test("what you open stays open when you leave the task, the tab or quiet, and a restart folds it", async () => {
  const { model, press, at, settle } = await thread(full, { height: 60 });
  await press("space", "space");
  expect(at("codex 8")).toBeGreaterThan(-1);
  model.openThread("T2");
  await settle();
  expect(at("codex 8")).toBe(-1);
  model.openThread("T1");
  await settle();
  expect(at("codex 8")).toBeGreaterThan(-1);
  model.openOrbit();
  await settle();
  model.openThread("T1");
  model.setQuiet(true);
  await settle();
  expect(at("codex 8")).toBeGreaterThan(-1);
  expect((await thread(full, { height: 60 })).at("codex 8")).toBe(-1);
});

// 13. Commenting on a line.
test("n comments on the open spec in view, the marked one first, and does nothing with none", async () => {
  const { model, press, command, at, sent, t } = await thread(full, { height: 46 });
  await press("n");
  expect(model.state.comment).toBeNull();
  await command("spec");
  // No mark needed.
  await press("esc", "n");
  expect(model.state.comment).toMatchObject({ version: 2 });
  // The thread is still there round it.
  expect(at("── build")).toBeGreaterThan(-1);
  await press("j", "enter");
  await t.mockInput.typeText("Why?");
  await press("enter");
  expect(sent).toEqual([expect.stringMatching(/^On Spec v2, .*:\n> [\s\S]*\n\nWhy\?$/)]);
  // Both open and in view: the topmost, or the marked one.
  model.setOpen("T1/spec:1", true);
  await command("spec");
  await press("k");
  await press("esc");
  for (const label of [/^ {3}Spec v1/, /^ {3}Spec v2/]) expect(at(label)).toBeGreaterThan(-1);
  await press("n");
  expect(model.state.comment).toMatchObject({ version: 1 });
  await press("esc");
  await command("spec");
  await press("n");
  expect(model.state.comment).toMatchObject({ version: 2 });
  // Out of view: nothing.
  await press("esc", "esc");
  model.addThread("T1", { kind: "say", from: "you", text: lines("said", 60) });
  await press("END");
  expect(at("said 60")).toBeGreaterThan(-1);
  expect(at(/new|old/)).toBe(-1);
  await press("n");
  expect(model.state.comment).toBeNull();
});

test("a comment names a replaced spec as one, and esc steps from typing to picking to the thread", async () => {
  const { model, press, command, sent, t, marked } = await thread(full);
  await command("spec");
  await press("k", "space", "n", "enter");
  await t.mockInput.typeText("draft");
  expect(model.state.comment?.typing).toBeDefined();
  await press("esc");
  expect(model.state.comment).toMatchObject({ version: 1 });
  expect(model.state.comment?.typing).toBeUndefined();
  await press("esc");
  expect(model.state.comment).toBeNull();
  expect(marked()).toEqual(["Spec v1 · replaced"]);
  await press("n", "enter");
  await t.mockInput.typeText("Old.");
  await press("enter");
  expect(sent[0]).toStartWith("On Spec v1 (replaced), ");
});

test("a changed key for the mark is the one on the key row", async () => {
  setKeys({ openMarked: "t" });
  onTestFinished(() => setKeys());
  const { press, at } = await thread(full);
  await press("t");
  expect(at("↑/↓ move   t open or close   esc back")).toBeGreaterThan(-1);
});
