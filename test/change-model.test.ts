// Changing the model of one of a task's workers or reviewers (changeModel): what's listed, when a pick takes over, and what survives.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Card, type LiveSession, type OpenAgent, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, reviewerKey, workerKey, type Task } from "../src/tasks/store.ts";
import { defaultSettings, defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Stage } from "../src/config/lifecycle.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import type { OfferedOption } from "../src/acp/session.ts";
import { taskAgent } from "../src/runtime.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { quickGit } from "./repo.ts";

setDefaultTimeout(30_000);
skipOriginCheck();
quickGit();
const until = async (f: () => unknown, ms = 10_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(10); expect(f()).toBeTruthy(); };
const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });
const offline = async (): Promise<never> => { throw new Error("offline"); };
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

type Fake = { o: StageSessionOptions; meta: SessionMeta; prompts: string[]; set: string[]; closed: boolean; options: OfferedOption[]; running?: PromiseWithResolvers<void> };
/** none: no session can change an option. effort: changing the effort fails. stuck: so does putting the model back. */
type Mode = "all" | "none" | "effort" | "stuck";

/** Agents whose turns run until the test ends them. Specs hand in at once. The sessions outlive an engine, as a supervisor's do. */
function agents(mode: Mode = "all") {
  const all: Fake[] = [];
  const session = (h: Fake) => ({
    get options() { return h.options; },
    ...(mode === "none" ? {} : { async setOption(what: "model" | "effort", value: string) {
      h.set.push(`${what}=${value}`);
      if (what === "effort" && (mode === "effort" || mode === "stuck")) throw new Error("no such effort");
      if (mode === "stuck" && h.set.filter((s) => s.startsWith("model=")).length > 1) throw new Error("stuck");
      h.options = h.options.map((x) => (x.id === what ? { ...x, current: value } : x));
    } }),
    async prompt(text: string) {
      h.prompts.push(text);
      if (h.meta.role === "spec") return void (await callTool(h.o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") }));
      return (h.running = Promise.withResolvers<void>()).promise;
    },
    async cancel() {}, close() { h.closed = true; },
    setMeta(meta: SessionMeta) { h.meta = meta; },
  });
  const start: StartAgent = async (o: StageSessionOptions) => {
    const names: Record<string, string> = { opus: "Opus 5.5", sonnet: "Sonnet 5.5", haiku: "Haiku 5.5" };
    const h: Fake = { o, meta: o.meta!, prompts: [], set: [], closed: false, options: o.agent !== "claude" ? [] : [
      { id: "model", category: "model", current: o.model, values: Object.keys(names), choices: Object.entries(names).map(([value, name]) => ({ value, name })) },
      { id: "effort", current: o.effort ?? "medium", values: ["low", "medium", "high"] },
    ] };
    all.push(h);
    return session(h);
  };
  const live = (engine: Engine): LiveSession[] => all.filter((h) => !h.closed).map((h) => ({ meta: h.meta, attach() {
    h.o = { ...h.o, mcp: [{ name: "orbit", url: engine.stages.urlFor(h.meta.grant!.token) }] };
    return { session: session(h), turn: h.running?.promise };
  } }));
  const of = (label: string) => all.filter((h) => h.meta.label === label);
  /** The seat's newest session, once it's the nth and has a turn running. */
  const turn = async (label: string, nth = 1) => { await until(() => of(label).length >= nth && of(label).at(-1)!.running); return of(label).at(-1)!; };
  const end = (h: Fake, error?: Error) => { const t = h.running!; h.running = undefined; if (error) t.reject(error); else t.resolve(); };
  const build = async (h: Fake, text = "x") => { await $`echo ${text} >> a.txt`.cwd(h.o.cwd); await callTool(h.o, "submit_build", { summary: "Done." }); end(h); };
  const judge = async (h: Fake, verdict: "approve" | "changes" = "approve") => { await callTool(h.o, "submit_verdict", verdictArgs(verdict)); end(h); };
  return { all, start, live, of, turn, end, build, judge };
}

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(dir);
  return dir;
}

const base: Workflow = { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, done: { checks: [], criteria: [], docs: [] }, implement: { agent: "claude", model: "sonnet", effort: "medium" }, reviewers: [{ agent: "claude", model: "opus" }, { agent: "claude", model: "haiku" }] };
/** Fails until the worker writes "fixed", and passes on the base commit, so a failure is the task's own. */
const failing = { done: { checks: ["test ! -f a.txt || grep -q fixed a.txt"], criteria: [], docs: [] } };

function engineOn(repo: string, a: ReturnType<typeof agents>, workflow: Partial<Workflow> = {}) {
  const tasks = new Map<string, Task>();
  const thread: string[] = [];
  const cards: Card[] = [];
  const store = new TaskStore(repo);
  const w = withStages({ ...base, ...workflow });
  const engine = new Engine(repo, w, store, a.start, { task: (t) => tasks.set(t.id, JSON.parse(JSON.stringify(t))), card: (c) => cards.push(c), feed: () => {}, notice: () => {}, thread: (id, text) => thread.push(`${id}: ${text}`) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3 }, forge);
  engine.skillRules = () => [];
  engine.modelRules = () => [];
  engine.pluginRules = () => [];
  servers.push(serveMcp(engine, store));
  const list = async (id = "T1") => { const r = await engine.openAgents(id); return "why" in r ? r.why : r.agents; };
  const keys = async (id = "T1") => { const r = await list(id); return typeof r === "string" ? r : r.map((x) => x.key); };
  const one = async (key: string, id = "T1") => ((await list(id)) as OpenAgent[]).find((x) => x.key === key)!;
  const header = () => taskAgent(tasks.get("T1") ?? store.current("T1")!, w, defaultSettings);
  const picks = () => thread.flatMap((l) => l.split("Model changed: ")[1] ?? []);
  return { engine, store, tasks, thread, cards, list, keys, one, header, picks };
}
const make = (h: ReturnType<typeof engineOn>, title = "Add a") => h.engine.createTask({ title, brief: "Make a", owned: ["a.txt"] });
const WORKER = workerKey("build");
const OPUS = reviewerKey("review", "claude/opus"), HAIKU = reviewerKey("review", "claude/haiku");

test("a worker's live session switches in place, mid-turn: no new session, no lost turn, and the header, cost and thread follow", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  const worker = await a.turn("worker");
  expect(h.header()).toBe("claude (sonnet-5.5, medium)");
  expect(await h.keys()).toEqual([WORKER, OPUS, HAIKU]);
  expect((await h.one(WORKER)).now).toEqual({ agent: "claude", model: "sonnet", effort: "medium" });
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus", effort: "high" });
  expect(worker.set).toEqual(["model=opus", "effort=high"]);
  expect(h.picks()).toEqual(["the worker runs Claude opus at high effort now."]);
  expect(h.header()).toBe("claude (opus-5.5, high)");
  expect(h.tasks.get("T1")!.models!.build).toEqual(["claude/sonnet", "claude/opus"]);
  // The wrapped session's options follow the switch, so the next pick starts from them.
  expect((await h.one(WORKER)).now).toEqual({ agent: "claude", model: "opus", effort: "high" });
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus", effort: "low" });
  expect(worker.set.slice(2)).toEqual(["effort=low"]);
  // The turn in hand was never cut off, and its hand-in counts. The flow's own saves keep the pick.
  expect([worker.closed, worker.prompts.length]).toEqual([false, 1]);
  await a.build(worker);
  await a.turn("claude/opus");
  expect(a.of("worker")).toHaveLength(1);
  const saved = (await h.store.load("T1"))!;
  expect(saved.picks).toEqual({ [WORKER]: { agent: "claude", model: "opus", effort: "low" } });
  expect(saved.models!.build).toEqual(["claude/sonnet", "claude/opus"]);
});

