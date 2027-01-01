// The spec stage: drafts, checks, revisions and approval.
import { expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  Engine,
  MAX_ROUNDS,
  type LiveSession,
  type StageSessionOptions,
  type StartAgent,
} from "../src/tasks/engine.ts";
import { TaskStore, spent, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Stage as LifecycleStage } from "../src/config/lifecycle.ts";
import * as sync from "../src/merge/sync.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import {
  setUpEngine,
  until,
  offline,
  counted,
  serve,
  tempRepo,
  type Fake,
  fakeAgents,
  harness,
  ownFile,
} from "./fixtures/engine.ts";

setUpEngine();

/** Like fakeAgents, but the spec agent submits the given spec. */
const specSays =
  (spec: string, opts: Fake): StartAgent =>
  async (o) => {
    const real = await fakeAgents(opts)(o);
    return {
      ...real,
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent")) {
          await callTool(o, "submit_spec", { markdown: spec });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
          return;
        }
        return real.prompt(text);
      },
    };
  };

test("a new task's brief is the first thing in its thread", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  expect(h.briefs).toEqual([t.id + ": Make a"]);
  await h.specCard(t.id);
});

for (const advance of ["approve", "auto"] as const) {
  test(`with advance: ${advance}, a spec draft that passed its checks goes in the thread with its owned paths and checks`, async () => {
    const repo = await tempRepo();
    const h = harness(repo, specSays(specMarkdown(["src/a.ts", "test/"]), { write: ["src/a.ts"] }), 3, undefined, {
      advance,
    });
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await until(() => h.reports.some((r) => r.event.kind === "result" && r.event.role === "spec"));
    const specs = h.reports.filter((r) => r.event.kind === "result" && r.event.role === "spec");
    expect(specs.length).toBe(1);
    expect(specs[0]!.taskId).toBe("T1");
    expect(specs[0]!.event).toMatchObject({
      kind: "result",
      stage: "spec",
      role: "spec",
      owned: ["src/a.ts", "test/"],
      checks: defaultWorkflow.done.checks,
    });
    expect((specs[0]!.event as { text: string }).text).toContain("## Owned paths");
  });
}

