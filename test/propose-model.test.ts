// A model the user names in the chat, for one worker or reviewer of a task (ADR 0080): what's asked, what's refused, what waits and what a yes does.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { roleRefusal, useAddedAgents } from "../src/agents/registry.ts";
import { agentOffers } from "../src/orchestrator/models.ts";
import type { Stage } from "../src/config/lifecycle.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { createServer } from "../src/mcp/server.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { parseAsk, pendingPick, savePendingPick } from "../src/tasks/model-pick.ts";
import { runIsIdle } from "../src/tasks/moves.ts";
import { TaskStore, reviewerKey, type Task } from "../src/tasks/store.ts";
import {
  agents,
  base,
  engineOn,
  failing,
  HAIKU,
  make,
  OPUS,
  tempRepo,
  until,
  WORKER,
} from "./fixtures/change-model.ts";
import { agent, supervisor, orchestratorSession } from "./fixtures/orchestrator.ts";
import { until as untilHeld, two } from "./fixtures/merge-rebase.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

const list = (values: string[]) => values.map((value) => ({ value, name: value[0]!.toUpperCase() + value.slice(1) }));
type Harness = ReturnType<typeof engineOn>;
/** An engine that can read what each agent offers. */
function on(repo: string, a: ReturnType<typeof agents>, workflow: Partial<Workflow> = {}, workers = 3) {
  const h = engineOn(repo, a, workflow, workers);
  h.engine.offers = async (kind) =>
    kind === "codex"
      ? { models: list(["gpt-5"]), efforts: list(["medium", "high"]) }
      : { models: list(["opus", "sonnet", "haiku"]), efforts: list(["low", "medium", "high"]) };
  return h;
}
/** Answers the plan question as the chat does: it closes, then what waits on it is settled. */
const answer = async (h: Harness, text: string) => {
  const q = h.engine.planAnswered()!;
  return await h.engine.settlePick(q.id, text);
};
const create = (h: Harness, modelPick?: object) =>
  h.tool("create_task", {
    title: "Add a",
    brief: "Make a",
    owned: ["a.txt"],
    summary: "Adds a",
    ...(modelPick ? { modelPick } : {}),
  });
const worker = { role: "worker", agent: "claude", model: "opus" };
const saved = (h: Harness, id = "T1") => h.store.current(id)!;
const waits = (h: Harness, id = "T1") => until(() => saved(h, id)?.status === "queued" && saved(h, id).waitsForPick);
const WAITS = "Waiting for your answer in the chat about the worker's model.";

test("a pick for an open task asks one question, changes nothing by itself, and a yes switches the running session", async () => {
  const a = agents(),
    h = on(await tempRepo(), a);
  await make(h);
  const w = await a.turn("worker");
  const said = await h.tool("propose_model", {
    id: "T1",
    role: "worker",
    agent: "Claude",
    model: "Opus",
    effort: "high",
  });
  expect(said.refused).toBe(false);
  expect(h.asked.map((q) => q.text)).toEqual([
    "T1 (Add a): run the worker on Claude opus at high effort, for this task only?\nIt takes the place of Claude sonnet at medium effort.\na) Yes, use it\nb) No, leave the model as it is",
  ]);
  expect([w.set, h.picks(), h.store.models("T1").picks]).toEqual([[], [], undefined]);
  // One plan question is open at a time.
  expect(
    (await h.tool("propose_model", { id: "T1", role: "reviewer", name: "claude/opus", agent: "codex", model: "gpt-5" }))
      .text,
  ).toContain("already an open plan question");

  expect(await answer(h, "yes")).toBe("Orbit changed a model on T1: the worker runs Claude opus at high effort now.");
  expect([w.set, w.closed]).toEqual([["model=opus", "effort=high"], false]);
  expect(h.picks()).toEqual(["the worker runs Claude opus at high effort now."]);
  // The answer's own turn tells the orchestrator.
  expect(h.updates.filter((u) => u.includes("changed a model"))).toEqual([]);
  expect(pendingPick(h.store.repo)).toBeUndefined();
});

test("the question names an earlier pick that still waits, and an effort left out stays as it is", async () => {
  const a = agents(),
    h = on(await tempRepo(), a);
  await make(h);
  await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await h.tool("propose_model", { id: "T1", ...worker });
  expect(h.asked[0]!.text).toContain(
    "run the worker on Claude opus at medium effort, for this task only?\nIt takes the place of Claude sonnet at medium effort (Codex gpt-5 from its next session).",
  );
});

