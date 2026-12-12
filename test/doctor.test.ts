import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor } from "../src/commands/doctor.ts";

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-doctor-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(dir);
  return dir;
}

const probe = async (agent: string) => agent === "codex"
  ? [{ id: "mode", values: ["read-only", "workspace-write"] }, { id: "model", values: ["gpt-x"] }, { id: "reasoning_effort", values: ["low", "high"] }]
  : [{ id: "effort", values: ["low", "high"] }];

test("doctor checks the review fallback like any reviewer", async () => {
  const dir = await tempRepo();
  const check = async (fallback = "") => {
    await Bun.write(join(dir, ".ratchet/workflow.yaml"), `stages:\n  review:\n    reviewers:\n      - agent: claude\n${fallback}`);
    // An empty home, so the user's own config can't add a fallback.
    const checks = await doctor(dir, undefined, probe, undefined, join(dir, "home"));
    return checks.find((c) => c.label === "Review fallback");
  };
  try {
    const good = await check("    fallback:\n      agent: codex\n      model: gpt-x\n      effort: high\n");
    expect(good).toMatchObject({ ok: true, group: "Agents" });
    expect(good!.detail).toContain("codex gpt-x, effort high");
    expect(good!.detail).toContain("read-only, kept by sandbox mode read-only");

    const bad = await check("    fallback:\n      agent: codex\n      model: gpt-y\n      effort: ultra\n");
    expect(bad!.ok).toBe(false);
    expect(bad!.fix).toContain("It doesn't offer the model gpt-y. Its models: gpt-x.");
    expect(bad!.fix).toContain("It doesn't offer the effort ultra. Its efforts: low, high.");

    expect(await check()).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor says whether the orchestrator keeps its agent's own MCP servers", async () => {
  const dir = await tempRepo();
  const line = async () => (await doctor(dir, undefined, probe, undefined, join(dir, "home"))).find((c) => c.label === "Agent MCP");
  try {
    expect(await line()).toMatchObject({ ok: true, group: "Agents", detail: expect.stringMatching(/^off /) });
    await Bun.write(join(dir, "home/.config/ratchet/config.json"), JSON.stringify({ orchestrator: { agentMcpServers: true } }));
    expect(await line()).toMatchObject({ ok: true, group: "Agents", detail: expect.stringMatching(/^on /) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor says whether keep-awake is on, off or unsupported here", async () => {
  const dir = await tempRepo();
  const line = async (able: boolean) => (await doctor(dir, undefined, probe, undefined, join(dir, "home"), able)).filter((c) => c.label === "Keep awake");
  try {
    expect(await line(true)).toEqual([expect.objectContaining({ ok: true, group: "Config", detail: expect.stringMatching(/^on /) })]);
    expect(await line(false)).toEqual([expect.objectContaining({ ok: "warn", detail: "on · Ratchet can't keep this machine awake" })]);
    await Bun.write(join(dir, ".ratchet/config.json"), JSON.stringify({ keepAwake: false }));
    for (const able of [true, false]) expect(await line(able)).toEqual([expect.objectContaining({ ok: true, detail: "off · the machine may sleep while a task works" })]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the Workflow line for each lifecycle problem, and passes none", async () => {
  const dir = await tempRepo();
  const lines = async (workflow: string) => {
    await Bun.write(join(dir, ".ratchet/workflow.yaml"), workflow);
    return (await doctor(dir, undefined, probe, undefined, join(dir, "home"))).filter((c) => c.label === "Workflow").map((c) => [c.ok, c.detail]);
  };
  const failed = (message: string) => [false, expect.stringContaining(message)];
  const valid = "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n";
  try {
    expect(await lines(valid)).toEqual([[true, ".ratchet/workflow.yaml"]]);
    expect(await lines("lifecycle:\n  - kind: build\n")).toEqual([failed("no spec stage"), failed("no merge stage")]);
    expect(await lines(`${valid}stages:\n  spec: {}\n`)).toEqual([failed("both lifecycle: and stages:")]);
    expect(await lines("stages:\n  spec: {}\n")).toEqual([[true, ".ratchet/workflow.yaml"]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the Workflow line for each named workflow problem, and passes none", async () => {
  const dir = await tempRepo();
  const lines = async (workflow: string) => {
    await Bun.write(join(dir, ".ratchet/workflow.yaml"), workflow);
    return (await doctor(dir, undefined, probe, undefined, join(dir, "home"))).filter((c) => c.label === "Workflow").map((c) => [c.ok, c.group, c.detail]);
  };
  const failed = (message: string) => [false, "Config", `.ratchet/workflow.yaml: ${message}`];
  try {
    expect(await lines("workflows:\n  pr:\n    on: push\n    steps:\n      - kind: build\n")).toEqual([
      failed(`workflow "pr": on must be pr.`),
      failed(`workflow "pr" step "build": a named workflow edits and merges nothing, so only report and review steps are allowed.`),
    ]);
    expect(await lines("workflows:\n  pr:\n    on: pr\n    steps:\n      - { kind: report, agent: gemini }\n")).toEqual([
      failed(`workflows.pr.report names the agent "gemini". Ratchet runs claude or codex.`),
    ]);
    expect(await lines("workflows:\n  pr:\n    on: pr\n    steps:\n      - kind: report\n")).toEqual([[true, "Config", ".ratchet/workflow.yaml"]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor probes every stage of every named lifecycle, and passes a valid lifecycles:", async () => {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), `defaultLifecycle: feature
lifecycles:
  feature:
    when: New behaviour.
    stages:
      - kind: spec
      - { name: design, kind: report }
      - { kind: build, escalate: { agent: codex } }
      - { kind: review, reviewers: [{ agent: claude }, { agent: codex }], fallback: { agent: codex } }
      - kind: merge
  bugfix:
    when: A fix.
    stages:
      - kind: spec
      - kind: build
      - { name: polish, kind: build, agent: codex, model: gpt-y }
      - { kind: review, reviewers: [{ agent: claude }], advance: later }
      - kind: merge
`);
  try {
    const checks = await doctor(dir, undefined, probe, undefined, join(dir, "home"));
    const roles = checks.filter((c) => c.group === "Agents" && /^(Orchestrator|feature:|bugfix:)/.test(c.label));
    expect(roles.map((c) => c.label)).toEqual([
      "Orchestrator",
      "feature: Spec agent", "feature: Design", "feature: Implement", "feature: Escalate",
      "feature: Reviewer 1", "feature: Reviewer 2", "feature: Review fallback",
      "bugfix: Spec agent", "bugfix: Implement", "bugfix: Implement (polish)", "bugfix: Reviewer 1",
    ]);
    expect(roles.find((c) => c.label === "bugfix: Implement (polish)")!.fix).toContain("It doesn't offer the model gpt-y.");
    expect(checks.some((c) => c.label === "Spec agent" || c.label === "Implement")).toBe(false);
    expect(checks.filter((c) => c.label === "Workflow").map((c) => [c.ok, c.detail])).toEqual([
      [false, `.ratchet/workflow.yaml: lifecycle "bugfix" stage "review": advance must be auto or approve.`],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** The autonomy lines doctor prints, by label. */
async function autonomyLines(files: { team?: unknown; mine?: unknown; workflow?: string }) {
  const dir = await tempRepo();
  try {
    if (files.team) await Bun.write(join(dir, ".ratchet/config.json"), JSON.stringify(files.team));
    if (files.mine) await Bun.write(join(dir, "home/.config/ratchet/config.json"), JSON.stringify(files.mine));
    if (files.workflow) await Bun.write(join(dir, ".ratchet/workflow.yaml"), files.workflow);
    const checks = await doctor(dir, undefined, probe, undefined, join(dir, "home"));
    const by = (label: string) => checks.find((c) => c.label === label)?.detail;
    return { checks, by };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("doctor prints balanced from the default, and every switch sourced from the level", async () => {
  const { by } = await autonomyLines({});
  expect(by("Autonomy")).toBe("balanced · from the default");
  expect(by("spec advance")).toBe("approve · autonomy balanced");
  expect(by("build advance")).toBe("auto · autonomy balanced");
  expect(by("review advance")).toBe("auto · autonomy balanced");
  expect(by("merge.maxRisk")).toBe("none · autonomy balanced");
  expect(by("merge.maxLines")).toBe("no limit · autonomy balanced");
  expect(by("merge.perRun")).toBe("3 · autonomy balanced");
  expect(by("merge.required")).toBe("GitHub's required checks · autonomy balanced");
  expect(by("orchestrator.foundIssues")).toBe("roadmap · autonomy balanced");
  expect(by("orchestrator.reviewNits")).toBe("roadmap · autonomy balanced");
  expect(by("owned.autoWiden")).toBe("none · autonomy balanced");
});

test("doctor sources a written switch from its file and the rest from the level", async () => {
  const { by } = await autonomyLines({ team: { autonomy: "hands-off", orchestrator: { reviewNits: "ignore" } }, workflow: "stages:\n  merge:\n    maxRisk: none\n" });
  expect(by("Autonomy")).toBe("hands-off · from .ratchet/config.json");
  expect(by("merge.maxRisk")).toBe("none · .ratchet/workflow.yaml");
  expect(by("merge.maxLines")).toBe("400 · autonomy hands-off");
  expect(by("spec advance")).toBe("delegate · autonomy hands-off");
  expect(by("orchestrator.foundIssues")).toBe("task · autonomy hands-off");
  expect(by("orchestrator.reviewNits")).toBe("ignore · .ratchet/config.json");
  expect(by("owned.autoWiden")).toBe('["test/**","README.md"] · autonomy hands-off');
});

test("doctor names a written advance, per stage under a lifecycle", async () => {
  const { by } = await autonomyLines({ workflow: "lifecycle:\n  - kind: spec\n    advance: auto\n  - kind: build\n  - kind: merge\n    maxLines: 9\n" });
  expect(by("spec advance")).toBe("auto · .ratchet/workflow.yaml");
  expect(by("build advance")).toBe("auto · autonomy balanced");
  expect(by("merge.maxLines")).toBe("9 · .ratchet/workflow.yaml");
  expect(by("merge.perRun")).toBe("3 · autonomy balanced");
});

test("doctor shows the personal autonomy and names it as the source", async () => {
  const { by } = await autonomyLines({ team: { autonomy: "hands-off" }, mine: { autonomy: "hands-on" } });
  expect(by("Autonomy")).toBe("hands-on · from ~/.config/ratchet/config.json");
  expect(by("orchestrator.foundIssues")).toBe("ask · autonomy hands-on");
  expect(by("build advance")).toBe("approve · autonomy hands-on");
});

test("doctor fails a bad autonomy naming its file, and prints no switches", async () => {
  const { checks } = await autonomyLines({ team: { autonomy: "hands-on" }, mine: { autonomy: "loose" } });
  const bad = checks.filter((c) => c.ok === false && c.detail.includes("autonomy"));
  expect(bad).toHaveLength(1);
  expect(bad[0]!.detail).toContain("~/.config/ratchet/config.json");
  expect(checks.some((c) => c.label === "Autonomy" || c.label.startsWith("merge."))).toBe(false);
});

test("doctor fails an agent without MCP over http, warns for one without stdio, and passes one with both", async () => {
  const dir = await tempRepo();
  const line = async (mcp: { http: boolean; stdio: boolean }) => {
    const p = async (agent: string) => ({ options: (await probe(agent)) as never[], images: false, mcp });
    return (await doctor(dir, undefined, p as never, undefined, join(dir, "home"))).find((c) => c.label === "MCP (claude)");
  };
  try {
    expect(await line({ http: false, stdio: true })).toMatchObject({ ok: false, group: "Agents" });
    expect(await line({ http: true, stdio: false })).toMatchObject({ ok: "warn", group: "Agents" });
    expect(await line({ http: true, stdio: true })).toMatchObject({ ok: true, group: "Agents" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
