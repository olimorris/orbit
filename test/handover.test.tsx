// What a reload keeps: the tab, the thread, the scroll and the half-typed message, from one Orbit to the next (ADR 0078).
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, setSystemTime, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { saveDraft, takeDraft, type Draft } from "../src/tui/input/draft.ts";
import { holdPicture, pictureOf, saveView, takeView, type Picture, type Place } from "../src/tui/handover.ts";
import { loadDemo } from "../src/tui/demo.ts";
import { createModel } from "../src/tui/model.ts";
import { closeRenders, darkTerminal, settle, still, testRender } from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();
darkTerminal();

type Model = ReturnType<typeof createModel>;
const FILLED = new Date(Date.now() - 60_000);
const repoDir = () => tempDir("view-");

/** The app wired as run.tsx wires it. `fill` stands for what the runtime puts in the model on every start. */
async function start(repo: string, fill: (m: Model) => void, reloaded = false, size = { width: 100, height: 30 }) {
  const model = createModel();
  // Both Orbits read the same history, with the times it was saved with.
  setSystemTime(FILLED);
  fill(model);
  setSystemTime();
  const back = reloaded ? takeView(repo) : undefined;
  if (back) model.loadView(back.state);
  let readDraft: () => Draft | undefined = () => undefined;
  let readPlace: () => Place = () => ({});
  const placed = Promise.withResolvers<void>();
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        draft={takeDraft(repo)}
        onDraftReader={(r) => (readDraft = r)}
        place={back?.place}
        placed={placed.promise}
        onPlaceReader={(r) => (readPlace = r)}
      />
    ),
    size,
  );
  await settle(t);
  placed.resolve();
  await rest(t);
  return {
    model,
    ...t,
    draft: () => readDraft(),
    place: () => readPlace(),
    /** The frame now. A spinner's own frame can be on its way out, so it's asked for again. */
    async frame() {
      for (let i = 0; ; i++)
        try {
          return still(t.captureCharFrame());
        } catch (e) {
          if (i > 50) throw e;
          await Bun.sleep(5);
        }
    },
    save() {
      saveDraft(repo, readDraft());
      saveView(repo, { state: model.view(), place: readPlace() });
    },
  };
}

/** The row above a thread reads its position on a timer, so it can be a moment behind. */
const rest = async (t: Parameters<typeof settle>[0]) => {
  await settle(t);
  await Bun.sleep(120);
  await settle(t);
};

/** Starts one, does something in it, reloads, and gives both. */
async function across(
  fill: (m: Model) => void,
  use: (t: Awaited<ReturnType<typeof start>>) => Promise<void>,
  refill = fill,
) {
  const repo = repoDir();
  const before = await start(repo, fill);
  await use(before);
  await rest(before);
  before.save();
  const after = await start(repo, refill, true);
  return { before, after, repo };
}

const lines = (m: Model) => {
  for (let i = 0; i < 40; i++) {
    m.say(`question ${i}`);
    m.setBusy(true);
    m.stream(`answer ${i}\n\n\`\`\`ts\nconst n = ${i};\n\`\`\`\n\nand more\n\n`);
    m.setBusy(false);
  }
};
const PAGE_UP = "\x1b[5~";
const demo = (m: Model) => {
  m.setQuiet(false);
  loadDemo(m);
};
/** T3's thread with a long history, so it scrolls. */
const longThread = (m: Model) => {
  demo(m);
  for (let i = 0; i < 40; i++) m.threadSay("T3", i % 2 ? "you" : "orchestrator", `line ${i} of the thread`);
};
type Started = Awaited<ReturnType<typeof start>>;
const press = async (t: Started, key: string) => {
  await t.mockInput.typeText(key);
  await settle(t);
};
const up = async (t: Started, pages: number) => {
  for (let i = 0; i < pages; i++) {
    t.renderer.stdin.emit("data", Buffer.from(PAGE_UP));
    await settle(t);
  }
};

