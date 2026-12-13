import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { autonomyLevels, autonomyOf, autonomyTable } from "../src/config/autonomy.ts";
import { lifecycleProblems } from "../src/config/lifecycle.ts";
import { checkConfig, defaultSettings, defaultWorkflow, loadSettings, loadWorkflow } from "../src/config/workflow.ts";
import { doctor } from "../src/commands/doctor.ts";
import { startRuntime } from "../src/runtime.ts";
import { defaultMerge } from "../src/merge/gate.ts";

const temp = () => mkdtemp("/tmp/ra-");
async function load(files: { workflow?: string; team?: object; mine?: object } = {}) {
  const repo = await temp(), home = await temp();
  await $`git init -q -b main`.cwd(repo);
  if (files.workflow) await Bun.write(join(repo, ".ratchet/workflow.yaml"), files.workflow);
  if (files.team) await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify(files.team));
  if (files.mine) await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify(files.mine));
  const workflow = await loadWorkflow(repo, home);
  const { orchestrator } = await loadSettings(repo, home);
  return { repo, home, workflow, orchestrator, advances: workflow.lifecycle.flatMap((s): string[][] => (s.kind === "merge" ? [] : [[s.kind, s.advance]])) };
}

const steps = "stages:\n  build:\n    research: {}\n    design: {}\n";
const written = "lifecycle:\n  - kind: spec\n  - kind: report\n    name: research\n  - kind: report\n    name: design\n  - kind: build\n  - kind: review\n  - kind: merge\n";
const all = (spec: string, rest: string) => [["spec", spec], ["report", rest], ["report", rest], ["build", rest], ["review", "auto"]];
const handsOff = { maxRisk: "low", protect: [".github/**", ".ratchet/**"], maxLines: 400, maxFiles: 15, perRun: 10, cooldown: 0, checkRetries: 1, withoutChecks: false } as const;

test("the level comes from the two config files, the personal one winning, and a bad value counts as balanced", () => {
  expect(autonomyOf({}, {})).toBe("balanced");
  expect(autonomyOf({ autonomy: "hands-off" }, {})).toBe("hands-off");
  expect(autonomyOf({ autonomy: "hands-off" }, { autonomy: "hands-on" })).toBe("hands-on");
  expect(autonomyOf({ autonomy: "hands-off" }, { autonomy: "handson" })).toBe("balanced");
  expect(Object.keys(autonomyTable)).toEqual([...autonomyLevels]);
});

test("with no autonomy, and at balanced, every value is the default", async () => {
  for (const team of [undefined, { autonomy: "balanced" }]) {
    const r = await load({ team });
    expect(r.workflow).toEqual(defaultWorkflow);
    expect(r.orchestrator).toMatchObject(defaultSettings.orchestrator);
    expect((await load({ team, workflow: steps })).advances).toEqual(all("approve", "auto"));
    expect((await load({ team, workflow: written })).advances).toEqual(all("approve", "auto"));
  }
});

test("hands-off fills every unset switch, in the default and a written lifecycle", async () => {
  for (const workflow of [steps, written]) {
    const r = await load({ workflow, team: { autonomy: "hands-off" } });
    expect(r.advances).toEqual(all("delegate", "auto"));
    expect(r.workflow.spec.advance).toBe("delegate");
    expect(r.workflow.merge).toEqual({ ...handsOff, protect: [...handsOff.protect] });
    expect(r.workflow.lifecycle.at(-1)).toMatchObject({ policy: r.workflow.merge });
    expect(r.workflow.owned.alsoEditable).toEqual(["test/**", "README.md"]);
    expect(r.orchestrator).toMatchObject({ foundIssues: "task", reviewNits: "roadmap" });
  }
});

test("hands-on waits on spec, report and build, and keeps balanced's merge policy and lists", async () => {
  for (const workflow of [steps, written]) {
    const r = await load({ workflow, mine: { autonomy: "hands-on" } });
    expect(r.advances).toEqual(all("approve", "approve"));
    expect(r.workflow.merge).toEqual(defaultMerge);
    expect(r.workflow.owned.alsoEditable).toEqual([]);
    expect(r.orchestrator).toMatchObject({ foundIssues: "ask", reviewNits: "roadmap" });
  }
});