for (const mode of ["none", "effort"] as const) test(`a session that ${mode === "none" ? "has no setOption" : "fails to switch"} finishes its turn, and the fix round starts a new one with the spec`, async () => {
  const a = agents(mode), h = engineOn(await tempRepo(), a, failing);
  await make(h);
  const old = await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus", effort: "high" });
  expect(h.picks()).toEqual(["the worker runs Claude opus at high effort from its next session."]);
  // The half-made switch was undone, so the turn in hand stays on the old model.
  if (mode === "effort") expect(old.set).toEqual(["model=opus", "effort=high", "model=sonnet"]);
  expect(old.closed).toBe(false);
  expect(h.header()).toBe("claude (sonnet-5.5, medium)");
  expect((await h.one(WORKER)).next).toEqual({ agent: "claude", model: "opus", effort: "high" });
  expect(h.tasks.get("T1")!.models!.build).toEqual(["claude/sonnet"]);
  await a.build(old);
  const next = await a.turn("worker", 2);
  expect(old.closed).toBe(true);
  expect(next.o).toMatchObject({ agent: "claude", model: "opus", effort: "high" });
  expect(next.prompts[0]).toContain("SPEC DRAFT");
  expect(next.prompts[0]).toContain("You own: a.txt");
  expect(next.prompts[0]).toContain("Orbit's checks failed");
  expect(h.header()).toBe("claude (opus-5.5, high)");
  expect(h.tasks.get("T1")!.models!.build).toEqual(["claude/sonnet", "claude/opus"]);
  // It's the worker from now on: the next round reuses it.
  await a.build(next, "fixed");
  await a.judge(await a.turn("claude/opus"), "changes");
  await a.judge(await a.turn("claude/haiku"));
  await until(() => next.prompts.length === 2);
  expect(a.of("worker")).toHaveLength(2);
  expect(next.prompts[1]).not.toContain("SPEC DRAFT");
});

