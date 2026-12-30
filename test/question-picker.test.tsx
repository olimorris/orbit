import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { askedOf, ownLetter, pickLines } from "../src/tui/question.tsx";
import { createModel, recordReply, type Task } from "../src/tui/model.ts";
import { renderUntil } from "./poll.ts";

// The question picker: a thread's open question in its dock, and the plan question in the chat.

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});

const settle = async (t: { renderOnce(): Promise<void>; captureCharFrame(): string }) => {
  await Bun.sleep(10);
  let last = "";
  for (let i = 0; i < 5; i++) {
    await t.renderOnce();
    const f = t.captureCharFrame();
    if (f === last) return;
    last = f;
  }
};

const task: Task = { id: "T1", title: "Add a", stage: "build", step: "build", status: "needs-you", owned: [] };
const summary =
  "The old flag is still read.\nI recommend b: nothing breaks.\na) remove it\nb) keep it with a warning\nc) keep it silently";

/** A thread open on a question, with the replies sent from it. */
async function thread(text = summary, size = { width: 130, height: 40 }) {
  const model = createModel();
  model.upsertTask({ ...task });
  model.upsertTask({ ...task, id: "T2", title: "Other" });
  model.message({
    id: "T1-question-a",
    taskId: "T1",
    stage: "build",
    from: "Orchestrator",
    title: "T1 Add a - question",
    summary: text,
  });
  model.openThread("T1");
  const replies: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onReply={(id, text) => {
          replies.push(id + ": " + text);
          recordReply(model, id, text);
        }}
      />
    ),
    size,
  );
  open.push(t);
  await settle(t);
  return {
    model,
    replies,
    ...t,
    press: async (k: string) => {
      t.mockInput.pressKey(k);
      await settle(t);
    },
    type: async (s: string) => {
      await t.mockInput.typeText(s);
      await settle(t);
    },
  };
}

const planText = "Ship export as one feature?\nI recommend b.\na) one feature\nb) two features";

/** The chat with a plan question open, and what was sent as its answer. */
async function chat(size = { width: 130, height: 30 }) {
  const model = createModel();
  model.upsertTask({ ...task });
  model.setPlan({ id: "plan-question-a", text: planText, at: Date.now() });
  const sent: string[] = [];
  const dismissed: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text) => {
          sent.push(text);
          model.answerPlan(text);
        }}
        onDismissQuestion={() => {
          dismissed.push(model.state.plan!.id);
          model.closePlan();
        }}
        onQuit={() => {}}
      />
    ),
    size,
  );
  open.push(t);
  await settle(t);
  return {
    model,
    sent,
    dismissed,
    ...t,
    press: async (k: string) => {
      t.mockInput.pressKey(k);
      await settle(t);
    },
    type: async (s: string) => {
      await t.mockInput.typeText(s);
      await settle(t);
    },
  };
}

const marked = (f: string) =>
  f
    .split("\n")
    .filter((l) => l.includes("› "))
    .map((l) => l.replace(/^[\s┃│]*/, "").trim());

test("the recommendation is read from the first line that says recommend", () => {
  const rec = (text: string) => askedOf(text)?.recommended;
  expect(rec("Which?\nI recommend a: it ships sooner.\na) one\nb) two")).toBe("a");
  expect(rec("Which?\nMy RECOMMENDATION is (b).\na) one\nb) two")).toBe("b");
  expect(rec("Which?\nI recommend b) it is safer.\na) one\nb) two")).toBe("b");
  expect(rec("Which?\nI recommend b.\nAlso I recommend a.\na) one\nb) two")).toBe("b");
  expect(rec("Which?\na) one\nb) two")).toBeUndefined();
  // A word that isn't an option letter is skipped.
  expect(rec("Which?\nI recommend x or c.\na) one\nb) two\nc) three")).toBe("c");
  expect(askedOf("Just a question")).toBeUndefined();
  expect(askedOf("Which?\nI recommend b.\na) one\nb) two")!.body).toBe("Which?\nI recommend b.");
});

