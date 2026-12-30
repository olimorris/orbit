// The chat view on its own, with no rail, header, tabs or input: which sections it mounts, how it counts the rest, and
// what App can ask of it. Its scrolling inside the app is in tui-chat-scroll.test.tsx and tui-plan-question.test.tsx.
import type { Renderable, ScrollBoxRenderable } from "@opentui/core";
import { expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { MarkdownStyles } from "../src/tui/lines.tsx";
import { ChatView, type ChatActions } from "../src/tui/chat-view.tsx";
import { createModel } from "../src/tui/model.ts";
import { closeRenders, planText, settle, testRender } from "./fixtures/tui.tsx";

closeRenders();

/** The view fills the terminal, so a screenful is 20 rows, and as many are mounted past each edge. */
const WIDTH = 60,
  HEIGHT = 20;
/** A section's heading, its one line and the blank line above it. */
const ROWS = 3;

/** `n` sections of 3 rows each, turn about yours and Orbit's, each line with its number. */
function sections(n: number) {
  const model = createModel({ quiet: false });
  for (let i = 0; i < n; i++) (i % 2 ? model.notice : model.say)("line " + i + ".");
  return model;
}

async function view(model: ReturnType<typeof createModel>) {
  let chat!: ChatActions;
  let typing = 0;
  const [shown, setShown] = createSignal(true);
  const [asking, setAsking] = createSignal<string>();
  const t = await testRender(
    () => (
      <MarkdownStyles>
        <box flexDirection="column" width="100%" height="100%">
          <ChatView
            ref={(c) => (chat = c)}
            model={model}
            helpers={[]}
            width={WIDTH}
            height={HEIGHT}
            shown={shown()}
            visible={shown()}
            rowsUnder={1}
            asking={asking()}
            onTyping={() => typing++}
          />
        </box>
      </MarkdownStyles>
    ),
    { width: WIDTH, height: HEIGHT },
  );
  const find = (n: Renderable): Renderable | undefined =>
    n.constructor.name.startsWith("ScrollBoxRenderable") ? n : n.getChildren().map(find).find(Boolean);
  const box = find(t.renderer.root) as ScrollBoxRenderable;
  const texts = (n: Renderable): string[] => [
    (n as { plainText?: string }).plainText ?? "",
    ...n.getChildren().flatMap(texts),
  ];
  /** The numbers of the lines that are mounted, on screen or not. */
  const mounted = () =>
    texts(box)
      .flatMap((x) => x.match(/^line (\d+)\.$/)?.[1] ?? [])
      .map(Number);
  const settled = async () => {
    await settle(t);
    await settle(t);
  };
  const go = async (move: (c: ChatActions) => void) => {
    move(chat);
    await settled();
  };
  await settled();
  return { ...t, box, mounted, settled, go, setShown, setAsking, typing: () => typing };
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

test("at the top it mounts the first section to a screen past the view", async () => {
  const t = await view(sections(100));
  await t.go((c) => c.toTop());
  expect(t.box.scrollTop).toBe(0);
  // Rows 0 to 40.
  expect(t.mounted()).toEqual(range(0, 14));
});

test("in the middle it mounts the view and a screen each side, and the blank boxes keep the length", async () => {
  const t = await view(sections(100));
  const length = t.box.scrollHeight;
  expect(length).toBe(100 * ROWS);
  await t.go((c) => c.toTop());
  for (let i = 0; i < 7; i++) await t.go((c) => c.scrollPage(1));
  expect(t.box.scrollTop).toBe(140);
  // Rows 120 to 180.
  expect(t.mounted()).toEqual(range(40, 60));
  expect(t.box.scrollHeight).toBe(length);
  expect(t.captureCharFrame()).toContain("line 47.");
});

test("at the tail it mounts the last section, and follows new ones", async () => {
  const model = sections(100);
  const t = await view(model);
  // Rows 260 to 300.
  expect(t.mounted()).toEqual(range(86, 100));
  expect(t.captureCharFrame()).toContain("line 99.");
  await t.go((c) => c.toTop());
  await t.go((c) => c.toEnd());
  expect(t.mounted()).toEqual(range(86, 100));
  model.say("line 100.");
  await t.settled();
  expect(t.mounted()).toEqual(range(87, 101));
  expect(t.captureCharFrame()).toContain("line 100.");
});

test("a chat shorter than the screen is all mounted", async () => {
  const t = await view(sections(3));
  expect(t.mounted()).toEqual([0, 1, 2]);
  for (const n of [0, 1, 2]) expect(t.captureCharFrame()).toContain(`line ${n}.`);
  expect(t.box.scrollTop).toBe(0);
});

test("an empty chat mounts no section and shows the welcome, until something is said", async () => {
  const model = createModel({ quiet: false });
  const t = await view(model);
  expect(t.mounted()).toEqual([]);
  expect(t.captureCharFrame()).toContain("Plan with the orchestrator.");
  model.say("line 0.");
  await t.settled();
  expect(t.mounted()).toEqual([0]);
  expect(t.captureCharFrame()).not.toContain("Plan with the orchestrator.");
});

test("a section that was never drawn counts its wrapped and empty lines", async () => {
  // Text is drawn 2 columns in, so 58 wide.
  for (const [text, rows] of [
    ["short", 1],
    ["x".repeat(130), 3],
    ["a\n\nb", 3],
  ] as const) {
    const model = createModel({ quiet: false });
    model.say(text);
    for (let i = 1; i < 60; i++) (i % 2 ? model.notice : model.say)("line " + i + ".");
    const t = await view(model);
    expect(t.box.findDescendantById("said-0-0")).toBeUndefined();
    const length = 59 * ROWS + ROWS - 1 + rows;
    expect(t.box.scrollHeight).toBe(length);
    // Drawn, it takes the rows it was counted as.
    await t.go((c) => c.toTop());
    expect(t.box.findDescendantById("said-0-0")!.height).toBe(rows);
    expect(t.box.scrollHeight).toBe(length);
  }
});

test("each action moves its own distance", async () => {
  const model = sections(100);
  const t = await view(model);
  const moved = async (move: (c: ChatActions) => void) => {
    const from = t.box.scrollTop;
    await t.go(move);
    return t.box.scrollTop - from;
  };
  await t.go((c) => c.scrollPage(-1));
  await t.go((c) => c.scrollPage(-1));
  for (const dir of [-1, 1] as const) {
    expect(await moved((c) => c.scrollLines(dir))).toBe(dir * 3);
    expect(await moved((c) => c.scrollHalfPage(dir))).toBe(dir * 10);
    expect(await moved((c) => c.scrollPage(dir))).toBe(dir * 20);
  }
});

test("hidden and shown again, it's on the line you left, and at the end if that's where you were", async () => {
  const model = sections(100);
  const t = await view(model);
  const visit = async (said: string) => {
    t.setShown(false);
    await t.settled();
    model.warn(said);
    await t.settled();
    t.setShown(true);
    await t.settled();
  };
  await visit("said while away");
  expect(t.captureCharFrame()).toContain("said while away");
  await t.go((c) => c.scrollPage(-1));
  await t.go((c) => c.scrollHalfPage(-1));
  const left = t.captureCharFrame();
  await visit("said again");
  expect(t.captureCharFrame()).toBe(left);
});

test("a new plan question comes into view and asks for the input, and a page is then a row less", async () => {
  const model = sections(100);
  const t = await view(model);
  await t.go((c) => c.toTop());
  expect(t.typing()).toBe(0);
  model.setFocus("rail");
  model.setPlan({ id: "plan-question-a", text: planText, at: Date.now() });
  t.setAsking("plan-question-a");
  await t.settled();
  expect(t.captureCharFrame()).toContain("Ship export as one feature?");
  expect(t.typing()).toBe(1);
  const from = t.box.scrollTop;
  await t.go((c) => c.scrollPage(-1));
  expect(from - t.box.scrollTop).toBe(HEIGHT - 1);
});