test("a switch that fails half way and can't be undone says what really runs", async () => {
  const a = agents("stuck"), h = engineOn(await tempRepo(), a);
  await make(h);
  await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus", effort: "high" });
  expect(h.picks()[0]).toContain("from its next session");
  expect(h.header()).toBe("claude (opus-5.5, medium)");
});

test("another agent waits for the worker's next session, which a review's fix round starts", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  const old = await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5", effort: "high" });
  expect([old.set, old.closed]).toEqual([[], false]);
  expect(h.picks()).toEqual(["the worker runs Codex gpt-5 at high effort from its next session."]);
  await a.build(old);
  await a.judge(await a.turn("claude/opus"), "changes");
  await a.judge(await a.turn("claude/haiku"));
  const next = await a.turn("worker", 2);
  expect(next.o).toMatchObject({ agent: "codex", model: "gpt-5", effort: "high" });
  expect(next.prompts[0]).toContain("SPEC DRAFT");
  expect(next.prompts[0]).toContain("The reviewers asked for changes");
  expect(h.header()).toBe("codex (gpt-5, high)");
});

test("picking the model that runs now cancels a pick that waits", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "sonnet", effort: "medium" });
  expect(worker.set).toEqual([]);
  expect(h.picks()[1]).toBe("the worker runs Claude sonnet at medium effort now.");
  expect((await h.one(WORKER)).next).toBeUndefined();
});

test("a pick made before a stage starts is what its first session runs, for that task only", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a, { spec: { ...defaultWorkflow.spec, advance: "approve" } });
  await make(h);
  await until(() => h.cards.length === 1);
  expect(await h.keys()).toEqual([WORKER, OPUS, HAIKU]);
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "haiku", effort: "low" });
  await h.engine.changeModel("T1", OPUS, { agent: "codex", model: "gpt-5" });
  expect(h.picks().every((l) => l.endsWith("from its next session."))).toBe(true);
  expect((await h.one(WORKER)).now).toEqual({ agent: "claude", model: "haiku", effort: "low" });
  await make(h, "Add b");
  expect((await h.one(WORKER, "T2")).now.model).toBe("sonnet");
  await h.engine.decide(h.cards[0]!.id, "approve");
  const worker = await a.turn("worker");
  expect(worker.o).toMatchObject({ model: "haiku", effort: "low" });
  await a.build(worker);
  expect((await a.turn("claude/opus")).o).toMatchObject({ agent: "codex", model: "gpt-5" });
  expect((await a.turn("claude/haiku")).o).toMatchObject({ agent: "claude", model: "haiku" });
});

test("a pick for the worker takes escalate's place, before it escalates and after", async () => {
  const workflow = { ...failing, implement: { ...base.implement, escalate: { agent: "claude", model: "opus", effort: "high" } as const } };
  const a = agents(), h = engineOn(await tempRepo(), a, workflow);
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "haiku" });
  await a.build(worker);
  await until(() => worker.prompts.length === 2);
  expect(a.of("worker")).toHaveLength(1);
  expect(h.thread.some((l) => l.includes("Escalated"))).toBe(false);

  const b = agents(), k = engineOn(await tempRepo(), b, workflow);
  await make(k);
  await b.build(await b.turn("worker"));
  const strong = await b.turn("worker", 2);
  expect(strong.o.model).toBe("opus");
  expect(k.header()).toBe("claude (opus-5.5, high)");
  await k.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await b.build(strong);
  expect((await b.turn("worker", 3)).o.agent).toBe("codex");
});