test("create_task asks as it creates, the worker waits with no worker place, and after a yes its first session runs the pick", async () => {
  const a = agents(),
    h = on(await tempRepo(), a, {}, 1);
  const said = await create(h, worker);
  expect(said.text).toContain("Created T1.");
  expect(said.text).toContain("asked the user to confirm the model");
  expect(h.asked[0]!.text).toStartWith("T1 (Add a): run the worker on Claude opus at medium effort");
  await waits(h);
  expect(saved(h)).toMatchObject({ stage: "build", note: WAITS });
  expect((await h.tool("list_tasks", {})).text).toContain(WAITS);
  // It holds up neither the only worker nor the paths it shares.
  await make(h, "Add b");
  expect((await a.turn("worker")).o.task).toBe("T2");
  expect(a.of("worker")).toHaveLength(1);
  a.end(a.of("worker")[0]!, new Error("stop"));
  await until(() => saved(h, "T2").status === "blocked");
  // A task that only the user can start leaves the run idle.
  expect(runIsIdle([saved(h)])).toBe(true);

  expect(await answer(h, "a")).toBe(
    "Orbit changed a model on T1: the worker runs Claude opus at medium effort from its next session.",
  );
  const w = await a.turn("worker", 2);
  expect(w.o).toMatchObject({ task: "T1", model: "opus", effort: "medium" });
  expect(w.prompts[0]).toContain("SPEC DRAFT");
  expect(w.prompts[0]).not.toContain("ran out of quota");
  expect(saved(h).waitsForPick).toBeUndefined();
});

for (const how of ["no", "b", "a, but only for the tests", "maybe later", "", "close_question"])
  test(`${how ? `"${how}"` : "a dismissal"} leaves the model as it was, and the task goes on`, async () => {
    const a = agents(),
      h = on(await tempRepo(), a);
    await create(h, worker);
    await waits(h);
    const said =
      how === "close_question"
        ? (await h.tool("close_question", { reason: "You changed your mind" })).text
        : await answer(h, how);
    expect(said).toContain("Orbit changed no model on T1: the worker stays on Claude sonnet at medium effort.");
    expect((await a.turn("worker")).o.model).toBe("sonnet");
    expect([h.store.models("T1").picks, h.picks(), pendingPick(h.store.repo)]).toEqual([undefined, [], undefined]);
  });

test("a reviewer that's asked about waits, the other one reviews, and its verdict stands after a full restart", async () => {
  const repo = await tempRepo();
  const a = agents(),
    h = on(repo, a, {}, 1);
  await make(h);
  const w = await a.turn("worker");
  await h.tool("propose_model", { id: "T1", role: "reviewer", name: "claude/opus", agent: "codex", model: "gpt-5" });
  // The running worker isn't the one asked about.
  await a.build(w);
  await a.judge(await a.turn("claude/haiku"));
  await waits(h);
  expect(saved(h)).toMatchObject({
    stage: "review",
    note: "Waiting for your answer in the chat about reviewer claude/opus's model.",
  });
  expect(a.of("claude/opus")).toHaveLength(0);
  await h.engine.pump();
  h.engine.closeAll();

  const b = agents(),
    next = on(repo, b, {}, 1);
  await next.engine.resume();
  expect(next.asked).toHaveLength(1);
  await next.engine.pump();
  expect([saved(next).status, b.all]).toEqual(["queued", []]);
  await answer(next, "yes");
  const reviewer = await b.turn("claude/opus");
  expect(reviewer.o).toMatchObject({ agent: "codex", model: "gpt-5" });
  await b.judge(reviewer);
  await until(() => saved(next).stage === "merge");
  expect(b.all).toHaveLength(1);
  expect(
    JSON.parse((await next.store.read("T1", "review.json"))!).map((v: { reviewer: string }) => v.reviewer),
  ).toEqual(["claude/opus", "claude/haiku"]);
  expect(saved(next).reviews).toBe(1);
});

test("a single reviewer that's asked about is waited for before the review takes a place", async () => {
  const a = agents(),
    h = on(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }] });
  await make(h);
  const w = await a.turn("worker");
  await h.tool("propose_model", { id: "T1", role: "reviewer", agent: "claude", model: "haiku" });
  await a.build(w);
  await waits(h);
  await answer(h, "no");
  expect((await a.turn("claude/opus")).o.model).toBe("opus");
  expect(a.of("claude/opus")).toHaveLength(1);
});