test("a row never runs past the width, and a long option wraps under its letter", () => {
  const a = askedOf("Which?\nI recommend a.\na) " + "word ".repeat(30) + "\nb) short")!;
  for (const width of [20, 40, 80]) {
    const lines = pickLines(a, { at: 0, own: "x".repeat(100), live: true }, width);
    for (const l of lines) expect(Bun.stringWidth(l.mark + l.text + (l.tail ?? ""))).toBeLessThanOrEqual(width);
  }
});

test("a thread's question shows its options and Write your own…, the recommended one highlighted", async () => {
  const t = await thread();
  const f = t.captureCharFrame();
  expect(f).toContain("a) remove it");
  expect(f).toContain("› b) keep it with a warning  (recommended)");
  expect(f).toContain("c) keep it silently");
  expect(f).toContain("Write your own…");
  expect(f).not.toContain("Dismiss question");
  expect(marked(f)).toHaveLength(1);
  // The question's text still shows, once, and its options only as rows.
  expect(f).toContain("I recommend b: nothing breaks.");
  expect(f.split("a) remove it").length).toBe(2);
  expect(f).toContain("↑/↓ move   enter pick   a/b/c answer   i write your own");
});

test("a thread: up, down, j and k move the highlight and stop at the ends, and the task stays", async () => {
  const t = await thread();
  await t.press("j");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› c) keep it silently");
  await t.press("j");
  expect(marked(t.captureCharFrame())[0]).toContain("Write your own…");
  await t.press("ARROW_DOWN");
  expect(marked(t.captureCharFrame())[0]).toContain("Write your own…");
  await t.press("k");
  await t.press("ARROW_UP");
  await t.press("ARROW_UP");
  await t.press("k");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› a) remove it");
  expect(t.model.state.thread).toBe("T1");
  expect(t.replies).toEqual([]);
});

test("a thread: enter on an option sends its letter and text, and a letter sends it at once", async () => {
  const byEnter = await thread();
  await byEnter.press("k");
  byEnter.mockInput.pressEnter();
  await settle(byEnter);
  expect(byEnter.replies).toEqual(["T1: a) remove it"]);
  expect(byEnter.model.waiting()).toEqual([]);
  // Answered, the question draws without the picker.
  expect(byEnter.captureCharFrame()).not.toContain("Write your own…");
  expect(byEnter.captureCharFrame()).not.toContain("(recommended)");

  const byLetter = await thread();
  await byLetter.press("c");
  expect(byLetter.replies).toEqual(["T1: c"]);
});

test("a thread: i highlights Write your own…, where every key types and enter sends the words", async () => {
  const t = await thread();
  await t.press("i");
  expect(t.model.state.replying).toBe(false);
  expect(marked(t.captureCharFrame())[0]).toContain("▏");
  expect(t.captureCharFrame()).toContain("enter send   esc back   ↑/↓ move");
  // Enter on an empty row sends nothing.
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([]);
  await t.type("b, but keep the old flag");
  expect(t.captureCharFrame()).toContain("b, but keep the old flag▏");
  await t.press("BACKSPACE");
  await t.type("g");
  expect(t.replies).toEqual([]);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T1: b, but keep the old flag"]);
});

test("the last row has the next letter, on the row, while typing and on its first line only", () => {
  const a = askedOf("Which?\na) one\nb) two\nc) three")!;
  const own = (view: Parameters<typeof pickLines>[1]) =>
    pickLines(a, view, 20)
      .slice(3)
      .map((l) => l.mark + l.text + (l.tail ?? ""));
  expect(own({ at: 0, own: "", live: true })).toEqual(["  d) Write your own…"]);
  expect(own({ at: 3, own: "", live: true })).toEqual(["› d) ▏Write your own…"]);
  expect(own({ at: 3, own: "x".repeat(20), live: true })).toEqual([
    "› d) " + "x".repeat(14),
    "     " + "x".repeat(6) + "▏",
  ]);
  expect(ownLetter({ rows: Array.from({ length: 26 }, (): [string, string] => ["a", "x"]) })).toBeUndefined();
});