for (const [where, pages] of [
  ["at its end", 0],
  ["a page up", 1],
  ["in the middle", 8],
  ["at its very top", 60],
] as const) {
  test(`the chat comes back ${where}`, async () => {
    const { before, after } = await across(lines, (t) => up(t, pages));
    if (pages !== 1) expect((await before.frame()).includes("answer 39")).toBe(pages === 0);
    if (pages === 60) expect(await before.frame()).toContain("question 0");
    expect(await after.frame()).toBe(await before.frame());
  });
}

test("a short chat, just over a screen, comes back at its top", async () => {
  const { before, after } = await across(
    (m) => {
      m.say("hello");
      m.stream(Array.from({ length: 14 }, (_, i) => `line ${i}`).join("\n\n"));
    },
    (t) => up(t, 3),
  );
  expect(await before.frame()).toContain("hello");
  expect(await after.frame()).toBe(await before.frame());
});

test("at its end, the chat still follows what comes in", async () => {
  const { after } = await across(lines, async () => {});
  after.model.say("the newest");
  await settle(after);
  expect(await after.frame()).toContain("the newest");
});

for (const [where, pages] of [
  ["at its end", 0],
  ["scrolled up", 2],
  ["at its top", 60],
] as const) {
  test(`a thread comes back ${where}`, async () => {
    const { before, after } = await across(longThread, async (t) => {
      t.model.openThread("T3");
      await rest(t);
      for (let i = 0; i < 40; i++) t.renderer.stdin.emit("data", Buffer.from("\x1b[6~"));
      await rest(t);
      await up(t, pages);
    });
    expect((await before.frame()).includes("line 39 of the thread")).toBe(pages === 0);
    expect(after.model.state.thread).toBe("T3");
    expect(await after.frame()).toBe(await before.frame());
  });
}

test("the chat keeps its place under another tab", async () => {
  const { before, after } = await across(
    (m) => {
      demo(m);
      lines(m);
    },
    async (t) => {
      await up(t, 4);
      t.model.openTab("tasks");
    },
  );
  expect(after.model.state.screen).toBe("tasks");
  expect(await after.frame()).toBe(await before.frame());
  for (const t of [before, after]) {
    t.model.openTab("chat");
    await settle(t);
    await settle(t);
  }
  expect(await after.frame()).toBe(await before.frame());
});

test("the Tasks list comes back on the same task, with Done as it was", async () => {
  const { before, after } = await across(demo, async (t) => {
    t.model.openTab("tasks", true);
    t.model.toggleDone();
    t.model.moveTask(1);
  });
  expect(after.model.state.selectedTask).toBe(before.model.state.selectedTask);
  expect(await after.frame()).toBe(await before.frame());
});

for (const quiet of [true, false]) {
  const open = (inConfig: boolean) => (m: Model) => {
    m.configureQuiet(inConfig);
    loadDemo(m);
  };
  const [was, now] = quiet ? ["quiet", "full"] : ["full", "quiet"];

  test(`threads set to ${was} stay ${now} once you've pressed f`, async () => {
    const { before, after } = await across(open(quiet), async (t) => {
      t.model.openThread("T3");
      await settle(t);
      await press(t, "f");
    });
    expect(before.model.state.quiet).toBe(!quiet);
    expect(after.model.state.quiet).toBe(!quiet);
    expect(await after.frame()).toBe(await before.frame());
  });

  test(`changing tui.threads from ${was} to ${now} counts after a reload, whatever f last did`, async () => {
    for (const presses of [0, 1, 2]) {
      const { after } = await across(
        open(quiet),
        async (t) => {
          t.model.openThread("T3");
          await settle(t);
          for (let i = 0; i < presses; i++) await press(t, "f");
        },
        open(!quiet),
      );
      expect(after.model.state).toMatchObject({ thread: "T3", quiet: !quiet });
    }
  });
}

test("a thread that's gone isn't opened", async () => {
  const { after } = await across(
    demo,
    async (t) => {
      t.model.openThread("T3");
      t.model.setReplying(true);
    },
    (m) => m.say("hello"),
  );
  expect(after.model.state).toMatchObject({ thread: null, replying: false });
});