test("a running worker's session carries on through a fix round while the question is open", async () => {
  const a = agents(),
    h = on(await tempRepo(), a, failing);
  await make(h);
  const w = await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await h.tool("propose_model", { id: "T1", ...worker });
  await a.build(w);
  // Even an earlier pick that waits starts no session now.
  await until(() => w.prompts.length === 2);
  expect(a.of("worker")).toHaveLength(1);
});

for (const yes of [true, false])
  test(`a fix round that would escalate waits for the answer, then a ${yes ? "yes runs the pick" : "no escalates"} with the same findings and no extra round`, async () => {
    const a = agents(),
      h = on(await tempRepo(), a, {
        ...failing,
        implement: { ...base.implement, escalate: { agent: "claude", model: "opus", effort: "high" } },
      });
    await make(h);
    const w = await a.turn("worker");
    await h.tool("propose_model", { id: "T1", role: "worker", agent: "codex", model: "gpt-5" });
    await a.build(w);
    await waits(h);
    expect(saved(h).rounds).toBe(1);
    await answer(h, yes ? "yes" : "no");
    const next = await a.turn("worker", 2);
    expect(next.o).toMatchObject(yes ? { agent: "codex", model: "gpt-5" } : { agent: "claude", model: "opus" });
    expect(next.prompts[0]).toContain("Orbit's checks failed");
    expect(saved(h).rounds).toBe(1);
  });

test("the question survives a reload, where the running session is taken over and a yes switches it", async () => {
  const repo = await tempRepo();
  const a = agents(),
    old = on(repo, a);
  await make(old);
  const w = await a.turn("worker");
  await old.tool("propose_model", { id: "T1", ...worker });
  await old.engine.handOver();
  await old.engine.park();
  const next = on(repo, a);
  await next.engine.resume(a.live(next.engine));
  expect(next.asked.map((q) => q.text)).toEqual(old.asked.map((q) => q.text));
  expect(await answer(next, "yes")).toContain("runs Claude opus at medium effort now.");
  expect([w.closed, w.set]).toEqual([false, ["model=opus"]]);
});

test("a task that waits for the answer still waits after a reload, and a yes then runs the pick", async () => {
  const repo = await tempRepo();
  const a = agents(),
    old = on(repo, a);
  await create(old, worker);
  await waits(old);
  await old.engine.handOver();
  await old.engine.park();
  const next = on(repo, a);
  await next.engine.resume(a.live(next.engine));
  await next.engine.pump();
  expect(saved(next)).toMatchObject({ status: "queued", waitsForPick: true, note: WAITS });
  expect(a.of("worker")).toHaveLength(0);
  await answer(next, "yes");
  expect((await a.turn("worker")).o.model).toBe("opus");
});

for (const how of ["restarts", "cancels the restart"] as const)
  test(`a yes while a restart waits is kept, and applied once Orbit ${how}`, async () => {
    const repo = await tempRepo();
    const a = agents(),
      old = on(repo, a);
    await create(old, worker);
    await waits(old);
    await old.engine.drain();
    expect(await answer(old, "yes")).toBe("Orbit is restarting. It changes the worker's model on T1 after that.");
    expect(old.store.models("T1").picks).toBeUndefined();
    expect((await old.tool("propose_model", { id: "T1", ...worker })).text).toContain(
      "still making the last model change",
    );
    if (how === "restarts") old.engine.closeAll();
    const b = how === "restarts" ? agents() : a,
      next = how === "restarts" ? on(repo, b) : old;
    if (how === "restarts") await next.engine.resume();
    else await old.engine.undrain();
    const w = await b.turn("worker");
    expect(w.o.model).toBe("opus");
    const line = "Orbit changed a model on T1: the worker runs Claude opus at medium effort from its next session.";
    expect([next.notices.filter((n) => n === line), next.updates.filter((n) => n === line)]).toEqual([[line], [line]]);
    expect(b.of("worker")).toHaveLength(1);
  });

