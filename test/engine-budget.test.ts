// Tokens counted, and the task and run budgets.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { MAX_ROUNDS, type StartAgent } from "../src/tasks/engine.ts";
import { spent } from "../src/tasks/store.ts";
import { setUpEngine, until, tempRepo, fakeAgents, harness } from "./fixtures/engine.ts";

setUpEngine();

test("with a task budget, an agent that reports no usage gets one notice across its turns", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ["src/a.ts"] }), 3, { tokensPerTask: 1_000_000 });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect(h.notices.filter((n) => n.includes("no token usage"))).toEqual([
    "claude reports no token usage, so its tokens aren't counted and budgets can't stop it.",
  ]);
});

test("with no budget, or with usage reported, there's no notice about tokens", async () => {
  for (const [tokens, budget] of [
    [0, {}],
    [5, { tokensPerTask: 1_000_000 }],
  ] as const) {
    const base = fakeAgents({ write: ["src/a.ts"] });
    const agents: StartAgent = async (o) => {
      const s = await base(o);
      return {
        ...s,
        async prompt(text: string) {
          if (tokens) o.onEvent({ kind: "tokens", input: tokens, output: 1, cacheRead: 0, cacheWrite: 0 });
          await s.prompt(text);
        },
      };
    };
    const h = harness(await tempRepo(), agents, 3, budget);
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    await h.reach("T1", "done");
    expect(h.notices.filter((n) => n.includes("no token usage"))).toEqual([]);
  }
});

test("tokens are recorded per step: input, cache writes and output count, cache reads are kept apart", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 100 }), 3, {});
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  const saved = await h.store.load(t.id);
  expect(saved?.tokens?.build).toEqual({ input: 100, output: 10, cacheRead: 5000, cacheWrite: 1000 });
  expect(saved?.tokens?.review).toEqual({ input: 200, output: 20, cacheRead: 10000, cacheWrite: 2000 });
  expect(Object.keys(saved!.models!).sort()).toEqual(["build", "review", "spec"]);
  expect(spent(saved!)).toBe(3330);
});

test("a spec flow and a build that count tokens for one task at once lose none and count none twice", async () => {
  const inner = fakeAgents({ write: ["a.txt"] });
  const tokens = (input: number) => ({ kind: "tokens", input, output: 0, cacheRead: 0, cacheWrite: 0 }) as const;
  const building = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  let late: (input: number) => void = () => {};
  const h = harness(
    await tempRepo(),
    async (o) => {
      const s = await inner(o);
      return {
        ...s,
        async prompt(text: string) {
          if (o.instructions?.includes("You are a spec agent")) {
            late = (input) => o.onEvent(tokens(input));
            late(100);
          } else if (o.instructions?.includes("You are a worker")) {
            o.onEvent(tokens(7));
            building.resolve();
            await go.promise;
            o.onEvent(tokens(20));
          }
          await s.prompt(text);
        },
      };
    },
    3,
    {},
    { advance: "auto" },
  );
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["a.txt"] });
  await building.promise;
  // The spec agent reports the end of its turn while the build has its own copy of the task.
  late(30);
  go.resolve();
  // Done, not review: the review can pass before a poll sees it.
  await h.reach("T1", "done");
  const saved = (await h.store.load("T1"))!;
  expect([saved.tokens!.spec!.input, saved.tokens!.build!.input]).toEqual([130, 27]);
});

test("saved orchestrator tokens count toward the run budget and Engine.usage()", async () => {
  const repo = await tempRepo();
  // The agent reports tokens, so only the saved orchestrator total can be what stops the task.
  const inner = fakeAgents({ write: ["a.txt"], tokens: 100 });
  const starts: string[] = [];
  const agents: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a spec agent")) starts.push(o.role ?? "?");
    return inner(o);
  };
  const h = harness(repo, agents, 3, { totalTokens: 1000 });
  await h.store.addOrchestratorTokens({ input: 700, output: 200, cacheRead: 99_999, cacheWrite: 100 });
  expect((await h.engine.usage()).tokens).toBe(1000);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await until(() => h.notices.some((n) => n.includes("run's token budget")));
  // pump runs one pass at a time, so this resolves once the pass that refused to start the task is over.
  await h.engine.pump();
  expect(starts).toEqual([]);
  expect(h.tasks.get(t.id)?.status).toBe("queued");
  expect(h.tasks.get(t.id)?.note).toContain("run's token budget");
  expect(spent((await h.store.load(t.id))!)).toBe(0);
});

test("the run count starts from the budget reset's baseline, never below zero", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, { totalTokens: 1000 });
  h.store.addOrchestratorTokens({ input: 1500, output: 0, cacheRead: 0 });
  h.store.saveBaseline(1200);
  expect((await h.engine.usage()).tokens).toBe(300);
  h.store.saveBaseline(9999);
  expect((await h.engine.usage()).tokens).toBe(0);
  await Bun.write(join(repo, ".orbit/state/budget.json"), "{ nope");
  expect((await h.engine.usage()).tokens).toBe(1500);
  // Over the budget in total, under it above the baseline: work starts.
  h.store.saveBaseline(1500);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(h.notices.some((n) => n.includes("run's token budget"))).toBe(false);
});

test("a task that hits its token budget is blocked, with a message in the Inbox", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 600 }), 3, { tokensPerTask: 500 });
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)?.note).toContain("budget");
  expect(h.cards.at(-1)?.title).toContain("blocked");
  // Retrying without raising the budget blocks it again, before any new work. Nothing changed, so it isn't announced twice.
  const n = h.cards.length;
  const told = h.updates.length;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "blocked");
  await h.engine.pump();
  expect(h.cards.length).toBe(n);
  expect(h.updates.length).toBe(told);
  expect(h.tasks.get(t.id)?.status).toBe("blocked");
});