test("a changed reviewer keeps its name and verdict, gets the full prompt in a new session, and leaves the others alone", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  const worker = await a.turn("worker");
  await a.build(worker);
  const opus = await a.turn("claude/opus"), haiku = await a.turn("claude/haiku");
  await a.judge(opus, "changes");
  await until(() => h.store.state("T1").review?.done["claude/opus"]);
  await h.engine.changeModel("T1", OPUS, { agent: "codex", model: "gpt-5" });
  // The other one ends up on the model the first is named after.
  await h.engine.changeModel("T1", HAIKU, { agent: "claude", model: "opus" });
  expect(h.picks()).toEqual(["reviewer claude/opus runs Codex gpt-5 from its next session.", "reviewer claude/haiku runs Claude opus at medium effort now."]);
  expect(h.store.state("T1").review!.done["claude/opus"]!.verdict).toBe("changes");
  await a.judge(haiku);
  await until(() => worker.prompts.length === 2);
  const verdicts = JSON.parse((await h.store.read("T1", "review.json"))!) as { reviewer: string; verdict: string }[];
  expect(verdicts.map((v) => [v.reviewer, v.verdict])).toEqual([["claude/opus", "changes"], ["claude/haiku", "approve"]]);
  await a.build(worker);
  const next = await a.turn("claude/opus", 2);
  expect(next.o).toMatchObject({ agent: "codex", model: "gpt-5" });
  expect(next.prompts[0]).toContain("SPEC DRAFT");
  expect(next.prompts[0]).toContain("## Diff");
  expect(opus.closed).toBe(true);
  // The other carries on in its own session, with only what changed.
  await until(() => haiku.prompts.length === 2);
  expect(haiku.closed).toBe(false);
  expect(haiku.prompts[1]).toContain("What changed since your last review");
  expect(a.of("claude/haiku")).toHaveLength(1);
  expect(h.header()).toBe("codex (gpt-5), claude (opus-5.5, medium)");
});

test("two reviewers changed to the same agent and model stay two, each with its own session and verdict", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", OPUS, { agent: "codex", model: "gpt-5" });
  await h.engine.changeModel("T1", HAIKU, { agent: "codex", model: "gpt-5" });
  await a.build(worker);
  const one = await a.turn("claude/opus"), other = await a.turn("claude/haiku");
  expect([one.o.model, other.o.model]).toEqual(["gpt-5", "gpt-5"]);
  await a.judge(one, "changes");
  await a.judge(other);
  await until(() => worker.prompts.length === 2);
  expect(worker.prompts[1]).toContain("claude/opus: ok");
  expect(worker.prompts[1]).not.toContain("claude/haiku: ok");
});

test("a reviewer at its usage limit still goes to the fallback, and a newer pick moves it off", async () => {
  const limit = () => new UsageLimitError("claude", "You've hit your 5-hour limit · resets 12:40pm");
  const a = agents(), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], reviewFallback: { agent: "codex", model: "spare" } });
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "haiku" });
  await a.build(worker);
  a.end(await a.turn("claude/opus"), limit());
  const spare = await a.turn("claude/opus", 2);
  expect(spare.o.model).toBe("spare");
  await a.judge(spare, "changes");
  await until(() => worker.prompts.length === 2);
  await a.build(worker);
  // The older pick doesn't pull it back to the agent that hit its limit.
  await until(() => spare.prompts.length === 2);
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "sonnet" });
  // The fallback's own limit would make the task wait. The pick that waits reviews instead.
  a.end(spare, limit());
  expect((await a.turn("claude/opus", 3)).o.model).toBe("sonnet");
  expect(h.thread.filter((l) => l.includes("usage limit"))).toHaveLength(1);
});

for (const how of ["fails", "hits its usage limit"] as const) test(`a pick made during the fallback's turn reviews next, and when it ${how} the review ${how === "fails" ? "isn't handed over again" : "goes to the fallback, as for any limit"}`, async () => {
  const boom = () => new Error("boom");
  const a = agents(), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], reviewFallback: { agent: "codex", model: "spare" } });
  await make(h);
  await a.build(await a.turn("worker"));
  a.end(await a.turn("claude/opus"), boom());
  a.end(await a.turn("claude/opus", 2), boom());
  const spare = await a.turn("claude/opus", 3);
  expect(spare.o.model).toBe("spare");
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "sonnet" });
  a.end(spare, boom());
  const picked = await a.turn("claude/opus", 4);
  expect(picked.o.model).toBe("sonnet");
  a.end(picked, how === "fails" ? boom() : new UsageLimitError("claude", "You've hit your limit"));
  const last = await a.turn("claude/opus", 5);
  expect(a.of("claude/opus").map((s) => s.o.model)).toEqual(["opus", "opus", "spare", "sonnet", how === "fails" ? "sonnet" : "spare"]);
  expect(h.thread.filter((l) => l.includes("handed to"))).toHaveLength(how === "fails" ? 1 : 2);
  if (how !== "fails") return;
  a.end(last, boom());
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(h.tasks.get("T1")!.note).toStartWith("Reviewer claude/opus failed twice");
});

