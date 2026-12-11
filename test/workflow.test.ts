import { expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { checkConfig, defaultWorkflow, loadSettings, loadWorkflow, tuiThreads, neverClash } from "../src/config/workflow.ts";
import { lifecycleProblems } from "../src/config/lifecycle.ts";
import { startRuntime } from "../src/runtime.ts";

setDefaultTimeout(30_000);

// Short and under /tmp: ratchet serve refuses a long unix socket path.
const temp = () => mkdtemp("/tmp/rc-");
async function setup(files: { workflow?: string; team?: object; mine?: object } = {}) {
  const repo = await temp(), home = await temp();
  await $`git init -q -b main`.cwd(repo);
  await $`git remote add origin https://github.com/owner/repo.git`.cwd(repo);
  if (files.workflow) await Bun.write(join(repo, ".ratchet/workflow.yaml"), files.workflow);
  if (files.team) await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify(files.team));
  if (files.mine) await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify(files.mine));
  return { repo, home };
}
test("foundIssues defaults to roadmap, the personal config wins, and a bad value counts as roadmap", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("roadmap");
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ orchestrator: { foundIssues: "task" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("task");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ orchestrator: { foundIssues: "ask" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("ask");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ orchestrator: { foundIssues: "nope" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("roadmap");
});

test("reviewNits defaults to roadmap, the personal config wins, and a bad value counts as roadmap", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("roadmap");
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ orchestrator: { reviewNits: "task" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("task");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ orchestrator: { reviewNits: "ignore" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("ignore");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ orchestrator: { reviewNits: "nope" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("roadmap");
});

test("adr is unset by default, and your own config overrides the team's", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).adr).toBeUndefined();
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ adr: "docs/adr/" }));
  expect((await loadSettings(repo, home)).adr).toBe("docs/adr/");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ adr: "" }));
  expect((await loadSettings(repo, home)).adr).toBe("docs/adr/");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ adr: "decisions/" }));
  expect((await loadSettings(repo, home)).adr).toBe("decisions/");
});

test("roadmap defaults to docs/ROADMAP.md, and your own config overrides the team's", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).roadmap).toBe("docs/ROADMAP.md");
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ roadmap: "plans/road.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("plans/road.md");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ roadmap: "mine.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("mine.md");
});

test("checks get 15 minutes by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).checks.minutes).toBe(15);
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ checks: { minutes: 30 } }));
  expect((await loadSettings(repo, home)).checks.minutes).toBe(30);
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ checks: { minutes: 5 } }));
  expect((await loadSettings(repo, home)).checks.minutes).toBe(5);
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ checks: { minutes: "soon" } }));
  expect((await loadSettings(repo, home)).checks.minutes).toBe(30);
});

test("checks run one at a time by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const concurrency = async () => (await loadSettings(repo, home)).checks.concurrency;
  expect(await concurrency()).toBe(1);
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ checks: { concurrency: 3 } }));
  expect(await concurrency()).toBe(3);
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ checks: { concurrency: 2 } }));
  expect(await concurrency()).toBe(2);
  for (const bad of ["two", 0, -1, 1.5]) {
    await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ checks: { concurrency: bad } }));
    expect(await concurrency()).toBe(3);
  }
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ checks: { concurrency: 0 } }));
  expect(await concurrency()).toBe(1);
});

test("keepAwake is on by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ keepAwake: "no" }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ keepAwake: false }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(false);
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ keepAwake: true }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
});

const refs = async (repo: string, home: string) => {
  const w = await loadWorkflow(repo, home);
  const all = [(await loadSettings(repo, home)).orchestrator, w.spec, w.research, w.design, w.implement, w.implement.escalate, ...w.reviewers];
  return all.flatMap((r) => (r ? [[r.agent, r.model]] : []));
};

test("with no config files, every role is Claude with no model", async () => {
  const { repo, home } = await setup();
  expect(await refs(repo, home)).toEqual(Array(5).fill(["claude", undefined]));
});

test("defaultAgent picks the agent for every role that names none, and the personal file wins", async () => {
  const bare = await setup({ mine: { defaultAgent: "codex" } });
  expect(await refs(bare.repo, bare.home)).toEqual(Array(5).fill(["codex", undefined]));
  const workflow = "stages:\n  build:\n    research: {}\n    design: {}\n    implement:\n      escalate: {}\n";
  const full = await setup({ workflow, team: { defaultAgent: "codex" } });
  expect(await refs(full.repo, full.home)).toEqual(Array(8).fill(["codex", undefined]));
  const both = await setup({ team: { defaultAgent: "codex" }, mine: { defaultAgent: "claude" } });
  expect(await refs(both.repo, both.home)).toEqual(Array(5).fill(["claude", undefined]));
});

