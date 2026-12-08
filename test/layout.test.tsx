import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import type { Task } from "../src/tui/model.ts";
import { fitIds } from "../src/tui/panel.tsx";
import { stages } from "../src/tui/theme.ts";

// A heavy run at every width: 26 tasks, long titles, a full Tasks tab, tokens in the millions.
// A one-line element that wraps, or that is cut with no "…", fails the test.

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => { for (const t of open.splice(0)) t.renderer.destroy(); });

// Plenty finished, so the footer has more IDs than fit.
const statuses = ["done", "done", "done", "dropped", "dropped", "working", "needs-you", "blocked", "queued"] as const;
const long = "Rework the authentication middleware so session tokens rotate on every request and expire cleanly";
const tasks: Task[] = Array.from({ length: 26 }, (_, i) => ({
  id: "T" + (i + 1), title: i % 2 ? long : "Short " + i, owned: [],
  stage: stages[i % stages.length]!, status: statuses[i % statuses.length]!,
  // T2, whose thread the views open, has used millions. The others have recorded none.
  ...(i === 1 ? {
    tokens: { implement: { input: 3_000_000, output: 400_000, cacheRead: 0, cacheWrite: 0 }, review: { input: 1_000, output: 0, cacheRead: 123_400_000, cacheWrite: 0 } },
    models: { implement: ["claude/claude-sonnet-5-5"], review: ["claude/claude-opus-5-5", "codex/gpt-6.2-codex-max"] },
  } : {}),
}));

function heavy() {
  const model = createModel({ planning: false, tokens: 1_234_567 });
  model.setTasks(tasks.map((t) => ({ ...t })));
  model.say("Build it");
  model.stream("Working on it.");
  for (const t of tasks.slice(0, 12)) {
    model.message({ id: t.id + "-m", taskId: t.id, stage: t.stage, from: "Reviewers and the orchestrator", title: t.id + " " + long + " - review ready",
      actions: ["approve and open the PR", "reject"], summary: "Both reviewers pass." });
  }
  // Threads with a brief, moves and answers, and the open task's agent at work with a long tool call.
  for (const t of tasks) {
    model.addThread(t.id, { kind: "brief", text: long });
    model.addThread(t.id, { kind: "move", stage: t.stage, text: "Moved to " + t.stage });
  }
  model.answer("yes", "approved", "T1-m");
  model.answer("no", "rejected", "T2-m");
  // A turn in the chat with long tool calls.
  model.setBusy(true);
  for (let i = 0; i < 14; i++) model.tool("chat" + i, "Read src/" + "deeply/nested/".repeat(12) + "file" + i + ".ts", "completed");
  model.setBusy(false);
  // Rounds with dividers, a long answer line, a new marker, and a message waiting on you at the end of T2's thread.
  model.addThread("T2", { kind: "move", stage: "review", text: "Moved to review", at: Date.now() + 1 });
  model.message({ id: "T2-review-2", taskId: "T2", stage: "review", from: "Reviewers and the orchestrator", title: "T2 " + long + " - review ready", actions: ["approve and open the PR", "reject"], summary: "Both reviewers pass." });
  model.addThread("T2", { kind: "result", stage: "review", role: "review", reviewer: "codex/gpt-6.2-codex-max-" + "long".repeat(10), verdict: "changes", risk: "medium", text: long });
  model.addThread("T2", { kind: "progress", stage: "review", role: "review", text: long + " " + long });
  model.loadSeen({ T2: 1, T1: 1 });
  for (let i = 0; i < 12; i++) model.feed("T2", { kind: "tool", id: "t" + i, title: "Edit src/tui/" + "deeply/nested/".repeat(8) + "file" + i + ".ts", status: i % 2 ? "completed" : "in_progress" });
  model.feed("T2", { kind: "tool", id: "nl", title: "Run cat <<EOF > notes.md\nline two of a heredoc " + "x".repeat(200) + "\n\n  end", status: "completed" });
  return model;
}

test("the done footer shows what fits, then +N", () => {
  const ids = Array.from({ length: 12 }, (_, i) => "T" + (i + 1));
  const f = fitIds(ids, 27);
  expect(f.shown.join(" ").length + 1 + String(f.more).length + 1).toBeLessThanOrEqual(27);
  expect(f.shown.length + f.more).toBe(12);
  expect(fitIds(["T1", "T2"], 27)).toEqual({ shown: ["T1", "T2"], more: 0 });
});

test("the dashboard keeps a space between the status and the title", async () => {
  const model = heavy();
  model.toggleView();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  open.push(t);
  await t.renderOnce();
  expect(t.captureCharFrame()).toMatch(/◆ needs-you Rework/);
});

type Node = { constructor: { name: string }; getChildren?: () => Node[]; plainText?: string; virtualLineCount?: number; width?: number; lineInfo?: { maxLineWidth?: number }; wrapMode?: string };

/** Walks the render tree. Prose lives in Markdown and the chat's own words, so it's skipped. */
function wrapped(node: Node, inProse = false, out: string[] = []): string[] {
  const name = node.constructor.name;
  const prose = inProse || /Markdown|Textarea/.test(name);
  if (!prose && /^TextRenderable/.test(name) && node.plainText) {
    const lines = node.plainText.split("\n").length;
    const need = Math.max(...node.plainText.split("\n").map((l) => Bun.stringWidth(l)));
    if (!node.plainText.startsWith("› ") && ((node.virtualLineCount ?? lines) > lines || need > (node.width ?? Infinity)))
      out.push(node.plainText);
  }
  for (const c of node.getChildren?.() ?? []) wrapped(c, prose, out);
  return out;
}