const stages: Stage[] = [
  { kind: "spec", name: "spec", ...base.spec },
  { kind: "build", name: "api", agent: "claude", model: "sonnet", checks: [], advance: "auto" },
  { kind: "build", name: "ui", agent: "claude", model: "haiku", checks: [], advance: "auto" },
  {
    kind: "review",
    name: "security",
    reviewers: [{ agent: "claude", model: "opus" }],
    maxReviews: 3,
    checks: [],
    advance: "auto",
  },
  {
    kind: "review",
    name: "code",
    reviewers: [{ agent: "claude", model: "opus" }],
    maxReviews: 3,
    checks: [],
    advance: "auto",
  },
  { kind: "merge", name: "merge", policy: base.merge },
];

test("only the build stage that's asked about waits, and a yes after its work has finished changes nothing and says why", async () => {
  const a = agents(),
    h = on(await tempRepo(), a, { lifecycle: stages });
  await make(h);
  const api = await a.turn("worker");
  expect((await h.tool("propose_model", { id: "T1", role: "worker", agent: "claude", model: "opus" })).text).toContain(
    "Its workers are: api, ui.",
  );
  await h.tool("propose_model", { id: "T1", role: "worker", name: "api", agent: "claude", model: "opus" });
  await a.build(api);
  const ui = await a.turn("worker", 2);
  expect(ui.o.model).toBe("haiku");
  expect(await answer(h, "yes")).toBe(
    "Orbit changed no model on T1. T1 has finished its api stage, so the api worker can't change.",
  );
  expect([h.picks(), h.store.models("T1").picks]).toEqual([[], undefined]);
  expect(
    (await h.tool("propose_model", { id: "T1", role: "worker", name: "api", agent: "claude", model: "opus" })).text,
  ).toBe("The api worker on T1 has no work left, so its model can't change.");

  // A reviewer goes by its full name, or by its stage.
  expect(
    (
      await h.tool("propose_model", {
        id: "T1",
        role: "reviewer",
        name: "claude/opus",
        agent: "claude",
        model: "haiku",
      })
    ).text,
  ).toContain("it isn't clear which one");
  expect(
    (await h.tool("propose_model", { id: "T1", role: "reviewer", name: "code", agent: "claude", model: "haiku" }))
      .refused,
  ).toBe(false);
  expect(pendingPick(h.store.repo)!.key).toBe(reviewerKey("code", "code:claude/opus"));
});

const refusals: [string, object, string][] = [
  [
    "an agent that can't take the role",
    { ...worker, agent: "antigravity", model: "x" },
    roleRefusal("antigravity", "implement")!,
  ],
  ["an agent with no guard", { ...worker, agent: "gemini", model: "x" }, "Gemini can't be kept in bounds"],
  ["an agent Orbit doesn't run", { ...worker, agent: "aider" }, 'Orbit doesn\'t run the agent "aider".'],
  [
    "a model the agent doesn't offer",
    { ...worker, model: "gpt-5" },
    'Claude doesn\'t offer the model "gpt-5". It offers: opus (Opus), sonnet (Sonnet), haiku (Haiku).',
  ],
  [
    "an effort the agent doesn't offer",
    { ...worker, effort: "extreme" },
    'Claude doesn\'t offer the effort "extreme".',
  ],
  ["a reviewer with no name", { ...worker, role: "reviewer" }, "Its reviewers are: claude/opus, claude/haiku."],
  [
    "a reviewer that isn't there",
    { ...worker, role: "reviewer", name: "claude/sonnet" },
    'has no reviewer called "claude/sonnet"',
  ],
  ["another role", { ...worker, role: "spec" }, "role must be worker or reviewer"],
  [
    "the model it runs already",
    { ...worker, model: "sonnet" },
    "The worker runs Claude sonnet at medium effort already",
  ],
];
for (const [what, pick, why] of refusals)
  test(`${what} is refused with why before anyone is asked, and create_task then creates no task`, async () => {
    const a = agents(),
      h = on(await tempRepo(), a);
    const created = await create(h, pick);
    expect(created.refused).toBe(true);
    expect(created.text).toContain(why);
    expect(await h.store.list()).toEqual([]);
    await make(h);
    await a.turn("worker");
    // The refusal used up no task ID.
    const id = (await h.store.list())[0]!.id;
    expect(id).toBe("T1");
    const proposed = await h.tool("propose_model", { id, ...pick });
    expect(proposed.refused).toBe(true);
    expect(proposed.text).toContain(why);
    expect([h.asked, pendingPick(h.store.repo), h.store.planQuestion()]).toEqual([[], undefined, undefined]);
  });

