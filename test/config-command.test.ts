import { takesEffect as effectOf } from "../src/config/change.ts";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testGlobs } from "../src/config/autonomy.ts";
import { configReport, formatConfig, type Group } from "../src/commands/config.ts";
import { unifiedDiff } from "../src/config/change.ts";

/** A repo and a home folder, with the files written. */
async function setup(files: { team?: unknown; mine?: unknown; workflow?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orbit-config-"));
  if (files.team) await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(files.team));
  if (files.mine) await Bun.write(join(dir, "home/.config/orbit/config.json"), JSON.stringify(files.mine));
  if (files.workflow) await Bun.write(join(dir, ".orbit/workflow.yaml"), files.workflow);
  return dir;
}

async function groups(files: Parameters<typeof setup>[0] = {}) {
  const dir = await setup(files);
  try {
    const r = await configReport(dir, join(dir, "home"));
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
  expect(r.groups.map((g: Group) => g.title)).toEqual([
    "Roles",
    "Autonomy",
    "Lifecycles",
    "Merge policy",
    "Commit format",
    "Other settings",
  ]);
  const out = formatConfig(r.groups, { colour: false, repo: "~/x", verbose: true });
  expect(out).toContain("Orbit config ~/x");
  expect(out).not.toContain("—");
  for (const g of r.groups) for (const row of g.rows) if (row.value !== undefined) expect(row.source).toBeTruthy();
});

test("config shows each role's agent, model and effort", async () => {
  const { group, at } = await groups({
    team: { orchestrator: { model: "opus" } },
    workflow: "stages:\n  build:\n    implement:\n      agent: codex\n      model: gpt-x\n",
  });
  const roles = group("Roles")
    .rows.filter((x) => !x.indent)
    .map((x) => x.label);
  expect(roles).toEqual(["Orchestrator", "Helper", "Spec agent", "Implement", "Reviewer 1", "Reviewer 2"]);
  expect(at("Roles", "agent", "Orchestrator")).toBe("claude | the default");
  expect(at("Roles", "model", "Orchestrator")).toBe("opus | .orbit/config.json");
  expect(at("Roles", "effort", "Orchestrator")).toBe("the agent's own | the default");
  expect(at("Roles", "agent", "Implement")).toBe("codex | .orbit/workflow.yaml");
  expect(at("Roles", "model", "Implement")).toBe("gpt-x | .orbit/workflow.yaml");
  expect(group("Roles").rows.some((x) => x.label === "images")).toBe(false);
});

test("config shows the helper's agent, and the file that set it", async () => {
  const { at } = await groups({
    team: { helper: { agent: "codex", model: "gpt-x" } },
    mine: { helper: { agent: "claude", effort: "high" } },
  });
  expect(at("Roles", "agent", "Helper")).toBe("claude | ~/.config/orbit/config.json");
  // The personal file picked another agent, so the team's model goes with the team's agent.
  expect(at("Roles", "model", "Helper")).toBe("the agent's own | the default");
  expect(at("Roles", "effort", "Helper")).toBe("high | ~/.config/orbit/config.json");
  const plain = await groups({ team: { defaultAgent: "codex", orchestrator: { agent: "claude" } } });
  expect(plain.at("Roles", "agent", "Helper")).toBe("codex | .orbit/config.json");
});

test("config reads defaultAgent as a role's agent, with the file that set it", async () => {
  const { at } = await groups({ team: { defaultAgent: "codex" }, mine: { defaultAgent: "claude" } });
  expect(at("Roles", "agent", "Spec agent")).toBe("claude | ~/.config/orbit/config.json");
  const again = await groups({ team: { defaultAgent: "codex" } });
  expect(again.at("Roles", "agent", "Spec agent")).toBe("codex | .orbit/config.json");
});

test("config sources autonomy switches from the level, and a written one from its file", async () => {
  const balanced = await groups();
  expect(balanced.at("Autonomy", "level")).toBe("balanced | the default");
  expect(balanced.at("Autonomy", "spec advance")).toBe("approve | autonomy balanced");
  expect(balanced.at("Autonomy", "orchestrator.foundIssues")).toBe("roadmap | autonomy balanced");
  expect(balanced.at("Merge policy", "maxRisk")).toBe("none | autonomy balanced");
  expect(balanced.at("Merge policy", "cooldownMinutes")).toBe("0 | the default");

  const { at } = await groups({
    team: { autonomy: "hands-off", orchestrator: { reviewNits: "ignore" } },
    workflow: "stages:\n  merge:\n    maxRisk: none\n",
  });
  expect(at("Autonomy", "level")).toBe("hands-off | .orbit/config.json");
  expect(at("Autonomy", "spec advance")).toBe("delegate | autonomy hands-off");
  expect(at("Autonomy", "orchestrator.foundIssues")).toBe("task | autonomy hands-off");
  expect(at("Autonomy", "orchestrator.reviewNits")).toBe("ignore | .orbit/config.json");
  expect(at("Autonomy", "owned.alsoEditable")).toBe([...testGlobs, "README.md"].join(", ") + " | autonomy hands-off");
  expect(at("Merge policy", "maxRisk")).toBe("none | .orbit/workflow.yaml");
  expect(at("Merge policy", "maxLines")).toBe("400 | autonomy hands-off");
});

