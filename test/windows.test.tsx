// The windows that take over the input (src/tui/windows/windows.ts): with any of them open, keys, pastes and ctrl+c
// leave the draft behind it alone, and ctrl+c still quits.
import { expect, onTestFinished, test } from "bun:test";
import type { Renderable } from "@opentui/core";
import { App } from "../src/tui/app.tsx";
import type { Draft } from "../src/tui/input/draft.ts";
import { createModel, type Model } from "../src/tui/model.ts";
import { overlayId, type OverlayId } from "../src/tui/windows/overlays.ts";
import { colour, setColour } from "../src/tui/theme.ts";
import type { WindowName } from "../src/tui/windows/windows.ts";
import { block, img, settle, testRender } from "./fixtures/tui.tsx";
import { pollUntil } from "./poll.ts";

const DRAFT = "half a thought";

type Screen = Awaited<ReturnType<typeof testRender>>;
type WindowCase = { overlay: OverlayId; open(model: Model, screen: Screen): void | Promise<void> };

const windows: Record<WindowName, WindowCase> = {
  modelPicker: {
    overlay: "model",
    open: (model) =>
      model.openModelPicker({
        view: "models",
        agent: "claude",
        running: { agent: "claude", model: "m1" },
        efforts: {},
        groups: [
          { agent: "claude", label: "Claude", state: "ready", efforts: [], models: [{ value: "m1", name: "model-1" }] },
        ],
      }),
  },
  resumePicker: {
    overlay: "resume",
    open: (model) => model.openResumePicker([{ acp: "a1", at: Date.UTC(2026, 0, 1), first: "An earlier message" }]),
  },
  codeView: {
    overlay: "code",
    open: (model, screen) => {
      model.stream(block("code line ", 80));
      screen.mockInput.pressKey("o", { ctrl: true });
    },
  },
  keyList: {
    overlay: "keys-chat",
    // With text in the input ? only types, so it's pressed from outside. The cursor then goes back to the input, as it
    // does when a plan question arrives.
    open: async (model, screen) => {
      model.setFocus("rail");
      await settle(screen);
      screen.mockInput.pressKey("?");
      await settle(screen);
      model.setFocus("input");
    },
  },
};

const contains = (node: Renderable, id: string): boolean =>
  node.id === id || node.getChildren().some((child) => contains(child, id));

/** The app with a draft in its focused input and the window open over it. */
async function openOverDraft({ overlay, open }: WindowCase) {
  const model = createModel();
  let readDraft: () => Draft | undefined = () => undefined;
  const seen = { quits: 0, clipboardReads: 0 };
  const screen = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => seen.quits++}
        onDraftReader={(read) => (readDraft = read)}
        pasteImage={async () => {
          seen.clipboardReads++;
          return img(1);
        }}
      />
    ),
    { width: 100, height: 24, exitOnCtrlC: false },
  );
  await settle(screen);
  await screen.mockInput.typeText(DRAFT);
  await settle(screen);
  await open(model, screen);
  await settle(screen);
  const isOpen = () => contains(screen.renderer.root, overlayId(overlay));
  expect(isOpen()).toBe(true);
  return { ...screen, seen, isOpen, draft: () => readDraft()?.text };
}

for (const [name, windowCase] of Object.entries(windows)) {
  test(`${name}: a key that types doesn't reach the draft while it's open`, async () => {
    const t = await openOverDraft(windowCase);
    t.mockInput.pressKey("x");
    await settle(t);
    expect(t.draft()).toBe(DRAFT);

    // Closed, the same key types. So the window kept it out, not an input that had lost the cursor.
    if (t.isOpen()) {
      t.mockInput.pressEscape();
      await pollUntil(async () => {
        await t.renderOnce();
        return !t.isOpen();
      });
    }
    t.mockInput.pressKey("x");
    await settle(t);
    expect(t.draft()).toBe(DRAFT + "x");
  });

  test(`${name}: a paste leaves the draft alone and never reads the clipboard`, async () => {
    const t = await openOverDraft(windowCase);
    const pastes = {
      short: "pasted words",
      long: Array.from({ length: 12 }, (_, i) => `pasted line ${i}`).join("\n"),
      image: "",
    };
    for (const [kind, text] of Object.entries(pastes)) {
      await t.mockInput.pasteBracketedText(text);
      await settle(t);
      expect(t.draft(), kind).toBe(DRAFT);
      expect(t.seen.clipboardReads, kind).toBe(0);
      expect(t.isOpen(), kind).toBe(true);
    }
  });

  test(`${name}: the first ctrl+c keeps the draft and the window, and the second quits`, async () => {
    const t = await openOverDraft(windowCase);
    t.mockInput.pressKey("c", { ctrl: true });
    await settle(t);
    expect(t.draft()).toBe(DRAFT);
    expect(t.isOpen()).toBe(true);
    expect(t.seen.quits).toBe(0);
    t.mockInput.pressKey("c", { ctrl: true });
    await settle(t);
    expect(t.seen.quits).toBe(1);
  });
}

test("the code view opens at the top again after it was scrolled and closed", async () => {
  // Without the terminal's colours the window is see-through, and the chat behind it garbles its rows.
  const { text, background } = colour;
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour({ text, background }));
  const t = await openOverDraft(windows.codeView);
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.captureCharFrame()).toContain("↑ 1 more line");
  t.mockInput.pressEscape();
  await pollUntil(async () => {
    await t.renderOnce();
    return !t.isOpen();
  });
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  expect(t.isOpen()).toBe(true);
  expect(t.captureCharFrame()).not.toContain("↑ 1 more line");
});