test("with advance: delegate, a spec waits for you as with approve", async () => {
  const h = harness(await tempRepo(), specSays(specMarkdown(["src/a.ts"]), { write: ["src/a.ts"] }), 3, undefined, {
    advance: "delegate",
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.cards.length > 0);
  expect((await h.store.load("T1"))?.stage).toBe("spec");
});

test("a spec draft that fails its checks never reaches the thread", async () => {
  const repo = await tempRepo();
  const h = harness(repo, specSays(specMarkdown(["src/a.ts"]), { write: [] }), 3, undefined, {
    advance: "approve",
    checks: ["false"],
  });
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.reach(t.id, "blocked");
  expect(h.reports.filter((r) => r.event.kind === "result")).toEqual([]);
});

test("the approved spec's owned paths replace the brief's, and show in the message", async () => {
  const repo = await tempRepo();
  const h = harness(repo, specSays(specMarkdown(["src/a.ts", "test/"]), { write: ["src/a.ts"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(h.tasks.get("T1")?.owned).toEqual(["src/a.ts", "test/"]);
  expect((await h.store.load("T1"))?.owned).toEqual(["src/a.ts", "test/"]);
  expect(h.cards.at(-1)?.summary).toContain("src/a.ts, test/");
  expect(h.notices.some((n) => n.includes('no "Owned paths"'))).toBe(false);
});

test("a spec with no owned paths is refused with the reason, and the agent's retry becomes the draft", async () => {
  const repo = await tempRepo();
  const answers: string[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt() {
      answers.push((await callTool(o, "submit_spec", { markdown: "# Add a\n\nNo section." })).text);
      answers.push((await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "Second try") })).text);
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const h = harness(repo, agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(answers[0]).toContain('"Owned paths" needs at least one path in backticks');
  expect(answers[0]).toContain('"What to build"');
  expect(answers[1]).toContain("Received");
  expect(await h.store.read("T1", "spec.md")).toContain("Second try");
  expect(h.tasks.get("T1")?.owned).toEqual(["src/a.ts"]);
});

test("a reply about a spec goes to its spec agent, and the revised draft is a new message with its own ID", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "old brief", owned: ["src/T1.ts"] });
  const first = await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(await h.engine.replySpec("T1", "Make it smaller")).toBe(true);
  await until(() => h.cards.filter((c) => c.taskId === "T1").length === 2);
  const [one, two] = h.cards;
  expect(two!.id).not.toBe(one!.id);
  expect(two!.title).toBe("T1 a - approve the revised spec");
  expect(two!.summary).toContain("Make it smaller");
  await h.reach("T1", "needs-you");
  await h.engine.decide(two!.id, "approve");
  expect(first).toBe(one!.id);
  // Past its spec, a reply isn't for the spec agent any more.
  expect(await h.engine.replySpec("T1", "x")).toBe(false);
});

for (const ends of ["hands in", "fails"]) {
  test(`a draft approved mid-revision stays approved when the revision ${ends}`, async () => {
    const repo = await tempRepo();
    const held = Promise.withResolvers<void>();
    let drafts = 0;
    const h = harness(
      repo,
      async (o) => ({
        async prompt() {
          const revision = ++drafts > 1;
          if (revision) {
            await held.promise;
            if (ends === "fails") throw new Error("The revision broke.");
          }
          await callTool(o, "submit_spec", {
            markdown: specMarkdown([revision ? "src/late.ts" : "src/a.ts"], revision ? "LATE REVISION" : "FIRST DRAFT"),
          });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
        },
        async cancel() {},
        close() {},
      }),
      0,
    );
    await h.engine.createTask({ title: "a", brief: "b", owned: ["src/a.ts"] });
    const first = await h.specCard("T1");
    await h.reach("T1", "needs-you");
    expect(await h.engine.replySpec("T1", "Make it smaller")).toBe(true);
    await until(() => drafts === 2);
    await h.engine.decide(first, "approve");
    held.resolve();
    await until(() => !h.engine.reload.waitingFor.includes("T1"));
    expect(await h.store.load("T1")).toMatchObject({ stage: "build", status: "queued", owned: ["src/a.ts"] });
    expect(await h.store.read("T1", "spec.md")).toContain("FIRST DRAFT");
    expect(h.cards.map((c) => c.id)).toEqual([first]);
  });
}

test("a draft approved while the revision's checks run keeps its own spec.md", async () => {
  const repo = await tempRepo();
  const [checking, go] = [join(repo, ".git/checking"), join(repo, ".git/go")];
  let drafts = 0;
  // The check passes at once for the first draft, and holds the revision until the test lets it go.
  const check = `grep -q FIRST .orbit/state/tasks/T1/spec.md || { touch ${checking}; while [ ! -f ${go} ]; do sleep 0.05; done; }`;
  const h = harness(
    repo,
    async (o) => ({
      async prompt() {
        await callTool(o, "submit_spec", {
          markdown: specMarkdown(["src/a.ts"], ++drafts > 1 ? "LATE REVISION" : "FIRST DRAFT"),
        });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    }),
    0,
    undefined,
    { checks: [check] },
  );
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/a.ts"] });
  const first = await h.specCard("T1");
  await h.reach("T1", "needs-you");
  await h.engine.replySpec("T1", "Make it smaller");
  await until(() => existsSync(checking));
  await h.engine.decide(first, "approve");
  await Bun.write(go, "");
  await until(() => !h.engine.reload.waitingFor.includes("T1"));
  expect(await h.store.read("T1", "spec.md")).toContain("FIRST DRAFT");
  expect(await h.store.load("T1")).toMatchObject({ stage: "build", status: "queued" });
  expect(h.cards.map((c) => c.id)).toEqual([first]);
});

/** Records each spec agent prompt, then runs the fake agents. */
function specPrompts(inner: StartAgent, into: string[]): StartAgent {
  return async (o) => {
    const s = await inner(o);
    return o.instructions?.includes("You are a spec agent")
      ? { ...s, prompt: (text: string) => (into.push(text), s.prompt(text)) }
      : s;
  };
}

test("a failing spec check gives the spec agent MAX_ROUNDS fix prompts, then blocks the task, and retry gives it fresh rounds", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, specPrompts(fakeAgents({ write: ownFile }), prompts), 3, undefined, {
    checks: ["echo SPEC-CHECK-OUTPUT; false"],
  });
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/T1.ts"] });
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.stage).toBe("spec");
  expect(h.tasks.get("T1")?.note).toContain("spec's checks still fail");
  expect(prompts).toHaveLength(MAX_ROUNDS + 1);
  expect(prompts[1]).toContain("checks on your spec failed");
  expect(prompts[1]).toContain("SPEC-CHECK-OUTPUT");
  const blocked = h.cards.at(-1)!;
  expect(blocked.id).toMatch(/^T1-blocked-/);
  await h.engine.decide(blocked.id, "approve");
  await until(() => h.cards.filter((c) => c.id.startsWith("T1-blocked-")).length === 2);
  expect(h.tasks.get("T1")?.stage).toBe("spec");
  // Fresh rounds: the retry drafts MAX_ROUNDS + 1 more times, not once.
  expect(prompts).toHaveLength(2 * (MAX_ROUNDS + 1));
  expect(prompts.slice(MAX_ROUNDS + 1).filter((p) => p.includes("checks on your spec failed"))).toHaveLength(
    MAX_ROUNDS,
  );
});