test("a pick made while a reviewer's second try ran goes before the fallback, and gets its own two tries", async () => {
  const boom = () => new Error("boom");
  const a = agents("none"), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], reviewFallback: { agent: "codex", model: "spare" } });
  await make(h);
  await a.build(await a.turn("worker"));
  a.end(await a.turn("claude/opus"), boom());
  const second = await a.turn("claude/opus", 2);
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "sonnet" });
  a.end(second, boom());
  a.end(await a.turn("claude/opus", 3), boom());
  expect(h.thread.filter((l) => l.includes("handed to"))).toEqual([]);
  a.end(await a.turn("claude/opus", 4), boom());
  await a.turn("claude/opus", 5);
  expect(a.of("claude/opus").map((s) => s.o.model)).toEqual(["opus", "opus", "sonnet", "sonnet", "spare"]);
  expect(h.thread.filter((l) => l.includes("handed to"))).toHaveLength(1);
});

const stages: Stage[] = [
  { kind: "spec", name: "spec", ...base.spec },
  { kind: "build", name: "api", agent: "claude", model: "sonnet", checks: [], advance: "auto" }, { kind: "build", name: "ui", agent: "claude", model: "haiku", checks: [], advance: "auto" },
  { kind: "review", name: "security", reviewers: [{ agent: "claude", model: "opus" }], maxReviews: 3, checks: [], advance: "auto" }, { kind: "review", name: "code", reviewers: [{ agent: "claude", model: "opus" }], maxReviews: 3, checks: [], advance: "auto" },
  { kind: "merge", name: "merge", policy: base.merge },
];

test("a stage is listed until the task has moved past it, and a pick for one that finished is refused with why", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a, { lifecycle: stages });
  await make(h);
  const security = reviewerKey("security", "security:claude/opus"), code = reviewerKey("code", "code:claude/opus");
  const api = await a.turn("worker");
  expect(await h.keys()).toEqual(["api", "ui", security, code]);
  expect((await h.one("api")).who).toBe("the api worker");
  await a.build(api);
  const ui = await a.turn("worker", 2);
  expect(await h.keys()).toEqual(["ui", security, code]);
  await expect(h.engine.changeModel("T1", "api", { agent: "claude", model: "opus" })).rejects.toThrow("T1 has finished its api stage, so the api worker can't change.");
  expect([h.picks(), h.store.models("T1").picks]).toEqual([[], undefined]);
  await a.build(ui);
  // The last build stage stays: its worker fixes what the reviewers find.
  await a.judge(await a.turn("security:claude/opus"));
  await a.turn("code:claude/opus");
  expect(await h.keys()).toEqual(["ui", code]);
  const at = async (patch: Partial<Task>) => { await h.store.save({ ...(await h.store.load("T1"))!, ...patch }); return h.keys(); };
  expect(await at({ stage: "merge" })).toBe("No worker or reviewer on T1 has work left");
  // Sent back from merge, it can change again.
  expect(await at({ stage: "build", step: "ui" })).toEqual(["ui", security, code]);
  expect(await at({ status: "done" })).toBe("T1 is done, so its models can't change");
  await expect(h.engine.changeModel("T1", "ui", { agent: "claude", model: "opus" })).rejects.toThrow("T1 is done");
  expect(await h.keys("T9")).toBe("There's no task T9");
});