test("a half-typed message comes back with its cursor, long pastes and images", async () => {
  const image = { data: "ZGF0YQ", mimeType: "image/png" };
  const repo = repoDir();
  const first = await start(repo, () => {});
  await first.mockInput.typeText("look 日本 here [Image #3] [Pasted Text #1]");
  await settle(first);
  first.mockInput.pressArrow("left");
  first.mockInput.pressArrow("left");
  await settle(first);
  const draft = first.draft()!;
  first.save();
  // Images and long pastes are only ever attached to the text.
  saveDraft(repo, { ...draft, images: [image], imageNumbers: [3], longPastes: ["long\n".repeat(20)] });
  const after = await start(repo, () => {}, true);
  expect(after.draft()).toEqual({ ...draft, images: [image], imageNumbers: [3], longPastes: ["long\n".repeat(20)] });
  await press(after, "X");
  expect(after.draft()!.text).toBe("look 日本 here [Image #3] [Pasted Text #X1]");
});

test("a half-typed reply comes back in its thread", async () => {
  const { before, after } = await across(demo, async (t) => {
    t.model.openThread("T3");
    t.model.setReplying(true);
    await settle(t);
    await press(t, "do it so");
  });
  expect(before.draft()?.text).toBe("do it so");
  expect(after.model.state).toMatchObject({ thread: "T3", replying: true });
  expect(after.draft()).toEqual(before.draft());
  expect(await after.frame()).toBe(await before.frame());
});

test("an open question keeps the row you were on, though its message has a new ID", async () => {
  const ask = (id: string) => (m: Model) => {
    m.upsertTask({ id: "T1", title: "Add a", stage: "review", status: "needs-you", owned: ["src/a.ts"] });
    m.message({
      id,
      taskId: "T1",
      stage: "review",
      from: "Orchestrator",
      title: "T1 Add a - question",
      summary: "What now?\na) one\nb) two\nc) three",
      at: 1_700_000_000_000,
    });
  };
  const { before, after } = await across(
    ask("T1-question-a"),
    async (t) => {
      t.model.openThread("T1");
      await settle(t);
      t.mockInput.pressArrow("down");
      t.mockInput.pressArrow("down");
    },
    ask("T1-question-b"),
  );
  expect(before.place().pick?.at).toBeGreaterThan(0);
  expect(after.place().pick).toEqual(before.place().pick);
  expect(await after.frame()).toBe(await before.frame());
});

test("what was saved is read once, and a file that isn't right is ignored", () => {
  const repo = repoDir();
  saveView(repo, { state: { screen: "tasks" }, place: { chat: "end" } });
  expect(takeView(repo)).toEqual({ state: { screen: "tasks" }, place: { chat: "end" }, picture: undefined });
  expect(existsSync(join(repo, ".orbit/state/view.json"))).toBe(false);
  expect(takeView(repo)).toBeUndefined();
  for (const bad of ["{", "null", "[]", '{"state":1,"place":{}}']) {
    writeFileSync(join(repo, ".orbit/state/view.json"), bad);
    expect(takeView(repo)).toBeUndefined();
  }
});

test("the old picture covers the new screen until that has settled", async () => {
  const [old, now] = [await start(repoDir(), lines), await start(repoDir(), lines)];
  let picture: Picture | undefined;
  old.renderer.addPostProcessFn((b) => {
    picture = pictureOf(b);
  });
  await old.renderOnce();
  // Drawn as another screen at first, as one still loading is.
  now.model.openTab("orbit");
  await settle(now);
  const held = holdPicture(now.renderer, picture);
  await now.renderOnce();
  expect(await now.frame()).toBe(await old.frame());
  now.model.openTab("chat");
  let done = false;
  void held.then(() => (done = true));
  while (!done) {
    await now.renderOnce();
    expect(await now.frame()).toBe(await old.frame());
    await Bun.sleep(10);
  }
  expect((await held).apart).toBe(0);
  now.model.say("drawn at once from here");
  await settle(now);
  expect(await now.frame()).toContain("drawn at once from here");
});

test("a picture of another size is never drawn", async () => {
  const now = await start(repoDir(), lines);
  const frame = await now.frame();
  const held = holdPicture(now.renderer, { width: 10, height: 2, rows: [[], []] });
  await now.renderOnce();
  expect(await now.frame()).toBe(frame);
  expect((await held).apart).toBe(-1);
});
