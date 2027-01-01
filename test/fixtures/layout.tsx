// What the layout tests share: the heavy demo, with 32 tasks, long titles, a full Tasks tab and tokens in the millions, and
// every view of it. A one-line element that wraps, or that is cut with no "…", fails the test. Add each new view to `views`.
import { expect, onTestFinished, test } from "bun:test";
import { setFallbackLifecycle } from "../../src/tui/stages.ts";
import { defaultWorkflow } from "../../src/config/workflow.ts";
import { App } from "../../src/tui/app.tsx";
import { createModel } from "../../src/tui/model.ts";
import { heavyTasks, loadHeavyDemo } from "../../src/tui/demo.ts";
import type { RailChoice } from "../../src/tui/rail-choice.ts";
import { colour, setColour } from "../../src/tui/theme.ts";
import { testRender } from "./tui.tsx";

const tasks = heavyTasks;

export function heavy() {
  const model = createModel({ planning: false });
  loadHeavyDemo(model);
  // These tests are about the rail and the thread, drawn as four-stage tracks. The orbit view's tests cover the demo's own lifecycle.
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  return model;
}

export type Node = {
  id?: string;
  constructor: { name: string };
  getChildren?: () => Node[];
  plainText?: string;
  virtualLineCount?: number;
  width?: number;
  lineInfo?: { maxLineWidth?: number };
  wrapMode?: string;
  visible?: boolean;
};

/** Walks the render tree. Prose lives in Markdown and the chat's own words, so it's skipped. */
export function wrapped(node: Node, inProse = false, out: string[] = []): string[] {
  // A hidden element (the thread under the breakdown) isn't drawn, so it can't wrap on screen.
  if (node.visible === false) return out;
  const name = node.constructor.name;
  // What you said in the chat is prose too: its text's ID starts "said-". So is a review note, which wraps beside its file:line, a walkthrough step's title, a held PR's reason and a code block's lines.
  const prose =
    inProse ||
    /Markdown|Textarea/.test(name) ||
    /^said-|^note-text$|^walk-title$|^code-text$|^held-reason-/.test(node.id ?? "");
  if (!prose && /^TextRenderable/.test(name) && node.plainText) {
    const lines = node.plainText.split("\n").length;
    const need = Math.max(...node.plainText.split("\n").map((l) => Bun.stringWidth(l)));
    // A lone notice from Orbit is a sentence, so it wraps like prose. A run of them is one line.
    if (
      !/^(› |[·✓✗] )/.test(node.plainText) &&
      ((node.virtualLineCount ?? lines) > lines || need > (node.width ?? Infinity))
    )
      out.push(node.plainText);
  }
  // Your chat message is prose too: its "› " is a text of its own, and the message is the one after it.
  let prev: Node | undefined;
  for (const c of node.getChildren?.() ?? []) {
    wrapped(c, prose || /^(› |[·✓✗] )$/.test(prev?.plainText ?? ""), out);
    prev = c;
  }
  return out;
}

/** `/review`, typed: every review of the newest round, open. */
const REVIEWS = [..."/review", "RETURN"];

export const views: Record<
  string,
  {
    setup?: (m: ReturnType<typeof createModel>) => void;
    press?: string | string[];
    height?: number /** Wheel steps up the thread before the frame is read. */;
    scroll?: number;
  }