test("the engine refuses an agent whose guard doesn't cover the role, or that can't keep to the role's skills", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  await a.turn("worker");
  const pick = (key: string, agent: string) => h.engine.changeModel("T1", key, { agent, model: "m" });
  await expect(pick(WORKER, "antigravity")).rejects.toThrow("Antigravity can only review");
  await expect(pick(WORKER, "gemini")).rejects.toThrow("Gemini can't be kept in bounds, so it can't run a worker.");
  await expect(pick(OPUS, "gemini")).rejects.toThrow("so it can't run a reviewer.");
  await expect(pick(WORKER, "aider")).rejects.toThrow('Orbit doesn\'t run the agent "aider".');
  expect((await h.one(WORKER)).refused.antigravity).toContain("can only review");
  expect((await h.one(OPUS)).refused.antigravity).toBeUndefined();
  await pick(OPUS, "antigravity");
  h.engine.skillRules = () => [{ name: "pdf", roles: ["worker"] }];
  await expect(pick(WORKER, "codex")).rejects.toThrow("Codex can't be kept to the skills this role is given: pdf.");
  await pick(OPUS, "codex");
  expect(h.picks()).toHaveLength(2);
});

test("the engine refuses an agent that can't load a plugin the role has on", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  h.engine.pluginRules = () => [{ name: "tools@m", roles: ["worker"] }];
  await make(h);
  await a.turn("worker");
  await expect(h.engine.changeModel("T1", WORKER, { agent: "codex", model: "m" })).rejects.toThrow("Codex can't load the Claude Code plugins this role has on: tools@m.");
  expect((await h.one(WORKER)).refused).toMatchObject({ codex: expect.stringContaining("tools@m") });
  expect((await h.one(WORKER)).refused.claude).toBeUndefined();
  await h.engine.changeModel("T1", OPUS, { agent: "codex", model: "m" });
  expect(h.picks()).toHaveLength(1);
});

test("a model whose skills the agent can't be kept to is refused and changes nothing, and the agent's other models aren't", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a);
  await make(h);
  await a.turn("worker");
  h.engine.modelRules = () => [{ agent: "codex", model: "gpt-5", skills: ["pdf", "tdd"] }, { agent: "codex", model: "off", skills: [] }, { agent: "claude", model: "gpt-6", skills: ["house"] }];
  const before = await h.one(WORKER);
  await expect(h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" })).rejects.toThrow("Codex can't be kept to the skills `models` in config.json gives gpt-5: pdf, tdd.");
  expect(await h.one(WORKER)).toEqual(before);
  expect((await h.store.load("T1"))!.picks).toBeUndefined();
  expect(h.picks()).toEqual([]);
  // Another model on Codex, and an entry that lists none, are fine.
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-6" });
  await h.engine.changeModel("T1", WORKER, { agent: "codex", model: "off" });
  expect(h.picks()).toHaveLength(2);
});

test("a model's skills follow the model each session starts on, through a pick and a fallback, and a live switch keeps its own", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], reviewFallback: { agent: "claude", model: "haiku" } });
  h.engine.modelRules = () => [{ agent: "claude", model: "sonnet", skills: ["for-sonnet"] }, { agent: "claude", model: "opus", skills: ["for-opus"] }, { agent: "claude", model: "haiku", skills: ["for-haiku"] }];
  await make(h);
  const worker = await a.turn("worker");
  expect(worker.o.skills).toEqual(["for-sonnet"]);
  // Switched live: the same session, with what it started with.
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "haiku" });
  expect(a.of("worker")).toHaveLength(1);
  expect(worker.o.skills).toEqual(["for-sonnet"]);
  await a.build(worker);
  const first = await a.turn("claude/opus");
  expect(first.o.skills).toEqual(["for-opus"]);
  a.end(first, new UsageLimitError("claude", "You've hit your 5-hour limit"));
  const spare = await a.turn("claude/opus", 2);
  expect(spare.o.skills).toEqual(["for-haiku"]);
  expect(spare.o.instructions).toContain("for-haiku");
  expect(spare.o.instructions).not.toContain("for-opus");
});

test("a pick to a model with no entry starts the next session with no skills and no line", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }] });
  h.engine.modelRules = () => [{ agent: "claude", model: "opus", skills: ["for-opus"] }];
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "plain" });
  await a.build(worker);
  const picked = await a.turn("claude/opus");
  expect(picked.o).toMatchObject({ model: "plain", skills: [] });
  expect(picked.o.instructions).not.toContain("come with your model");
});