const unknown: [string, { workflow?: string; team?: object; mine?: object }, string, string][] = [
  ["spec", { workflow: "stages:\n  spec:\n    agent: gemini\n" }, ".ratchet/workflow.yaml", "spec"],
  ["research", { workflow: "stages:\n  build:\n    research:\n      agent: gemini\n" }, ".ratchet/workflow.yaml", "research"],
  ["design", { workflow: "stages:\n  build:\n    design:\n      agent: gemini\n" }, ".ratchet/workflow.yaml", "design"],
  ["implement", { workflow: "stages:\n  build:\n    implement:\n      agent: gemini\n" }, ".ratchet/workflow.yaml", "implement"],
  ["escalate", { workflow: "stages:\n  build:\n    implement:\n      escalate:\n        agent: gemini\n" }, ".ratchet/workflow.yaml", "implement.escalate"],
  ["reviewer", { workflow: "stages:\n  review:\n    reviewers:\n      - agent: claude\n      - agent: gemini\n" }, ".ratchet/workflow.yaml", "reviewer 2"],
  ["review fallback", { workflow: "stages:\n  review:\n    fallback:\n      agent: gemini\n" }, ".ratchet/workflow.yaml", "review.fallback"],
  ["team orchestrator", { team: { orchestrator: { agent: "gemini" } }, mine: { orchestrator: { agent: "claude" } } }, ".ratchet/config.json", "orchestrator"],
  ["personal orchestrator", { mine: { orchestrator: { agent: "gemini" } } }, "~/.config/ratchet/config.json", "orchestrator"],
  ["defaultAgent", { team: { defaultAgent: "gemini" } }, ".ratchet/config.json", "defaultAgent"],
];
for (const [name, files, file, role] of unknown) {
  test(`an unknown agent stops the launch: ${name}`, async () => {
    const { repo, home } = await setup(files);
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(`${file}: ${role} names the agent "gemini"`);
  });
}

test("ratchet and ratchet serve exit 1 with one plain line for an unknown agent", async () => {
  const { repo, home } = await setup({ workflow: "stages:\n  spec:\n    agent: gemini\n" });
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const args of [[], ["serve"]]) {
    const r = await $`${process.execPath} ${cli} ${args}`.cwd(repo).env({ ...process.env, HOME: home }).quiet().nothrow();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString().trim()).toBe('.ratchet/workflow.yaml: spec names the agent "gemini". Ratchet runs claude or codex.');
  }
});

test("a badly shaped entry is a chat notice at launch, and Ratchet runs without it", async () => {
  const { repo, home } = await setup({
    workflow: "hooks:\n  postMerge: 3\n  taskDone: [a, 1]\nstages:\n  review:\n    maxReviews: 0\nshared: docs\ndone:\n  docs: README.md\n",
    team: { orchestrator: { mcpServers: [{ url: "http://nameless" }, { name: "empty" }] } },
    mine: { orchestrator: { mcpServers: [{ name: "ratchet", url: "http://x" }] } },
  });
  const rt = await startRuntime({ cwd: repo, demo: false, home, agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) } });
  try {
    await rt.ready;
    const bad = rt.model.state.items.flatMap((i) => (i.kind === "notice" && i.tone === "bad" ? [i.text] : []));
    const wanted = [
      ".ratchet/workflow.yaml: hooks.postMerge", ".ratchet/workflow.yaml: hooks.taskDone", ".ratchet/workflow.yaml: stages.review.maxReviews", ".ratchet/workflow.yaml: shared", ".ratchet/workflow.yaml: done.docs",
      ".ratchet/config.json: orchestrator.mcpServers[0]", ".ratchet/config.json: orchestrator.mcpServers[1]", "~/.config/ratchet/config.json: orchestrator.mcpServers[0]",
    ];
    expect(bad).toHaveLength(wanted.length);
    wanted.forEach((start, i) => expect(bad[i]).toStartWith(start));
    expect(bad[0]).toContain("falls back to its default");
  } finally { rt.stop(); }
  const w = await loadWorkflow(repo, home);
  expect(w).toMatchObject({ maxReviews: 3, shared: defaultWorkflow.shared, done: { docs: [] } });
  expect(w.hooks.postMerge).toBeUndefined();
  expect((await loadSettings(repo, home)).orchestrator.mcpServers).toBeUndefined();
  expect((await checkConfig(repo, home)).unknownAgents).toEqual([]);
});