> = {
  // Taller than the rest, for the log block, whose lines wrap, and the running helpers at its end.
  chat: { height: 71 },
  "chat expanded": { setup: (m) => m.toggleTools() },
  tasks: { setup: (m) => m.toggleScreen() },
  // The heavy demo's plan question, whose first line and options are longer than the pane.
  plan: {},
  // A question the chat is scrolled up from, so it's one line at the top.
  "plan pinned": {
    setup: (m) => {
      // It's drawn over the chat, so it needs the terminal's background to cover the row under it.
      const { background } = colour;
      setColour({ background: "#000000" });
      onTestFinished(() => setColour({ background }));
      m.setPlan({
        id: "plan-question-layout",
        at: Date.now(),
        text:
          "Should the rework of the queue ship now, " +
          "or wait until the part after it is rebuilt too, ".repeat(5) +
          "as before?\nI recommend a.\na) now\nb) wait",
      });
      m.say("Something else first");
      for (let i = 0; i < 80; i++) m.notice("Row " + i);
    },
    press: "\x1b[5~",
  },
  "done shown": {
    setup: (m) => {
      m.toggleScreen();
      m.toggleDone();
    },
  },
  // Taller: T2's dock takes a dozen rows and the sticky row one, and the earlier rounds must still show above them.
  thread: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
    },
    height: 54,
  },
  // Enough rounds that the thread's history is longer than any screen.
  history: {
    setup: (m) => {
      for (let i = 0; i < 20; i++)
        m.addThread("T2", { kind: "move", stage: i % 2 ? "review" : "build", text: "Moved" });
      // No ask open, so the header's third line shows: with an ask the dock says it all.
      m.answer("yes", "approved", "T2-review-2");
      m.setTasks(tasks.map((t) => ({ ...t, status: t.id === "T2" ? "working" : t.status })));
      m.openThread("T2");
    },
  },
  // Threads open quiet. Full shows the tool calls (folded, or listed after ctrl+t) and the worker's progress lines.
  quiet: { setup: (m) => m.openThread("T2") },
  "quiet storm": { setup: (m) => m.openThread("T24") },
  folded: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
    },
  },
  expanded: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
      m.toggleTools();
    },
    height: 52,
  },
  "full storm": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T24");
      m.toggleTools();
    },
  },
  "full thread": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
    },
    height: 52,
  },
  replying: { setup: (m) => m.openThread("T2"), press: "i" },
  finished: { setup: (m) => m.openThread("T1") },
  // T10 went back to build three times, with reasons longer than the pane.
  "finished path": { setup: (m) => m.openThread("T10") },
  "finished path full": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T10");
    },
  },
  // T16 is on a written lifecycle of 8 stages: its ladder, headings, ask and cost rows.
  written: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T16");
    },
    height: 54,
  },
  "written cost": { setup: (m) => m.openThread("T16"), press: "c" },
  // T3 has two reviewers with notes, T16 one reviewer with a long name and long notes, T2 three of them.
  "review folded": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T3");
    },
  },
  "review open": { setup: (m) => m.openThread("T3"), press: REVIEWS },
  "review open heavy": { setup: (m) => m.openThread("T16"), press: REVIEWS },
  "review open three": { setup: (m) => m.openThread("T2"), press: REVIEWS },
  // The long items of a thread, folded with the newest marked, then each open: a brief, a replaced spec, a build summary.
  "folded items": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
    },
    press: " ",
    height: 90,
  },
  "folded specs": {
    setup: (m) => {
      m.setQuiet(false);
      m.answer("yes", "approved", "T7-spec-big", true);
      m.openThread("T7");
    },
    height: 60,
  },
  "open items": {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T2");
    },
    press: [" ", ...Array.from({ length: 12 }, () => [" ", "k"]).flat()],
    height: 120,
  },
  "open specs": {
    setup: (m) => {
      m.setQuiet(false);
      m.setOpen("T7/spec:1", true);
      m.openThread("T7");
    },
    height: 240,
  },
  breakdown: { setup: (m) => m.openThread("T2"), press: "c" },
  unspent: { setup: (m) => m.openThread("T1"), press: "c" },
  keys: { press: "?" },
  // The /model picker with long names, long descriptions and an agent that can't run.
  "model picker": {
    setup: (m) => {
      const long =
        "A very long description of what this model is best at, which never fits beside its name in a narrow terminal";
      const efforts = [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ];
      m.openModelPicker({
        view: "models",
        agent: "claude",
        running: { agent: "claude", model: "opus", effort: "medium" },
        efforts: {},
        groups: [
          {
            agent: "claude",
            label: "Claude",
            state: "ready",
            effort: "medium",
            efforts,
            models: [
              { value: "opus", name: "opus", desc: long },
              {
                value: "a-model-with-a-very-long-name-indeed-more-than-forty-columns",
                name: "a-model-with-a-very-long-name-indeed-more-than-forty-columns",
                desc: long,
              },
            ],
          },
          { agent: "codex", label: "Codex", state: "checking", models: [], efforts: [] },
          {
            agent: "gemini",
            label: "Gemini",
            state: "unavailable",
            reason:
              "Gemini can't be kept in bounds, so it can't run the orchestrator, and this reason runs on well past any width",
            models: [],
            efforts: [],
          },
        ],
      });
    },
  },
  // A task's workers and reviewers, with long names and a pick that waits.
  "seat picker": {
    setup: (m) => {
      m.openThread("T2");
      const running = { agent: "claude", model: "a-model-with-a-very-long-name-indeed", effort: "medium" };
      m.openModelPicker({
        view: "seats",
        agent: "claude",
        running,
        efforts: {},
        groups: [
          { agent: "claude", label: "Claude", state: "ready", efforts: [], models: [{ value: "opus", name: "opus" }] },
        ],
        task: {
          id: "T2",
          at: 0,
          seats: [
            { key: "build", name: "Worker", who: "the worker", running, own: {} },
            {
              key: "review",
              name: "Reviewer a-very-long-stage-name:claude/a-model-with-a-very-long-name-indeed",
              who: "a reviewer",
              running,
              next: running,
              own: {},
            },
          ],
        },
      });
    },
  },
  "agents picker": {
    setup: (m) => {
      m.openModelPicker({
        view: "agents",
        agent: "claude",
        running: { agent: "claude", model: "opus", effort: "medium" },
        efforts: {},
        groups: [
          { agent: "claude", label: "Claude", state: "ready", efforts: [], models: [{ value: "opus", name: "opus" }] },
          { agent: "codex", label: "Codex", state: "checking", models: [], efforts: [] },
          {
            agent: "gemini",
            label: "Gemini",
            state: "unavailable",
            reason:
              "Gemini can't be kept in bounds, so it can't run the orchestrator, and this reason runs on well past any width",
            models: [],
            efforts: [],
          },
        ],
      });
    },
  },
  // The orbit: the heavy run's 32 tasks on rings, as the third tab, from Chat and from a thread. Under its minimum size it's the notice.
  orbit: { setup: (m) => m.openOrbit() },
  "orbit thread": {
    setup: (m) => {
      m.openThread("T2");
      m.openOrbit();
    },
  },
  // The names of five lifecycles beside the counts, and a report ring the default lacks.
  "orbit lifecycles": {
    setup: (m) => {
      setFallbackLifecycle(defaultWorkflow.lifecycle, "feature");
      m.openOrbit();
    },
  },
  "orbit short": { setup: (m) => m.openOrbit(), height: 20 },
  // The dock: a held PR (T17), a long block (T8), a revised spec (T7), and the live line of a working task (T24).
  // Taller: the held PR's reasons are under the merge heading, above its card.
  held: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T17");
    },
    height: 60,
  },
  "held quiet": { setup: (m) => m.openThread("T17"), height: 60 },
  block: { setup: (m) => m.openThread("T8") },
  "revised spec": { setup: (m) => m.openThread("T7") },
  working: {
    setup: (m) => {
      m.setQuiet(false);
      m.openThread("T24");
    },
  },
  // T25's open question: the picker in the dock, long options wrapped under their letters. Then the row you write on, with a long answer.
  question: { setup: (m) => m.openThread("T25") },
  "question writing": { setup: (m) => m.openThread("T25"), press: "i" },
  // The lifecycle picker on T7's spec, with long names and long lines saying what each is for.
  "lifecycle picker": { setup: (m) => m.openThread("T7"), press: "s" },
  // T17's held PR: five steps with long titles, prose, paths and diff lines.
  walkthrough: { setup: (m) => m.openThread("T17"), press: "w" },
  // T7's spec: two versions, 40 criteria, 21 deep paths and long checks. At the bottom, then scrolled up into it.
  spec: { setup: (m) => m.openThread("T7"), height: 52 },
  "scrolled spec": { setup: (m) => m.openThread("T7"), scroll: 12 },
  // Commenting on a line (n): picking in the open spec and the walkthrough, then the note being typed.
  "picking spec": { setup: (m) => m.openThread("T7"), press: "n" },
  "picking walkthrough": { setup: (m) => m.openThread("T17"), press: ["w", "n"] },
  "typing a comment": { setup: (m) => m.openThread("T17"), press: ["w", "n", "RETURN"] },
};