test("an option that already ends with (recommended) gets no second one", () => {
  const drawn = (option: string) =>
    pickLines(askedOf(`Which?\nI recommend a.\na) ${option}\nb) two`)!, { at: 0, own: "", live: true }, 80)[0]!;
  expect(drawn("one (recommended)").text).toBe("a) one (recommended)");
  expect(drawn("one (recommended)").tail).toBeUndefined();
  expect(drawn("one (Recommended)").text).toBe("a) one (Recommended)");
  expect(drawn("one (Recommended)").tail).toBeUndefined();
  expect(drawn("one")).toMatchObject({ text: "a) one", tail: "  (recommended)" });
  expect(drawn("(recommended) one").tail).toBe("  (recommended)");
});

test("a thread: the last row's letter moves to it and sends nothing, then types", async () => {
  const t = await thread();
  expect(t.captureCharFrame()).toContain("  d) Write your own…");
  await t.press("d");
  expect(t.replies).toEqual([]);
  expect(marked(t.captureCharFrame())[0]).toStartWith("› d) ▏");
  await t.type("do both");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› d) do both▏");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T1: do both"]);
});

test("a thread: with a spec marked, the last row's letter clears the mark and moves to the row", async () => {
  const t = await thread();
  t.model.setHighlight("spec");
  await settle(t);
  await t.press("d");
  expect(t.model.state.highlight).toBeUndefined();
  await t.type("do both");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› d) do both▏");
  expect(t.replies).toEqual([]);
});

test("a thread: a last row lettered j or k keeps that key's usual move", async () => {
  for (const [letters, key, to] of [
    ["abcdefghi", "j", "› b) option b"],
    ["abcdefghij", "k", "› a) option a"],
  ] as const) {
    const t = await thread("Which?\n" + [...letters].map((x) => `${x}) option ${x}`).join("\n"));
    expect(t.captureCharFrame()).toContain(`${key}) Write your own…`);
    await t.press(key);
    expect(marked(t.captureCharFrame())[0]).toStartWith(to);
    expect(t.replies).toEqual([]);
  }
});

test("a thread: j, k, q and space type on the row, up leaves it, and esc leaves it without sending", async () => {
  const t = await thread();
  await t.press("i");
  await t.type("jk q");
  expect(t.captureCharFrame()).toContain("jk q▏");
  expect(t.model.state.thread).toBe("T1");
  await t.press("ARROW_UP");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› c) keep it silently");
  expect(t.replies).toEqual([]);
  await t.press("i");
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => !f.includes("▏"));
  expect(marked(t.captureCharFrame())[0]).toStartWith("› c) keep it silently");
  expect(t.replies).toEqual([]);
  expect(t.model.waiting().length).toBe(1);
});

test("a question with more options than letters shows every row and can pick one by enter", async () => {
  const t = await thread(
    "Which?\n" +
      "abcdefghijklmnopq"
        .split("")
        .map((x) => `${x}) option ${x}`)
        .join("\n"),
    { width: 130, height: 50 },
  );
  const f = t.captureCharFrame();
  expect(f).toContain("q) option q");
  await t.press("i");
  await t.type("x");
  expect(t.replies).toEqual([]);
  t.mockInput.pressEscape();
  await renderUntil(t, (fr) => !fr.includes("▏"));
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T1: q) option q"]);
});

test("a thread's picker rows fit the dock at 80 columns", async () => {
  const long = "Rework the authentication middleware so session tokens rotate on every request and expire cleanly";
  const t = await thread(`Which?\nI recommend a.\na) ${long}\nb) short`, { width: 80, height: 24 });
  const rows = t.captureCharFrame().split("\n");
  expect(rows.some((l) => l.includes("(recommended)"))).toBe(true);
  expect(rows.some((l) => l.includes("Write your own…"))).toBe(true);
  for (const l of rows) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(80);
  // The wrapped text keeps its words.
  expect(rows.join(" ").replace(/[┃\s]+/g, " ")).toContain("session tokens rotate on every request");
});