const views: Record<string, { setup?: (m: ReturnType<typeof createModel>) => void; press?: string }> = {
  chat: {},
  "chat expanded": { setup: (m) => m.toggleTools() },
  tasks: { setup: (m) => m.toggleScreen() },
  "done shown": { setup: (m) => { m.toggleScreen(); m.toggleDone(); } },
  thread: { setup: (m) => m.openThread("T2") },
  // Enough rounds that the status line is wider than any thread.
  history: { setup: (m) => {
    for (let i = 0; i < 20; i++) m.addThread("T2", { kind: "move", stage: i % 2 ? "review" : "build", text: "Moved" });
    m.setTasks(tasks.map((t) => ({ ...t, status: t.id === "T2" ? "needs-you" : t.status })));
    m.openThread("T2");
  } },
  folded: { setup: (m) => m.openThread("T2") },
  expanded: { setup: (m) => { m.openThread("T2"); m.toggleTools(); } },
  replying: { setup: (m) => m.openThread("T2"), press: "i" },
  finished: { setup: (m) => m.openThread("T1") },
  factory: {},
  dashboard: { setup: (m) => m.toggleView() },
  breakdown: { setup: (m) => m.openThread("T2"), press: "c" },
  unspent: { setup: (m) => m.openThread("T1"), press: "c" },
  keys: { press: "?" },
};

for (const width of [80, 100, 130, 170]) {
  for (const [name, v] of Object.entries(views)) {
    test(`${name} at ${width} columns has no wrapped one-line element`, async () => {
      const model = heavy();
      v.setup?.(model);
      const t = await testRender(() => <App model={model} agent="claude (opus)" agentFor={() => "claude (opus), codex (gpt-6.2)"} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
      open.push(t);
      await t.renderOnce();
      if (v.press) t.mockInput.pressKey(v.press);
      await Bun.sleep(10);
      await t.renderOnce();
      expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
      // The reply label and the status share the rule, and neither is dropped.
      if (name === "thread" || name === "replying") expect(t.captureCharFrame()).toMatch(/─ reply to T2 ─.*1\.2M tokens ─/);
      if (name === "replying") expect(model.state.replying).toBe(true);
      // The thread's header carries the task's total, on its one line. A task with none has no token part.
      if (name === "thread") expect(t.captureCharFrame()).toMatch(/T2 .*  spec.* {2,}(\d+\/\d+ · )?3\.4M tokens/);
      // Line 2 is the waiting message without its "ID title - " prefix, or the task's state.
      if (name === "thread") expect(t.captureCharFrame().split("\n")[2]).toMatch(/^ ◆ Needs you - /);
      if (name === "finished") expect(t.captureCharFrame().split("\n")[2]).toMatch(/^ ● Planning/);
      if (name === "finished") expect(t.captureCharFrame()).not.toMatch(/T1 Short 0 .*tokens/);
      if (name === "breakdown") {
        const f = t.captureCharFrame();
        expect(f).toMatch(/implement +3\.4M +0  claude\/claude-sonnet-5-5/);
        expect(f).toMatch(/review +1k +123\.4M  claude\/claude-opus-5-5/);
        expect(f).toMatch(/total +3\.4M +123\.4M/);
        // Where the two reviewers don't fit, the models are cut with … and nothing else is.
        if (width < 100) expect(f).toMatch(/claude\/claude-opus-5-5, codex\/\S*…/);
      }
      if (name === "unspent") expect(t.captureCharFrame()).toContain("No tokens have been used yet.");
      // The history is cut with "…" and where the task stands stays whole.
      if (name === "history") expect(t.captureCharFrame().split("\n")[3]).toMatch(/^ \S+ → .*… · waiting on you/);
      // The rule shows tokens past a million as 1.2M, never 1235k.
      if (name === "folded") expect(t.captureCharFrame()).toMatch(/· 13 tool calls · ctrl\+t to show/);
      if (name === "expanded") {
        const f = t.captureCharFrame();
        expect(f).not.toContain("ctrl+t to show");
        expect(f).toContain("cat <<EOF > notes.md line two");
      }
      if (name === "chat") {
        expect(t.captureCharFrame()).not.toContain("1235k");
        expect(t.captureCharFrame()).toMatch(/· 14 tool calls · ctrl\+t to show/);
      }
      if (name === "chat expanded") {
        const f = t.captureCharFrame();
        expect(f).not.toContain("ctrl+t to show");
        expect(f).toMatch(/✓ Read src\/deeply.*…/);
      }
    });
  }
}

for (const width of [80, 100, 130, 170]) {
  test(`the rule with a context part and a reply label fits at ${width} columns`, async () => {
    const model = heavy();
    model.setContext(100);
    model.openThread("T2");
    const t = await testRender(() => <App model={model} agent="claude (opus)" onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
    open.push(t);
    await t.renderOnce();
    expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
    expect(t.captureCharFrame()).toMatch(/─ reply to T2 ─.*1\.2M tokens( · 100% context)? ─/);
  });
}
