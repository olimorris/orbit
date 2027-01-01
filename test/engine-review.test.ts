// Reviews, overrules, and the merge gate's saved evidence.
import { expect, onTestFinished, test } from "bun:test";
import { join } from "node:path";
import { tempDir } from "./temp.ts";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { gather, renderSummary } from "../src/commands/summary.ts";
import { combine } from "../src/tasks/results/review.ts";
import type { Forge } from "../src/merge/forge.ts";
import { callTool, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import {
  setUpEngine,
  until,
  offline,
  serve,
  tempRepo,
  fakeAgents,
  harness,
  stepHarness,
  noCommitAgents,
  approved,
  atReview,
  repoWithOrigin,
} from "./fixtures/engine.ts";

setUpEngine();

test("reviewers that want changes send the task back, then it comes to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.cards[1]!.stage).toBe("review");
  expect(h.cards[1]!.actions).toEqual(["open PR anyway", "stop"]);
  // A card with no third choice ignores it.
  await h.engine.decide(h.cards[1]!.id, "again");
  expect(h.tasks.get("T1")?.status).toBe("needs-you");
});

test('a task\'s note goes when it moves, so "open PR anyway" leaves no review note behind', async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.note).toBeTruthy();
  const seen: (string | undefined)[] = [];
  const stop = setInterval(() => {
    const t = h.tasks.get("T1");
    if (t?.stage === "merge") seen.push(t.note);
  }, 1);
  await h.engine.decide(h.cards[1]!.id, "approve");
  await h.reach("T1", "done");
  clearInterval(stop);
  expect(h.tasks.get("T1")?.note).not.toMatch(/review/i);
  expect(seen.every((n) => !n || !/review|changes/i.test(n))).toBe(true);
});

test("a task passes when every reviewer approves, at the highest risk any gave", () => {
  const ok = { reviewer: "r", verdict: "approve" as const, risk: "medium" as const, summary: "s", findings: [] };
  expect(combine([ok, { ...ok, risk: "low" }])).toEqual({ pass: true, risk: "medium" });
  expect(combine([ok, { ...ok, verdict: "changes" }]).pass).toBe(false);
  expect(combine([]).pass).toBe(false);
});

test("a reviewer that never hands in a verdict, even after a reminder, is retried once, then blocks the task and is quoted", async () => {
  const repo = await tempRepo();
  const seen = { attempts: 0 };
  const h = await approved(
    repo,
    noCommitAgents(["src/a.ts"], () => "The model `gpt-6.2` does not exist or you do not have access to it.", seen),
  );
  await h.reach("T1", "blocked");
  // Two tries, each a prompt and a reminder.
  expect(seen.attempts).toBe(4);
  const note = h.tasks.get("T1")!.note!;
  expect(note).toContain("codex/gpt-6.2");
  expect(note).toContain("does not exist");
  expect(h.cards.at(-1)?.actions).toEqual(["retry", "drop"]);
  expect(h.updates.join()).toContain("blocked at review");
});

test("a reviewer that errors once is retried and the review goes on", async () => {
  const repo = await tempRepo();
  const h = await approved(
    repo,
    noCommitAgents(["src/a.ts"], (n) => (n === 0 ? new Error("boom") : verdictArgs()), { attempts: 0 }),
  );
  await h.reach("T1", "done");
});

test("overrule records the reason on the task, in its events and in the thread, and holds the PR", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.overrule("T1", "claude/opus", "Tabs are not in the spec");
  const t = (await h.store.load("T1"))!;
  expect(t.overruled).toBe("claude/opus overruled: Tabs are not in the spec");
  expect(t.risk).toBe("medium");
  expect(h.answered).toEqual(["T1 overruled claude/opus: Tabs are not in the spec"]);
  const events = (await h.store.read("T1", "events.jsonl"))!;
  expect(events).toContain('"move":"overrule"');
  expect(events).toContain("Tabs are not in the spec");
});