/** A view of the heavy run, drawn and ready to read. */
export async function draw(v: (typeof views)[string], width: number, choice?: RailChoice) {
  const model = heavy();
  v.setup?.(model);
  const t = await testRender(
    () => (
      <App
        model={model}
        agent="claude (opus)"
        agentFor={() => "claude (opus), codex (gpt-6.2)"}
        onSubmit={() => {}}
        onQuit={() => {}}
        rail={choice && { load: () => choice, save: () => {} }}
      />
    ),
    { width, height: v.height ?? 40 },
  );
  await t.renderOnce();
  // A later key waits for what the one before it opened to be drawn.
  for (const [i, key] of [v.press ?? []].flat().entries()) {
    if (i) {
      await Bun.sleep(10);
      await t.renderOnce();
    }
    t.mockInput.pressKey(key);
  }
  await Bun.sleep(10);
  await t.renderOnce();
  // A thread's sections measure their text a render later, and the thread sticks to the bottom only after that.
  await Bun.sleep(10);
  await t.renderOnce();
  // The scroll lines read the scrollbox on a timer, so they catch up after a pause.
  if (v.scroll) {
    for (let i = 0; i < v.scroll; i++) {
      await t.mockMouse.scroll(20, 12, "up");
      await t.renderOnce();
    }
    await Bun.sleep(150);
    await t.renderOnce();
    await Bun.sleep(10);
    await t.renderOnce();
  }
  return { t, model };
}