test("tui.threads is read from the personal config only: unset or anything but full is quiet", async () => {
  expect(await tuiThreads((await setup()).home)).toBe("quiet");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "full" } } })).home)).toBe("full");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "quiet" } } })).home)).toBe("quiet");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "loud" } } })).home)).toBe("quiet");
  // The team file is never read for it.
  expect(await tuiThreads((await setup({ team: { tui: { threads: "full" } } })).home)).toBe("quiet");
});

test("owned.autoWiden loads as a list of strings, defaults to empty, and a bad shape is skipped with a warning", async () => {
  expect(defaultWorkflow.owned.autoWiden).toEqual([]);
  const good = await setup({ workflow: "owned:\n  autoWiden: [test/**, README.md]\n" });
  expect((await loadWorkflow(good.repo, good.home)).owned.autoWiden).toEqual(["test/**", "README.md"]);
  const none = await setup({ workflow: "done:\n  checks: []\n" });
  expect((await loadWorkflow(none.repo, none.home)).owned.autoWiden).toEqual([]);
  const notList = await setup({ workflow: "owned:\n  autoWiden: test\n" });
  expect((await loadWorkflow(notList.repo, notList.home)).owned.autoWiden).toEqual([]);
  const mixed = await setup({ workflow: "owned:\n  autoWiden: [test/**, 3]\n" });
  expect((await loadWorkflow(mixed.repo, mixed.home)).owned.autoWiden).toEqual(["test/**"]);
  for (const [r, text] of [[notList, "isn't a list"], [mixed, "aren't text"]] as const) {
    const skipped = (await checkConfig(r.repo, r.home)).skipped.map((p) => p.message);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toStartWith(".ratchet/workflow.yaml: owned.autoWiden");
    expect(skipped[0]).toContain(text);
  }
  expect((await checkConfig(good.repo, good.home)).skipped).toEqual([]);
});

test("stages.review.fallback is one agent ref, and unset when the key is absent", async () => {
  expect(defaultWorkflow.reviewFallback).toBeUndefined();
  const none = await setup({ workflow: "stages:\n  review:\n    maxReviews: 2\n" });
  expect((await loadWorkflow(none.repo, none.home)).reviewFallback).toBeUndefined();
  const set = await setup({ workflow: "stages:\n  review:\n    fallback:\n      agent: codex\n      model: gpt\n      effort: high\n" });
  expect((await loadWorkflow(set.repo, set.home)).reviewFallback).toEqual({ agent: "codex", model: "gpt", effort: "high" });
});

test("done.docs is empty by default, keeps only text entries and adds to the paths that never clash", async () => {
  const unset = await setup();
  expect((await loadWorkflow(unset.repo, unset.home)).done.docs).toEqual([]);
  const { repo, home } = await setup({ workflow: "done:\n  docs: [README.md, 1]\n" });
  const w = await loadWorkflow(repo, home);
  expect(w.done.docs).toEqual(["README.md"]);
  expect(neverClash(w)).toEqual([...defaultWorkflow.shared, "README.md"]);
  expect((await checkConfig(repo, home)).skipped.map((p) => p.message)).toEqual([".ratchet/workflow.yaml: done.docs holds entries that aren't text, so they're skipped."]);
});

const kinds = async (repo: string, home: string) => (await loadWorkflow(repo, home)).lifecycle.map((s) => [s.kind, s.name]);
const plain = [["spec", "spec"], ["build", "build"], ["review", "review"], ["merge", "merge"]];

test("with no workflow file, or none of research and design, the default list is spec, build, review, merge", async () => {
  const none = await setup();
  expect(await kinds(none.repo, none.home)).toEqual(plain);
  expect(await loadWorkflow(none.repo, none.home)).toMatchObject(JSON.parse(JSON.stringify(defaultWorkflow)));
  expect(defaultWorkflow.lifecycle.map((s) => [s.kind, s.name])).toEqual(plain);
  const some = await setup({ workflow: "stages:\n  review:\n    maxReviews: 2\nmerge:\n  maxRisk: low\n" });
  expect(await kinds(some.repo, some.home)).toEqual(plain);
  const w = await loadWorkflow(some.repo, some.home);
  expect(w).toMatchObject({ maxReviews: 2, merge: { maxRisk: "low" } });
  expect(w.lifecycle[2]).toMatchObject({ maxReviews: 2, reviewers: w.reviewers, advance: "auto", checks: [] });
  expect(w.lifecycle[3]).toMatchObject({ policy: { maxRisk: "low" } });
});

