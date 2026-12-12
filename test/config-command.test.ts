import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configReport, formatConfig, type Group } from "../src/commands/config.ts";

/** A repo and a home folder, with the files written. */
async function setup(files: { team?: unknown; mine?: unknown; workflow?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-config-"));
  if (files.team) await Bun.write(join(dir, ".ratchet/config.json"), JSON.stringify(files.team));
  if (files.mine) await Bun.write(join(dir, "home/.config/ratchet/config.json"), JSON.stringify(files.mine));
  if (files.workflow) await Bun.write(join(dir, ".ratchet/workflow.yaml"), files.workflow);
  return dir;
}

const probe = (images: boolean) => async () => ({ options: [], images });

async function groups(files: Parameters<typeof setup>[0] = {}, p = probe(true)) {
  const dir = await setup(files);
  try {
    const r = await configReport(dir, p, join(dir, "home"));
    if (!r.ok) throw new Error(r.error);
    const group = (title: string) => r.groups.find((g) => g.title === title)!;
    /** "value | source" of a row. */
    const at = (title: string, label: string, after?: string) => {
      const rows = group(title).rows;
      const row = rows.slice(after ? rows.findIndex((x) => x.label === after) : 0).find((x) => x.label === label);
      return row && `${row.value} | ${row.source}`;
    };
    return { r, group, at };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("config prints the six groups, each value with its source", async () => {
  const { r } = await groups();
  expect(r.groups.map((g: Group) => g.title)).toEqual(["Roles", "Autonomy", "Lifecycles", "Merge policy", "Commit format", "Other settings"]);
  const out = formatConfig(r.groups, { colour: false, repo: "~/x" });
  expect(out).toContain("Ratchet config ~/x");
  expect(out).not.toContain("—");
  for (const g of r.groups) for (const row of g.rows) if (row.value !== undefined) expect(row.source).toBeTruthy();
});

test("config shows each role's agent, model, effort and images", async () => {
  const { group, at } = await groups({
    team: { orchestrator: { model: "opus" } },
    workflow: "stages:\n  build:\n    implement:\n      agent: codex\n      model: gpt-x\n",
  });
  const roles = group("Roles").rows.filter((x) => !x.indent).map((x) => x.label);
  expect(roles).toEqual(["Orchestrator", "Spec agent", "Implement", "Reviewer 1", "Reviewer 2"]);
  expect(at("Roles", "agent", "Orchestrator")).toBe("claude | the default");
  expect(at("Roles", "model", "Orchestrator")).toBe("opus | .ratchet/config.json");
  expect(at("Roles", "effort", "Orchestrator")).toBe("the agent's own | the default");
  expect(at("Roles", "agent", "Implement")).toBe("codex | .ratchet/workflow.yaml");
  expect(at("Roles", "model", "Implement")).toBe("gpt-x | .ratchet/workflow.yaml");
  expect(at("Roles", "images", "Implement")).toBe("takes pasted images | the agent");
});

test("config reads defaultAgent as a role's agent, with the file that set it", async () => {
  const { at } = await groups({ team: { defaultAgent: "codex" }, mine: { defaultAgent: "claude" } });
  expect(at("Roles", "agent", "Spec agent")).toBe("claude | ~/.config/ratchet/config.json");
  const again = await groups({ team: { defaultAgent: "codex" } });
  expect(again.at("Roles", "agent", "Spec agent")).toBe("codex | .ratchet/config.json");
});

test("config says images are unknown when the agent can't start, and keeps the other values", async () => {
  const { at } = await groups({}, async () => { throw new Error("not logged in"); });
  expect(at("Roles", "images", "Orchestrator")).toBe("unknown | the agent");
  expect(at("Roles", "agent", "Orchestrator")).toBe("claude | the default");
  expect((await groups({}, probe(false))).at("Roles", "images", "Orchestrator")).toBe("can't take pasted images | the agent");
});

test("config sources autonomy switches from the level, and a written one from its file", async () => {
  const balanced = await groups();
  expect(balanced.at("Autonomy", "level")).toBe("balanced | the default");
  expect(balanced.at("Autonomy", "spec advance")).toBe("approve | autonomy balanced");
  expect(balanced.at("Autonomy", "orchestrator.foundIssues")).toBe("roadmap | autonomy balanced");
  expect(balanced.at("Merge policy", "maxRisk")).toBe("none | autonomy balanced");
  expect(balanced.at("Merge policy", "cooldown")).toBe("0 | the default");

  const { at } = await groups({ team: { autonomy: "hands-off", orchestrator: { reviewNits: "ignore" } }, workflow: "stages:\n  merge:\n    maxRisk: none\n" });
  expect(at("Autonomy", "level")).toBe("hands-off | .ratchet/config.json");
  expect(at("Autonomy", "spec advance")).toBe("delegate | autonomy hands-off");
  expect(at("Autonomy", "orchestrator.foundIssues")).toBe("task | autonomy hands-off");
  expect(at("Autonomy", "orchestrator.reviewNits")).toBe("ignore | .ratchet/config.json");
  expect(at("Autonomy", "owned.autoWiden")).toBe("test/**, README.md | autonomy hands-off");
  expect(at("Merge policy", "maxRisk")).toBe("none | .ratchet/workflow.yaml");
  expect(at("Merge policy", "maxLines")).toBe("400 | autonomy hands-off");
});

test("a value in the personal file shows it as the source, even when the repo's file sets it too", async () => {
  const { at } = await groups({
    team: { autonomy: "hands-off", keepAwake: false, workers: { max: 5 }, orchestrator: { foundIssues: "ask" } },
    mine: { autonomy: "hands-on", keepAwake: true, workers: { max: 2 }, orchestrator: { foundIssues: "task" } },
  });
  expect(at("Autonomy", "level")).toBe("hands-on | ~/.config/ratchet/config.json");
  expect(at("Autonomy", "orchestrator.foundIssues")).toBe("task | ~/.config/ratchet/config.json");
  expect(at("Autonomy", "build advance")).toBe("approve | autonomy hands-on");
  expect(at("Other settings", "keep awake")).toBe("on | ~/.config/ratchet/config.json");
  expect(at("Other settings", "workers.max")).toBe("2 | ~/.config/ratchet/config.json");
});

test("a value set in neither file shows the default", async () => {
  const { at } = await groups({ team: { workers: { max: 5 } } });
  expect(at("Other settings", "workers.max")).toBe("5 | .ratchet/config.json");
  expect(at("Other settings", "keep awake")).toBe("on | the default");
  expect(at("Other settings", "checks.minutes")).toBe("15 | the default");
  expect(at("Other settings", "budget.run")).toBe("no limit | the default");
  expect(at("Other settings", "agent MCP servers")).toBe("off | the default");
  expect(at("Commit format", "format")).toBe("{type}({scope}): {subject} | the default");
});

test("config lists the lifecycles and their stages in order", async () => {
  const one = await groups({ workflow: "stages:\n  build:\n    research: {}\n" });
  expect(one.at("Lifecycles", "lifecycle")).toBe("spec → research → build → review → merge | .ratchet/workflow.yaml");
  expect((await groups()).at("Lifecycles", "lifecycle")).toBe("spec → build → review → merge | the default");
  const named = await groups({ workflow: "defaultLifecycle: feature\nlifecycles:\n  feature:\n    when: New.\n    stages: [{ kind: spec }, { kind: build }, { kind: merge }]\n  fix:\n    when: Fix.\n    stages: [{ kind: spec }, { kind: build }, { kind: review }, { kind: merge }]\n" });
  expect(named.at("Lifecycles", "feature")).toBe("spec → build → merge | .ratchet/workflow.yaml");
  expect(named.at("Lifecycles", "fix")).toBe("spec → build → review → merge | .ratchet/workflow.yaml");
  expect(named.at("Lifecycles", "default")).toBe("feature | .ratchet/workflow.yaml");
  expect(named.group("Roles").rows.map((x) => x.label)).toContain("fix: Reviewer 1");
});

test("config names the commit format and its file", async () => {
  expect((await groups({ workflow: "commits: plain\n" })).at("Commit format", "format")).toBe("{title} | .ratchet/workflow.yaml");
});

test("config prints the error and exits 1 when the config doesn't load, pointing at doctor", async () => {
  const dir = await setup({ workflow: "lifecycle:\n  - kind: build\n" });
  try {
    const r = await configReport(dir, probe(true), join(dir, "home"));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("ratchet doctor") });
    await Bun.write(join(dir, ".ratchet/config.json"), "{ nope");
    expect(await configReport(dir, undefined, join(dir, "home"))).toMatchObject({ ok: false, error: expect.stringContaining(".ratchet/config.json") });

    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "config"], { cwd: dir, env: { ...process.env, HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
    expect(await run.exited).toBe(1);
    expect(await new Response(run.stderr).text()).toContain("ratchet doctor");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config writes no files", async () => {
  const dir = await setup({ team: { autonomy: "hands-off" } });
  try {
    const before = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].sort();
    await configReport(dir, probe(true), join(dir, "home"));
    expect([...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].sort()).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ratchet help lists config and doctor --all", async () => {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "help"], { stdout: "pipe" });
  const out = await new Response(run.stdout).text();
  expect(out).toContain("ratchet config");
  expect(out).toContain("--all");
});