test("config shows a size limit set to none as no limit, from the file that set it", async () => {
  for (const autonomy of ["hands-off", "balanced", "hands-on"]) {
    const { r, at } = await groups({
      team: { autonomy },
      workflow: "stages:\n  merge:\n    maxRisk: low\n    maxLines: none\n    maxFiles: none\n",
    });
    expect(at("Merge policy", "maxLines")).toBe("no limit | .orbit/workflow.yaml");
    expect(at("Merge policy", "maxFiles")).toBe("no limit | .orbit/workflow.yaml");
    expect(r.reading.join("\n")).toContain("A PR merges by itself when its risk is low or lower, with");
    expect(r.reading.join("\n")).not.toContain("it changes at most");
  }
  const one = await groups({ team: { autonomy: "hands-off" }, workflow: "stages:\n  merge:\n    maxLines: none\n" });
  expect(one.at("Merge policy", "maxFiles")).toBe("15 | autonomy hands-off");
  expect(one.r.reading.join("\n")).toContain("it changes at most 15 files");
  expect(one.r.reading.join("\n")).not.toMatch(/at most \d+ lines/);
});

test("a value in the personal file shows it as the source, even when the repo's file sets it too", async () => {
  const { at } = await groups({
    team: {
      autonomy: "hands-off",
      keepAwake: false,
      workers: { max: 5, startOverlappingTasks: true },
      orchestrator: { foundIssues: "ask" },
    },
    mine: {
      autonomy: "hands-on",
      keepAwake: true,
      workers: { max: 2, startOverlappingTasks: false },
      orchestrator: { foundIssues: "task" },
    },
  });
  expect(at("Autonomy", "level")).toBe("hands-on | ~/.config/orbit/config.json");
  expect(at("Autonomy", "orchestrator.foundIssues")).toBe("task | ~/.config/orbit/config.json");
  expect(at("Autonomy", "build advance")).toBe("approve | autonomy hands-on");
  expect(at("Other settings", "keep awake")).toBe("on | ~/.config/orbit/config.json");
  expect(at("Other settings", "workers.max")).toBe("2 | ~/.config/orbit/config.json");
  expect(at("Other settings", "workers.startOverlappingTasks")).toBe("off | ~/.config/orbit/config.json");
});

test("workers.maxAcrossRepos shows with its source, and one in the repo's file doesn't count", async () => {
  const mine = await groups({ mine: { workers: { maxAcrossRepos: 4 } } });
  expect(mine.at("Other settings", "workers.maxAcrossRepos")).toBe("4 | ~/.config/orbit/config.json");
  const team = await groups({ team: { workers: { maxAcrossRepos: 4 } } });
  expect(team.at("Other settings", "workers.maxAcrossRepos")).toBe("no limit | the default");
});

test("workers.maxAcrossReposWhenQuiet shows with its source, and one in the repo's file doesn't count", async () => {
  const mine = await groups({ mine: { workers: { maxAcrossReposWhenQuiet: 6 } } });
  expect(mine.at("Other settings", "workers.maxAcrossReposWhenQuiet")).toBe("6 | ~/.config/orbit/config.json");
  const team = await groups({ team: { workers: { maxAcrossReposWhenQuiet: 6 } } });
  expect(team.at("Other settings", "workers.maxAcrossReposWhenQuiet")).toBe("off | the default");
});

test("holdNewWorkWhenMachineBusy shows with its source, and one in the repo's file doesn't count", async () => {
  for (const [value, shown] of [
    [true, "on"],
    [false, "off"],
  ] as const)
    expect(
      (await groups({ mine: { holdNewWorkWhenMachineBusy: value } })).at(
        "Other settings",
        "holdNewWorkWhenMachineBusy",
      ),
    ).toBe(`${shown} | ~/.config/orbit/config.json`);
  expect(
    (await groups({ team: { holdNewWorkWhenMachineBusy: true } })).at("Other settings", "holdNewWorkWhenMachineBusy"),
  ).toBe("off | the default");
});