test("the default list carries what stages: sets, with research and design as report stages", async () => {
  const { repo, home } = await setup({ workflow: `stages:
  spec: { advance: auto, checks: [a], instructions: Write it. }
  build:
    research: { model: opus, checks: [b] }
    design: { agent: codex }
    implement: { model: sonnet, instructions: Build it., escalate: { model: opus } }
  review: { reviewers: [{ agent: codex }], fallback: { agent: claude }, maxReviews: 2 }
  merge: { maxRisk: high }
` });
  const w = await loadWorkflow(repo, home);
  expect(w.lifecycle).toEqual([
    { kind: "spec", name: "spec", ...w.spec },
    { kind: "report", name: "research", ...w.research!, advance: "auto" },
    { kind: "report", name: "design", ...w.design!, advance: "auto" },
    { kind: "build", name: "build", ...w.implement, checks: [], advance: "auto" },
    { kind: "review", name: "review", reviewers: w.reviewers, fallback: w.reviewFallback, maxReviews: 2, checks: [], advance: "auto" },
    { kind: "merge", name: "merge", policy: w.merge },
  ]);
  expect(w.lifecycle[0]).toMatchObject({ advance: "auto", checks: ["a"], instructions: "Write it." });
  expect(w.lifecycle[3]).toMatchObject({ model: "sonnet", escalate: { agent: "claude", model: "opus" } });
});

// ADR 0022's example.
const example = `done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve
  - name: threat-model
    kind: report
    agent: claude
    model: opus
    instructions:
      skills: [threat-modeling]
      prompt: List what this change could expose.
  - kind: build
    agent: claude
    model: sonnet
    escalate: { agent: claude, model: opus }
    instructions:
      rules:
        never: [Weaken or delete a test to make it pass]
    checks: [bun run lint]
  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - { agent: codex }
    instructions:
      skills: [security-review]
  - kind: review
    maxReviews: 3
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }
  - kind: merge
    maxRisk: low
    protect: [".github/**", ".ratchet/**"]
    required: [ci]
`;
test("a written lifecycle is read in order and passes the rules", async () => {
  const { repo, home } = await setup({ workflow: example });
  expect(await kinds(repo, home)).toEqual([["spec", "spec"], ["report", "threat-model"], ["build", "build"], ["review", "security"], ["review", "review"], ["merge", "merge"]]);
  const { lifecycle } = await loadWorkflow(repo, home);
  expect(lifecycle[0]).toMatchObject({ advance: "approve", agent: "claude" });
  expect(lifecycle[2]).toMatchObject({ model: "sonnet", checks: ["bun run lint"], escalate: { model: "opus" }, advance: "auto" });
  expect(lifecycle[4]).toMatchObject({ maxReviews: 3, fallback: { agent: "codex" } });
  expect(lifecycle[5]).toMatchObject({ policy: { maxRisk: "low", required: ["ci"] } });
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  (await startRuntime({ cwd: repo, demo: false, home })).stop();
});

test("a written lifecycle sets the merge policy and the roles read outside the stage list", async () => {
  const { repo, home } = await setup({ workflow: example });
  const w = await loadWorkflow(repo, home);
  expect(w.merge).toMatchObject({ maxRisk: "low", required: ["ci"], protect: [".github/**", ".ratchet/**"] });
  expect(w.implement).toMatchObject({ model: "sonnet", escalate: { model: "opus" } });
  expect(w.reviewers.map((r) => r.agent)).toEqual(["codex", "claude"]);
  expect(w.reviewFallback).toMatchObject({ agent: "codex" });
});

test("an unknown agent in a written lifecycle stops launch, and a bad maxReviews is skipped with a warning", async () => {
  const { repo, home } = await setup({ workflow: "lifecycle:\n  - { kind: spec, agent: gemini }\n  - { kind: build, escalate: { agent: gpt } }\n  - { kind: review, maxReviews: 0, reviewers: [{ agent: grok }] }\n  - kind: merge\n" });
  const found = await checkConfig(repo, home);
  expect(found.unknownAgents.map((p) => p.agent)).toEqual(["gemini", "gpt", "grok"]);
  expect(found.skipped.map((p) => p.message)).toEqual([".ratchet/workflow.yaml: lifecycle.review.maxReviews isn't a whole number above 0, so it's 3."]);
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(`lifecycle.spec names the agent "gemini"`);
});