test("every card gets its own ID", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/T1.ts"] });
  await h.reach("T1", "needs-you");
  await h.engine.replySpec("T1", "again");
  await h.engine.replySpec("T1", "and again").catch(() => {});
  await until(() => h.cards.length >= 2);
  expect(new Set(h.cards.map((c) => c.id)).size).toBe(h.cards.length);
});

test("the spec agent gets the brief and the template, its model and instructions, and is read-only", async () => {
  const repo = await tempRepo();
  const seen: { model?: string; instructions?: string; text: string; owned?: unknown }[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) {
      seen.push({ model: o.model, instructions: o.instructions, text, owned: o.owned });
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"]) });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({
      ...defaultWorkflow,
      spec: { agent: "claude", model: "haiku", advance: "approve", instructions: "Be brief.", checks: [] },
    }),
    store,
    agents,
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "", reviewer: "", spec: "You are a spec agent" },
  );
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "Because b", owned: ["src/a.ts"] });
  await until(() => seen.length > 0);
  expect(seen[0]!.model).toBe("haiku");
  expect(seen[0]!.instructions).toBe("You are a spec agent\n\nBe brief.");
  expect(seen[0]!.text).toContain("Because b");
  expect(seen[0]!.text).toContain("Acceptance criteria");
  expect(seen[0]!.text).toContain("submit_spec");
  expect(seen[0]!.text).not.toContain("Reply with the spec only");
  expect(seen[0]!.owned).toEqual([]);
});