test("a value set in neither file shows the default", async () => {
  const { at } = await groups({ team: { workers: { max: 5 } } });
  expect(at("Other settings", "workers.max")).toBe("5 | .orbit/config.json");
  expect(at("Other settings", "workers.startOverlappingTasks")).toBe("on | the default");
  expect(at("Other settings", "keep awake")).toBe("on | the default");
  expect(at("Other settings", "checks.timeoutMinutes")).toBe("15 | the default");
  expect(at("Other settings", "budget.totalTokens")).toBe("no limit | the default");
  expect(at("Other settings", "orchestrator.useAgentsOwnMcpServers")).toBe("off | the default");
  expect(at("Other settings", "orchestrator.pickSkillsForTasks")).toBe("off | the default");
  expect(at("Commit format", "format")).toBe("{type}({scope}): {subject} | the default");
});

test("config lists the lifecycles and their stages in order", async () => {
  const one = await groups({ workflow: "stages:\n  build:\n    research: {}\n" });
  expect(one.at("Lifecycles", "lifecycle")).toBe("spec → research → build → review → merge | .orbit/workflow.yaml");
  expect((await groups()).at("Lifecycles", "lifecycle")).toBe("spec → build → review → merge | the default");
  const named = await groups({
    workflow:
      "defaultLifecycle: feature\nlifecycles:\n  feature:\n    when: New.\n    stages: [{ kind: spec }, { kind: build }, { kind: merge }]\n  fix:\n    when: Fix.\n    stages: [{ kind: spec }, { kind: build }, { kind: review }, { kind: merge }]\n",
  });
  expect(named.at("Lifecycles", "feature")).toBe("spec → build → merge | .orbit/workflow.yaml");
  expect(named.at("Lifecycles", "fix")).toBe("spec → build → review → merge | .orbit/workflow.yaml");
  expect(named.at("Lifecycles", "default")).toBe("feature | .orbit/workflow.yaml");
  expect(named.group("Roles").rows.map((x) => x.label)).toContain("fix: Reviewer 1");
});

test("config names the commit format and its file", async () => {
  expect((await groups({ workflow: "commits: plain\n" })).at("Commit format", "format")).toBe(
    "{title} | .orbit/workflow.yaml",
  );
});

test("config prints the error and exits 1 when the config doesn't load, pointing at doctor", async () => {
  const dir = await setup({ workflow: "lifecycle:\n  - kind: build\n" });
  try {
    const r = await configReport(dir, join(dir, "home"));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("orbit doctor") });
    await Bun.write(join(dir, ".orbit/config.json"), "{ nope");
    expect(await configReport(dir, join(dir, "home"))).toMatchObject({
      ok: false,
      error: expect.stringContaining(".orbit/config.json"),
    });

    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "config"], {
      cwd: dir,
      env: { ...process.env, HOME: join(dir, "home") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await run.exited).toBe(1);
    expect(await new Response(run.stderr).text()).toContain("orbit doctor");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config writes no files", async () => {
  const dir = await setup({ team: { autonomy: "hands-off" } });
  try {
    const before = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].sort();
    await configReport(dir, join(dir, "home"));
    expect([...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].sort()).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("orbit help lists config and doctor --all", async () => {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "help"], { stdout: "pipe" });
  const out = await new Response(run.stdout).text();
  expect(out).toContain("orbit config");
  expect(out).toContain("--all");
  expect(out).toContain("--verbose");
});

async function text(
  files: Parameters<typeof setup>[0] = {},
  colour = false,
  more: { width?: number; verbose?: boolean } = {},
) {
  const { r } = await groups(files);
  if (!r.ok) throw new Error("config did not load");
  return formatConfig(r.groups, { colour, repo: "~/x", drawing: r.drawing, reading: r.reading, ...more });
}

test("config draws the default lifecycle as boxes joined by arrows, and no tables", async () => {
  const out = await text({
    workflow: "stages:\n  build:\n    implement:\n      agent: codex\n      model: gpt-x\n    checks: [lint, unit]\n",
  });
  expect(out).toMatch(/│ spec\s+│ → │ build\s+│ → │ review\s+│ → │ merge\s+│/);
  expect(out).toContain("┌");
  expect(out).toContain("codex/gpt-x");
  for (const t of ["Roles", "Autonomy", "Lifecycles", "Merge policy", "Commit format", "Other settings"])
    expect(out).not.toContain(t);
  expect(out.indexOf("spec")).toBeLessThan(out.indexOf("In plain words"));
});