test("ratchet and ratchet serve exit 1 with one plain line for a broken lifecycle", async () => {
  const { repo, home } = await setup({ workflow: "lifecycle:\n  - kind: spec\n  - kind: merge\n" });
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const args of [[], ["serve"]]) {
    const r = await $`${process.execPath} ${cli} ${args}`.cwd(repo).env({ ...process.env, HOME: home }).quiet().nothrow();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString().trim()).toBe(".ratchet/workflow.yaml: lifecycle has no build stage: there must be at least one.");
  }
});

test("lifecycle: with stages: or a top-level merge: names both keys", async () => {
  for (const [key, block] of [["stages", "stages:\n  spec: {}\n"], ["merge", "merge:\n  maxRisk: low\n"]] as const) {
    const { repo, home } = await setup({ workflow: example + block });
    expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([`.ratchet/workflow.yaml: has both lifecycle: and ${key}:. Keep only one.`]);
  }
});

const spec = { kind: "spec" }, build = { kind: "build" }, review = { kind: "review" }, merge = { kind: "merge" };
const report = (name: string) => ({ kind: "report", name });
const nameRule = "name must be a short lowercase word";
const specRule = "there must be exactly one spec stage, and it comes first.";
const mergeRule = "there must be exactly one merge stage, and it comes last.";
const broken: [string, unknown, string[]][] = [
  ["not a list", "spec", ["lifecycle: must be a list of stages."]],
  ["empty value", null, ["lifecycle: must be a list of stages."]],
  ["unknown kind", [spec, { kind: "deploy", name: "ship" }, build, merge], [`stage "ship": kind must be`]],
  ["no kind or name", [spec, {}, build, merge], ["stage 2: kind must be"]],
  ["duplicate name", [spec, build, build, merge], [`stage "build": name must be unique, and stages 2 and 3`]],
  ["plan", [spec, report("plan"), build, merge], [`stage "plan": name can't be plan.`]],
  ["capitals", [spec, report("Notes"), build, merge], [`stage "Notes": ${nameRule}`]],
  ["leading digit", [spec, report("1st"), build, merge], [`stage "1st": ${nameRule}`]],
  ["too long", [spec, report("a".repeat(21)), build, merge], [nameRule]],
  ["name not text", [spec, { kind: "report", name: 3 }, build, merge], [`stage 2: ${nameRule}`]],
  ["escalate off build", [{ ...spec, escalate: {} }, build, merge], [`stage "spec": a spec stage doesn't take escalate.`]],
  ["reviewers off review", [spec, { ...build, reviewers: [], maxReviews: 1 }, merge], [`stage "build": a build stage doesn't take reviewers, maxReviews.`]],
  ["agent on merge", [spec, build, { ...merge, agent: "claude", advance: "auto" }], [`stage "merge": a merge stage doesn't take agent, advance.`]],
  ["merge key elsewhere", [spec, { ...build, maxRisk: "low" }, merge], [`stage "build": a build stage doesn't take maxRisk.`]],
  ["report named after a task file", [spec, report("brief"), build, merge], [`stage "brief": a report stage can't be named brief`]],
  ["advance", [spec, { ...build, advance: "never" }, merge], [`stage "build": advance must be auto or approve.`]],
  ["no spec", [build, merge], [`no spec stage: ${specRule}`]],
  ["two specs", [spec, { ...spec, name: "again" }, build, merge], [`stage "again": ${specRule}`]],
  ["spec not first", [build, spec, merge], [`stage "spec": ${specRule}`]],
  ["no build", [spec, merge], ["no build stage"]],
  ["no merge", [spec, build], [`no merge stage: ${mergeRule}`]],
  ["two merges", [spec, build, merge, { ...merge, name: "again" }], [`stage "again": ${mergeRule}`]],
  ["merge not last", [spec, build, merge, report("notes")], [`stage "merge": ${mergeRule}`]],
  ["build after the last review", [spec, build, review, { ...build, name: "more" }, merge], [`stage "more": no build stage may come after the last review stage.`]],
  ["nine stages", [spec, build, ...["a", "b", "c", "d", "e", "f"].map(report), merge], [`stage "merge": there can be at most 8 stages.`]],
];
for (const [name, list, wanted] of broken) {
  test(`a lifecycle rule: ${name}`, () => {
    const got = lifecycleProblems(list);
    expect(got).toHaveLength(wanted.length);
    wanted.forEach((w, i) => expect(got[i]).toContain(w));
  });
}

