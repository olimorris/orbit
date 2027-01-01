// The engine walking a task's stage list (ADR 0022). Most tests set their own list. One loads a written lifecycle: from workflow.yaml.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { checkConfig, loadWorkflow } from "../src/config/load.ts";
import { defaultWorkflow, type Stage, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { callTool, ownedFrom, rpc, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin, skipOriginCheck } from "./fixtures/origin.ts";
import { initBare, initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const until = async (f: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};
const offline = async (): Promise<never> => {
  throw new Error("offline");
};
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

type Runs = Partial<{
  model: string;
  effort: string;
  instructions: string;
  checks: string[];
  advance: "auto" | "approve";
}>;
const runs = (name: string, o: Runs) => ({
  name,
  agent: "claude" as const,
  checks: [] as string[],
  advance: "auto" as const,
  ...o,
});
const report = (name: string, o: Runs = {}): Stage => ({ kind: "report", ...runs(name, o) });
const build = (name: string, o: Runs = {}): Stage => ({ kind: "build", ...runs(name, o) });
const review: Stage = {
  kind: "review",
  name: "review",
  reviewers: [{ agent: "claude", model: "judge" }],
  maxReviews: 3,
  checks: [],
  advance: "auto",
};
const list = (...middle: Stage[]): Stage[] => [
  { kind: "spec", ...runs("spec", {}) },
  ...middle,
  review,
  ...defaultWorkflow.lifecycle.slice(-1),
];

/** One prompt a stage agent got. who: the session's label. */
type Prompt = { who: string; model?: string; instructions: string; access?: string; text: string };
type Script = {
  /** What a worker does in its turn. By default it writes <model>.txt. */
  work?: (p: Prompt, cwd: string) => Promise<unknown>;
  /** Return true to have this report session call report_blocked. */
  stuck?: (p: Prompt) => boolean;
  verdict?: () => "approve" | "changes";
};
/** What a written lifecycle's test sets: the loaded workflow, a forge, and each reviewer's risk. */
type Loaded = { workflow?: Workflow; forge?: Forge; risk?: (who: string) => "low" | "medium" };

function harness(repo: string, lifecycle: Stage[], script: Script = {}, loaded: Loaded = {}) {
  /** Each hand-in: the session, and the submit tools it was given. */
  const tools: string[] = [];
  const prompts: Prompt[] = [];
  const cards: Card[] = [];
  const closed: string[] = [];
  const tasks = new Map<string, Task>();
  const agents: StartAgent = async (o: SessionOptions & { meta?: { label: string } }) => {
    const who = o.meta!.label;
    return {
      async prompt(text: string) {
        const p = { who, model: o.model, instructions: o.instructions ?? "", access: o.access, text };
        const listed = await rpc(o.mcp!.find((s) => s.name === "orbit")!.url!, "tools/list");
        tools.push(
          `${who}: ${listed.result.tools
            .map((t: { name: string }) => t.name)
            .filter((n: string) => n.startsWith("submit_"))
            .join()}`,
        );
        if (who === "spec agent") await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
        else {
          prompts.push(p);
          if (o.role === "review")
            await callTool(
              o,
              "submit_verdict",
              verdictArgs(script.verdict?.(), loaded.risk ? { risk: loaded.risk(who) } : {}),
            );
          else if (o.role === "implement") {
            if (script.work) await script.work(p, o.cwd);
            else await Bun.write(join(o.cwd, `${o.model}.txt`), "x\n");
            await callTool(o, "submit_build", { summary: `Built by ${o.model}.` });
          } else if (script.stuck?.(p)) await callTool(o, "report_blocked", { reason: "Stuck." });
          else await callTool(o, "submit_report", { report: `NOTES FROM ${who.replace(" agent", "")}` });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {
        closed.push(`${who} ${o.model ?? ""}`.trim());
      },
    };
  };
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    loaded.workflow ?? { ...defaultWorkflow, lifecycle },
    store,
    agents,
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait: { total: 0, every: 1 } },
    loaded.forge ?? forge,
  );
  servers.push(serveMcp(engine, store));
  const create = () => engine.createTask({ title: "Add a", brief: "Make a", owned: ["*.txt"] });
  const said = () => prompts.map((p) => (p.who === "worker" ? `worker ${p.model}` : p.who));
  const reviewed = () => until(() => prompts.some((p) => p.who === "claude/judge"));
  const stageCards = () => cards.filter((c) => c.id.startsWith("T1-stage-"));
  const stageCard = async (n = 1) => {
    await until(() => stageCards().length >= n);
    return stageCards().at(-1)!;
  };
  const status = (s: Task["status"]) => until(() => tasks.get("T1")?.status === s);
  const retry = () => engine.decide(cards.findLast((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
  const saved = async () => (await store.load("T1"))!;
  const committed = async () =>
    (await $`git ls-tree -r --name-only ${(await saved()).branch!}`.cwd(repo).text()).split("\n");
  return {
    engine,
    store,
    tools,
    prompts,
    cards,
    closed,
    tasks,
    create,
    said,
    reviewed,
    stageCard,
    status,
    retry,
    saved,
    committed,
  };
}

/** A worker that only passes a stage's `test -f fixed.txt` once it's told the checks failed. */
const fixesWhenTold = (p: Prompt, cwd: string) =>
  Bun.write(join(cwd, p.text.includes("checks failed") ? "fixed.txt" : "first.txt"), "x\n");

test("a report stage with its own name runs read-only, and its result goes to every later stage", async () => {
  const h = harness(
    await tempRepo(),
    list(
      report("threat-model", { model: "opus", instructions: "List what it exposes." }),
      build("build", { model: "sonnet" }),
      report("audit"),
    ),
  );
  await h.create();
  await h.reviewed();
  const [threat, worker, audit, review] = h.prompts;
  expect(threat).toMatchObject({ who: "threat-model agent", model: "opus", access: "read-only" });
  expect(threat!.instructions).toContain("You are writing the threat-model report");
  expect(threat!.instructions).toEndWith("List what it exposes.");
  expect(await h.store.read("T1", "threat-model.md")).toBe("NOTES FROM threat-model");
  for (const p of [worker!, audit!]) expect(p.text).toContain("## Threat-model\nNOTES FROM threat-model");
  expect(review!.text).toContain("## Audit\nNOTES FROM audit");
  expect(Object.keys((await h.saved()).models!)).toEqual(["spec", "threat-model", "build", "audit", "review"]);
});

test("two build stages each run their own worker, with their own settings, and commit", async () => {
  let changes = 1;
  const h = harness(
    await tempRepo(),
    list(
      build("api", { model: "sonnet", instructions: "Only the API.", checks: ["test -f sonnet.txt"] }),
      build("ui", { model: "haiku", effort: "high", instructions: "Only the UI.", checks: ["test -f haiku.txt"] }),
    ),
    { verdict: () => (changes-- > 0 ? "changes" : "approve") },
  );
  await h.create();
  await until(() => h.prompts.filter((p) => p.who === "claude/judge").length === 2);
  // The review's fix went to the nearest build stage's worker.
  expect(h.said()).toEqual(["worker sonnet", "worker haiku", "claude/judge", "worker haiku", "claude/judge"]);
  expect(h.prompts[0]!.instructions).toBe("You are a worker\n\nOnly the API.");
  expect(h.prompts[1]!.instructions).toBe("You are a worker\n\nOnly the UI.");
  expect(h.prompts[3]!.text).toContain("The reviewers asked for changes.");
  expect(h.closed).toContain("worker sonnet");
  expect(await h.committed()).toEqual(expect.arrayContaining(["sonnet.txt", "haiku.txt"]));
  expect(Object.keys((await h.saved()).models!)).toEqual(["spec", "api", "ui", "review"]);
});

test("advance: approve on a report stage waits for you, across a restart, and approve moves it on", async () => {
  const repo = await tempRepo();
  const stages = list(report("scope", { advance: "approve" }), build("build", { model: "sonnet" }));
  const h = harness(repo, stages);
  await h.create();
  expect(await h.stageCard()).toMatchObject({
    title: "T1 Add a - approve the scope stage",
    summary: "NOTES FROM scope",
    actions: ["approve", "reject"],
  });
  expect(await h.saved()).toMatchObject({ stage: "build", step: "scope", status: "needs-you" });
  expect(h.said()).toEqual(["scope agent"]);
  h.engine.closeAll();

  const next = harness(repo, stages);
  await next.engine.resume();
  const again = await next.stageCard();
  expect(again.summary).toBe("NOTES FROM scope");
  await next.engine.decide(again.id, "approve");
  await next.reviewed();
  expect(next.said()).toEqual(["worker sonnet", "claude/judge"]);
});

test("advance: approve on a build stage waits once it's committed, and approve starts the next stage", async () => {
  const h = harness(
    await tempRepo(),
    list(build("api", { model: "sonnet", advance: "approve" }), build("ui", { model: "haiku" })),
  );
  await h.create();
  const card = await h.stageCard();
  expect(card.summary).toBe("Built by sonnet.");
  expect(await h.committed()).toContain("sonnet.txt");
  expect(h.said()).toEqual(["worker sonnet"]);
  await h.engine.decide(card.id, "approve");
  await h.reviewed();
  expect(h.said()).toEqual(["worker sonnet", "worker haiku", "claude/judge"]);
});

for (const stage of [report("scope", { advance: "approve" }), build("api", { advance: "approve" })]) {
  test(`rejecting a ${stage.kind} stage's card drops the task`, async () => {
    const h = harness(await tempRepo(), list(stage, build("ui")));
    await h.create();
    await h.engine.decide((await h.stageCard()).id, "reject");
    await h.status("dropped");
    expect(h.prompts).toHaveLength(1);
  });
}

test("a send-back while a report waits for approval writes it again", async () => {
  const h = harness(await tempRepo(), list(report("scope", { advance: "approve" }), build("build")));
  await h.create();
  await h.stageCard();
  await h.engine.sendBack("T1", "Smaller.");
  await h.stageCard(2);
  expect(h.said()).toEqual(["scope agent", "scope agent"]);
  expect(h.prompts[1]!.text).toContain("## From the orchestrator\nSmaller.");
});

test("a spec stage's own checks stop it passing", async () => {
  const stages = list(build("build"));
  stages[0] = { kind: "spec", ...runs("spec", { checks: ["false"] }) };
  const h = harness(await tempRepo(), stages);
  await h.create();
  await h.status("blocked");
  expect(h.tasks.get("T1")!.note).toContain("The spec's checks still fail");
  expect(h.prompts).toEqual([]);
});

test("a report stage before any build fixes its failed checks in its own session, then blocks", async () => {
  const h = harness(await tempRepo(), list(report("scope", { checks: ["false"] }), build("build")));
  await h.create();
  await h.status("blocked");
  expect(h.said()).toEqual(["scope agent", "scope agent", "scope agent"]);
  expect(await h.store.read("T1", "scope.md")).toBeUndefined();
});

test("a build stage's own checks hold its commit until its worker fixes them", async () => {
  const h = harness(await tempRepo(), list(build("api", { model: "sonnet", checks: ["test -f fixed.txt"] })), {
    work: fixesWhenTold,
  });
  await h.create();
  await h.reviewed();
  expect(h.said()).toEqual(["worker sonnet", "worker sonnet", "claude/judge"]);
  expect(h.prompts[1]!.text).toContain("`test -f fixed.txt` failed");
  expect((await h.saved()).rounds).toBe(1);
  expect(await h.committed()).toEqual(expect.arrayContaining(["first.txt", "fixed.txt"]));
});

test("a report after a build sends its failed checks back to that build, then runs again", async () => {
  const h = harness(
    await tempRepo(),
    list(build("api", { model: "sonnet" }), report("notes"), report("audit", { checks: ["test -f fixed.txt"] })),
    { work: fixesWhenTold },
  );
  await h.create();
  await h.reviewed();
  // The report between them is about code that changed, so it runs again too.
  expect(h.said()).toEqual([
    "worker sonnet",
    "notes agent",
    "audit agent",
    "worker sonnet",
    "notes agent",
    "audit agent",
    "claude/judge",
  ]);
  expect(h.prompts[3]!.text).toContain("checks failed at the audit stage");
  expect((await h.saved()).rounds).toBe(1);
  expect(await h.committed()).toContain("fixed.txt");
});

test("in a repo with a pull request template, a report's failed checks ask the build for an updated prDescription", async () => {
  const repo = await tempRepo();
  await Bun.write(join(repo, "pull_request_template.md"), "## What\n");
  await $`git add . && git ${"commit"} -qm template`.cwd(repo).quiet();
  const h = harness(repo, list(build("api", { model: "sonnet" }), report("audit", { checks: ["test -f fixed.txt"] })), {
    work: fixesWhenTold,
  });
  await h.create();
  await h.reviewed();
  expect(h.prompts.find((p) => p.text.includes("checks failed at the audit stage"))!.text).toContain(
    "Send an updated prDescription with submit_build",
  );
});

test("a report's checks that never pass after a build use up the task's rounds, and a retry restarts that report", async () => {
  const h = harness(await tempRepo(), list(build("api", { model: "sonnet" }), report("audit", { checks: ["false"] })));
  await h.create();
  await h.status("blocked");
  expect(h.tasks.get("T1")!.note).toContain("The audit stage's checks still fail after 2 rounds");
  expect(h.tasks.get("T1")!.step).toBe("audit");
  const before = h.said().length;
  expect(before).toBe(6);
  await h.retry();
  await until(() => h.said().length > before);
  expect(h.said()[before]).toBe("audit agent");
  // The audit's checks still fail, so the retry sends the build another fix prompt.
  await until(() => h.prompts.filter((p) => p.text.includes("checks failed at the audit stage")).length >= 2);
});

test("a retry restarts the stage it stopped in, and no earlier one", async () => {
  let stuck = true;
  const h = harness(
    await tempRepo(),
    list(report("scope"), build("api", { model: "sonnet" }), build("ui", { model: "haiku" }), report("audit")),
    {
      stuck: (p) => p.who === "audit agent" && stuck,
    },
  );
  await h.create();
  await h.status("blocked");
  stuck = false;
  const before = h.said().length;
  await h.retry();
  await h.reviewed();
  expect(h.said().slice(before)).toEqual(["audit agent", "claude/judge"]);
});

test("a restart carries on at the stage the task was on", async () => {
  const repo = await tempRepo();
  const stages = list(report("scope"), build("api", { model: "sonnet" }), build("ui", { model: "haiku" }));
  const gate = Promise.withResolvers<void>();
  const h = harness(repo, stages, {
    work: (p, cwd) => (p.model === "haiku" ? gate.promise : Bun.write(join(cwd, "sonnet.txt"), "x\n")),
  });
  await h.create();
  await until(() => h.said().includes("worker haiku"));
  h.engine.closeAll();
  gate.resolve();

  const next = harness(repo, stages);
  await next.engine.resume();
  await next.reviewed();
  expect(next.said()).toEqual(["worker haiku", "claude/judge"]);
  expect(next.prompts[0]!.text).toContain("## Scope\nNOTES FROM scope");
});

const written = `lifecycle:
  - kind: spec
    advance: auto
  - name: threat-model
    kind: report
  - kind: build
    model: sonnet
  - name: security
    kind: review
    reviewers: [{ agent: claude, model: guard }]
  - kind: review
    reviewers: [{ agent: claude, model: judge }]
  - kind: merge
    maxRisk: low
    requiredChecks: [ci]
`;

test("a written lifecycle: runs one task from spec to the merge gate", async () => {
  const repo = await tempRepo();
  const origin = tempDir("orbit-origin-");
  await initBare(origin);
  await githubOrigin(repo, origin);
  await $`git push -q origin main`.cwd(repo).quiet();
  await Bun.write(join(repo, ".orbit/workflow.yaml"), written);
  await $`git add -f .orbit && git ${"commit"} -qm workflow && git push -q origin main`.cwd(repo).quiet();
  const home = join(repo, "home");
  expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  const workflow = await loadWorkflow(repo, home);

  /** The prompts the agents had had when the PR opened. */
  let openedAfter: number | undefined;
  let merges = 0;
  let reviews = 0;
  const h: ReturnType<typeof harness> = harness(
    repo,
    workflow.lifecycle,
    {
      // The second review stage wants changes the first time round.
      verdict: () => (++reviews === 2 ? "changes" : "approve"),
    },
    {
      workflow,
      // The first review stage gives the higher risk.
      risk: (who) => (who.startsWith("security:") ? "medium" : "low"),
      forge: {
        ...forge,
        open: async () => {
          openedAfter = h.prompts.length;
          return "https://example.test/pr/1";
        },
        view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "pass" }] }),
        merge: async () => {
          merges++;
          return undefined;
        },
      },
    },
  );
  await h.create();
  await h.status("needs-you");

  const security = "security:claude/guard",
    judge = "review:claude/judge";
  expect(h.tools).toEqual([
    "spec agent: submit_spec",
    "threat-model agent: submit_report",
    "worker: submit_build",
    `${security}: submit_verdict`,
    `${judge}: submit_verdict`,
    "worker: submit_build",
    `${security}: submit_verdict`,
    `${judge}: submit_verdict`,
  ]);
  expect(h.prompts[1]!.text).toContain("## Threat-model\nNOTES FROM threat-model");
  expect(h.prompts[4]!.text).toContain("The reviewers asked for changes.");
  // Nothing opened until both review stages had approved the fix.
  expect(openedAfter).toBe(h.prompts.length);
  // The gate got the higher risk, over the written policy's maxRisk: low.
  expect(await h.saved()).toMatchObject({ stage: "merge", risk: "medium" });
  expect((await h.saved()).gate).toBeDefined();
  expect(JSON.stringify((await h.saved()).gate)).toContain("max-risk");
  expect(merges).toBe(0);
});

test("lifecycles: loads each name's when and stages, and the default one fills the workflow", async () => {
  const repo = await tempRepo();
  const home = tempDir("orbit-home-");
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    `defaultLifecycle: bugfix
lifecycles:
  feature:
    when: New behaviour.
    stages:
      - kind: spec
      - { name: design, kind: report, model: opus }
      - kind: build
      - kind: merge
  bugfix:
    when: A fix.
    stages:
      - { kind: spec, advance: auto }
      - { kind: build, model: sonnet }
      - { kind: review, reviewers: [{ agent: codex }] }
      - { kind: merge, maxRisk: low }
`,
  );
  const w = await loadWorkflow(repo, home);
  expect(w.defaultLifecycle).toBe("bugfix");
  expect(Object.entries(w.lifecycles!).map(([name, l]) => [name, l.when, l.stages.map((s) => s.name)])).toEqual([
    ["feature", "New behaviour.", ["spec", "design", "build", "merge"]],
    ["bugfix", "A fix.", ["spec", "build", "review", "merge"]],
  ]);
  expect(w.lifecycle).toEqual(w.lifecycles!.bugfix!.stages);
  expect(w.spec.advance).toBe("auto");
  expect(w.design).toBeUndefined();
  expect(w.implement.model).toBe("sonnet");
  expect(w.reviewers).toEqual([{ agent: "codex", model: undefined, effort: undefined }]);
  expect(w.merge.maxRisk).toBe("low");

  // Without lifecycles:, neither field is there.
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "defaultLifecycle: bugfix\n");
  const plain = await loadWorkflow(repo, home);
  expect("lifecycles" in plain || "defaultLifecycle" in plain).toBe(false);
  expect(plain.lifecycle).toEqual(defaultWorkflow.lifecycle);
});