test("each box says who runs it, what passes it and who moves it on", async () => {
  const out = await text(
    {
      workflow:
        "lifecycle:\n  - kind: spec\n    advance: delegate\n  - kind: build\n    checks: [a, b, c]\n    advance: auto\n  - kind: review\n    maxReviews: 4\n    advance: approve\n    reviewers: [{}, {}]\n  - kind: merge\n    maxRisk: low\n",
    },
    false,
    { width: 200 },
  );
  for (const t of [
    "claude",
    "auto",
    "3 checks",
    "orchestrator decides",
    "2 reviewers",
    "up to 4 reviews",
    "you approve",
    "merge gate",
    "auto or you",
  ])
    expect(out).toContain(t);
  expect(await text()).toContain("you merge");
  expect(await text({ workflow: "merge: 5\n" })).toContain("you merge");
});

test("the fix loop runs from each review back to the nearest build", async () => {
  const out = await text({
    workflow: "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: review\n  - kind: merge\n",
  });
  const rows = out.split("\n");
  const loop = rows.find((l) => l.includes("failed reviews") && l.includes("↑") && l.includes("┘"))!;
  expect(loop).toBeTruthy();
  const name = rows.find((l) => l.includes("│ build"))!;
  expect(loop.indexOf("↑")).toBeGreaterThan(name.indexOf("build") - 8);
  expect(loop.indexOf("↑")).toBeLessThan(name.indexOf("review"));
  const stacked = await text({}, false, { width: 30 });
  expect(stacked).toContain("↑ failed reviews go back to build");
});

test("a lifecycle too wide for the terminal stacks, joined by down arrows", async () => {
  const wide = await text({}, false, { width: 200 });
  expect(wide).not.toContain("↓");
  const out = await text({}, false, { width: 40 });
  expect(out.split("\n").filter((l) => l.includes("↓")).length).toBe(3);
  expect(out).not.toContain(" → ");
  for (const l of out.split("In plain words")[0]!.split("\n")) expect([...l].length).toBeLessThanOrEqual(40);
});

const named = `defaultLifecycle: fix
lifecycles:
  fix:
    when: small fixes
    stages:
      - kind: spec
      - kind: build
        checks: [lint]
      - kind: merge
  big:
    when: big work
    stages:
      - kind: spec
      - kind: build
      - kind: review
      - kind: merge
`;

test("config draws each named lifecycle and marks the default", async () => {
  const out = await text({ workflow: named });
  expect(out).toContain("Lifecycle fix (default)");
  expect(out).toMatch(/Lifecycle big\n/);
  expect(out).not.toMatch(/Lifecycle big.*default/);
  const one = await text({
    workflow:
      "defaultLifecycle: fix\nlifecycles:\n  fix:\n    when: x\n    stages: [{ kind: spec }, { kind: build }, { kind: merge }]\n",
  });
  expect(one).toContain("Lifecycle fix (default)");
  expect(out).toContain("default lifecycle, fix");
});

test("config reads the spec approval, checks, reviewers and merge policy in plain words", async () => {
  const w = (adv: string) =>
    `lifecycle:\n  - kind: spec\n    advance: ${adv}\n  - kind: build\n    checks: [lint, unit]\n  - kind: review\n    maxReviews: 4\n    reviewers: [{}, {}, {}]\n  - kind: merge\n    maxRisk: low\n    protect: [src/auth/**]\n    maxLines: 200\n`;
  const approve = await text({ workflow: w("approve") });
  expect(approve).toContain("You approve every spec.");
  expect(approve).toContain("Each build must pass 2 checks before review.");
  expect(approve).toContain("3 reviewers judge each task, in at most 4 review rounds.");
  expect(approve).toContain("merges by itself when its risk is low or lower and it changes at most 200 lines");
  expect(approve).toContain("PRs that touch 1 protected path wait for you.");
  expect(approve).not.toContain("src/auth");
  expect(approve.trimEnd().split("\n").at(-1)).toContain("orbit config --verbose");
  expect(
    await text({
      workflow:
        "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n    maxRisk: low\n    requiredChecks: []\n",
    }),
  ).toContain("with no checks required");
  expect(await text({ workflow: w("delegate") })).toContain("The orchestrator may approve specs for you.");
  expect(await text({ workflow: w("auto") })).toContain("Specs go ahead without approval.");
  expect(await text()).toContain("You merge every PR.");
  const free = await text({
    workflow:
      "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n    maxRisk: medium\n    withoutReview: true\n",
  });
  expect(free).toContain("can merge with no reviewer");
  expect(free).not.toContain("has no effect");
  expect(await text({ workflow: "merge:\n  maxRisk: medium\n  withoutReview: true\n" })).toContain(
    "withoutReview has no effect, because the lifecycle has a review stage.",
  );
  expect(
    await text({ workflow: "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n    withoutReview: true\n" }),
  ).toContain("withoutReview has no effect, because maxRisk is none.");
  expect(await text({ workflow: "merge: 5\n" })).toContain("Merging is off, so you merge every PR.");
});