test("waiting picks survive a reload: the turn in hand ends on the old model, and the next starts on the pick", async () => {
  const repo = await tempRepo();
  const a = agents(), old = engineOn(repo, a);
  await make(old);
  const worker = await a.turn("worker");
  await old.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await old.engine.changeModel("T1", HAIKU, { agent: "claude", model: "sonnet" });
  await old.engine.handOver();
  await old.engine.park();
  await expect(old.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus" })).rejects.toThrow("Orbit is reloading");
  const next = engineOn(repo, a);
  await next.engine.resume(a.live(next.engine));
  expect(next.header()).toBe("claude (sonnet-5.5, medium)");
  expect((await next.one(WORKER)).next).toEqual({ agent: "codex", model: "gpt-5" });
  await a.build(worker);
  await a.judge(await a.turn("claude/opus"), "changes");
  const second = await a.turn("claude/haiku");
  expect(second.o.model).toBe("sonnet");
  await a.judge(second);
  expect((await a.turn("worker", 2)).o.agent).toBe("codex");
  expect(worker.closed).toBe(true);
});

test("a prompt a reload held back goes to a new session on the pick, whole", async () => {
  const repo = await tempRepo();
  const a = agents(), old = engineOn(repo, a, failing);
  await make(old);
  const worker = await a.turn("worker");
  await old.engine.changeModel("T1", WORKER, { agent: "codex", model: "gpt-5" });
  await old.engine.handOver();
  await old.engine.park();
  // As the handover leaves a fix round it stopped before the prompt went out.
  a.end(worker);
  old.store.patchState("T1", (s) => { s.seats!.worker!.turn = { attempt: 0, flow: { then: "build" }, prompt: "FIX THE CHECKS" }; });
  const next = engineOn(repo, a, failing);
  await next.engine.resume(a.live(next.engine));
  const codex = await a.turn("worker", 2);
  expect(codex.o.agent).toBe("codex");
  expect(codex.prompts[0]).toContain("SPEC DRAFT");
  expect(codex.prompts[0]).toEndWith("FIX THE CHECKS");
  expect([worker.closed, worker.prompts.length]).toEqual([true, 1]);
});

test("a switched session taken over by a reload can switch again, and its options stay fresh", async () => {
  const repo = await tempRepo();
  const a = agents(), old = engineOn(repo, a);
  await make(old);
  const worker = await a.turn("worker");
  await old.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus" });
  await old.engine.handOver();
  await old.engine.park();
  const next = engineOn(repo, a);
  await next.engine.resume(a.live(next.engine));
  expect((await next.one(WORKER)).now.model).toBe("opus");
  await next.engine.changeModel("T1", WORKER, { agent: "claude", model: "haiku" });
  expect((await next.one(WORKER)).now.model).toBe("haiku");
  expect([worker.closed, worker.set]).toEqual([false, ["model=opus", "model=haiku"]]);
});

test("picks survive a full restart, where a waiting one doesn't resume the old session, and no config file is written", async () => {
  const repo = await tempRepo();
  const a = agents("none"), old = engineOn(repo, a);
  await make(old);
  await a.turn("worker");
  old.store.patchState("T1", (s) => { s.seats!.worker!.sessionId = "acp-1"; });
  await old.engine.changeModel("T1", WORKER, { agent: "claude", model: "opus" });
  await old.engine.changeModel("T1", OPUS, { agent: "codex", model: "gpt-5" });
  old.engine.closeAll();
  const b = agents(), next = engineOn(repo, b);
  await next.engine.resume();
  const worker = await b.turn("worker");
  expect(worker.o).toMatchObject({ model: "opus", effort: "medium" });
  expect(worker.o.resume).toBeUndefined();
  expect(worker.prompts[0]).toContain("SPEC DRAFT");
  await b.build(worker);
  expect((await b.turn("claude/opus")).o.agent).toBe("codex");
  expect(readdirSync(join(repo, ".orbit"))).toEqual(["state"]);
  expect(JSON.parse(readFileSync(join(repo, ".orbit/state/tasks/T1/models.json"), "utf8")).picks[WORKER].model).toBe("opus");
});

test("switching the task's lifecycle clears its picks", async () => {
  const list = withStages(base).lifecycle.map((s): Stage => (s.kind === "spec" ? { ...s, advance: "approve" } : s));
  const a = agents(), h = engineOn(await tempRepo(), a, { lifecycle: list, lifecycles: { one: { when: "a", stages: list }, other: { when: "b", stages: list } }, defaultLifecycle: "one" });
  await make(h);
  await until(() => h.cards.length === 1);
  await h.engine.changeModel("T1", WORKER, { agent: "claude", model: "haiku" });
  await h.engine.switchLifecycle("T1", "other");
  expect((await h.store.load("T1"))!.picks).toBeUndefined();
  expect((await h.one(WORKER)).now.model).toBe("sonnet");
  await until(() => h.cards.length === 2);
});

/** Reviewer sessions on `model` hit their usage limit as they start, once `before` has run. Any past the 5th fail another way, so a loop ends. */
function limitedStart(a: ReturnType<typeof agents>, model: string, before: () => Promise<unknown> = async () => {}) {
  const start = a.start, started: (string | undefined)[] = [];
  a.start = async (o) => {
    if (o.role !== "review") return start(o);
    started.push(o.model);
    if (started.length > 5) throw new Error("started too often");
    if (o.model !== model) return start(o);
    await before();
    throw new UsageLimitError("claude", "You've hit your 5-hour limit · resets 12:40pm");
  };
  return started;
}

for (const fallback of [true, false]) test(`a picked reviewer that hits its usage limit while starting is started once, then ${fallback ? "goes to the fallback" : "waits with no fallback"}`, async () => {
  const a = agents(), started = limitedStart(a, "haiku");
  const h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], ...(fallback ? { reviewFallback: { agent: "codex", model: "spare" } } : {}) });
  await make(h);
  const worker = await a.turn("worker");
  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "haiku" });
  await a.build(worker);
  if (fallback) {
    await a.judge(await a.turn("claude/opus"), "changes");
    await until(() => worker.prompts.length === 2);
    expect(worker.prompts[1]).toContain("claude/opus: ok");
  } else {
    await until(() => h.tasks.get("T1")?.limited);
    expect(h.tasks.get("T1")).toMatchObject({ stage: "review", status: "queued", note: expect.stringContaining("Claude is out of quota until ") });
  }
  expect(started).toEqual(fallback ? ["haiku", "spare"] : ["haiku"]);
});