const twoLifecycles = `defaultLifecycle: feature
lifecycles:
  feature:
    when: New behaviour.
    stages:
      - { kind: spec, advance: auto }
      - { name: design, kind: report }
      - { kind: build, model: big }
      - { kind: review, reviewers: [{ agent: claude, model: judge }] }
      - { kind: merge, maxRisk: none }
  bugfix:
    when: A fix.
    stages:
      - { kind: spec, advance: auto }
      - { kind: build, model: small }
      - { kind: review, reviewers: [{ agent: claude, model: judge }] }
      - { kind: merge, maxRisk: low, requiredChecks: [ci] }
`;

test("two lifecycles run end to end: a task with no name gets the default, and each merges on its own policy", async () => {
  const repo = await tempRepo();
  const origin = tempDir("orbit-origin-");
  await initBare(origin);
  await githubOrigin(repo, origin);
  await $`git ${"push"} -q origin main`.cwd(repo).quiet();
  await Bun.write(join(repo, ".orbit/workflow.yaml"), twoLifecycles);
  await $`git add -f .orbit && git ${"commit"} -qm workflow && git ${"push"} -q origin main`.cwd(repo).quiet();
  const home = join(repo, "home");
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  const workflow = await loadWorkflow(repo, home);

  let merges = 0;
  const h = harness(
    repo,
    workflow.lifecycle,
    {},
    {
      workflow,
      risk: () => "low",
      forge: {
        ...forge,
        open: async () => "https://example.test/pr/1",
        view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "pass" }] }),
        merge: async () => {
          merges++;
          return undefined;
        },
      },
    },
  );
  const load = async (id: string) => (await h.store.load(id))!;

  // No lifecycle: the default's stages, with its design report. maxRisk none holds the PR for the user.
  await h.create();
  await h.status("needs-you");
  expect(h.tools).toContain("design agent: submit_report");
  expect(await load("T1")).toMatchObject({ lifecycleName: "feature", stage: "merge" });
  expect(merges).toBe(0);
  const before = h.prompts.length;

  // lifecycle: bugfix: its own stages, no design, and maxRisk low lets the gate merge it.
  await h.engine.createTask({ title: "Fix b", brief: "Fix b", owned: ["*.txt"], lifecycle: "bugfix" });
  await until(() => merges === 1);
  const second = await load("T2");
  expect(second).toMatchObject({ lifecycleName: "bugfix" });
  expect(second.lifecycle!.map((s) => s.kind)).toEqual(["spec", "build", "review", "merge"]);
  expect(h.prompts.slice(before).map((p) => p.who)).toEqual(["worker", "claude/judge"]);
  expect(h.prompts.slice(before)[0]!.model).toBe("small");
});