test("a lifecycle may have 8 stages, no review, and agent settings on a review stage", () => {
  expect(lifecycleProblems([spec, build, ...["a", "b", "c", "d", "e"].map(report), merge])).toEqual([]);
  expect(lifecycleProblems([spec, build, merge])).toEqual([]);
  expect(lifecycleProblems([spec, build, { ...review, agent: "codex", model: "x", effort: "low" }, merge])).toEqual([]);
});

test("a broken lifecycle is reported and never swapped for the default list", async () => {
  const { repo, home } = await setup({ workflow: "lifecycle:\n  - kind: build\n" });
  expect(await kinds(repo, home)).toEqual([["build", "build"]]);
  const messages = (await checkConfig(repo, home)).lifecycle.map((p) => p.message);
  expect(messages).toHaveLength(2);
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(messages.join(" "));
});

test("done.checkRetries defaults to 1, keeps 0, and a bad value is skipped with a warning", async () => {
  const load = async (done: string) => {
    const { repo, home } = await setup({ workflow: `done:\n  checks: []\n${done}` });
    return { retries: (await loadWorkflow(repo, home)).done.checkRetries, skipped: (await checkConfig(repo, home)).skipped.map((p) => p.message) };
  };
  expect(await load("")).toEqual({ retries: 1, skipped: [] });
  expect(await load("  checkRetries: 0\n")).toEqual({ retries: 0, skipped: [] });
  expect(await load("  checkRetries: 3\n")).toEqual({ retries: 3, skipped: [] });
  expect(await load("  checkRetries: -1\n")).toEqual({ retries: 1, skipped: [".ratchet/workflow.yaml: done.checkRetries isn't a whole number, 0 or above, so it's 1."] });
});

// ADR 0022's named workflow.
const named = `workflows:
  pr:
    on: pr
    post: comment
    steps:
      - name: context
        kind: report
        instructions:
          skills: [code-map]
      - kind: report
        model: opus
        effort: high
        checks: [bun run lint]
      - name: security
        kind: review
        maxReviews: 1
        reviewers:
          - { agent: codex }
        fallback: { agent: claude }
        instructions:
          skills: [security-review]
  quiet:
    on: pr
    steps:
      - kind: review
`;

test("a valid workflows: block loads each workflow with its steps in order, and launches", async () => {
  const { repo, home } = await setup({ workflow: named });
  const { workflows } = await loadWorkflow(repo, home);
  expect(Object.keys(workflows)).toEqual(["pr", "quiet"]);
  expect(workflows.pr).toEqual({
    on: "pr", post: "comment", steps: [
      { kind: "report", name: "context", agent: "claude", instructions: "Use these skills: code-map.", checks: [] },
      { kind: "report", name: "report", agent: "claude", model: "opus", effort: "high", checks: ["bun run lint"] },
      { kind: "review", name: "security", reviewers: [{ agent: "codex" }], fallback: { agent: "claude" }, maxReviews: 1, instructions: "Use these skills: security-review.", checks: [] },
    ],
  });
  expect(workflows.quiet!.post).toBeUndefined();
  expect(workflows.quiet!.steps).toMatchObject([{ kind: "review", name: "review", reviewers: defaultWorkflow.reviewers, maxReviews: defaultWorkflow.maxReviews }]);
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  const rt = await startRuntime({ cwd: repo, demo: false, home, agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) } });
  try { await rt.ready; } finally { rt.stop(); }
});

test("with no workflows: block there are no workflows", async () => {
  expect(defaultWorkflow.workflows).toEqual({});
  for (const files of [{}, { workflow: "done:\n  checks: []\n" }]) {
    const { repo, home } = await setup(files);
    expect((await loadWorkflow(repo, home)).workflows).toEqual({});
    expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  }
});