test("a pick made while a reviewer starts reviews instead, when that start hits its usage limit", async () => {
  const a = agents();
  const started = limitedStart(a, "opus", () => h.engine.changeModel("T1", OPUS, { agent: "claude", model: "sonnet" }));
  const h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }], reviewFallback: { agent: "codex", model: "spare" } });
  await make(h);
  await a.build(await a.turn("worker"));
  expect((await a.turn("claude/opus")).o.model).toBe("sonnet");
  expect(started).toEqual(["opus", "sonnet"]);
  expect(h.thread.filter((l) => l.includes("usage limit"))).toEqual([]);
});

test("a pick made while a reviewer starts, already out of quota, waits, and the first model picked again reviews in a new session", async () => {
  const a = agents(), start = a.start;
  let picked = false;
  a.start = async (o) => {
    if (o.role === "review" && !picked) {
      picked = true;
      await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "haiku" });
    }
    return start(o);
  };
  const h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }] });
  h.store.saveLimit({ agent: "claude", model: "haiku" }, Date.now() + 3_600_000);
  await make(h);
  await a.build(await a.turn("worker"));
  await until(() => h.tasks.get("T1")?.limited);
  expect(h.tasks.get("T1")).toMatchObject({ stage: "review", status: "queued", note: expect.stringContaining("Claude is out of quota until ") });
  expect(a.of("claude/opus").map((x) => [x.o.model, x.closed, x.prompts.length])).toEqual([["opus", true, 0]]);

  await h.engine.changeModel("T1", OPUS, { agent: "claude", model: "opus" });
  const again = await a.turn("claude/opus", 2);
  expect([again.o.model, again.prompts.length]).toEqual(["opus", 1]);
  expect(again.prompts[0]).toStartWith("# Task T1: ");
  expect(again.prompts[0]).toContain("## Diff\n");
  await a.judge(again);
  await until(() => h.tasks.get("T1")?.stage === "merge");
  expect(h.tasks.get("T1")!.reviews).toBe(1);
  expect(a.of("claude/opus")).toHaveLength(2);
});

test("a reviewer that fails twice points to /model, not to a new task, and can be changed then", async () => {
  const a = agents(), h = engineOn(await tempRepo(), a, { reviewers: [{ agent: "claude", model: "opus" }] });
  await make(h);
  await a.build(await a.turn("worker"));
  a.end(await a.turn("claude/opus"), new Error("no such model"));
  a.end(await a.turn("claude/opus", 2), new Error("no such model"));
  await until(() => h.tasks.get("T1")?.status === "blocked");
  const note = h.tasks.get("T1")!.note!;
  expect(note).toContain("failed twice");
  expect(note).toContain("type /model in its thread");
  expect(note).not.toContain("recreate");
  expect(await h.keys()).toContain(OPUS);
});