test("HEAD moving in your checkout during a spec turn fails the step without blaming the spec agent", async () => {
  const repo = await tempRepo();
  const agents: StartAgent = async (o) => ({
    async prompt() {
      await $`git commit -q --allow-empty -m mine`.cwd(repo).quiet();
      await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  const note = h.tasks.get(t.id)!.note!;
  expect(note).toContain("HEAD in your checkout moved from");
  expect(note).toContain("your own commit or pull, or a hook");
  expect(note).not.toContain("moved the branch");
});

test("Orbit's own update of your base branch doesn't fail a spec turn that a reload carries over", async () => {
  const repo = await tempRepo();
  const turn = Promise.withResolvers<void>();
  let o: StageSessionOptions | undefined;
  const session = {
    prompt: () => turn.promise,
    async cancel() {},
    close() {},
    setMeta(meta: LiveSession["meta"]) {
      o!.meta = meta;
    },
  };
  const old = harness(repo, async (options: StageSessionOptions) => {
    o = options;
    return session;
  });
  await old.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => !!old.store.state("T1").seats?.["spec agent"]?.turn);

  // Stands in for the fast-forward: HEAD moves in your checkout.
  const spy = spyOn(sync, "syncBase").mockImplementation(async () => {
    await $`git commit -q --allow-empty -m merged`.cwd(repo).quiet();
    return { moved: true, files: [], renames: [] };
  });
  try {
    await (old.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(
      { id: "T9", title: "b", stage: "merge", status: "done", owned: [] },
      "main",
      "abc",
    );
  } finally {
    spy.mockRestore();
  }
  const head = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
  expect(await Bun.file(join(repo, ".orbit/state/synced.json")).json()).toEqual([head]);

  await old.engine.handOver();
  await old.engine.park();
  const next = harness(repo, fakeAgents({ write: [] }));
  const url = next.engine.stages.urlFor(o!.meta!.grant!.token);
  await next.engine.resume([{ meta: o!.meta!, attach: () => ({ session, turn: turn.promise }) }]);
  await callTool({ mcp: [{ name: "orbit", url }] }, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
  turn.resolve();
  await next.specCard("T1");
  expect((await next.store.load("T1"))!.status).toBe("needs-you");
});

test("an unreadable record of Orbit's own moves still fails a spec turn whose HEAD moved", async () => {
  const repo = await tempRepo();
  await Bun.write(join(repo, ".orbit/state/synced.json"), "{not json");
  const agents: StartAgent = async (o) => ({
    async prompt() {
      await $`git commit -q --allow-empty -m mine`.cwd(repo).quiet();
      await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)!.note).toContain("HEAD in your checkout moved from");
});

test("a spec prompt that fails while Orbit quits makes no draft and leaves the task working at spec", async () => {
  const repo = await tempRepo();
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let started = 0;
  const agents: StartAgent = async (o) => ({
    async prompt() {
      started++;
      o.onEvent({ kind: "text", text: "partial" });
      await hold;
      throw new Error("ACP connection closed");
    },
    async cancel() {},
    close() {},
  });
  const ended = { n: 0 };
  const h = harness(repo, counted(agents, ended));
  const t = await h.engine.createTask({ title: "Add a", brief: "b", owned: ["src/a.ts"] });
  await until(() => started > 0);
  h.engine.closeAll();
  release();
  await until(() => ended.n === 1);
  // The prompt has thrown. Once the spec's flow ends, nothing more can happen.
  await h.engine.reload.idle("flow");
  expect(h.cards.filter((c) => c.taskId === t.id)).toEqual([]);
  expect(h.notices.filter((n) => n.includes("owned"))).toEqual([]);
  expect(await Bun.file(join(repo, ".orbit/state/tasks", t.id, "spec.md")).exists()).toBe(false);
  const saved = await h.store.load(t.id);
  expect([saved?.stage, saved?.status]).toEqual(["spec", "working"]);
});

test("a spec prompt that errors without a shutdown blocks the task, with no draft", async () => {
  const repo = await tempRepo();
  const agents: StartAgent = async () => ({
    async prompt() {
      throw new Error("boom");
    },
    async cancel() {},
    close() {},
  });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "b", owned: ["src/a.ts"] });
  await until(() => h.cards.some((c) => c.taskId === t.id));
  expect(h.cards.some((c) => c.id.includes("-spec-"))).toBe(false);
  expect((await h.store.load(t.id))?.status).toBe("blocked");
});

/** Spec agents that wait for release() before each hand-in. */
function heldSpecs() {
  const waiting: (() => void)[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt() {
      if (!o.instructions?.includes("You are a spec agent")) return new Promise<void>(() => {});
      await new Promise<void>((r) => waiting.push(r));
      o.onEvent({ kind: "tokens", input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "SPEC DRAFT") });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  return { agents, waiting };
}

test("with advance: auto, reviewSpec holds that task's spec and its revisions for the user, and other tasks go on", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ownFile, slow: 100 }), 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], reviewSpec: true });
  await h.engine.createTask({ title: "b", brief: "x", owned: ["src/T2.ts"] });
  await h.engine.moves.next("T2", (t) => t.stage !== "spec");
  const first = await h.specCard("T1");
  expect(h.cards.find((c) => c.id === first)!.title).toBe("T1 a - approve the spec");
  await h.reach("T1", "needs-you");
  expect(h.cards.some((c) => c.id.startsWith("T2-spec-"))).toBe(false);
  expect(await h.engine.replySpec("T1", "Rename it")).toBe(true);
  await until(() => h.cards.some((c) => c.title === "T1 a - approve the revised spec"));
  expect(await h.store.load("T1")).toMatchObject({ stage: "spec", status: "needs-you" });
  await h.engine.decide(await h.specCard("T1"), "approve");
  expect((await h.store.load("T1"))!.stage).not.toBe("spec");
});

