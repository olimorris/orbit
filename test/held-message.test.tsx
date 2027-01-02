// Your messages that wait above the input while the orchestrator replies.
import { expect, test } from "bun:test";
import { RGBA, TextAttributes } from "@opentui/core";
import { App, queuedView, queuedWhen, railWidth } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { colour } from "../src/tui/theme.ts";
import { settle, testRender } from "./fixtures/tui.tsx";

const SIZES = [
  [80, 24],
  [130, 36],
] as const;
const LONG = Array.from({ length: 30 }, (_, i) => `queued ${i + 1}`).join("\n");
const PLAN = "Ship export as one feature?\na) one feature\nb) two features";

/** The app mid-reply, with a chat longer than the screen. */
async function replying(width: number, height: number) {
  const model = createModel();
  const sent: string[] = [];
  model.say("Plan the export.");
  model.setBusy(true);
  model.stream(Array.from({ length: 60 }, (_, i) => `reply ${i + 1}`).join("\n\n"));
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} />, {
    width,
    height,
  });
  await settle(t);
  /** The screen's rows, less the rail beside the chat. */
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .slice(0, height)
      .map((l) => l.slice(0, width - railWidth(width)).trimEnd());
  const at = (text: string) => rows().findIndex((l) => l.includes(text));
  /** The input's rule: the last row that's drawn as a line. */
  const rule = () => rows().findLastIndex((l) => l.includes("───"));
  return { model, sent, rows, at, rule, ...t };
}

test("the queued area shows the last 3 drawn lines, and counts the wrapped lines it hides", () => {
  expect(queuedView(["one"], 20)).toEqual({ lines: ["one"], hidden: 0 });
  expect(queuedView(["one", "two"], 20)).toEqual({ lines: ["one", "", "two"], hidden: 0 });
  expect(queuedView(["one\n\ntwo", "/review"], 20)).toEqual({ lines: ["two", "", "/review"], hidden: 2 });
  // 6 lines at 10 columns, and 3 at 20.
  const text = "aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk llll";
  expect(queuedView([text], 10)).toEqual({ lines: ["gggg hhhh", "iiii jjjj", "kkkk llll"], hidden: 3 });
  expect(queuedView([text], 20)).toEqual({
    lines: ["aaaa bbbb cccc dddd", "eeee ffff gggg hhhh", "iiii jjjj kkkk llll"],
    hidden: 0,
  });
});