/** Draws every view at each width. No one-line element wraps, and each view shows what it's for. */
export function viewsAt(widths: number[]) {
  for (const width of widths) {
    for (const [name, v] of Object.entries(views)) {
      test(`${name} at ${width} columns has no wrapped one-line element`, async () => {
        const { t, model } = await draw(v, width);
        expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
        // Quiet leaves out tool calls and progress lines. Full has them.
        if (name.startsWith("quiet"))
          expect(t.captureCharFrame()).not.toMatch(/ctrl\+t|Edit src\/tui\/deeply|track width was read/);
        // The live line never names the file being edited.
        expect(t.captureCharFrame()).not.toMatch(/editing /);
        // One of the calls is still running, so the fold line is it, though later calls finished. The hint stays.
        if (name === "full thread") expect(t.captureCharFrame()).toMatch(/[⠀-⣿] Edit src\/tui\/\S+ · ctrl\+t/);
        // The reply label and the status share the rule, and neither is dropped.
        if (name === "thread" || name === "replying")
          expect(t.captureCharFrame()).toMatch(/─ reply to T2 ─.*1\.2M tokens ─/);
        if (name === "replying") expect(model.state.replying).toBe(true);
        // The thread's header carries the task's total, on its one line. A task with none has no token part.
        if (name === "thread") expect(t.captureCharFrame()).toMatch(/T2 .* {2,}(\d+\/\d+ · )?3\.4M tokens/);
        // Line 1 has no stage or agent. Line 2 is the ladder, cut with … where the agent doesn't fit, and never wrapped.
        if (name === "thread") {
          const lines = t.captureCharFrame().split("\n");
          expect(lines[1]).not.toMatch(/review|claude/);
          expect(lines[2]).toMatch(/^ ✓ spec/);
          expect(lines[2]).toMatch(/[▸◆] review/);
          // The rail, from 126 columns, takes the right end of the frame.
          const main = lines[2]!.split("│")[0]!.trimEnd();
          expect(main).toMatch(/○ merge/);
          // The agent is whole where it fits, and cut with … where it doesn't.
          if (width !== 60) expect(main).toMatch(/claude \(opus\), codex \(gpt-6\.2\)$/);
          else expect(main).toMatch(/merge {1,}c.*…$/);
          // Each stage round is a section: its heading in capitals, with what it handed in.
          const f = lines.join("\n");
          // The thread sticks to the bottom, so the earliest rounds may be scrolled off.
          expect(f).toMatch(/^[^│]*── build · round 2 · implement ─+ \d\d:\d\d ──/m);
          expect(f).toMatch(/── review(?: · round \d+)? · \d reviewers ─/);
          // A divider ends at its time.
          for (const l of lines.filter((l) => /── (build|review) ·/.test(l)))
            expect(l.split("│")[0]!.trimEnd()).toMatch(/\d\d:\d\d ──$/);
          // A review leads with its verdict, then who gave it.
          expect(f).toMatch(/✓ claude\S* · pass/);
        }
        // The line under the ladder is the waiting message without its "ID title - " prefix, or the task's state.
        // With an ask open, the dock says it: the header doesn't.
        if (name === "thread") expect(t.captureCharFrame().split("\n")[3]).not.toMatch(/Needs you - /);
        if (name === "finished") expect(t.captureCharFrame().split("\n")[3]).not.toMatch(/Writing the spec/);
        if (name === "finished") expect(t.captureCharFrame()).not.toMatch(/T1 Short 0 .*tokens/);
        if (name.startsWith("finished path")) {
          // The outcome, the path, then one line for each return to build. The rail takes the right end from 126 columns.
          const lines = t
            .captureCharFrame()
            .split("\n")
            .map((l) => l.split("│")[0]!.trim());
          const at = lines.findIndex((l) => l.startsWith("✓ Merged by Orbit"));
          const [path, first, second, third, after] = lines.slice(at + 1);
          const whole =
            "spec → build → review ✗ → build → review ✗ → build → review ✓ → merge → build → review ✓ → merge";
          expect(path === whole || (path!.endsWith("…") && whole.startsWith(path!.slice(0, -1)))).toBe(true);
          if (width <= 80) expect(path).toEndWith("…");
          if (width === 170) expect(path).toBe(whole);
          expect(first).toMatch(/^↗ src\/tui\/deeply\/nested\/file\.ts:10: .*…$/);
          expect(second).toMatch(/^↗ src\/tui\/deeply\/nested\/.*…$/);
          expect(third).toMatch(/^checks build, lint, .*…$/);
          expect(after).toBe("");
        }
        if (name.startsWith("orbit")) {
          const f = t.captureCharFrame();
          // The header and the input stay. No rail, and the input is the chat's.
          expect(f).toMatch(/Chat +Tasks.* +Orbit/);
          expect(f).toContain("Message the orchestrator");
          expect(f).not.toMatch(/── reply to T\d+/);
          expect(f).not.toContain("│");
          if (name === "orbit short") expect(f).toContain("Make the terminal larger to see the orbit");
          else {
            expect(f).toContain("◉");
            expect(f).toMatch(/[◆■✓] \d+( needs you| blocked| left)?/);
            if (name === "orbit lifecycles")
              expect(f).toMatch(/[◆■] \d+[^\n]* {2,}feature \(default\)[^\n]*(…|docs) *$/m);
          }
        }
        if (name === "breakdown") {
          const f = t.captureCharFrame();
          expect(f).toMatch(/build +3\.4M +0  claude\/claude-sonnet-5-5/);
          expect(f).toMatch(/review +1k +123\.4M  claude\/claude-opus-5-5/);
          expect(f).toMatch(/total +3\.4M +123\.4M/);
          // Where the two reviewers don't fit, the models are cut with … and nothing else is.
          if (width < 89) expect(f).toMatch(/claude\/claude-opus-5-5, \S*…/);
        }
        // From 126 columns the rail is 36 wide, so the chat keeps 90. Under that there is none.
        if (name === "chat" || name === "tasks") {
          const f = t.captureCharFrame();
          const lines = f.split("\n");
          // The last one: a code block in the chat has the same bar as its gutter.
          const at = lines[1]!.lastIndexOf("│");
          if (width < 126) expect(f).not.toMatch(/Needs you {2}\d/);
          else {
            expect(width - at).toBe(36);
            expect(f).toMatch(/◆ Needs you {2}\d+/);
            expect(f).toMatch(/Running {2}\d+/);
            // The caps and "+ N more" lines show in the tall test below: three-line rows push them past this height.
            // A long title is on its own line, cut with …. The track stays on the ID line with every cell: 4 by default, 8 for T16's written lifecycle.
            expect(f).toMatch(/Rework the[^│\n]*…/);
            expect(f).toMatch(/T16 +━━━━━◆○○/);
            // T8's prefix sits beside its track, and the rest of its title is alone on the next line.
            expect(f).toMatch(/T8 +Lifecycles 5 +[━○◆▸■◌✓✗]{4}\s*\n[^\n]*│   Rework the/);
            expect(f).toMatch(/\n[^\n]*│ {3}review ready/);
          }
        }
        if (name.startsWith("held")) {
          const f = t.captureCharFrame();
          // The bar, the ask and its sender, then a row for each piece of evidence.
          expect(f).toMatch(/┃ PR waiting · from Orbit/);
          expect(f).toMatch(/┃ size {6}148 files · 12k lines/);
          expect(f).toMatch(/┃ checks {4}2 passed · 2 failed \(/);
          expect(f).toMatch(/┃ reviews {3}[✓✗] (codex|claude)\S* +approve · low risk/);
          // The reviewers carry the risk, so there is no risk row of its own.
          expect(f).not.toMatch(/┃ risk {6}/);
          // Several reviewers, so one row under them says the reviews are old. It stays readable.
          expect(f).toMatch(/┃ {11}before the latest changes/);
          expect(f).toMatch(/┃ PR {8}↗\s#215/);
          // Why it's held is under the merge heading, once, not in the dock.
          expect(f).not.toContain("x expand");
          expect(
            f
              .split("\n")
              .filter((l) => l.includes("┃"))
              .join("\n"),
          ).not.toContain("merge.maxLines");
          expect(f.match(/merge\.maxLines/g)).toHaveLength(1);
          expect(f).toMatch(/── merge [^\n]*──[^\n]*\n[^\n]*\n +Checks? test \(ubuntu-latest/);
          expect(f).not.toContain("Held because");
          // Lists stop at 3. Each cut ends in …, and the rest is counted.
          expect(f.match(/┃ {11}\+ \d+ more · l for the full log/g)).toHaveLength(1);
          expect(f).toMatch(/┃ {1,}.*…/);
        }
        if (name === "block") {
          const f = t.captureCharFrame();
          expect(f).toMatch(/┃ blocked · from Orbit/);
          expect(f).toMatch(/┃ command {3}bun run typecheck && /);
          // The first 3 errors only: the dock's rows, not the message above it.
          expect(f.match(/┃ .{10}src\/tui\/keys\.ts:4\d/g)).toHaveLength(3);
          expect(f).toMatch(/┃ rounds {4}2\/2/);
          expect(f).toMatch(/┃ owned {5}src\/engine\/queue\/part-0\.ts/);
          expect(f).toMatch(/┃ cause {5}3 files changed/);
          expect(f).toMatch(/\+ 9 more · l for the full log/);
          expect(f).toMatch(/\+ 18 more · l for the full log/);
        }
        if (name === "revised spec") {
          const f = t.captureCharFrame();
          expect(f).toMatch(/┃ approve the spec · from Spec agent/);
          expect(f).toMatch(/┃ size {6}\d+ lines · [\d.]+k? words/);
          expect(f).toMatch(/┃ changes {3}\+\d+ −\d+ lines since the last version/);
          expect(f).toMatch(/┃ {11}\+ /);
        }
        if (name === "spec") {
          const rows = t
            .captureCharFrame()
            .split("\n")
            .map((l) => l.split("│")[0]!.trimEnd());
          // Waiting, so it's open. Its end, indented under its SPEC heading: the owned paths with their marks, then the
          // checks cut with …, then the line that closes it. The row above counts to the end, and none is below.
          expect(rows).toContain("   + src/engine/queue/priority.ts");
          expect(rows.some((l) => /^ {3}- src\/engine\/queue\/part-0\.ts/.test(l))).toBe(true);
          expect(rows.some((l) => /^ {5}(bun run typecheck && bun test|bunx eslint).*…$/.test(l))).toBe(true);
          expect(rows).toContain("   ▾ less");
          const [, to, of] = /lines \d+–(\d+) of (\d+)$/.exec(rows.find((l) => /lines \d+–\d+ of \d+$/.test(l))!)!;
          expect(to).toBe(of!);
          expect(rows.some((l) => /↓ \d+ more/.test(l))).toBe(false);
        }
        if (name === "folded items" || name === "folded specs") {
          const f = t.captureCharFrame();
          expect(f.match(/▸ \d+ more lines?/g)!.length).toBeGreaterThanOrEqual(2);
          expect(f).not.toContain("▾ less");
        }
        if (name === "open items" || name === "open specs") {
          const f = t.captureCharFrame();
          expect(f.match(/▾ less/g)!.length).toBeGreaterThanOrEqual(2);
          // Nothing is drawn over the line that closes an item.
          expect(f).not.toMatch(/▾ less *[^ │\n]/);
        }
        if (name === "scrolled spec") {
          const rows = t
            .captureCharFrame()
            .split("\n")
            .map((l) => l.split("│")[0]!.trimEnd());
          // Scrolled up: the item and the lines at the top, the count below, right-aligned and one line each.
          expect(rows.some((l) => /^ +Spec v2 · lines \d+–\d+ of \d+$/.test(l))).toBe(true);
          const more = rows.find((l) => /↓ \d+ more lines$/.test(l));
          expect(more).toBeDefined();
          expect(more!.length).toBeGreaterThan(width - 40 - 10);
        }
        if (name === "working") {
          const f = t.captureCharFrame();
          // The live line: round and time on the step, in the full view. No dock.
          expect(f).toMatch(/▸ claude \(opus\), codex \(gpt-6\.2\) · round 2 · \d+m\d\ds(?! ·)/);
          // The header doesn't name the agent a second time.
          expect(f.split("\n")[2]!.split("│")[0]).not.toContain("claude");
          expect(f).not.toContain("┃");
        }
        if (name === "plan") {
          const f = t.captureCharFrame();
          expect(f).toContain("Plan question");
          expect(f).toContain("b) wait for the queue");
          expect(f).toMatch(/─ plan question open ─/);
        }
        if (name === "plan pinned") {
          const [, pin, below] = t
            .captureCharFrame()
            .split("\n")
            .map((l) => l.split("│")[0]!.trimEnd());
          expect(pin).toMatch(/^ ◆ Should the rework of the queue ship .*…$/);
          // It uses the chat's width and stops one column short of its edge.
          expect(Bun.stringWidth(pin!)).toBeLessThanOrEqual((width >= 126 ? width - 36 : width) - 1);
          expect(Bun.stringWidth(pin!)).toBeGreaterThan((width >= 126 ? width - 36 : width) - 4);
          expect(below).toMatch(/Row \d+/);
        }
        if (name === "written") {
          const f = t.captureCharFrame();
          const ladder = f.split("\n")[2]!.split("│")[0]!;
          expect(ladder.match(/[✓◆○]/g)!.length).toBeGreaterThanOrEqual(8);
          expect(ladder).toContain("◆ security");
          expect(f).toMatch(/── accessibility-notes .*\d\d:\d\d ──/);
          expect(f).toMatch(/── security · codex/);
        }
        if (name === "written cost") {
          const f = t.captureCharFrame();
          for (const stage of ["spec", "research", "threat-model", "build", "accessibility-notes", "security"])
            expect(f).toMatch(new RegExp(`${stage} +\\d+k +\\S+  claude|${stage} +\\d+k +\\S+  codex`));
          expect(f).toMatch(/total +870k/);
        }
        if (name === "unspent") expect(t.captureCharFrame()).toContain("No tokens have been used yet.");
        // The history is cut with "…" and where the task stands stays whole.
        // The rule shows tokens past a million as 1.2M, never 1235k.
        if (name === "folded") expect(t.captureCharFrame()).toMatch(/ · ctrl\+t/);
        if (name === "expanded") {
          const f = t.captureCharFrame();
          expect(f).not.toContain("ctrl+t");
          // 13 calls: the last 12, under "↑ 1 earlier". A heredoc is its first line and a count, with time and result whole.
          expect(f).toContain("↑ 1 earlier");
          expect(f).toMatch(/\d\d:\d\d ✓ cat <<EOF > notes\.md ⏎ \+3 lines/);
          expect(f).toMatch(/\d\d:\d\d [✓⠀-⣿] Edit src\/tui\/\S*…\S*file\d+\.ts/);
        }
        if (name === "chat") {
          expect(t.captureCharFrame()).not.toContain("1235k");
          // The turn's 16 calls fold to one line: a ✗ and the latest call, here the failed Edit, then ctrl+t.
          expect(t.captureCharFrame()).toMatch(/✗ Edit \S+ · ctrl\+t/);
          // The reply's long code lines wrap behind the gutter. The log block shows 6 lines of 12, then the rest counted.
          const f = t.captureCharFrame();
          expect(f).toMatch(/│ bun test test\/queue\.test\.ts/);
          expect(f.match(/│ 14:0\d:\d+ queue: T13 held by/g)).toHaveLength(6);
          expect(f).not.toMatch(/│ 14:0\d:\d+ queue: [^│\n]*…/);
          expect(f).toContain("│ … 6 more lines");
          // The running helpers are in the rail, or where there's none, a line each at the end. A long title is cut, never the track or the time.
          if (width < 126) {
            expect(f).toMatch(/^ {3}[─●]{4} Test suite audit · 1h05m *$/m);
            expect(f).toMatch(/^ {3}[─●]{4} Architecture review of Rework [^│\n]*… · 3m1\ds *$/m);
            expect(f).toMatch(/^ {3}[─●]{4} Why Orbit starts slowly · 1m1\ds *$/m);
          } else {
            expect(f).not.toMatch(/^ {3}[─●]{4} /m);
            expect(f).toMatch(/│ {3}Test suite audit +[─●]{4} *\n[^\n]*│ {3}1h05m *\n/);
            expect(f).toMatch(/│ {3}Architecture review of[^│\n]*… +[─●]{4} *\n[^\n]*│ {3}3m1\ds *\n/);
            expect(f).toMatch(/│ {3}Why Orbit starts slowly +[─●]{4} *\n[^\n]*│ {3}1m1\ds *\n/);
          }
        }
        if (name === "chat expanded") {
          const f = t.captureCharFrame();
          expect(f).not.toContain("ctrl+t");
          // 16 calls: the last 12 are listed, under "↑ 4 earlier". Each is one line with its time and result whole.
          expect(f).toContain("↑ 4 earlier");
          expect(f).toMatch(/\d\d:\d\d ✓ Read src\/\S*…\/file\d+\.ts/);
          expect(f).toMatch(/\d\d:\d\d ✓ bun test/);
          expect(f).toMatch(/\d\d:\d\d ✗ Edit src\/engine\/queue\.ts/);
        }
        // Quiet shows the ask once, in the dock: its 47 errors as 3 and a count. The thread holds no card for it.
        if (name === "block") {
          const f = t.captureCharFrame();
          expect(f).not.toContain("Needs you · From");
          expect(f).toMatch(/┃ blocked · from Orbit/);
          expect(f).not.toContain("more lines");
          expect(f.match(/│ src\/tui\/keys\.ts:\d+:7 - error/g)).toBeNull();
        }
        // T24's storm: 142 calls fold to one line, a count, then listed 12 at a time, one line each.
        // The latest call went through, so the line counts every call, and the hint stays.
        if (name === "working") expect(t.captureCharFrame()).toMatch(/│ ✓ \d+ tool calls · ctrl\+t/);
        if (name === "full storm") {
          const f = t.captureCharFrame();
          expect(f).toContain("↑ 130 earlier");
          expect(f).toMatch(/\d\d:\d\d [✓✗] bun test/);
          expect(f).toMatch(/\d\d:\d\d ✓ cat > \/tmp\/probe\.ts <<'EOF' ⏎ \+4 lines/);
          expect(f).toMatch(/\d\d:\d\d ✓ Edit src\/tui\/\S*message-renderer\.tsx/);
        }
      });
    }
  }
}