test("overrule refuses a reviewer who approved, an unknown one, no reason and a task not at review", async () => {
  const repo = await tempRepo();
  const h = await atReview(repo);
  await expect(h.engine.overrule("T1", "codex/gpt", "x")).rejects.toThrow("approved T1");
  await expect(h.engine.overrule("T1", "nobody", "x")).rejects.toThrow("no reviewer called nobody");
  await expect(h.engine.overrule("T1", "claude/opus", " ")).rejects.toThrow("written reason");
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await expect(h.engine.overrule("T2", "claude/opus", "x")).rejects.toThrow(
    "only a task whose reviewers still want changes",
  );
});

test("the round limit stops the orchestrator sending a task back from review again and again", async () => {
  const h = await atReview(await tempRepo(), { sentBack: 2 });
  await expect(h.engine.sendBack("T1", "again")).rejects.toThrow(
    "Overrule a reviewer with a reason, ask the user, or drop it",
  );
});

test("two reviewers on the same agent with no model are separate reviewers", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(repo, {}, prompts);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  // The worker's prompt, then one per reviewer. The verdicts are saved once both are in.
  await until(() => prompts.length >= 3);
  for (let i = 0; i < 400 && !(await h.store.read(t.id, "review.json")); i++) await Bun.sleep(25);
  expect(JSON.parse((await h.store.read(t.id, "review.json"))!).map((v: any) => v.reviewer)).toEqual([
    "claude",
    "claude#2",
  ]);
});

test("the gate's evidence is saved when it holds a PR, and cleared when the PR merges", async () => {
  const repo = await repoWithOrigin();
  let merged = false;
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({
      state: "OPEN",
      sha: "abc123",
      base: "main",
      checks: [
        { name: "ci", state: merged ? "pass" : "fail" },
        { name: "lint", state: "pass" },
        { name: "e2e", state: "pending" },
      ],
    }),
    required: async () => ["ci"],
    merge: async () => {
      merged = true;
      return undefined;
    },
    close: async () => undefined,
  };
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high" } }),
    store,
    fakeAgents({ write: ["src/a.ts"] }),
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait: { total: 0, every: 1 } },
    forge,
  );
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => cards.some((c) => c.id.includes("-merge-")));
  // The task record has what the gate saw: the PR's size, each check and each rule that held it.
  const held = (await store.load("T1"))!;
  expect(held.gate?.files).toBe(1);
  expect(held.gate?.lines).toBeGreaterThan(0);
  expect(held.gate?.checks).toEqual([
    { name: "ci", state: "fail" },
    { name: "lint", state: "pass" },
    { name: "e2e", state: "pending" },
  ]);
  expect(held.gate?.reasons).toContainEqual({ why: "failed-checks", checks: ["ci"] });
  expect(held.gate?.reasons).toContainEqual({ why: "pending-checks", checks: ["e2e"] });
  expect(held.stepAt).toBeGreaterThan(0);
  // You approve: the PR merges and the evidence is stale.
  await engine.decide(cards.find((c) => c.id.includes("-merge-"))!.id, "approve");
  await until(() => tasks.get("T1")?.status === "done");
  expect((await store.load("T1"))!.gate).toBeUndefined();
});