test("an agent whose models can't be read is refused with why, and creates no task", async () => {
  const a = agents(),
    h = on(await tempRepo(), a);
  h.engine.offers = async () => ({ reason: "Orbit couldn't read Claude's models: not logged in" });
  const said = await create(h, worker);
  expect([said.refused, said.text.includes("not logged in"), h.asked, await h.store.list()]).toEqual([
    true,
    true,
    [],
    [],
  ]);
});

test("a question that opens while Orbit reads what the agent offers refuses create_task, and uses up no task ID", async () => {
  const a = agents(),
    h = on(await tempRepo(), a),
    offers = h.engine.offers!;
  h.engine.offers = async (...args) => {
    h.engine.askPlan("Which one?", ["This", "That"]);
    return offers(...args);
  };
  expect((await create(h, worker)).text).toContain("already an open plan question");
  expect([await h.store.list(), pendingPick(h.store.repo)]).toEqual([[], undefined]);
  h.engine.planAnswered();
  expect((await create(h)).text).toContain("Created T1.");
});

test("an added agent is found in any letter case, and keeps its own name in the pick", () => {
  useAddedAgents([{ name: "My-Agent", command: ["my-agent"] }]);
  try {
    for (const agent of ["My-Agent", "my-agent", " MY-AGENT "])
      expect(parseAsk({ role: "reviewer", agent, model: "x" }).agent).toBe("My-Agent");
    expect(() => parseAsk({ role: "reviewer", agent: "My-Other", model: "x" })).toThrow(
      'Orbit doesn\'t run the agent "My-Other". It runs claude, codex, gemini, antigravity, My-Agent.',
    );
  } finally {
    useAddedAgents([]);
  }
});

test("an open plan question refuses a pick, on create_task too, and so does a task that's done or missing", async () => {
  const a = agents(),
    h = on(await tempRepo(), a);
  h.engine.askPlan("Which one?", ["This", "That"]);
  expect((await create(h, worker)).text).toContain("already an open plan question");
  expect(await h.store.list()).toEqual([]);
  h.engine.planAnswered();
  expect((await h.tool("propose_model", { id: "T9", ...worker })).text).toContain("There's no task T9.");
  await h.store.save({ id: "T1", title: "x", stage: "merge", status: "done", owned: [] });
  expect((await h.tool("propose_model", { id: "T1", ...worker })).text).toBe("T1 is done, so its models can't change.");
});

test("what an agent offers is what the picker lists: its models and efforts by name, or why there are none", async () => {
  const model = {
    id: "model",
    category: "model",
    current: "a",
    values: ["a"],
    choices: [{ value: "a", name: "Model A" }],
  };
  expect(await agentOffers("claude", "/", [model])).toEqual({ models: [{ value: "a", name: "Model A" }], efforts: [] });
  expect(await agentOffers("codex", "/", undefined, async () => ({ images: false, options: [] }))).toEqual({
    reason: "Codex offers no models to pick.",
  });
  expect(
    await agentOffers("codex", "/", undefined, async () => {
      throw new Error("not logged in");
    }),
  ).toEqual({ reason: "Orbit couldn't read Codex's models: not logged in" });
});

test("your message to a stopped task's worker waits for the answer, and doesn't restart the task", async () => {
  const repo = await tempRepo();
  const a = agents(),
    old = on(repo, a);
  await make(old);
  a.end(await a.turn("worker"), new Error("broken"));
  await until(() => saved(old).status === "blocked");
  old.engine.closeAll();
  const b = agents(),
    h = on(repo, b);
  await h.engine.resume();
  await h.tool("propose_model", { id: "T1", ...worker });
  await h.engine.messageWorker("T1", "Use tabs");
  await Bun.sleep(100);
  expect([saved(h).status, b.all]).toEqual(["blocked", []]);
  await answer(h, "yes");
  const w = await b.turn("worker");
  expect(w.o.model).toBe("opus");
  expect(w.prompts[0]).toContain("Use tabs");
});