test("a retry after a budget block in review resumes at review without re-running implement", async () => {
  const repo = await tempRepo();
  const budget: { tokensPerTask?: number } = { tokensPerTask: 2500 };
  const inner = fakeAgents({ write: ["a.txt"], tokens: 600 });
  const started: string[] = [];
  const agents: StartAgent = async (o) => {
    started.push(o.role ?? "?");
    return inner(o);
  };
  const h = harness(repo, agents, 3, budget);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)).toMatchObject({ stage: "review", step: "review" });
  expect(started.filter((r) => r === "implement")).toHaveLength(1);
  budget.tokensPerTask = 100_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "done");
  expect(started.filter((r) => r === "implement")).toHaveLength(1);
});

test("a budget block in review waits for the other reviewer, so its late turn can't undo a retry", async () => {
  const repo = await tempRepo();
  const budget: { tokensPerTask?: number } = { tokensPerTask: 2500 };
  const inner = fakeAgents({ write: ["a.txt"], tokens: 600 });
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let reviewing = 0;
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    // The second reviewer is still mid-turn when the first one's turn spends the budget.
    return o.role === "review" && ++reviewing === 2
      ? {
          ...s,
          prompt: async (text: string) => {
            await hold;
            await s.prompt(text);
          },
        }
      : s;
  };
  const h = harness(repo, agents, 3, budget);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await until(() => (h.tasks.get(t.id)?.tokens?.review?.input ?? 0) > 0);
  // The second reviewer has started, so the block is held back by it. The grace is for what must not happen.
  await until(() => reviewing === 2);
  await Bun.sleep(200);
  expect(h.tasks.get(t.id)?.status).toBe("working");
  release();
  await h.reach(t.id, "blocked");
  budget.tokensPerTask = 100_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "done");
});

test("a config that fails to parse keeps the last good budgets and posts one notice naming the file", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }));
  const config = join(repo, ".orbit/config.json");
  await Bun.write(config, JSON.stringify({ budget: { totalTokens: 777 } }));
  expect((await h.engine.usage()).budget).toBe(777);
  await Bun.write(config, "{ budget: ");
  expect((await h.engine.usage()).budget).toBe(777);
  expect((await h.engine.usage()).budget).toBe(777);
  const posted = h.notices.filter((n) => n.includes(".orbit/config.json"));
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain("JSON");
  // Once it parses again, the file is picked up.
  await Bun.write(config, JSON.stringify({ budget: { totalTokens: 888 } }));
  expect((await h.engine.usage()).budget).toBe(888);
});

test("a run that hits its token budget starts no new work", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 600 }), 3, { totalTokens: 500 });
  const a = await h.engine.createTask({ title: "A", brief: "a", owned: ["a"] });
  const b = await h.engine.createTask({ title: "B", brief: "b", owned: ["b"] });
  await h.engine.decide(await h.specCard(a.id), "approve");
  await until(() => (h.tasks.get(a.id)?.tokens?.build?.input ?? 0) > 0);
  await h.engine.decide(await h.specCard(b.id), "approve");
  await until(() => h.tasks.get(b.id)?.note?.includes("budget") === true);
  await h.engine.pump();
  expect(h.tasks.get(b.id)?.status).toBe("queued");
  expect(h.tasks.get(b.id)?.note).toContain("budget");
  expect(h.notices.some((n) => n.includes("token budget"))).toBe(true);
});

test("a task that has spent exactly budget.tokensPerTask tokens blocks with the budget note, and one token under doesn't", async () => {
  for (const [spentTokens, blocks] of [
    [1000, true],
    [999, false],
  ] as const) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, { tokensPerTask: 1000 });
    await h.store.save({
      id: "T1",
      title: "a",
      stage: "build",
      status: "queued",
      owned: ["a.txt"],
      tokens: { build: { input: spentTokens, output: 0, cacheRead: 0, cacheWrite: 0 } },
    });
    await h.engine.pump();
    if (blocks) {
      expect(h.tasks.get("T1")?.status).toBe("blocked");
      expect(h.tasks.get("T1")?.note).toContain("its budget is");
    } else {
      expect(h.tasks.get("T1")?.note ?? "").not.toContain("budget");
      expect(h.tasks.get("T1")?.status).not.toBe("blocked");
    }
  }
});

test("a task blocked at the round cap gets fresh rounds on retry: 2 fix prompts and a fresh review", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  let reviews = 0;
  // Each turn counts 1011 tokens. The budget runs out on the third review, after both fix rounds.
  const budget: { tokensPerTask?: number } = { tokensPerTask: 8500 };
  const inner = fakeAgents({
    write: (p) => {
      prompts.push(p);
      return ["src/a.ts"];
    },
    verdict: "changes",
    tokens: 1,
  });
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    return o.instructions?.includes("You are a reviewer")
      ? {
          ...s,
          prompt: (t: string) => {
            reviews++;
            return s.prompt(t);
          },
        }
      : s;
  };
  const h = harness(repo, agents, 3, budget);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const fixes = () => prompts.filter((p) => p.includes("The reviewers asked for changes")).length;
  await h.reach("T1", "blocked");
  expect(fixes()).toBe(MAX_ROUNDS);
  expect((await h.store.load("T1"))!.rounds).toBe(MAX_ROUNDS);
  const before = reviews;
  budget.tokensPerTask = 1_000_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  // Retry resets rounds, so the reviewers' next "changes" gets 2 more fix prompts, not an instant cap.
  await until(() => fixes() === 2 * MAX_ROUNDS);
  expect(reviews).toBeGreaterThan(before);
  await until(() => h.cards.some((c) => c.id.includes("-review-")));
  expect(fixes()).toBe(2 * MAX_ROUNDS);
});