/** A worker that hands in `round 1` with one.png, then `round 2` with two.png, and a claude reviewer that wants changes once. */
function twoRounds(judge: (text: string, o: Parameters<StartAgent>[0]) => Promise<void>): StartAgent {
  const inner = fakeAgents({ write: ["src/a.ts"] });
  let builds = 0;
  return async (o) => {
    if (o.role !== "implement" && o.role !== "review") return inner(o);
    return {
      async prompt(text: string) {
        if (o.role === "review") await judge(text, o);
        else {
          const n = ++builds,
            png = join(tempDir("orbit-round-"), n === 1 ? "one.png" : "two.png");
          await Bun.write(png, "x");
          await Bun.write(join(o.cwd, "src/a.ts"), `${n}\n`);
          await callTool(o, "submit_build", { summary: `This is round ${n}.`, screenshots: [png] });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}

test("each round's message has the worker's latest summary and screenshots, for a session that judged before", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const agents = twoRounds(async (text, o) => {
    prompts.push(text);
    await callTool(o, "submit_verdict", verdictArgs(prompts.length === 1 ? "changes" : "approve"));
  });
  const h = harness(repo, agents, 3, undefined, {}, undefined, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => prompts.length === 2);
  const shots = join(h.store.dir("T1"), "shots");
  expect(prompts[0]).toStartWith("# Task T1");
  expect(prompts[0]).toContain(
    `## The worker's summary\nThis is round 1.\n\n## Screenshots\n- one: ${join(shots, "one.png")}\n\n## Diff`,
  );
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  expect(prompts[1]).toContain(
    `## The worker's summary\nThis is round 2.\n\n## Screenshots\n- two: ${join(shots, "two.png")}\n\n## What changed`,
  );
  expect(prompts[1]).not.toContain("one.png");
});

test("a new session on a later round gets the latest summary and screenshots in its first message", async () => {
  const repo = await tempRepo();
  const prompts: { agent: string; text: string }[] = [];
  let judged = 0;
  const agents = twoRounds(async (text, o) => {
    prompts.push({ agent: o.agent!, text });
    // Claude judges the first round, then fails, so the fallback starts on the second.
    if (o.agent === "claude" && judged) throw new Error("bang");
    judged++;
    await callTool(o, "submit_verdict", verdictArgs(judged === 1 ? "changes" : "approve"));
  });
  const h = harness(repo, agents, 3, undefined, {}, undefined, [], {
    reviewers: [{ agent: "claude" }],
    reviewFallback: { agent: "codex" },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => prompts.some((p) => p.agent === "codex"));
  const { text } = prompts.find((p) => p.agent === "codex")!;
  expect(text).toStartWith("# Task T1");
  expect(text).toContain("## The worker's summary\nThis is round 2.\n\n## Screenshots\n- two: ");
  expect(text).not.toContain("round 1");
  expect(text).not.toContain("one.png");
});

test("a waiver added after the first review reaches the re-review, and the held PR lists it", async () => {
  const repo = await repoWithOrigin();
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "fail" }] }),
    required: async () => ["ci"],
    merge: async () => undefined,
    close: async () => undefined,
  };
  const prompts: string[] = [];
  let h: ReturnType<typeof harness>;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a reviewer")) return inner(o);
    return {
      async prompt(text: string) {
        prompts.push(text);
        const first = prompts.length === 1;
        if (first) await h.engine.waive("T1", "2. Handle emoji", "Nobody types them");
        await callTool(o, "submit_verdict", verdictArgs(first ? "changes" : "approve"));
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  // One reviewer, so the second prompt is its re-review.
  h = harness(repo, agents, 3, undefined, {}, forge, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  expect(prompts[0]).not.toContain("Waived");
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  expect(prompts[1]).toContain(
    "## Waived criteria\nThe orchestrator waived these. Don't ask for this work, even if you did before.\n\n- 2. Handle emoji\n  Reason: Nobody types them",
  );
  const card = h.cards.find((c) => c.id.includes("-merge-"))!;
  expect(card.summary).toContain("### Waivers\n- 2. Handle emoji\n  Reason: Nobody types them\n\n### What to try\n");
  expect(card.summary).not.toContain("Waived criteria");
  // A restart rebuilds the same message from the task's files.
  const again = harness(repo, agents, 3, undefined, {}, forge, [], { reviewers: [{ agent: "claude" }] });
  await again.engine.resume();
  expect(again.cards.find((c) => c.id.includes("-merge-"))!.summary).toBe(card.summary);
});

test("the gate's evidence is cleared when a held PR is updated, so a gate that can't run again leaves none", async () => {
  const repo = await repoWithOrigin();
  // The PR is read once to update it, then GitHub goes offline. The gate then can't save fresh evidence, so any evidence left is stale.
  let reads = -1;
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => {
      if (reads >= 0 && ++reads > 1) throw new Error("offline");
      return {
        state: "OPEN",
        sha: "abc123",
        base: "main",
        checks: [{ name: "ci", state: "fail" }],
        ...(reads === 1 ? { mergeable: "CONFLICTING" as const } : {}),
      };
    },
    required: async () => ["ci"],
    merge: async () => undefined,
    close: async () => undefined,
  };
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high" } }),
    store,
    fakeAgents({ write: ["src/a.ts"] }),
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait: { total: 0, every: 1 } },
    forge,
  );
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => cards.some((c) => c.id.includes("-merge-")));
  expect((await store.load("T1"))!.gate?.checks).toEqual([{ name: "ci", state: "fail" }]);
  // A send-back re-enters the merge stage. The PR reads as conflicting, so Orbit rebases it and pushes a new head.
  reads = 0;
  await engine.sendBack("T1", "Once more");
  await until(() => reads > 1 && tasks.get("T1")?.status === "blocked");
  const after = (await store.load("T1"))!;
  expect(after.note).toContain("offline");
  expect(after.gate).toBeUndefined();
});

