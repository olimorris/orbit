// The chat's input left with esc: the keys that scroll, and how you go back.
import { RGBA } from "@opentui/core";
import { expect, test } from "bun:test";
import { KeyCodes } from "@opentui/core/testing";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { colour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  testRender,
  setup,
  still,
  settle,
  planText,
  withPlan,
  longChat,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("esc leaves the chat's input, keeps the draft, and i or enter goes back with the cursor where it was", async () => {
  for (const back of ["i", "enter"]) {
    const t = await longChat();
    await t.type("hello");
    t.textarea().cursorOffset = 2;
    await t.press("esc");
    expect(t.model.typing()).toBe(false);
    expect(t.textarea().focused).toBe(false);
    for (const key of ["a", "q", "x", "esc", "up", "down"]) await t.press(key);
    expect(t.textarea().plainText).toBe("hello");
    expect(t.model.typing()).toBe(false);
    await t.press(back);
    expect(t.textarea().focused).toBe(true);
    expect(t.textarea().plainText).toBe("hello");
    expect(t.textarea().cursorOffset).toBe(2);
    expect(t.sent).toEqual([]);
    await t.type("X");
    expect(t.textarea().plainText).toBe("heXllo");
  }
});

test("a click on the input goes back to typing", async () => {
  const t = await longChat();
  await t.press("esc");
  const box = t.textarea();
  await t.mockMouse.click(box.x + 1, box.y);
  await settle(t);
  expect(t.model.typing()).toBe(true);
  expect(t.textarea().focused).toBe(true);
});

test("with the input left, j and k scroll the chat by the same few lines, after a click on the history too", async () => {
  const t = await longChat();
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("k");
  const step = bottom - top();
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(4);
  await t.press("k");
  await t.press("k");
  await t.press("k");
  const up = top();
  await t.press("j");
  const down = top() - up;
  await t.press("k");
  expect(top()).toBe(up);
  expect(down).toBe(step);
  await t.mockMouse.click(10, 6);
  await settle(t);
  // The history takes no focus, so its own keys don't run: one step each, and the arrows do nothing.
  await t.press("j");
  expect(top() - up).toBe(down);
  await t.press("k");
  expect(top()).toBe(up);
  await t.press("up");
  await t.press("down");
  expect(top()).toBe(up);
  const read = t.rows();
  t.model.notice("row 60.");
  t.model.stream("streamed reply");
  await settle(t);
  await settle(t);
  expect(t.rows()).toEqual(read);
});

test("the input left shows a faint rule, a dim draft and no new hints, and typing puts them back", async () => {
  const t = await longChat();
  await t.type("my draft");
  const look = () => {
    const lines = t.captureSpans().lines;
    const span = (text: string) => lines.flatMap((l) => l.spans).find((x) => x.text.includes(text))!.fg;
    const rule = lines.map((l) => l.spans.map((x) => x.text).join("")).findIndex((l) => l.includes("my draft")) - 1;
    return {
      draft: span("my draft"),
      rule: lines[rule]!.spans.find((x) => x.text.includes("─"))!.fg,
      header: lines[0]!.spans.map((x) => x.text).join(""),
      ruleText: lines[rule]!.spans.map((x) => x.text).join(""),
    };
  };
  const before = look();
  await t.press("esc");
  const left = look();
  expect(left.rule.equals(RGBA.fromHex(colour.faint))).toBe(true);
  expect(left.draft.equals(RGBA.fromHex(colour.dim))).toBe(true);
  expect(before.draft.equals(RGBA.fromHex(colour.text!))).toBe(true);
  expect(t.textarea().focused).toBe(false);
  expect(still(left.header)).toBe(still(before.header));
  expect(still(left.ruleText)).toBe(still(before.ruleText));
  await t.press("i");
  const after = look();
  expect(after.draft.equals(before.draft)).toBe(true);
  expect(after.rule.equals(before.rule)).toBe(true);
});

test("esc closes the / list first, keeping the text, and the next one leaves the input", async () => {
  const t = await longChat();
  await t.type("/re");
  expect(t.captureCharFrame()).toContain("/restart");
  await t.press("esc");
  expect(t.captureCharFrame()).not.toContain("/restart");
  expect(t.textarea().plainText).toBe("/re");
  expect(t.model.typing()).toBe(true);
  await t.type("s");
  expect(t.captureCharFrame()).toContain("/restart");
  await t.press("esc");
  await t.press("esc");
  expect(t.model.typing()).toBe(false);
  expect(t.textarea().plainText).toBe("/res");
});

test("enter after esc closes the / list sends the line as typed, and runs only a command typed in full", async () => {
  const model = createModel();
  model.setCommands([{ name: "review", desc: "review the code" }]);
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  /** Types a line whose list shows, closes the list with esc, moves the cursor to the start if asked, then sends. */
  const closeAndSend = async (text: string, listed: string, toStart = false) => {
    await t.mockInput.typeText(text);
    await settle(t);
    expect(t.captureCharFrame()).toContain(listed);
    t.mockInput.pressEscape();
    await settle(t);
    await settle(t);
    expect(t.captureCharFrame()).not.toContain(listed);
    if (toStart) for (const _ of text) t.mockInput.pressArrow("left");
    await settle(t);
    t.mockInput.pressEnter();
    await settle(t);
    return { sent: sent.splice(0), commands: commands.splice(0) };
  };
  const review = "review the code";
  expect(await closeAndSend("please run /review", review)).toEqual({ sent: ["please run /review"], commands: [] });
  expect(await closeAndSend("please run /rev", review)).toEqual({ sent: ["please run /rev"], commands: [] });
  expect(await closeAndSend("please run /review", review, true)).toEqual({
    sent: ["please run /review"],
    commands: [],
  });
  expect(await closeAndSend("/re", "/restart")).toEqual({ sent: ["/re"], commands: [] });
  expect(await closeAndSend("/rev", review)).toEqual({ sent: ["/rev"], commands: [] });
  expect(await closeAndSend("/review", review)).toEqual({ sent: ["/review"], commands: [] });
  expect(await closeAndSend("/halt", "stop every agent and merging, ")).toEqual({ sent: [], commands: ["halt"] });
});

test("esc in the key list closes it and doesn't leave the input", async () => {
  const t = await longChat();
  await t.press("?");
  expect(t.captureCharFrame()).toContain("any key closes this");
  await t.press("esc");
  expect(t.captureCharFrame()).not.toContain("any key closes this");
  expect(t.model.typing()).toBe(true);
});

test("the chat's input has focus again each time you come back to the tab", async () => {
  const t = await longChat();
  expect(t.model.typing()).toBe(true);
  for (const tab of ["tasks", "orbit"] as const) {
    await t.press("esc");
    t.model.openTab(tab);
    await settle(t);
    t.model.openTab("chat");
    await settle(t);
    expect(t.model.typing()).toBe(true);
    expect(t.textarea().focused).toBe(true);
  }
});

test("with the input left, a plan question's picker takes no keys until i or enter goes back", async () => {
  for (const back of ["i", "enter"]) {
    const t = await withPlan();
    const press = async (key: "esc" | "enter" | "down" | "i") => {
      if (key === "esc") t.mockInput.pressEscape();
      else if (key === "enter") t.mockInput.pressEnter();
      else if (key === "down") t.mockInput.pressArrow("down");
      else t.mockInput.pressKey(key);
      await settle(t);
      await settle(t);
    };
    await press("esc");
    expect(t.model.typing()).toBe(false);
    await press("down");
    await press(back as "i" | "enter");
    expect(t.sent).toEqual([]);
    expect(t.model.typing()).toBe(true);
    await press("enter");
    expect(t.sent).toEqual(["a) one feature"]);
  }
});

test("esc on a plan question's own row steps back without leaving the input, and a new question takes focus", async () => {
  const t = await withPlan();
  for (const _ of [1, 2]) t.mockInput.pressArrow("down");
  await settle(t);
  await settle(t);
  t.mockInput.pressEscape();
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(true);
  t.mockInput.pressEscape();
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(false);
  t.model.setPlan({ id: "plan-question-b", text: planText, at: Date.now() });
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(true);
});

test("with the input left, the scrolling keys work even with a draft", async () => {
  const t = await longChat(130, true);
  await t.type("a draft");
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("u", { ctrl: true });
  expect(top()).toBeLessThan(bottom);
  await t.press("d", { ctrl: true });
  expect(top()).toBe(bottom);
  await t.press("pageup");
  expect(top()).toBeLessThan(bottom);
  await t.press("pagedown");
  expect(top()).toBe(bottom);
  await t.press("home");
  expect(top()).toBe(0);
  await t.press("end");
  expect(t.rows()).toContain(59);
  await t.press(KeyCodes.ARROW_UP, { super: true });
  expect(top()).toBe(0);
  await t.press(KeyCodes.ARROW_DOWN, { super: true });
  expect(t.rows()).toContain(59);
  expect(t.textarea().plainText).toBe("a draft");
});

for (const kitty of [false, true]) {
  test(`with the input left, gg jumps to the top and G to the latest, which follows again${kitty ? ", with the kitty protocol" : ""}`, async () => {
    for (const draft of ["", "a draft"]) {
      const t = await longChat(130, kitty);
      if (draft) await t.type(draft);
      await t.press("esc");
      const G = () => (kitty ? t.press("g", { shift: true }) : t.press("G"));
      await t.press("g");
      await t.press("g");
      expect(t.rows()[0]).toBe(0);
      expect(t.rows()).not.toContain(59);
      await G();
      expect(t.rows()).toContain(59);
      expect(t.textarea().plainText).toBe(draft);
      t.model.notice("row 60.");
      await settle(t);
      await settle(t);
      expect(t.rows()).toContain(60);
    }
  });
}

test("with the input left, a single g does nothing and the key after it runs as usual", async () => {
  const t = await longChat();
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("k");
  const up = top();
  expect(up).toBeLessThan(bottom);
  await t.press("g");
  await t.press("j");
  expect(top()).toBe(bottom);
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("k");
  await t.press("g");
  await t.press("G");
  expect(top()).toBe(bottom);
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("i");
  expect(t.model.typing()).toBe(true);
  await t.press("esc");
  await t.press("g");
  await t.press("i");
  expect(t.model.typing()).toBe(true);
  expect(t.textarea().plainText).toBe("");
});

test("while you type in the chat's input, g and G go into the text and the chat stays put", async () => {
  const t = await longChat();
  const before = t.rows();
  for (const key of ["g", "g", "G"]) await t.press(key);
  expect(t.textarea().plainText).toBe("ggG");
  expect(t.rows()).toEqual(before);
});

for (const width of [80, 130]) {
  test(`the key list on Chat names esc, j/k and i/enter at ${width}x24`, async () => {
    const t = await setup(width, 24);
    t.mockInput.pressKey("?");
    await settle(t);
    const f = t.captureCharFrame();
    expect(f).toMatch(/esc +leave the input/);
    expect(f).toMatch(/j\/k +scroll a few lines/);
    expect(f).toMatch(/i\/enter +back to typing/);
    expect(f).toMatch(/Home\/gg +scroll to top/);
    expect(f).toMatch(/End\/G +scroll to latest/);
    expect(f).toContain(" keys ");
    expect(f).toContain("any key closes this");
  });
}