test("the plan question shows the same picker, and the first highlight is the recommended option", async () => {
  const t = await chat();
  const f = t.captureCharFrame();
  expect(f).toContain("◆ Plan question");
  expect(f).toContain("a) one feature");
  expect(f).toContain("› b) two features  (recommended)");
  expect(f).toContain("  c) Write your own…");
  expect(f).toContain("─ plan question open ─");
  await t.press("ARROW_UP");
  expect(marked(f).length).toBe(1);
  expect(marked(t.captureCharFrame())[0]).toStartWith("› a) one feature");
  await t.press("ARROW_DOWN");
  await t.press("ARROW_DOWN");
  expect(marked(t.captureCharFrame())[0]).toContain("Write your own…");
  await t.press("ARROW_DOWN");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› d) Dismiss question");
  // It's the last row, so down stops there, and up goes back.
  await t.press("ARROW_DOWN");
  expect(marked(t.captureCharFrame())[0]).toStartWith("› d) Dismiss question");
  await t.press("ARROW_UP");
  expect(marked(t.captureCharFrame())[0]).toContain("Write your own…");
  expect(t.sent).toEqual([]);
  expect(t.dismissed).toEqual([]);
});

test("the plan question: Dismiss question comes straight after Write your own…, and enter on it dismisses and sends nothing", async () => {
  const t = await chat();
  const rows = t.captureCharFrame().split("\n");
  const at = rows.findIndex((l) => l.includes("c) Write your own…"));
  expect(rows[at + 1]).toContain("  d) Dismiss question");
  for (let i = 0; i < 2; i++) await t.press("ARROW_DOWN");
  const span = t
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .find((s) => s.text.includes("Dismiss question"))!;
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA, TextAttributes } = await import("@opentui/core");
  expect(span.fg.toInts()).toEqual(
    (typeof colour.needsYou === "string"
      ? RGBA.fromHex(colour.needsYou)
      : (colour.needsYou as InstanceType<typeof RGBA>)
    ).toInts(),
  );
  expect(span.attributes & TextAttributes.BOLD).toBeTruthy();
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.dismissed).toEqual(["plan-question-a"]);
  expect(t.sent).toEqual([]);
  const after = t.captureCharFrame();
  expect(after).toContain("Ship export as one feature?");
  for (const gone of ["Dismiss question", "Write your own…", "◆ Plan question", "plan question open"])
    expect(after).not.toContain(gone);
});

test("the plan question: a letter on Dismiss question types into the input, its own letter too", async () => {
  const t = await chat();
  for (let i = 0; i < 2; i++) await t.press("ARROW_DOWN");
  await t.press("d");
  expect(marked(t.captureCharFrame())).toEqual([]);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["d"]);
  expect(t.dismissed).toEqual([]);
});

test("the plan question: esc on Write your own… goes back to the last option", async () => {
  const t = await chat();
  await t.press("ARROW_DOWN");
  await t.type("x");
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => !f.includes("▏"));
  expect(marked(t.captureCharFrame())[0]).toStartWith("› b) two features");
});

test("the plan question: enter sends the highlighted letter and text", async () => {
  const byEnter = await chat();
  await byEnter.press("ARROW_UP");
  byEnter.mockInput.pressEnter();
  await settle(byEnter);
  expect(byEnter.sent).toEqual(["a) one feature"]);
  expect(byEnter.model.state.plan).toBeUndefined();
  const after = byEnter.captureCharFrame();
  expect(after).toContain("Plan question");
  expect(after).not.toContain("◆ Plan question");
  expect(after).not.toContain("Write your own…");
});

test("the plan question: every letter types into the input, j and k included, and enter sends the line", async () => {
  const sentence = await chat();
  await sentence.type("jk add dark mode");
  expect(sentence.sent).toEqual([]);
  expect(marked(sentence.captureCharFrame())).toEqual([]);
  sentence.mockInput.pressEnter();
  await settle(sentence);
  expect(sentence.sent).toEqual(["jk add dark mode"]);

  const letter = await chat();
  await letter.press("b");
  expect(letter.sent).toEqual([]);
  letter.mockInput.pressEnter();
  await settle(letter);
  expect(letter.sent).toEqual(["b"]);
});