test("the dock's evidence survives a TaskStore save and load", async () => {
  const repo = await tempRepo();
  const store = new TaskStore(repo);
  const task: Task = {
    id: "T1",
    title: "x",
    stage: "merge",
    status: "needs-you",
    owned: ["src"],
    stepAt: 1234,
    gate: {
      files: 3,
      lines: 40,
      checks: [{ name: "ci", state: "fail" }],
      reasons: [{ why: "max-lines", lines: 40, max: 20 }],
    },
    failure: { cmd: "bun test", lines: ["error: x"], cause: "1 file changed outside the owned paths: a" },
  };
  await store.save(task);
  expect(await store.load("T1")).toEqual(task);
});

// Calls the orchestrator makes for you (ADR 0024): recorded at hands-off only.
async function atLevel(
  level: "hands-off" | "balanced" | "hands-on",
  extra: Partial<Task> = {},
  agents: StartAgent = fakeAgents({ write: [] }),
) {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, agents, 3, undefined, {}, offline, thread);
  h.engine.autonomy = () => level;
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "build",
    status: "blocked",
    owned: ["src"],
    worktree: repo,
    ...extra,
  });
  await h.store.write("T1", "spec.md", "# Spec\n\n## Acceptance criteria\n1. It works\n");
  const decided = async () =>
    ((await h.store.read("T1", "events.jsonl")) ?? "")
      .split("\n")
      .filter((l) => l.includes('"type":"decided"'))
      .map((l) => JSON.parse(l));
  const lines = () => thread.filter((l) => l.includes("Decided for you"));
  return { ...h, repo, thread, decided, lines };
}