test("a queued message is dim, sits between the chat and the rule, and leaves when it enters the chat", async () => {
  const t = await replying(80, 24);
  t.model.setQueued(["and add CSV"]);
  await settle(t);
  expect(t.at("and add CSV")).toBe(t.rule() - 1);
  expect(t.at("reply 60")).toBeGreaterThan(0);
  expect(t.at("reply 60")).toBeLessThan(t.at("and add CSV"));
  const span = t
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .find((x) => x.text.includes("and add CSV"))!;
  expect(span.fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
  // It's the Chat tab's.
  t.model.openTab("orbit");
  await settle(t);
  expect(t.at("and add CSV")).toBe(-1);
  t.model.openTab("chat");
  t.model.setBusy(false);
  t.model.say("and add CSV");
  t.model.setQueued([]);
  await settle(t);
  expect(t.rows().filter((l) => l.includes("and add CSV"))).toHaveLength(1);
  expect(t.at("QUEUED")).toBe(-1);
  expect(t.rows().findLastIndex((l) => l.includes("YOU"))).toBe(t.at("and add CSV") - 1);
});

const HEADING = "QUEUED · sends when the orchestrator is free";
const QUEUES = [
  ["one message", ["and add CSV"], ["  and add CSV"]],
  ["several messages", ["and add CSV", "then JSON"], ["  and add CSV", "", "  then JSON"]],
] as const;

for (const width of [60, 120]) {
  for (const [name, texts, drawn] of QUEUES) {
    test(`${name} at ${width} columns sits under one QUEUED heading, after a blank row`, async () => {
      const t = await replying(width, 30);
      t.model.setQueued([...texts]);
      await settle(t);
      const area = t.rows().slice(t.rule() - drawn.length - 2, t.rule());
      // The chat's own margin, which differs with the width.
      const margin = area[1]!.indexOf("QUEUED");
      expect(area.map((l) => l.slice(margin))).toEqual(["", HEADING, ...drawn]);
      expect(t.rows().filter((l) => l.includes("QUEUED"))).toHaveLength(1);
    });
  }
}

test("the QUEUED heading matches YOU's colour and column, is bold, and the rest of it is dim", async () => {
  const t = await replying(80, 24);
  t.model.say("one more thing");
  t.model.setQueued(["and add CSV"]);
  await settle(t);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  const span = (text: string) => spans.find((x) => x.text.includes(text))!;
  expect(span("QUEUED").fg.toInts()).toEqual(span("YOU").fg.toInts());
  expect(span("QUEUED").attributes & TextAttributes.BOLD).toBeTruthy();
  expect(span("sends when").fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
  const column = (text: string) => t.rows()[t.at(text)]!.indexOf(text);
  expect(column("QUEUED")).toBe(column("YOU"));
});

test("the heading is cut to QUEUED alone where the whole of it doesn't fit", () => {
  const when = HEADING.slice("QUEUED".length);
  expect(queuedWhen(HEADING.length)).toBe(when);
  expect(queuedWhen(HEADING.length - 1)).toBe("");
});

/** Seven lines in the input, which shows six. A paste, since a pasted line break sends nothing. */
const fill = (t: Awaited<ReturnType<typeof replying>>) =>
  t.mockInput.pasteBracketedText(Array.from({ length: 7 }, (_, i) => `typed ${i + 1}`).join("\n") + " ");

for (const [width, height] of SIZES) {
  /** The queued area is whole: its count, then its last 3 lines, with the chat above and the rule below. */
  const whole = (t: Awaited<ReturnType<typeof replying>>, below = t.rule()) => {
    expect(
      t
        .rows()
        .slice(below - 6, below)
        .map((l) => l.trim()),
    ).toEqual(["", expect.stringMatching(/^QUEUED/), "↑ 27 more lines", "queued 28", "queued 29", "queued 30"]);
    // The header, and some of the chat.
    expect(t.rows()[0]).toContain("Chat");
    expect(below - 6 - 1).toBeGreaterThanOrEqual(3);
  };

  test(`a long queued message, the chat and the input fit at ${width}x${height}, with a full input and the / list`, async () => {
    const t = await replying(width, height);
    t.model.setQueued([LONG]);
    await settle(t);
    whole(t);
    expect(t.rule()).toBe(height - 2);
    expect(t.at("reply 60")).toBeGreaterThan(0);

    t.model.setCommands(Array.from({ length: 30 }, (_, i) => ({ name: `cmd${i}`, desc: "does it" })));
    await fill(t);
    await settle(t);
    whole(t);
    expect(t.rule()).toBe(height - 7);
    expect(t.at("typed 7")).toBeGreaterThan(0);

    await t.mockInput.typeText("/cm");
    await settle(t);
    const list = t.at("/cmd0");
    whole(t, list);
    expect(t.at("more, type to narrow")).toBe(t.rule() - 1);
    expect(t.at("/cm")).toBeGreaterThan(0);
    expect(t.rule()).toBe(height - 7);
  });

  test(`an open plan question stays in view above a queued message at ${width}x${height}, and as its pin`, async () => {
    const t = await replying(width, height);
    t.model.setPlan({ id: "plan-question-a", text: PLAN, at: Date.now() });
    await settle(t);
    t.model.setQueued([LONG]);
    await settle(t);
    whole(t);
    const question = () => ["Ship export as one", "a) one feature", "b) two features"].map((x) => t.at(x));
    for (const row of question()) expect(row).toBeGreaterThan(0);
    // More of the reply, and a growing input, don't push it off.
    t.model.setBusy(true);
    t.model.stream(Array.from({ length: 40 }, (_, i) => `later ${i}`).join("\n\n"));
    await fill(t);
    await settle(t);
    await settle(t);
    whole(t);
    for (const row of question()) {
      expect(row).toBeGreaterThan(0);
      expect(row).toBeLessThan(t.rule() - 6);
    }

    // Scrolled away, it's the pin on the chat's top row.
    t.mockInput.pressKey("HOME", { ctrl: true });
    for (let i = 0; i < 12 && !t.rows()[1]!.includes("◆ Ship export"); i++) {
      t.mockInput.pressKey("\x1b[5~");
      await settle(t);
    }
    await settle(t);
    expect(t.rows()[1]).toContain("◆ Ship export as one feature?");
    whole(t);

    // Once it's in the chat, the chat follows it.
    t.model.say("the queued one");
    t.model.setQueued([]);
    await settle(t);
    await settle(t);
    expect(t.at("the queued one")).toBeGreaterThan(0);
  });
}