test("the plan question: the picker's answers say they're picked, and typed lines don't", async () => {
  const model = createModel();
  model.setPlan({ id: "plan-question-a", text: planText, at: Date.now() });
  const sent: [string, boolean | undefined][] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text, _images, picked) => {
          sent.push([text, picked]);
        }}
        onQuit={() => {}}
      />
    ),
    { width: 130, height: 30 },
  );
  open.push(t);
  await settle(t);
  await t.mockInput.typeText("hello");
  t.mockInput.pressEnter();
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual([
    ["hello", undefined],
    ["b) two features", true],
  ]);
});

test("the plan question: you write your own on its last row", async () => {
  const t = await chat();
  await t.press("ARROW_DOWN");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([]);
  await t.type("b, but keep the old flag");
  expect(t.captureCharFrame()).toContain("b, but keep the old flag▏");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["b, but keep the old flag"]);
  expect(t.model.state.plan).toBeUndefined();
});

test("the plan question: / and ! on an option row go to the chat input", async () => {
  for (const [char, check] of [
    ["/", (f: string) => f.includes("/keys")],
    ["!", (f: string) => f.includes("run a shell command") || f.includes("! ")],
  ] as const) {
    const t = await chat();
    await t.press(char);
    expect(t.sent).toEqual([]);
    expect(t.model.state.plan).toBeDefined();
    expect(check(t.captureCharFrame())).toBe(true);
    // The input has text, so the picker lets go: a letter types.
    await t.press("b");
    expect(t.sent).toEqual([]);
  }
});

/** A chat long enough to scroll, with no question yet. */
async function longChat(size = { width: 130, height: 24 }) {
  const model = createModel();
  model.stream(Array.from({ length: 60 }, (_, i) => `earlier line ${i}`).join("\n\n"));
  const sent: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text) => {
          sent.push(text);
          model.answerPlan(text);
        }}
        onQuit={() => {}}
      />
    ),
    size,
  );
  open.push(t);
  await settle(t);
  return {
    model,
    sent,
    ...t,
    press: async (k: string) => {
      t.mockInput.pressKey(k);
      await settle(t);
    },
  };
}
const planQ = { id: "plan-question-late", text: planText, at: Date.now() };
const showsQuestion = (f: string) =>
  [
    "Plan question",
    "Ship export as one feature?",
    "a) one feature",
    "b) two features",
    "Write your own…",
    "Dismiss question",
  ].every((x) => f.includes(x));

test("a new plan question scrolls into view with every option", async () => {
  const t = await longChat();
  t.model.setPlan(planQ);
  await settle(t);
  expect(showsQuestion(t.captureCharFrame())).toBe(true);
});

test("after a message that leaves the question open, the chat follows the reply, on this tab and after coming back", async () => {
  const model = createModel();
  model.stream(Array.from({ length: 60 }, (_, i) => `earlier line ${i}`).join("\n\n"));
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text) => {
          model.say(text);
        }}
        onQuit={() => {}}
      />
    ),
    { width: 130, height: 24 },
  );
  open.push(t);
  await settle(t);
  model.setPlan(planQ);
  await settle(t);
  await t.mockInput.typeText("what about dark mode");
  t.mockInput.pressEnter();
  await settle(t);
  model.stream(Array.from({ length: 30 }, (_, i) => `later line ${i}`).join("\n\n"));
  await settle(t);
  expect(t.captureCharFrame()).toContain("later line 29");
  expect(model.state.plan).toBeDefined();
  t.mockInput.pressTab();
  await settle(t);
  model.toggleScreen();
  model.toggleScreen();
  await settle(t);
  model.stream("\n\nthe very latest line");
  await settle(t);
  expect(t.captureCharFrame()).toContain("the very latest line");
});

test("output that comes in after the question goes above it, and it stays on screen", async () => {
  const t = await longChat();
  t.model.setPlan(planQ);
  await settle(t);
  t.model.stream(Array.from({ length: 30 }, (_, i) => `later line ${i}`).join("\n\n"));
  await settle(t);
  const f = t.captureCharFrame();
  expect(showsQuestion(f)).toBe(true);
  expect(f.indexOf("later line 29")).toBeLessThan(f.indexOf("Plan question"));
});

test("the question takes focus from the rail, and down then enter answers", async () => {
  const t = await longChat();
  t.model.setFocus("rail");
  await settle(t);
  t.model.setPlan({ ...planQ, text: planText.replace("recommend b", "recommend a") });
  await settle(t);
  expect(t.model.state.focus).toBe("input");
  await t.press("ARROW_DOWN");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["b) two features"]);
});