const onlyRead = "a named workflow edits and merges nothing, so only report and review steps are allowed.";
const oneStep = "steps must be a list with at least one step.";
const steps = (list: string) => `workflows:\n  pr:\n    on: pr\n    steps: ${list}\n`;
const badWorkflows: [string, string, string][] = [
  ["build step", steps("[{ kind: build, name: fix }]"), `workflow "pr" step "fix": ${onlyRead}`],
  ["merge step", steps("[{ kind: merge }]"), `workflow "pr" step "merge": ${onlyRead}`],
  ["not a map", "workflows: [pr]\n", "workflows: must be a map of name to workflow."],
  ["no on", "workflows:\n  pr:\n    steps: [{ kind: report }]\n", `workflow "pr": on must be pr.`],
  ["bad on", "workflows:\n  pr:\n    on: push\n    steps: [{ kind: report }]\n", `workflow "pr": on must be pr.`],
  ["bad post", steps("[{ kind: report }]") + "    post: approve\n", `workflow "pr": post must be comment, or unset.`],
  ["no steps", "workflows:\n  pr:\n    on: pr\n", `workflow "pr": ${oneStep}`],
  ["empty steps", steps("[]"), `workflow "pr": ${oneStep}`],
  ["unknown kind", steps("[{ kind: spec }]"), `workflow "pr" step "spec": kind must be report or review.`],
  ["no kind or name", steps("[{}]"), `workflow "pr" step 1: kind must be report or review.`],
  ["duplicate name", steps("[{ kind: report }, { kind: review, name: report }]"), `workflow "pr" step "report": step names must be unique within a workflow.`],
];
for (const [name, workflow, message] of badWorkflows) {
  test(`a workflow rule stops the launch: ${name}`, async () => {
    const { repo, home } = await setup({ workflow });
    const line = `.ratchet/workflow.yaml: ${message}`;
    expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([line]);
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(line);
  });
}

test("ratchet and ratchet serve exit 1 with one plain line for a build or merge step", async () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const kind of ["build", "merge"]) {
    const { repo, home } = await setup({ workflow: steps(`[{ kind: ${kind} }]`) });
    for (const args of [[], ["serve"]]) {
      const r = await $`${process.execPath} ${cli} ${args}`.cwd(repo).env({ ...process.env, HOME: home }).quiet().nothrow();
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString().trim()).toBe(`.ratchet/workflow.yaml: workflow "pr" step "${kind}": ${onlyRead}`);
    }
  }
});

test("an unknown agent in a workflow stops the launch, naming the workflow and step", async () => {
  for (const [list, role] of [
    ["[{ name: context, kind: report, agent: gemini }]", "workflows.pr.context"],
    ["[{ name: security, kind: review, reviewers: [{ agent: gemini }] }]", "workflows.pr.security reviewer 1"],
    ["[{ kind: review, fallback: { agent: gemini } }]", "workflows.pr.review fallback"],
  ] as const) {
    const { repo, home } = await setup({ workflow: steps(list) });
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(`.ratchet/workflow.yaml: ${role} names the agent "gemini"`);
  }
});

const unsupported = ".ratchet/workflow.yaml: lifecycles: isn't supported yet. Use one lifecycle: for now.";
const three = [{ kind: "spec" }, { kind: "build" }, { kind: "merge" }];
const good = { when: "A fix.", stages: three };
const nameBroken = "name must be a short lowercase word: letters, digits and dashes, starting with a letter, at most 20 characters.";

/** checkConfig's lifecycle messages without the file, for a workflow.yaml written as an object. JSON is YAML. */
const lifecycleMessages = async (workflow: object) => {
  const { repo, home } = await setup({ workflow: JSON.stringify(workflow) });
  return (await checkConfig(repo, home)).lifecycle.map((p) => p.message.replace(".ratchet/workflow.yaml: ", ""));
};
const notYet = unsupported.replace(".ratchet/workflow.yaml: ", "");
const noDefault = "defaultLifecycle is missing. Name one of the lifecycles.";
const noMap = "lifecycles: must be a map of name to lifecycle, with at least one.";

test("lifecycles: that breaks no rule is still refused, and so ratchet doesn't launch", async () => {
  const { repo, home } = await setup({ workflow: JSON.stringify({ defaultLifecycle: "bugfix", lifecycles: { bugfix: good } }) });
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [{ file: ".ratchet/workflow.yaml", message: unsupported }], skipped: [] });
});