const NOTE = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the note.`).join("\n");
/** Each move, what its thread line and event name, and its one line in the chat. */
const moves: [string, (h: Awaited<ReturnType<typeof atLevel>>) => Promise<unknown>, string, string][] = [
  ["send_back", (h) => h.engine.sendBack("T1", NOTE), NOTE, "The orchestrator sent T1 back. A worker is starting."],
  [
    "add_owned_paths",
    (h) => h.engine.addOwnedPaths("T1", ["docs/x.md"], "needs the doc"),
    "docs/x.md",
    "The orchestrator added owned paths to T1.",
  ],
  [
    "waive",
    (h) => h.engine.waive("T1", "It works", "can't be checked here"),
    "It works",
    "The orchestrator waived one of T1's criteria.",
  ],
  ["drop_task", (h) => h.engine.dropTask("T1", "no longer wanted"), "Dropped", "The orchestrator dropped T1."],
];

for (const [name, move, word, chat] of moves) {
  test(`${name} at hands-off writes a Decided for you thread line and event, and one short line in the chat`, async () => {
    const h = await atLevel("hands-off");
    await move(h);
    expect(h.lines().length).toBe(1);
    expect(h.lines()[0]).toContain(word);
    expect(h.notices.filter((n) => n.includes("orchestrator") || n.includes("Decided"))).toEqual([chat]);
    const [d] = await h.decided();
    expect(d.decision).toContain(word);
    expect(d.reason).toBeTruthy();
    expect(h.lines()[0]!.split(d.reason).length).toBe(2);
  });

  for (const level of ["balanced", "hands-on"] as const) {
    test(`${name} at ${level} writes no Decided for you record`, async () => {
      const h = await atLevel(level);
      await move(h);
      expect(h.lines()).toEqual([]);
      expect(h.notices.some((n) => n.includes("Decided for you"))).toBe(false);
      expect(await h.decided()).toEqual([]);
    });
  }
}

test("a delegated send-back keeps its whole note in the event and the worker's prompt, and the summary has it once", async () => {
  const prompts: string[] = [];
  const base = fakeAgents({ write: ["src/a.ts"] });
  let fail = true;
  const h = await atLevel("hands-off", { status: "done" }, async (o) => {
    const s = await base(o);
    // The worker's first turn fails, so the task blocks at build.
    return {
      ...s,
      async prompt(text: string) {
        if (o.instructions?.includes("You are a worker")) {
          prompts.push(text);
          if (fail) {
            fail = false;
            throw new Error("boom");
          }
        }
        return s.prompt(text);
      },
    };
  });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/a.ts"] });
  await h.engine.decide(await h.specCard("T2"), "approve");
  await h.reach("T2", "blocked");
  await h.engine.sendBack("T2", NOTE);
  await until(() => prompts.some((p) => p.includes(NOTE)));
  const events = ((await h.store.read("T2", "events.jsonl")) ?? "")
    .split("\n")
    .filter((l) => l.includes('"type":"decided"'))
    .map((l) => JSON.parse(l));
  expect(events).toMatchObject([
    { move: "send_back", decision: `Sent it back to the worker with the note: ${NOTE}`, reason: NOTE },
  ]);
  const text = renderSummary(await gather(h.repo, h.store));
  expect(text).toContain(`Decided for you\n  T2 b: Sent it back to the worker with the note: ${NOTE}\n`);
  expect(text.split(NOTE).length).toBe(2);
});

test("overrule at hands-off records the decision, at balanced it doesn't", async () => {
  for (const level of ["hands-off", "balanced", "hands-on"] as const) {
    const h = await atLevel(level, { stage: "review", status: "needs-you" });
    await h.store.write(
      "T1",
      "review.json",
      JSON.stringify([
        { reviewer: "claude/opus", verdict: "changes", risk: "medium", summary: "wants tabs", findings: ["a"] },
      ]),
    );
    await h.engine.overrule("T1", "claude/opus", "Tabs are not in the spec");
    expect(h.lines().length).toBe(level === "hands-off" ? 1 : 0);
    expect(h.notices.filter((n) => n.includes("verrule"))).toEqual(
      level === "hands-off" ? ["The orchestrator overruled claude/opus on T1."] : [],
    );
    expect((await h.decided()).length).toBe(level === "hands-off" ? 1 : 0);
  }
});

test("a refused move at hands-off writes no record", async () => {
  const h = await atLevel("hands-off");
  await expect(h.engine.sendBack("T9", "x")).rejects.toThrow();
  await expect(h.engine.addOwnedPaths("T1", ["/etc"], "x")).rejects.toThrow();
  await expect(h.engine.waive("T1", "It works", " ")).rejects.toThrow();
  await expect(h.engine.overrule("T1", "nobody", "x")).rejects.toThrow();
  const w = await atLevel("hands-off", { sentBack: 99 });
  await expect(w.engine.sendBack("T1", "x")).rejects.toThrow();
  for (const x of [h, w]) {
    expect(x.lines()).toEqual([]);
    expect(x.notices.some((n) => n.includes("Decided for you"))).toBe(false);
    expect(await x.decided()).toEqual([]);
  }
});
