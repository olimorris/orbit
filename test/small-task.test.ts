// A small task's brief is its spec, when it passes the checks (ADR 0030).
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { loadWorkflow, checkConfig } from "../src/config/load.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const until = async (f: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(20);
  expect(f()).toBe(true);
};
const servers: { stop(): void }[] = [];
afterAll(() => {
  stopLog();
  for (const s of servers) s.stop();
});

const logs = new Map<string, string>();

async function setup(w: Partial<Workflow["spec"]> = {}) {
  const repo = tempDir();
  await initRepo(repo);
  logs.set(repo, join(tempDir("orbit-log-"), "log.jsonl"));
  initLog(repo, {}, logs.get(repo));
  const store = new TaskStore(repo);
  const thread: string[] = [],
    cards: Card[] = [],
    reports: string[] = [];
  let specSessions = 0;
  const agents: StartAgent = async (o) => ({
    async prompt() {
      if (o.instructions?.includes("You are a spec agent")) {
        specSessions++;
        await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "DRAFTED") });
      } else await new Promise(() => {});
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const listener = {
    task: () => {},
    thread: (id: string, text: string) => thread.push(text),
    card: (c: Card) => cards.push(c),
    feed: () => {},
    notice: () => {},
    report: (_id: string, e: { kind: string }) => reports.push(e.kind),
  };
  const workflow = withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, ...w } });
  const engine = new Engine(repo, workflow, store, agents, listener, {
    worker: "",
    reviewer: "",
    spec: "You are a spec agent",
  });
  servers.push(serveMcp(engine, store));
  return { repo, store, engine, thread, cards, reports, sessions: () => specSessions };
}

/** Whether the task's log has the event. */
const logged = async (repo: string, event: string) => {
  flushLog();
  return (
    await Bun.file(logs.get(repo)!)
      .text()
      .catch(() => "")
  ).includes(`"${event}"`);
};

test("a small task whose brief passes: no spec session, spec.md is the brief, the user gets its card", async () => {
  const h = await setup();
  const brief = specMarkdown(["src/b.ts"], "FROM BRIEF");
  await h.engine.createTask({ title: "Tiny", brief, owned: ["src"], small: true });
  await until(() => h.cards.length === 1);
  expect(h.sessions()).toBe(0);
  const t = (await h.store.load("T1"))!;
  expect(t.stage).toBe("spec");
  expect(t.status).toBe("needs-you");
  expect(t.owned).toContain("src/b.ts");
  expect(await h.store.read("T1", "spec.md")).toContain("FROM BRIEF");
  expect(h.reports).toContain("result");
  expect(h.thread.some((l) => /brief/.test(l) && /no spec agent/.test(l))).toBe(true);
  expect(await logged(h.repo, "spec_from_brief")).toBe(true);
  expect(h.cards[0]!.summary).toContain("FROM BRIEF");
});

test("a small task's brief keeps the mark on a folder it owns", async () => {
  const h = await setup();
  const brief = specMarkdown(["docs/assets/", "new/**"]);
  await h.engine.createTask({ title: "Tiny", brief, owned: ["docs"], small: true });
  await until(() => h.cards.length === 1);
  const { owned } = (await h.store.load("T1"))!;
  expect(owned).toContain("docs/assets/");
  expect(owned).toContain("new/");
});

test("with advance: auto the brief's spec queues the task as a drafted spec does", async () => {
  const h = await setup({ advance: "auto" });
  await h.engine.createTask({ title: "Tiny", brief: specMarkdown(["src/b.ts"]), owned: ["src"], small: true });
  for (let i = 0; i < 100 && (await h.store.load("T1"))!.stage === "spec"; i++) await Bun.sleep(30);
  expect((await h.store.load("T1"))!.stage).toBe("build");
  expect(h.sessions()).toBe(0);
});