test("config shows the review bot when one is set, and nothing about it when none is", async () => {
  const bot = "stages:\n  merge:\n    reviewBot:\n      check: Bot Review\n      login: some-bot[bot]\n";
  const out = await text({ workflow: bot }, false, { verbose: true });
  expect(out).toContain(
    "Each PR waits for the review bot's check, Bot Review. If it fails, the bot's comments go back to the worker, up to 3 times a task.",
  );
  expect(out).toMatch(/reviewBot\.check +Bot Review +\.orbit\/workflow\.yaml/);
  expect(out).toMatch(/reviewBot\.login +some-bot\[bot\] +\.orbit\/workflow\.yaml/);
  expect(out).toMatch(/reviewBot\.rounds +3 +the default/);
  expect(await text({}, false, { verbose: true })).not.toMatch(/review ?bot/i);
  expect(await text({ workflow: bot.replace("check: Bot Review", "check: ''") }, false, { verbose: true })).toContain(
    "merge.reviewBot.check",
  );
});

test("config text is the same each time, and plain without colour", async () => {
  const a = await text({ workflow: named }),
    b = await text({ workflow: named });
  expect(a).toBe(b);
  expect(a).not.toMatch(/\x1b/);
  expect(a).not.toContain("—");
  expect((await text({ workflow: named }, true)).replace(/\x1b\[[\d;]+m/g, "")).toBe(a);
  expect(await text({ workflow: named }, true)).toMatch(/\x1b\[1;38;5;4mspec/);
});

test("--verbose adds the six groups after the diagram and reading", async () => {
  const out = await text({}, false, { verbose: true });
  expect(out.indexOf("In plain words")).toBeLessThan(out.indexOf("Roles"));
  for (const t of ["Roles", "Autonomy", "Lifecycles", "Merge policy", "Commit format", "Other settings", "the default"])
    expect(out).toContain(t);
  expect(out).toContain("┌");
});

test("the CLI draws without colour or a TTY, and --verbose adds the tables", async () => {
  const dir = await setup();
  try {
    const go = async (...a: string[]) => {
      const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "config", ...a], {
        cwd: dir,
        env: { ...process.env, HOME: join(dir, "home") },
        stdout: "pipe",
      });
      return new Response(run.stdout).text();
    };
    const plain = await go();
    expect(plain).not.toMatch(/\x1b/);
    expect(plain).toContain("→");
    expect(plain).not.toContain("Roles");
    expect(await go("--verbose")).toContain("Roles");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config counts done.checks on build stages, each command once", async () => {
  const wf = (done: string, build: string) =>
    `done:\n  checks: ${done}\nlifecycle:\n  - kind: spec\n  - kind: build\n${build}  - kind: review\n    reviewers: [{}]\n    checks: [x]\n  - kind: merge\n    maxRisk: low\n`;
  const two = await text({ workflow: wf("[bun run test, bun run typecheck]", "") }, false, { width: 200 });
  expect(two).toContain("2 checks");
  expect(two).toContain("Each build must pass 2 checks before review.");
  expect(two).toContain("review must pass 1 check.");
  const dup = await text({ workflow: wf("[a, b]", "    checks: [b, c]\n") }, false, { width: 200 });
  expect(dup).toContain("3 checks");
  expect(dup).toContain("Each build must pass 3 checks before review.");
  const one = await text({ workflow: wf("[a]", "") });
  expect(one).toContain("Each build must pass 1 check before review.");
  expect(one).not.toContain("no checks\n");
});

test("config shows the proof settings, or that it's off", async () => {
  const off = await groups();
  expect(off.at("Other settings", "proof")).toBe("off | the default");
  const on = await groups({
    workflow: 'proof:\n  command: bun test {file}\n  testFiles: ["test/**/*.test.ts"]\n  exemptCommitTypes: [docs]\n',
  });
  expect(on.at("Other settings", "proof.command")).toBe("bun test {file} | .orbit/workflow.yaml");
  expect(on.at("Other settings", "proof.testFiles")).toBe("test/**/*.test.ts | .orbit/workflow.yaml");
  expect(on.at("Other settings", "proof.exemptCommitTypes")).toBe("docs | .orbit/workflow.yaml");
  expect(on.r.reading.join("\n")).toContain("Red-green proof is on");
  expect(on.r.reading.join("\n")).toContain("docs skip it");
  expect(off.r.reading.join("\n")).toContain("Red-green proof is off.");
});

test("settleChange writes the change for a typed yes in any case, and declines anything else", async () => {
  const { settleChange, savePendingChange, YES } = await import("../src/config/change.ts");
  for (const [answer, writes] of [
    ["a", true],
    [YES, true],
    ["yes", true],
    ["YES", true],
    [" Yes ", true],
    ["no", false],
    ["yes please", false],
    ["a) Yes, write it", true],
    ["b) No, leave it", false],
  ] as const) {
    const dir = await setup();
    try {
      savePendingChange(dir, { file: ".orbit/config.json", content: '{"x":1}\n', question: "q1" });
      const said = settleChange(dir, "q1", answer, join(dir, "home"));
      expect(said!.text).toContain(writes ? "Orbit wrote" : "left");
      expect(await Bun.file(join(dir, ".orbit/config.json")).exists()).toBe(writes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("settleChange writes through a symlinked config file and keeps the link", async () => {
  const { settleChange, savePendingChange, YES } = await import("../src/config/change.ts");
  const { mkdirSync, writeFileSync, symlinkSync, lstatSync, readlinkSync, readFileSync, readdirSync } = await import(
    "node:fs"
  );
  const dir = await setup();
  try {
    const real = join(dir, "dotfiles");
    mkdirSync(real, { recursive: true });
    const target = join(real, "config.json");
    writeFileSync(target, "{}\n");
    mkdirSync(join(dir, ".orbit"), { recursive: true });
    const link = join(dir, ".orbit/config.json");
    symlinkSync(target, link);
    savePendingChange(dir, { file: ".orbit/config.json", content: '{"x":1}\n', question: "q1" });
    expect(settleChange(dir, "q1", YES, join(dir, "home"))!.text).toContain("Orbit wrote");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(readFileSync(target, "utf8")).toBe('{"x":1}\n');
    expect(readdirSync(real)).toEqual(["config.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unifiedDiff shows the removed line before the added one", () => {
  const d = unifiedDiff("a\nmaxRisk: low\nz\n", "a\nmaxRisk: medium\nz\n");
  expect(d.split("\n").slice(2)).toEqual(["@@ -1,3 +1,3 @@", " a", "-maxRisk: low", "+maxRisk: medium", " z"]);
});

test("unifiedDiff puts all removed lines of a run before its added lines", () => {
  const d = unifiedDiff("a\nb1\nb2\nc\n", "a\nx1\nx2\nx3\nc\n");
  expect(d.split("\n").slice(2)).toEqual(["@@ -1,4 +1,5 @@", " a", "-b1", "-b2", "+x1", "+x2", "+x3", " c"]);
  expect(unifiedDiff("a\n", "a\nb\n").split("\n").slice(2)).toEqual(["@@ -1,1 +1,2 @@", " a", "+b"]);
  expect(unifiedDiff("a\nb\n", "a\n").split("\n").slice(2)).toEqual(["@@ -1,2 +1,1 @@", " a", "-b"]);
});

const MINE = "~/.config/orbit/config.json",
  TEAM = ".orbit/config.json";
const NEXT_SESSION = "when the next stage agent session starts.";
/** When a change takes effect: the line's words, then the part that needs a reload in brackets. */
const takesEffect = (...args: Parameters<typeof effectOf>) => {
  const { text, reload } = effectOf(...args);
  return [text, reload && `[reload: ${reload}]`].filter(Boolean).join(" ");
};
const RELOAD = "[reload: it]";

test("takesEffect says orchestrator.editableFolders counts now, in the personal file alone", async () => {
  const own = (orchestrator: unknown, rest: object = {}) => JSON.stringify({ orchestrator, ...rest });
  const folders = { editableFolders: ["~/demos"] };
  const mixed = "orchestrator.editableFolders takes effect now. [reload: the rest]";
  // Only the folders changed: added, edited, removed, with or without other settings beside them.
  expect(takesEffect(MINE, undefined, own(folders))).toStartWith("It takes effect now");
  expect(takesEffect(MINE, own({ agent: "claude" }), own({ ...folders, agent: "claude" }))).toStartWith(
    "It takes effect now",
  );
  expect(takesEffect(MINE, own(folders), own({ editableFolders: [] }))).toStartWith("It takes effect now");
  expect(takesEffect(MINE, own(folders), "{}")).toStartWith("It takes effect now");
  // Another setting changed too.
  expect(takesEffect(MINE, own({ effort: "low" }), own({ ...folders, effort: "high" }))).toBe(mixed);
  expect(takesEffect(MINE, undefined, own(folders, { roadmap: "x.md" }))).toBe(mixed);
  // Only other orchestrator settings changed.
  expect(takesEffect(MINE, own(folders), own({ ...folders, effort: "high" }))).toBe(RELOAD);
  expect(takesEffect(MINE, own({ effort: "high" }), "{}")).toBe(RELOAD);
  expect(takesEffect(MINE, undefined, own("claude"))).toBe(RELOAD);
  // The repo's file never counts for it.
  expect(takesEffect(TEAM, undefined, own(folders))).toBe(RELOAD);
});

test("takesEffect needs no reload for moving writeFolders to its new name", async () => {
  expect(
    takesEffect(MINE, '{"writeFolders":["~/demos"]}', '{"orchestrator":{"editableFolders":["~/demos"]}}'),
  ).toStartWith("It takes effect now");
});

test("takesEffect says skills, modelSkills and plugins count from the next stage agent session, in either config.json", async () => {
  const values = {
    skills: [{ name: "pdf", roles: ["worker"] }],
    modelSkills: [{ agent: "claude", model: "haiku", skills: ["pdf"] }],
    plugins: [{ name: "house@team" }],
  };
  for (const file of [MINE, TEAM] as const)
    for (const [key, value] of Object.entries(values)) {
      expect(takesEffect(file, undefined, JSON.stringify({ [key]: value }))).toBe(`It takes effect ${NEXT_SESSION}`);
      expect(takesEffect(file, JSON.stringify({ [key]: value }), "{}")).toBe(`It takes effect ${NEXT_SESSION}`);
    }
  // Orbit never reads them from workflow.yaml.
  expect(takesEffect(".orbit/workflow.yaml", undefined, "skills: [{ name: pdf }]\n")).toBe(RELOAD);
});

test("takesEffect says the orchestrator's part of skills needs a reload when an entry naming it is added, edited or removed", async () => {
  const skills = (...list: unknown[]) => JSON.stringify({ skills: list });
  const worker = { name: "tdd", roles: ["worker"] },
    own = { name: "pdf", roles: ["orchestrator"] };
  const both = `It takes effect ${NEXT_SESSION} [reload: the orchestrator's part of skills]`;
  for (const file of [MINE, TEAM] as const) {
    expect(takesEffect(file, skills(worker), skills(worker, own))).toBe(both);
    expect(takesEffect(file, skills(own), skills({ ...own, roles: ["orchestrator", "spec"] }))).toBe(both);
    expect(takesEffect(file, skills(own), skills({ ...own, roles: ["spec"] }))).toBe(both);
    expect(takesEffect(file, skills(worker, own), skills(worker))).toBe(both);
    expect(takesEffect(file, skills(own), "{}")).toBe(both);
    // An entry naming the orchestrator that stays as it was isn't part of the change.
    expect(takesEffect(file, skills(own), skills(own, worker))).toBe(`It takes effect ${NEXT_SESSION}`);
  }
  // Entries Orbit skips don't break the line.
  expect(takesEffect(MINE, '{"skills":"pdf"}', skills(null, { name: "x", roles: "orchestrator" }))).toBe(
    `It takes effect ${NEXT_SESSION}`,
  );
});

test("takesEffect says what reaches the orchestrator only in its next session, since that outlives a reload", async () => {
  const change = (c: object, file: typeof MINE | typeof TEAM = MINE) => takesEffect(file, undefined, JSON.stringify(c));
  const next = (names: string, counts = "counts") =>
    `For the orchestrator, ${names} ${counts} from its next session, because this one carries on through a reload. Type /new after the reload, or /restart.`;
  const sandboxAllows = { writableFolders: ["~/notes"] },
    sites = { allowedSitesForAllButWorkersAndReviewers: ["a.example"] },
    own = next("orchestrator.sandboxAllows");
  expect(change({ orchestrator: { sandboxAllows } })).toBe(`${own} ${RELOAD}`);
  expect(change(sites)).toBe(`${next("allowedSitesForAllButWorkersAndReviewers")} ${RELOAD}`);
  expect(change({ reposWithoutSandbox: ["~/a"] })).toBe(`${next("reposWithoutSandbox")} ${RELOAD}`);
  expect(change({ ...sites, reposWithoutSandbox: ["~/a"] })).toBe(
    `${next("allowedSitesForAllButWorkersAndReviewers and reposWithoutSandbox", "count")} ${RELOAD}`,
  );
  expect(change({ orchestrator: { sandboxAllows, effort: "high" } })).toBe(`${own} ${RELOAD}`);
  expect(change({ orchestrator: { sandboxAllows, editableFolders: ["~/a"] } })).toBe(
    `orchestrator.editableFolders takes effect now. ${own} [reload: the rest]`,
  );
  expect(change({ orchestrator: { sandboxAllows }, plugins: [{ name: "a" }] })).toBe(
    `plugins takes effect ${NEXT_SESSION} ${own} [reload: the rest]`,
  );
  // The repo's file never counts for either.
  expect(change({ orchestrator: { sandboxAllows }, ...sites }, TEAM)).toBe(RELOAD);
});

test("takesEffect says editor counts now, in the personal file alone", async () => {
  const after = '{"editor":"nvim"}';
  expect(takesEffect(MINE, undefined, after)).toStartWith("It takes effect now");
  expect(takesEffect(TEAM, undefined, after)).toBe(RELOAD);
});

test("takesEffect names each timing of a mixed change", async () => {
  const change = (c: object) => takesEffect(MINE, undefined, JSON.stringify(c));
  const own = [{ name: "pdf", roles: ["orchestrator"] }];
  expect(change({ editor: "nvim", modelSkills: [] })).toBe(
    `editor takes effect now. modelSkills takes effect ${NEXT_SESSION}`,
  );
  expect(change({ skills: [], plugins: [], roadmap: "x.md" })).toBe(
    `skills and plugins take effect ${NEXT_SESSION} [reload: the rest]`,
  );
  expect(change({ editor: "nvim", keepAwake: false })).toBe(`editor takes effect now. [reload: the rest]`);
  expect(change({ budget: { totalTokens: 1 }, autonomy: "hands-on", skills: own, roadmap: "x.md" })).toBe(
    `budget and autonomy take effect now. skills takes effect ${NEXT_SESSION} [reload: the orchestrator's part of skills and the rest]`,
  );
});

test("unifiedDiff shows every changed line of texts too long to compare line by line", () => {
  const lines = (p: string) => Array.from({ length: 6000 }, (_, i) => p + i).join("\n");
  const d = unifiedDiff(`top\n${lines("a")}\nend\n`, `top\n${lines("b")}\nend\n`).split("\n");
  expect(d[2]).toBe("@@ -1,6002 +1,6002 @@");
  expect(d.filter((l) => l.startsWith("-a"))).toHaveLength(6000);
  expect(d.filter((l) => l.startsWith("+b"))).toHaveLength(6000);
});

test("config --verbose shows each plugins entry, its roles and the file it came from", async () => {
  const files = {
    team: { plugins: [{ name: "engineering@synced", roles: ["worker"] }, { name: "house@team" }] },
    mine: { plugins: [{ name: "engineering@synced", roles: ["worker", "reviewer"] }] },
  };
  const { at } = await groups(files);
  expect(at("Other settings", "plugin engineering@synced")).toBe("worker, reviewer | ~/.config/orbit/config.json");
  expect(at("Other settings", "plugin house@team")).toBe("every stage role | .orbit/config.json");
  expect(await text(files, false, { verbose: true })).toMatch(/plugin house@team\s+every stage role/);
});

test("config --verbose shows each modelSkills entry's skills and the file it came from", async () => {
  const files = {
    team: {
      modelSkills: [
        { agent: "claude", model: "haiku", skills: ["team"] },
        { agent: "claude", model: "sonnet", skills: ["house"] },
      ],
    },
    mine: {
      modelSkills: [
        { agent: "claude", model: "haiku", skills: ["pdf", "tdd"] },
        { agent: "claude", model: "sonnet" },
      ],
    },
  };
  const { at } = await groups(files);
  expect(at("Other settings", "skills for claude/haiku")).toBe("pdf, tdd | ~/.config/orbit/config.json");
  // The personal entry has no skills list, so it's skipped and the team's counts.
  expect(at("Other settings", "skills for claude/sonnet")).toBe("house | .orbit/config.json");
  expect(await text(files, false, { verbose: true })).toMatch(
    /skills for claude\/haiku\s+pdf, tdd\s+~\/\.config\/orbit\/config\.json/,
  );
});

test.each([
  ["stages:\n  review:\n    reviewers: { agent: codex }\n", "stages.review.reviewers must be a list"],
  [
    "stages:\n  build:\n    implement:\n      instructions: { skills: pdf }\n",
    "stages.build.implement.instructions.skills must be a list",
  ],
  ["done:\n  checks: bun run test\n", "done.checks must be a list"],
  ["stagess: {}\n", "has the unknown top-level key stagess"],
])("config prints the message for %j, which stops launch", async (workflow, message) => {
  const dir = await setup({ workflow });
  try {
    const report = await configReport(dir, join(dir, "home"));
    expect(report).toMatchObject({ ok: false, error: expect.stringContaining(`.orbit/workflow.yaml: ${message}`) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