test("a written switch wins over the level key by key, even a personal one", async () => {
  const mine = { autonomy: "hands-off" };
  const r = await load({
    mine, team: { orchestrator: { foundIssues: "ask", reviewNits: "ignore" } },
    workflow: "stages:\n  spec:\n    advance: approve\n  merge:\n    maxRisk: none\nowned:\n  alsoEditable: []\n",
  });
  expect(r.workflow.spec.advance).toBe("approve");
  expect(r.workflow.merge).toMatchObject({ maxRisk: "none", maxLines: 400, maxFiles: 15, perRun: 10 });
  expect(r.workflow.owned.alsoEditable).toEqual([]);
  expect(r.orchestrator).toMatchObject({ foundIssues: "ask", reviewNits: "ignore" });

  const l = await load({ mine, workflow: "lifecycle:\n  - kind: spec\n    advance: auto\n  - kind: build\n    advance: approve\n  - kind: merge\n    protect: []\n    maxLines: 9\n" });
  expect(l.advances).toEqual([["spec", "auto"], ["build", "approve"]]);
  expect(l.workflow.merge).toMatchObject({ maxRisk: "low", protect: [], maxLines: 9, maxFiles: 15 });

  const on = await load({ mine: { autonomy: "hands-on" }, workflow: "stages:\n  spec:\n    advance: delegate\nowned:\n  alsoEditable: [docs/**]\n" });
  expect(on.workflow.spec.advance).toBe("delegate");
  expect(on.workflow.owned.alsoEditable).toEqual(["docs/**"]);
});

test("a bad merge value turns merging off at every level", async () => {
  for (const autonomy of autonomyLevels) {
    for (const bad of ["maxRisk: lwo", "maxRisk:", "maxLines: many", "protect: all"]) {
      const { workflow } = await load({ team: { autonomy }, workflow: `stages:\n  merge:\n    ${bad}\n` });
      expect(workflow.merge.maxRisk).toBe("none");
      if (bad !== "maxRisk:") expect(workflow.merge.problem).toContain("merge.");
    }
  }
});

test("a bad autonomy in either file stops launch, naming the file, and doctor fails it", async () => {
  const levels = "hands-on, balanced or hands-off";
  const cases = [
    [{ team: { autonomy: "handsoff" } }, ".ratchet/config.json"],
    [{ team: { autonomy: "hands-off" }, mine: { autonomy: "handson" } }, "~/.config/ratchet/config.json"],
  ] as const;
  for (const [files, file] of cases) {
    const { repo, home } = await load(files);
    const { lifecycle } = await checkConfig(repo, home);
    expect(lifecycle).toEqual([{ file, message: expect.stringContaining(`${file}: autonomy is`) }]);
    expect(lifecycle[0]!.message).toContain(levels);
    const checks = await doctor(repo, { required: async () => [] }, undefined, async (cmd) => ({ ok: cmd[0] === "git", out: "" }), home);
    expect(checks).toContainEqual(expect.objectContaining({ ok: false, label: "Settings", detail: lifecycle[0]!.message }));
  }
});

test("delegate is allowed on the spec stage only", async () => {
  const stages = (kind: string) => ["spec", "report", "build", "review", "merge"].map((k) => ({ kind: k, ...(k === kind ? { advance: "delegate" } : {}) }));
  expect(lifecycleProblems(stages("spec"))).toEqual([]);
  for (const kind of ["report", "build", "review"]) expect(lifecycleProblems(stages(kind))).toEqual([`lifecycle stage "${kind}": advance must be auto or approve.`]);
  const r = await load({ workflow: "lifecycle:\n  - kind: spec\n    advance: delegate\n  - kind: build\n  - kind: merge\n" });
  expect(r.workflow.spec.advance).toBe("delegate");
  expect((await checkConfig(r.repo, r.home)).lifecycle).toEqual([]);
});

test("ratchet refuses to launch with a bad autonomy", async () => {
  const { repo, home } = await load({ team: { autonomy: "full" } });
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow('.ratchet/config.json: autonomy is "full"');
});

test("the level fills every named lifecycle too", async () => {
  const workflow = "defaultLifecycle: a\nlifecycles:\n" + ["a", "b"].map((n) => `  ${n}:\n    when: ${n} work\n    stages:\n      - kind: spec\n      - kind: build\n      - kind: merge\n`).join("");
  const r = await load({ workflow, team: { autonomy: "hands-off" } });
  for (const { stages } of Object.values(r.workflow.lifecycles!)) {
    expect(stages[0]).toMatchObject({ advance: "delegate" });
    expect(stages.at(-1)).toMatchObject({ policy: { maxRisk: "low", maxLines: 400 } });
  }
  expect(r.workflow.merge.maxRisk).toBe("low");
});