test("review_spec landing while the spec agent drafts holds the spec, and the flow's later saves keep it", async () => {
  const fake = heldSpecs();
  const h = harness(await tempRepo(), fake.agents, 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src"] });
  await until(() => fake.waiting.length === 1);
  await h.engine.reviewSpec("T1");
  expect((await h.store.load("T1"))!.reviewSpec).toBe(true);
  fake.waiting[0]!();
  await h.specCard("T1");
  // The flow saved its own copy after the call: its tokens are there, and so is the request.
  const t = (await h.store.load("T1"))!;
  expect(t).toMatchObject({ stage: "spec", status: "needs-you", reviewSpec: true });
  expect(spent(t)).toBe(110);
});

test("a save from an older copy of the task keeps the review request", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const old: Task = { id: "T1", title: "a", stage: "spec", status: "working", owned: ["src/a.ts"] };
  await h.store.save({ ...old, reviewSpec: true });
  await h.engine.moves.change(old, { note: "x" });
  expect(old.reviewSpec).toBe(true);
  expect((await h.store.load("T1"))!.reviewSpec).toBe(true);
});

test("a small task whose brief is its spec waits for the user when a review is requested", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, { advance: "auto" });
  await h.engine.createTask({
    title: "a",
    brief: specMarkdown(["src/a.ts"], "FROM BRIEF"),
    owned: ["src"],
    small: true,
    reviewSpec: true,
  });
  await h.specCard("T1");
  expect(h.cards[0]!.summary).toContain("FROM BRIEF");
  expect(await h.store.load("T1")).toMatchObject({ stage: "spec", status: "needs-you" });
});

test("a review request still applies after a restart and a lifecycle switch, and recreate_task copies it", async () => {
  const repo = await tempRepo();
  const spec = { ...defaultWorkflow.lifecycle[0]!, advance: "auto" } as LifecycleStage;
  const stages = [spec, ...defaultWorkflow.lifecycle.slice(1)];
  const workflow: Partial<Workflow> = {
    defaultLifecycle: "one",
    lifecycles: { one: { when: "a", stages }, two: { when: "b", stages } },
  };
  const fake = heldSpecs();
  const h = harness(repo, fake.agents, 3, undefined, { advance: "auto" }, offline, [], workflow);
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src"], reviewSpec: true });
  await until(() => fake.waiting.length === 1);
  // Orbit restarts mid-draft: a new engine starts the spec again from the saved task.
  h.engine.closeAll();
  const next = harness(repo, fakeAgents({ write: [] }), 3, undefined, { advance: "auto" }, offline, [], workflow);
  await next.engine.resume();
  await next.reach("T1", "needs-you");
  const before = await next.specCard("T1");
  await next.engine.switchLifecycle("T1", "two");
  await until(() => next.cards.some((c) => c.id.startsWith("T1-spec-") && c.id !== before));
  expect(await next.store.load("T1")).toMatchObject({
    stage: "spec",
    status: "needs-you",
    lifecycleName: "two",
    reviewSpec: true,
  });
  const { copy } = await next.engine.recreateTask("T1", "fresh");
  await next.specCard(copy.id);
  expect(await next.store.load(copy.id)).toMatchObject({ stage: "spec", status: "needs-you", reviewSpec: true });
});