test("once answered, the chat follows new output at the bottom again", async () => {
  const t = await longChat();
  t.model.setPlan(planQ);
  await settle(t);
  t.model.answerPlan("a");
  await settle(t);
  t.model.stream("\n\nthe very latest line");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("the very latest line");
});

const header = [
  "--- .orbit/workflow.yaml",
  "+++ .orbit/workflow.yaml",
  "@@ -1,7 +1,7 @@",
  " one: 1",
  " two: 2",
  " three: 3",
];
const long = "+notes: " + Array.from({ length: 30 }, (_, i) => "word" + i).join(" ");
const diffText = (lines: string[]) =>
  ["Change .orbit/workflow.yaml?", "", "```diff", ...lines, "```", "", "a) yes", "b) no"].join("\n");

async function diffQuestion(lines: string[], size = { width: 130, height: 40 }) {
  const t = await chat(size);
  t.model.setPlan({ id: "plan-question-diff", text: diffText(lines), at: Date.now() });
  await settle(t);
  return t;
}

/** The colour of the first span holding `text`. */
const fgOf = (t: Awaited<ReturnType<typeof chat>>, text: string) =>
  t
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .find((s) => s.text.includes(text))!
    .fg.toInts();

test("a plan question's diff shows every line, open and answered, in its colours", async () => {
  const { RGBA } = await import("@opentui/core");
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const ints = (c: Parameters<typeof RGBA.fromHex>[0] | InstanceType<typeof RGBA>) =>
    (typeof c === "string" ? RGBA.fromHex(c) : c).toInts();
  const lines = [...header, "+added: yes", "-removed: no", " four: 4", " five: 5"];
  const t = await diffQuestion(lines);
  const check = () => {
    const f = t.captureCharFrame();
    for (const l of lines) expect(f).toContain("│ " + l);
    expect(f).not.toContain("more lines");
    expect(fgOf(t, "+added")).toEqual(ints(stageColour.merge));
    expect(fgOf(t, "-removed")).toEqual(ints(colour.blocked));
    for (const head of ["--- .orbit", "+++ .orbit", "@@ -1"]) expect(fgOf(t, head)).toEqual(ints(colour.dim));
  };
  expect(t.captureCharFrame()).toContain("◆ Plan question");
  check();
  await t.press("b");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.plan).toBeUndefined();
  expect(t.captureCharFrame()).not.toContain("◆ Plan question");
  check();
});

test("a plan question's long diff line wraps inside the gutter, in its colour", async () => {
  const t = await diffQuestion([...header, long], { width: 70, height: 40 });
  const rows = t.captureCharFrame().split("\n");
  const from = rows.findIndex((r) => r.includes("+notes:"));
  const to = rows.findIndex((r) => r.includes("word29"));
  expect(to).toBeGreaterThan(from);
  const wrapped = rows.slice(from, to + 1);
  for (const r of wrapped) expect(r).toContain("│ ");
  expect(wrapped.join(" ").replace(/[┃│\s]+/g, " ")).toContain(long);
  for (const r of wrapped) expect(r).not.toContain("…");
  expect(fgOf(t, "word29")).toEqual(fgOf(t, "+notes:"));
});

test("a plan question's diff taller than the chat scrolls to its end, and still answers", async () => {
  // 20 lines, the most that show whole. Each wraps, so the block is taller than the chat.
  const lines = [...header, ...Array.from({ length: 14 }, (_, i) => `+key${i}: ${"filler ".repeat(30)}end${i}.`)];
  const t = await diffQuestion(lines, { width: 100, height: 24 });
  // It opens at the question's top or end, so go to the top first.
  for (let i = 0; i < 10; i++) await t.press("\x1b[5~");
  expect(t.captureCharFrame()).not.toContain("end13.");
  for (let i = 0; i < 10; i++) await t.press("\x1b[6~");
  const f = t.captureCharFrame();
  expect(f).toContain("end13.");
  expect(f).toContain("b) no");
  await t.press("b");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["b"]);
});