test("a worker that a merge conflict needs waits at merge for the answer, then the merge goes on", async () => {
  const t = await two(["CONFLICTING", "MERGEABLE"]);
  const store = new TaskStore(t.repo);
  t.engine.askPlan("T2: run the worker on another model?", ["Yes, use it", "No, leave the model as it is"]);
  const question = store.planQuestion()!.id;
  savePendingPick(t.repo, {
    question,
    task: "T2",
    key: WORKER,
    who: "the worker",
    was: "Claude",
    pick: { agent: "claude", model: "opus" },
  });
  // As after a restart, when no worker's session is left.
  (t.engine as unknown as { finish(id: string): void }).finish("T2");
  const before = t.prompts.length;
  await t.engine.decide(t.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
  await untilHeld(() => t.tasks.get("T2")?.waitsForPick === true);
  expect(t.tasks.get("T2")).toMatchObject({ stage: "merge", status: "queued", note: WAITS });
  expect(t.prompts).toHaveLength(before);
  t.engine.planAnswered();
  expect(await t.engine.settlePick(question, "yes")).toContain(
    "Orbit changed no model on T2. T2 has finished its build stage",
  );
  await untilHeld(() => t.tasks.get("T2")?.status === "needs-you");
  expect(t.prompts.length).toBeGreaterThan(before);
});

// Through the chat, as the user answers it.

async function chatting(autonomy: string, sup?: ReturnType<typeof supervisor>, dir?: string) {
  const at = dir ?? tempDir("orbit-propose-");
  if (!dir) {
    await initRepo(at);
    mkdirSync(join(at, ".orbit"), { recursive: true });
    writeFileSync(join(at, ".orbit/config.json"), JSON.stringify({ autonomy }));
    const task: Task = {
      id: "T1",
      title: "Add a",
      stage: "spec",
      status: "needs-you",
      owned: ["a.txt"],
      lifecycle: defaultWorkflow.lifecycle,
    };
    await new TaskStore(at).save(task);
  }
  const chat = agent();
  const r = await startRuntime({
    cwd: at,
    demo: false,
    home: at,
    ...(sup ? { supervisor: sup.client } : { agents: { orchestrator: async () => chat.session } }),
    probe: async () => ({
      images: false,
      options: [
        { id: "model", category: "model", current: "opus", values: ["opus", "sonnet"] },
        { id: "effort", current: "low", values: ["low", "high"] },
      ],
    }),
  });
  running.push(r);
  await Promise.all([r.ready, r.restored]);
  r.engine.skillRules = () => [];
  r.engine.modelRules = () => [];
  r.engine.pluginRules = () => [];
  const server = createServer(r.engine, new TaskStore(at), "all", undefined, at);
  const propose = async () =>
    (
      (await server.respond({
        id: 1,
        method: "tools/call",
        params: {
          name: "propose_model",
          arguments: { id: "T1", role: "worker", agent: "claude", model: "sonnet", effort: "high" },
        },
      })) as any
    ).result;
  const picks = () => new TaskStore(at).models("T1").picks;
  const notices = () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  return { at, r, chat, propose, picks, notices };
}

for (const level of ["hands-on", "balanced", "hands-off"])
  test(`at ${level}, only the user's own yes applies it, and the chat and the orchestrator hear what Orbit did`, async () => {
    const t = await chatting(level);
    expect((await t.propose()).isError).toBeUndefined();
    expect(t.r.model.state.plan!.text).toContain("run the worker on Claude sonnet at high effort");
    expect(t.picks()).toBeUndefined();
    void t.r.say("yes");
    await until(() => t.chat.prompts.length === 1);
    const line = "Orbit changed a model on T1: the worker runs Claude sonnet at high effort from its next session.";
    expect(t.picks()).toEqual({ [WORKER]: { agent: "claude", model: "sonnet", effort: "high" } });
    expect(t.chat.prompts[0]).toContain(`[Orbit] ${line}`);
    expect(t.notices()).toContain(line);
    t.chat.end();
  });

test("Dismiss question leaves the model, and a question that's open comes back after a reload with its pick", async () => {
  const t = await chatting("balanced");
  await t.propose();
  t.r.dismissQuestion();
  expect([t.picks(), pendingPick(t.at), t.r.model.state.plan]).toEqual([undefined, undefined, undefined]);
  await t.propose();
  t.r.stop();

  const sup = supervisor([orchestratorSession]);
  const again = await chatting("balanced", sup, t.at);
  await until(() => again.r.model.state.plan);
  void again.r.say("a");
  await until(() => sup.prompts.length === 1);
  expect(again.picks()).toMatchObject({ [WORKER]: { model: "sonnet" } });
  expect(sup.prompts[0]).toContain("[Orbit] Orbit changed a model on T1");
});