test("a brief that fails the template falls back to the spec agent, and the thread says why", async () => {
  const h = await setup();
  await h.engine.createTask({ title: "Tiny", brief: "Just add a flag.", owned: ["src"], small: true });
  await until(() => h.cards.length === 1);
  expect(h.sessions()).toBe(1);
  expect(await h.store.read("T1", "spec.md")).toContain("DRAFTED");
  expect(h.thread.some((l) => /didn't pass as a spec/.test(l) && /headings/.test(l))).toBe(true);
  expect(await logged(h.repo, "spec_brief_fallback")).toBe(true);
});

test("a brief that fails the spec stage's checks falls back too", async () => {
  const h = await setup({ checks: ["exit 1"] });
  await h.engine.createTask({ title: "Tiny", brief: specMarkdown(["src/b.ts"]), owned: ["src"], small: true });
  await until(() => h.thread.some((l) => /didn't pass as a spec/.test(l)));
  // At least one: its draft fails `exit 1` too, so it's prompted again at once.
  await until(() => h.sessions() >= 1);
});

for (const [name, w, small] of [
  ["smallTasks: false ignores small", { smallTasks: false }, true],
  ["a task not marked small runs the spec agent", {}, false],
] as const) {
  test(name, async () => {
    const h = await setup(w);
    await h.engine.createTask({
      title: "Tiny",
      brief: specMarkdown(["src/b.ts"], "FROM BRIEF"),
      owned: ["src"],
      small,
    });
    await until(() => h.cards.length === 1);
    expect(h.sessions()).toBe(1);
    expect(await h.store.read("T1", "spec.md")).toContain("DRAFTED");
  });
}

test("useBriefForSmallTasks: read from stages.spec, and a non-boolean is a config error naming the stage", async () => {
  const repo = tempDir();
  const home = tempDir("orbit-home-");
  await $`mkdir -p ${repo}/.orbit`;
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  spec:\n    useBriefForSmallTasks: false\n");
  expect((await loadWorkflow(repo, home)).spec.smallTasks).toBe(false);
  expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  spec:\n    useBriefForSmallTasks: sometimes\n");
  expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message).join("\n")).toMatch(
    /stage "spec".*useBriefForSmallTasks must be true or false/,
  );
});

test("a written lifecycle's spec stage takes useBriefForSmallTasks, and rejects a non-boolean", async () => {
  const repo = tempDir();
  const home = tempDir("orbit-home-");
  await $`mkdir -p ${repo}/.orbit`;
  const yaml = (v: string) =>
    `lifecycle:\n  - kind: spec\n    useBriefForSmallTasks: ${v}\n  - kind: build\n  - kind: review\n  - kind: merge\n`;
  await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml("false"));
  expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  expect((await loadWorkflow(repo, home)).spec.smallTasks).toBe(false);
  await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml("'no'"));
  expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message).join("\n")).toMatch(
    /stage "spec": useBriefForSmallTasks must be true or false/,
  );
});

/** A small task switched to another lifecycle while its brief's checks are held. The new spec agent's card is up. Writing `gate` lets the checks end. */
async function switched() {
  const repo = tempDir();
  await initRepo(repo);
  const gate = join(tempDir("orbit-gate-"), "go");
  const stage = (over: object) => ({ ...defaultWorkflow.lifecycle[0]!, ...over }) as Workflow["lifecycle"][number];
  const rest = defaultWorkflow.lifecycle.slice(1);
  const feature = [stage({ checks: [`while [ ! -f ${gate} ]; do sleep 0.05; done`], advance: "approve" }), ...rest];
  const bugfix = [stage({ smallTasks: false, advance: "approve" }), ...rest];
  const workflow: Workflow = {
    ...defaultWorkflow,
    lifecycle: feature,
    defaultLifecycle: "feature",
    lifecycles: { feature: { when: "New.", stages: feature }, bugfix: { when: "Fix.", stages: bugfix } },
  };
  logs.set(repo, join(tempDir("orbit-log-"), "log.jsonl"));
  initLog(repo, {}, logs.get(repo));
  const store = new TaskStore(repo);
  const thread: string[] = [],
    cards: Card[] = [],
    prompts: string[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) {
      prompts.push(text);
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "DRAFTED") });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const listener = {
    task: () => {},
    thread: (_id: string, text: string) => thread.push(text),
    card: (c: Card) => cards.push(c),
    feed: () => {},
    notice: () => {},
    report: () => {},
  };
  const engine = new Engine(repo, workflow, store, agents, listener, {
    worker: "",
    reviewer: "",
    spec: "You are a spec agent",
  });
  servers.push(serveMcp(engine, store));
  const brief = specMarkdown(["src/b.ts"], "FROM BRIEF");
  await engine.createTask({ title: "Tiny", brief, owned: ["src"], small: true });
  // The brief is on disk and its check is held.
  await until(() => !!Bun.file(join(repo, ".orbit/state/tasks/T1/spec.md")).size);
  await engine.switchLifecycle("T1", "bugfix");
  // The new spec agent drafts while the old checks are still held.
  await until(() => prompts.length === 1 && cards.length === 1);
  return { repo, gate, store, thread, cards, prompts, engine, brief };
}

test("a lifecycle switch while a small task brief checks run: the new spec agent gets the brief, the old run adds no line or card", async () => {
  const { gate, store, thread, cards, prompts, brief } = await switched();
  await Bun.write(gate, "");
  await Bun.sleep(500);
  expect(prompts[0]).toContain(`## Spec so far\n${brief.trim()}`);
  expect(thread.some((l) => l.includes("the task is small"))).toBe(false);
  expect(cards.length).toBe(1);
  expect(cards[0]!.summary).toContain("DRAFTED");
  // The retired run leaves spec.md alone, so it still holds the new agent draft.
  expect(await store.read("T1", "spec.md")).toContain("DRAFTED");
});

test("a reload that stops a small task's brief checks after a lifecycle switch: the old run is retired, not paused", async () => {
  const { repo, store, engine, thread, cards } = await switched();
  // Waits for the old run to end. Its checks can only be stopped, as nothing opens their gate.
  await engine.handOver();
  // The log is being written, so what it lacks counts.
  expect(await logged(repo, "hand_over")).toBe(true);
  expect(await logged(repo, "paused_for_reload")).toBe(false);
  // Not left for the next Orbit to try again.
  expect(await store.read("T1", "brief-check")).toBeFalsy();
  expect(thread.some((l) => l.includes("brief"))).toBe(false);
  expect(cards.length).toBe(1);
  expect(await store.read("T1", "spec.md")).toContain("DRAFTED");
});