test("lifecycles: and defaultLifecycle report every refusal in ADR 0025", async () => {
  const named = (lifecycles: unknown, defaultLifecycle: unknown = "bugfix") => ({ defaultLifecycle, lifecycles });
  const cases: [object, string[]][] = [
    ...(["lifecycle", "stages", "merge"] as const).map((key): [object, string[]] => [
      { ...named({ bugfix: good }), [key]: key === "lifecycle" ? three : {} },
      [`has both lifecycles: and ${key}:. Keep only one.`, notYet],
    ]),
    [{ lifecycles: { bugfix: good } }, [noDefault, notYet]],
    [named({ bugfix: good }, "feature"), [`defaultLifecycle names "feature", and there's no lifecycle by that name.`, notYet]],
    [{ defaultLifecycle: "bugfix" }, ["defaultLifecycle is written without lifecycles:."]],
    [{ lifecycles: {} }, [noMap, noDefault, notYet]],
    [{ lifecycles: null }, [noMap, noDefault, notYet]],
    [{ lifecycles: [good] }, [noMap, noDefault, notYet]],
    [named({ Bug: good }, "Bug"), [`lifecycle "Bug": ${nameBroken}`, notYet]],
    [named({ ["a".repeat(21)]: good }, "a".repeat(21)), [`lifecycle "${"a".repeat(21)}": ${nameBroken}`, notYet]],
    [named({ plan: good }, "plan"), [`lifecycle "plan": name can't be plan.`, notYet]],
    [named({ bugfix: { stages: three } }), [`lifecycle "bugfix": when must say what the lifecycle is for.`, notYet]],
    [named({ bugfix: { when: "  ", stages: three } }), [`lifecycle "bugfix": when must say what the lifecycle is for.`, notYet]],
    [named({ bugfix: { when: 3, stages: three } }), [`lifecycle "bugfix": when must say what the lifecycle is for.`, notYet]],
    [named({ bugfix: { when: "A fix." } }), [`lifecycle "bugfix": has no stages.`, notYet]],
    [named({ bugfix: { ...good, autonomy: "balanced" } }), [`lifecycle "bugfix": a lifecycle takes when and stages, not autonomy.`, notYet]],
    [named({ bugfix: { when: "A fix.", stages: {} } }), [`lifecycle "bugfix": stages must be a list of stages.`, notYet]],
  ];
  for (const [workflow, expected] of cases) expect(await lifecycleMessages(workflow)).toEqual(expected);
});

test("each named lifecycle's stages follow the rules of lifecycle:, and each message names the lifecycle", async () => {
  for (const [, stages, expected] of broken) {
    const named = lifecycleProblems(stages, "bugfix");
    expect(named).toEqual(lifecycleProblems(stages).map((m) => m.replace(/^lifecycle/, 'lifecycle "bugfix"').replace(": must be a list", ": stages must be a list")));
    expect(named.length).toBe(expected.length);
  }
  const messages = await lifecycleMessages({
    defaultLifecycle: "bugfix",
    lifecycles: {
      bugfix: { when: "A fix.", stages: [{ kind: "spec" }, { kind: "build" }, { kind: "review", advance: "later" }, { kind: "merge" }] },
      feature: { when: "New.", stages: [{ kind: "build" }, { kind: "merge" }] },
    },
  });
  expect(messages).toEqual([
    `lifecycle "bugfix" stage "review": advance must be auto or approve.`,
    `lifecycle "feature" has no spec stage: there must be exactly one spec stage, and it comes first.`,
    notYet,
  ]);
});

test("an unknown agent or a bad maxReviews anywhere in a named lifecycle is reported", async () => {
  const stages = [
    { kind: "spec", agent: "gemini" },
    { kind: "report", name: "design", agent: "llama" },
    { kind: "build", escalate: { agent: "gpt" } },
    { kind: "review", maxReviews: 0, reviewers: [{ agent: "grok" }], fallback: { agent: "qwen" } },
    { kind: "merge" },
  ];
  const { repo, home } = await setup({ workflow: JSON.stringify({ defaultLifecycle: "feature", lifecycles: { feature: good, bugfix: { when: "A fix.", stages } } }) });
  const found = await checkConfig(repo, home);
  expect(found.unknownAgents.map((p) => p.message.split(" names the agent ")[0]!.replace(".ratchet/workflow.yaml: ", ""))).toEqual([
    "lifecycles.bugfix.spec", "lifecycles.bugfix.design", "lifecycles.bugfix.build escalate",
    "lifecycles.bugfix.review reviewer 1", "lifecycles.bugfix.review fallback",
  ]);
  expect(found.skipped.map((p) => p.message)).toEqual([".ratchet/workflow.yaml: lifecycles.bugfix.review.maxReviews isn't a whole number above 0, so it's 3."]);
});
