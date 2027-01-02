import { expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { MAX_SOCKET, serveFiles } from "../src/reload.ts";
import { checkAgent } from "../src/acp/capability.ts";
import { keepAwakeProblem, type AwakeSystem } from "../src/awake.ts";
import { doctor, formatChecks, type Check } from "../src/commands/doctor.ts";
import { guardRefusal } from "../src/tasks/engine.ts";
import { pluginShelf, skillMd } from "./fixtures/plugins.ts";
import { onMachine } from "./fixtures/srt.ts";
import { initRepo, offline } from "./repo.ts";
import { tempDir } from "./temp.ts";

async function tempRepo(sub = "") {
  const dir = join(tempDir("orbit-doctor-"), sub);
  await $`mkdir -p ${dir}`.quiet();
  await initRepo(dir);
  return dir;
}

const probe = async (agent: string) =>
  agent === "codex"
    ? [
        { id: "mode", values: ["read-only", "workspace-write"] },
        { id: "model", values: ["gpt-x"] },
        { id: "reasoning_effort", values: ["low", "high"] },
      ]
    : [{ id: "effort", values: ["low", "high"] }];

/** For the tests about other lines: a machine that can be kept awake. */
const staysAwake = async () => undefined;

test("doctor checks the review fallback like any reviewer", async () => {
  const dir = await tempRepo();
  const check = async (fallback = "") => {
    await Bun.write(
      join(dir, ".orbit/workflow.yaml"),
      `stages:\n  review:\n    reviewers:\n      - agent: claude\n${fallback}`,
    );
    // An empty home, so the user's own config can't add a fallback.
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    return checks.find((c) => c.label === "Review fallback");
  };
  try {
    const good = await check("    fallback:\n      agent: codex\n      model: gpt-x\n      effort: high\n");
    expect(good).toMatchObject({ ok: true, group: "Agents" });
    expect(good!.detail).not.toContain("gpt-x");
    expect(good!.detail).toContain("read-only, kept by sandbox mode read-only");

    const bad = await check("    fallback:\n      agent: codex\n      model: gpt-y\n      effort: ultra\n");
    expect(bad!.ok).toBe(false);
    expect(bad!.detail).toContain("codex gpt-y, effort ultra");
    expect(bad!.fix).toContain("It doesn't offer the model gpt-y. Its models: gpt-x.");
    expect(bad!.fix).toContain("It doesn't offer the effort ultra. Its efforts: low, high.");

    expect(await check()).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor keeps the Agent MCP check, which passes while every agent can keep its MCP servers", async () => {
  const dir = await tempRepo();
  const line = async () =>
    (await doctor(dir, undefined, probe, offline, join(dir, "home"))).find((c) => c.label === "Agent MCP");
  try {
    expect(await line()).toMatchObject({ ok: true, group: "Agents" });
    await Bun.write(
      join(dir, "home/.config/orbit/config.json"),
      JSON.stringify({ orchestrator: { useAgentsOwnMcpServers: true } }),
    );
    expect(await line()).toMatchObject({ ok: true });
    // Every agent Orbit runs keeps them today, so the line never fails.
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** The "Keep awake" lines doctor prints on a machine with this platform and these tools, and the commands it ran. */
async function keepAwakeLines(
  dir: string,
  machine: { platform: string; tools: string[]; allowedLocks?: string[]; neverAskOption?: boolean },
) {
  const ran: string[][] = [];
  const system: AwakeSystem = {
    platform: machine.platform,
    which: (cmd) => (machine.tools.includes(cmd) ? cmd : null),
    async run(cmd) {
      ran.push(cmd);
      if (cmd.includes("--help")) return { ok: true, out: machine.neverAskOption ? "--no-ask-password" : "" };
      return { ok: !!machine.allowedLocks?.some((lock) => cmd.includes(`--what=${lock}`)), out: "" };
    },
  };
  const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"), () => keepAwakeProblem(system));
  return { lines: checks.filter((c) => c.label === "Keep awake"), ran };
}

const awakeWarning = (reason: string): Check => ({
  ok: "warn",
  label: "Keep awake",
  detail: "on · Orbit can't keep this machine awake",
  fix: `${reason} Tasks run as usual, but the machine may sleep.`,
  group: "Config",
});

test("doctor prints keep-awake only when the machine can't keep awake", async () => {
  const dir = await tempRepo();
  const able = { platform: "darwin", tools: ["caffeinate"] };
  const unable = { platform: "darwin", tools: [] };
  expect((await keepAwakeLines(dir, able)).lines).toEqual([]);
  expect((await keepAwakeLines(dir, unable)).lines).toEqual([awakeWarning("It needs macOS and caffeinate.")]);
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ keepAwake: false }));
  for (const machine of [able, unable]) expect((await keepAwakeLines(dir, machine)).lines).toEqual([]);
});

test("on Linux, doctor takes the hold for a moment and warns only when both locks are refused", async () => {
  const dir = await tempRepo();
  const linux = { platform: "linux", tools: ["systemd-inhibit"], neverAskOption: true };
  for (const allowedLocks of [["sleep:idle", "idle"], ["idle"]]) {
    const { lines, ran } = await keepAwakeLines(dir, { ...linux, allowedLocks });
    expect(lines).toEqual([]);
    const attempts = ran.filter((cmd) => !cmd.includes("--help"));
    expect(attempts.length).toBeGreaterThan(0);
    for (const cmd of attempts) {
      expect(cmd).toContain("--no-ask-password");
      expect(cmd.at(-1)).toBe("true");
    }
  }
  const refused = await keepAwakeLines(dir, linux);
  expect(refused.lines).toEqual([awakeWarning("The system refused to let Orbit hold it awake.")]);
  const missing = await keepAwakeLines(dir, { ...linux, tools: [] });
  expect(missing.lines).toEqual([awakeWarning("systemd-inhibit isn't installed.")]);
  expect(missing.ran).toEqual([]);
});

test("with keepAwake off, doctor tries no hold on Linux", async () => {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ keepAwake: false }));
  expect(await keepAwakeLines(dir, { platform: "linux", tools: ["systemd-inhibit"] })).toEqual({ lines: [], ran: [] });
});

test("doctor warns about holdNewWorkWhenMachineBusy only when it's on and the machine can't be read", async () => {
  const dir = await tempRepo();
  const home = join(dir, "home");
  const line = async (cpu: boolean, memory: boolean) =>
    (
      await doctor(dir, undefined, probe, offline, home, staysAwake, undefined, {
        cpu() {
          if (!cpu) throw new Error("no");
          return { busy: 0, total: 1 };
        },
        async memory() {
          if (!memory) throw new Error("no");
          return { kind: "level", value: 1 };
        },
      })
    ).filter((c) => c.label === "Hold new work");
  try {
    expect(await line(false, false)).toEqual([]);
    await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ holdNewWorkWhenMachineBusy: true }));
    expect(await line(true, true)).toEqual([]);
    expect(await line(true, false)).toEqual([
      {
        ok: "warn",
        group: "Config",
        label: "Hold new work",
        detail: "on · Orbit can't read this machine's memory",
        fix: "Orbit carries on as if there's room, so nothing waits for memory.",
      },
    ]);
    expect((await line(false, false))[0]!.detail).toBe("on · Orbit can't read this machine's CPU or memory");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor warns about workers.maxAcrossReposWhenQuiet only when it's set and the machine can't be read in full", async () => {
  const dir = await tempRepo();
  const home = join(dir, "home");
  const line = async (cpu: boolean, available?: number) =>
    (
      await doctor(dir, undefined, probe, offline, home, staysAwake, undefined, {
        cpu() {
          if (!cpu) throw new Error("no");
          return { busy: 0, total: 1 };
        },
        async memory() {
          return { kind: "level", value: 1, available };
        },
      })
    ).filter((c) => c.label === "Max when quiet");
  try {
    expect(await line(false)).toEqual([]);
    await Bun.write(
      join(home, ".config/orbit/config.json"),
      JSON.stringify({ workers: { maxAcrossReposWhenQuiet: 6 } }),
    );
    expect(await line(true, 70)).toEqual([]);
    expect(await line(true)).toEqual([
      {
        ok: "warn",
        group: "Config",
        label: "Max when quiet",
        detail: "6 · Orbit can't read this machine's memory",
        fix: "Orbit can't tell when it's quiet, so no task starts past your normal limits. They work as usual.",
      },
    ]);
    expect((await line(false))[0]!.detail).toBe("6 · Orbit can't read this machine's CPU or memory");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the Workflow line for each lifecycle problem, and passes none", async () => {
  const dir = await tempRepo();
  const lines = async (workflow: string) => {
    await Bun.write(join(dir, ".orbit/workflow.yaml"), workflow);
    return (await doctor(dir, undefined, probe, offline, join(dir, "home")))
      .filter((c) => c.label === "Workflow")
      .map((c) => [c.ok, c.detail]);
  };
  const failed = (message: string) => [false, expect.stringContaining(message)];
  const valid = "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n";
  try {
    expect(await lines(valid)).toEqual([[true, ".orbit/workflow.yaml"]]);
    expect(await lines("lifecycle:\n  - kind: build\n")).toEqual([failed("no spec stage"), failed("no merge stage")]);
    expect(await lines(`${valid}stages:\n  spec: {}\n`)).toEqual([failed("both lifecycle: and stages:")]);
    expect(await lines("stages:\n  spec: {}\n")).toEqual([[true, ".orbit/workflow.yaml"]]);
    for (const [workflow, message] of [
      ["stages:\n  review:\n    reviewers: { agent: codex }\n", "stages.review.reviewers must be a list"],
      [
        "stages:\n  build:\n    implement:\n      instructions: { skills: pdf }\n",
        "stages.build.implement.instructions.skills must be a list",
      ],
      ["done:\n  checks: bun run test\n", "done.checks must be a list"],
      ["stagess: {}\n", "has the unknown top-level key stagess"],
    ] as const)
      expect(await lines(workflow)).toEqual([failed(`.orbit/workflow.yaml: ${message}`)]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the Workflow line for each named workflow problem, and passes none", async () => {
  const dir = await tempRepo();
  const lines = async (workflow: string) => {
    await Bun.write(join(dir, ".orbit/workflow.yaml"), workflow);
    return (await doctor(dir, undefined, probe, offline, join(dir, "home")))
      .filter((c) => c.label === "Workflow")
      .map((c) => [c.ok, c.group, c.detail]);
  };
  const failed = (message: string) => [false, "Config", `.orbit/workflow.yaml: ${message}`];
  try {
    expect(await lines("workflows:\n  pr:\n    target: push\n    steps:\n      - kind: build\n")).toEqual([
      failed(`workflow "pr": target must be pr.`),
      failed(
        `workflow "pr" step "build": a named workflow edits and merges nothing, so only report and review steps are allowed.`,
      ),
    ]);
    expect(
      await lines("workflows:\n  pr:\n    target: pr\n    steps:\n      - { kind: report, agent: aider }\n"),
    ).toEqual([
      failed(`workflows.pr.report names the agent "aider". Orbit runs claude, codex, gemini or antigravity.`),
    ]);
    expect(await lines("workflows:\n  pr:\n    target: pr\n    steps:\n      - kind: report\n")).toEqual([
      [true, "Config", ".orbit/workflow.yaml"],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor probes every stage of every named lifecycle, and passes a valid lifecycles:", async () => {
  const dir = await tempRepo();
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    `defaultLifecycle: feature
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
`,
  );
  try {
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    const roles = checks.filter((c) => c.group === "Agents" && /^(Orchestrator|feature:|bugfix:)/.test(c.label));
    expect(roles.map((c) => c.label)).toEqual([
      "Orchestrator",
      "feature: Spec agent",
      "feature: Design",
      "feature: Implement",
      "feature: Escalate",
      "feature: Reviewer 1",
      "feature: Reviewer 2",
      "feature: Review fallback",
      "bugfix: Spec agent",
      "bugfix: Implement",
      "bugfix: Implement (polish)",
      "bugfix: Reviewer 1",
    ]);
    expect(roles.find((c) => c.label === "bugfix: Implement (polish)")!.fix).toContain(
      "It doesn't offer the model gpt-y.",
    );
    expect(checks.some((c) => c.label === "Spec agent" || c.label === "Implement")).toBe(false);
    expect(checks.filter((c) => c.label === "Workflow").map((c) => [c.ok, c.detail])).toEqual([
      [false, `.orbit/workflow.yaml: lifecycle "bugfix" stage "review": advance must be auto or approve.`],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor's Helper line passes or fails on the guard start_helper checks", async () => {
  for (const [agent, ok] of [
    ["claude", true],
    ["codex", true],
    ["antigravity", false],
    ["gemini", false],
  ] as const) {
    const dir = await tempRepo();
    try {
      await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ helper: { agent } }));
      const line = (await doctor(dir, undefined, probe, offline, join(dir, "home"))).find((c) => c.label === "Helper")!;
      expect([agent, line.ok]).toEqual([agent, ok]);
      expect(guardRefusal(agent, "helper") === undefined).toBe(ok);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("doctor no longer prints the autonomy level or its switches", async () => {
  const dir = await tempRepo();
  try {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy: "hands-off" }));
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    expect(
      checks.some(
        (c) =>
          c.label === "Autonomy" ||
          c.label.startsWith("merge.") ||
          c.label.endsWith("advance") ||
          c.label.startsWith("orchestrator."),
      ),
    ).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails a bad autonomy naming its file, and prints no switches", async () => {
  const dir = await tempRepo();
  try {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy: "hands-on" }));
    await Bun.write(join(dir, "home/.config/orbit/config.json"), JSON.stringify({ autonomy: "loose" }));
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    const bad = checks.filter((c) => c.ok === false && c.detail.includes("autonomy"));
    expect(bad).toHaveLength(1);
    expect(bad[0]!.detail).toContain("~/.config/orbit/config.json");
    expect(checks.some((c) => c.label === "Autonomy" || c.label.startsWith("merge."))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor passes a scratch repo's local origin and skips GitHub's required checks", async () => {
  const tmp = tempDir("/tmp/orbit-abcdef12-t");
  const elsewhere = tempDir("/tmp/not-orbit-");
  try {
    for (const [dir, origin, ok] of [
      [join(tmp, "t"), join(tmp, "t.origin.git"), true],
      [join(elsewhere, "t"), join(elsewhere, "t.origin.git"), false],
    ] as const) {
      await $`mkdir ${dir} && cd ${dir} && git init -q -b main && git config user.email t@t && git config user.name t && echo hi > a && git add . && git commit -qm init && git remote add origin ${origin}`
        .cwd(dir.startsWith(tmp) ? tmp : elsewhere)
        .quiet();
      await Bun.write(join(dir, ".orbit/workflow.yaml"), "stages:\n  merge:\n    maxRisk: low\n");
      let asked = false;
      const checks = await doctor(
        dir,
        {
          required: async () => {
            asked = true;
            return ["ci"];
          },
        },
        probe,
        offline,
        join(dir, "home"),
      );
      expect(checks.find((c) => c.label === "Remote")?.ok).toBe(ok);
      expect(asked).toBe(false);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test("doctor prints one line when everything passes, and only the problems otherwise", () => {
  const ok = (label: string): Check => ({ ok: true, label, detail: "fine", group: "Repo" });
  const healthy = [ok("Git"), ok("Remote"), ok("gh")];
  expect(formatChecks(healthy, { colour: false, repo: "~/x" })).toBe("✓ 3 checks passed");
  expect(formatChecks([ok("Git")], { colour: false, repo: "~/x" })).toBe("✓ 1 check passed");

  const warned = [
    ...healthy,
    { ok: "warn", label: "Codex", detail: "no login", fix: "Run codex login.", group: "Agents" } as Check,
  ];
  const out = formatChecks(warned, { colour: false, repo: "~/x" });
  expect(out).toContain("Codex");
  expect(out).toContain("→ Run codex login.");
  expect(out).toContain("No problems, 1 warning");
  expect(out).not.toContain("Git");
  expect(out).not.toContain("Remote");

  const failed = formatChecks(
    [...warned, { ok: false, label: "Claude", detail: "not logged in", fix: "Log in.", group: "Agents" }],
    { colour: false, repo: "~/x" },
  );
  expect(failed).toMatch(/Claude.*\n.*→ Log in\./);
  expect(failed).toContain("1 problem, 1 warning");
  expect(failed).not.toContain("Git");
});

test("doctor --all lists every check, passed ones too, grouped", () => {
  const checks: Check[] = [
    { ok: true, label: "Git", detail: "repo has commits", group: "Repo" },
    { ok: true, label: "Claude", detail: "logged in", group: "Agents" },
    { ok: "warn", label: "Codex", detail: "no login", fix: "Run codex login.", group: "Agents" },
  ];
  const out = formatChecks(checks, { colour: false, repo: "~/x", all: true });
  for (const part of ["Repo", "Agents", "Git", "repo has commits", "Claude", "logged in", "Codex"])
    expect(out).toContain(part);
  expect(out).toContain("No problems, 1 warning");
  // Healthy, --all still lists the checks.
  expect(formatChecks(checks.slice(0, 2), { colour: false, repo: "~/x", all: true })).toContain(
    "✓ No problems. Orbit is ready.",
  );
});

test("doctor fails an agent without MCP over http, warns for one without stdio, and passes one with both", async () => {
  const dir = await tempRepo();
  const line = async (mcp: { http: boolean; stdio: boolean }) => {
    const p = async (agent: string) => ({ options: (await probe(agent)) as never[], images: false, mcp });
    return (await doctor(dir, undefined, p as never, offline, join(dir, "home"))).find(
      (c) => c.label === "MCP (claude)",
    );
  };
  try {
    expect(await line({ http: false, stdio: true })).toMatchObject({ ok: false, group: "Agents" });
    expect(await line({ http: true, stdio: false })).toMatchObject({ ok: "warn", group: "Agents" });
    expect(await line({ http: true, stdio: true })).toMatchObject({ ok: true, group: "Agents" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the adapter line when the installed version is older than the minimum, and says Gemini can run no role yet", async () => {
  const dir = await tempRepo();
  const root = tempDir("orbit-minimum-");
  const adapter = (version: string) =>
    Bun.write(
      join(root, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
      JSON.stringify({ version }),
    );
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ dependencies: { "@agentclientprotocol/claude-agent-acp": ">=1.2.3" } }),
  );
  const realPath = process.env.PATH;
  process.env.PATH = join(root, "empty");
  const line = async () =>
    (
      await doctor(
        dir,
        undefined,
        undefined,
        async () => ({ ok: true, out: "{}" }),
        join(dir, "home"),
        staysAwake,
        root,
      )
    ).find((c) => c.label === "Claude adapter");
  try {
    for (const version of ["1.2.3", "1.2.4", "1.3.0", "2.0.0", "1.2.4-preview.1"]) {
      await adapter(version);
      expect(await line()).toMatchObject({
        ok: true,
        detail: `claude-agent-acp ${version} bundled (needs 1.2.3 or newer)`,
      });
    }
    await adapter("1.2.2");
    expect(await line()).toMatchObject({
      ok: false,
      detail: "claude-agent-acp 1.2.2 bundled is too old (needs 1.2.3 or newer)",
      fix: "Run `bun install` in Orbit's folder.",
    });
    // An agent no role uses only warns.
    const unused = await checkAgent("claude", {
      exec: async () => ({ ok: true, out: "{}" }),
      repo: dir,
      used: false,
      root,
      path: "",
      home: join(dir, "home"),
    });
    expect(unused.lines[0]).toMatchObject({ ok: "warn", detail: expect.stringContaining("too old") });

    await Bun.write(join(dir, ".orbit/workflow.yaml"), "stages:\n  build:\n    implement:\n      agent: gemini\n");
    const gemini = (
      await doctor(
        dir,
        undefined,
        async () => {
          throw new Error("protocol v1");
        },
        async () => ({ ok: true, out: "{}" }),
        join(dir, "home"),
        staysAwake,
        root,
      )
    ).find((c) => c.label === "Implement");
    expect(gemini).toMatchObject({ ok: false });
    expect(gemini!.fix).toContain("can run no role yet");
    expect(gemini!.fix).toContain("verified live");
  } finally {
    process.env.PATH = realPath;
    await rm(dir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor's adapter line says a PATH copy runs, passes when it is the minimum or newer, and warns when it's older or can't be read", async () => {
  const root = tempDir("orbit-path-");
  const pkg = "@agentclientprotocol/claude-agent-acp";
  await Bun.write(join(root, "package.json"), JSON.stringify({ dependencies: { [pkg]: ">=1.2.3" } }));
  await Bun.write(join(root, "node_modules", pkg, "package.json"), JSON.stringify({ name: pkg, version: "1.2.3" }));
  // A global install: bin/claude-agent-acp is a symlink into lib/node_modules/<pkg>/dist/index.js.
  const global = async (version: string) => {
    const lib = join(root, "g/lib/node_modules", pkg);
    await Bun.write(join(lib, "package.json"), JSON.stringify({ name: pkg, version }));
    await Bun.write(join(lib, "dist/index.js"), "#!/usr/bin/env node\n");
    await chmod(join(lib, "dist/index.js"), 0o755);
    await rm(join(root, "g/bin"), { recursive: true, force: true });
    await mkdir(join(root, "g/bin"), { recursive: true });
    await symlink(join(lib, "dist/index.js"), join(root, "g/bin/claude-agent-acp"));
  };
  const line = async (path: string, exec = async () => ({ ok: false, out: "" })) =>
    (
      await (
        await checkAgent("claude", { exec, repo: root, used: true, root, path, home: join(root, "home") })
      ).lines
    )[0]!;
  try {
    await global("1.2.3");
    expect(await line(join(root, "g/bin"))).toMatchObject({
      ok: true,
      detail: expect.stringContaining("1.2.3 from PATH"),
    });
    await global("1.3.0");
    expect(await line(join(root, "g/bin"))).toMatchObject({
      ok: true,
      detail: expect.stringContaining("1.3.0 from PATH"),
    });
    // An older one loses to the bundled copy.
    await global("1.2.2");
    expect(await line(join(root, "g/bin"))).toMatchObject({
      ok: true,
      detail: "claude-agent-acp 1.2.3 bundled (needs 1.2.3 or newer)",
    });
    // Orbit's own copy runs when it's the newest.
    const own = join(root, "home/.config/orbit/adapters/claude-agent-acp/1.4.0/node_modules/.bin/claude-agent-acp");
    await Bun.write(own, "");
    expect(await line(join(root, "g/bin"))).toMatchObject({
      ok: true,
      detail: "claude-agent-acp 1.4.0 installed by Orbit",
    });
    await rm(join(root, "home"), { recursive: true, force: true });
    // Not a package layout: falls back to --version, and warns when that fails too.
    await rm(join(root, "g/bin"), { recursive: true, force: true });
    await Bun.write(join(root, "plain/claude-agent-acp"), "#!/bin/sh\n");
    await chmod(join(root, "plain/claude-agent-acp"), 0o755);
    expect(await line(join(root, "plain"), async () => ({ ok: true, out: "claude-agent-acp 1.2.3\n" }))).toMatchObject({
      ok: true,
    });
    expect(await line(join(root, "plain"))).toMatchObject({
      ok: "warn",
      detail: expect.stringContaining("unreadable"),
    });
    // No PATH copy: the bundled check applies.
    expect(await line(join(root, "nothing"))).toMatchObject({ ok: true, detail: expect.stringContaining("bundled") });
    // With the bundled copy missing, an older copy runs, with a warning.
    await rm(join(root, "node_modules"), { recursive: true, force: true });
    await global("1.2.2");
    const fix = "Run `bun install` in Orbit's folder.";
    expect(await line(join(root, "g/bin"))).toMatchObject({
      ok: "warn",
      detail: expect.stringMatching(/1\.2\.2 from PATH .* is too old \(needs 1\.2\.3 or newer\)$/),
      fix,
    });
    await Bun.write(own.replace("1.4.0", "1.2.1"), "");
    expect(await line(join(root, "nothing"))).toMatchObject({
      ok: "warn",
      detail: "claude-agent-acp 1.2.1 installed by Orbit is too old (needs 1.2.3 or newer)",
      fix,
    });
    // No minimum in package.json. The fix doesn't pin it.
    await rm(join(root, "home"), { recursive: true, force: true });
    await Bun.write(join(root, "package.json"), "{}");
    const none = await line(join(root, "nothing"));
    expect(none).toMatchObject({
      ok: false,
      detail: "claude-agent-acp has no minimum version in Orbit's package.json",
    });
    expect(none.fix).not.toMatch(/--exact|>=|pin/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in an npm install, doctor reads the adapter beside the package, and its fix is to reinstall", async () => {
  const tmp = tempDir("orbit-npm-");
  const pkg = "@agentclientprotocol/claude-agent-acp";
  const root = join(tmp, "node_modules/@olimorris/orbit");
  const adapter = (version: string) =>
    Bun.write(join(tmp, "node_modules", pkg, "package.json"), JSON.stringify({ name: pkg, version }));
  await Bun.write(join(root, "package.json"), JSON.stringify({ dependencies: { [pkg]: ">=1.2.3" } }));
  const line = async () =>
    (
      await checkAgent("claude", {
        exec: async () => ({ ok: true, out: "{}" }),
        repo: tmp,
        used: true,
        root,
        path: "",
        home: join(tmp, "home"),
      })
    ).lines[0]!;
  const fix = "Reinstall Orbit: `bun install -g --force @olimorris/orbit`.";
  try {
    expect(await line()).toMatchObject({ ok: false, detail: "claude-agent-acp isn't on PATH or installed", fix });
    await adapter("1.2.2");
    expect(await line()).toMatchObject({ ok: false, fix });
    await adapter("1.2.3");
    expect(await line()).toMatchObject({ ok: true, detail: "claude-agent-acp 1.2.3 bundled (needs 1.2.3 or newer)" });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("no agent is named in doctor, session or the config outside the registry", async () => {
  for (const f of [
    "src/acp/session.ts",
    "src/tasks/engine.ts",
    "src/commands/run.ts",
    "src/commands/doctor.ts",
    "src/runtime.ts",
    "src/config/load.ts",
  ]) {
    const text = await Bun.file(new URL(`../${f}`, import.meta.url)).text();
    expect(text.match(/["'](claude|codex|gemini|antigravity)["']/g) ?? []).toEqual([]);
  }
});

test("doctor's Compact line passes with a compact command, warns without one, and says when it wasn't checked", async () => {
  const dir = await tempRepo();
  const line = async (commands: string[] | undefined, config: object = {}) => {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
    const p = async (agent: string) => ({ options: (await probe(agent)) as never[], images: false, commands });
    return (await doctor(dir, undefined, p as never, offline, join(dir, "home"))).find((c) => c.label === "Compact");
  };
  try {
    expect(await line(["init", "compact"])).toMatchObject({ ok: true, group: "Agents" });
    const none = await line(["init"]);
    expect(none).toMatchObject({ ok: "warn", group: "Agents" });
    expect(none!.fix).toContain("orchestrator.compactAtTokens to 0");
    expect(await line(undefined)).toMatchObject({ ok: "warn", detail: expect.stringContaining("not checked") });
    expect(await line(["init"], { orchestrator: { compactAtTokens: 0 } })).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor warns when a lifecycle merges without a review stage", async () => {
  const dir = await tempRepo();
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    `defaultLifecycle: quick
lifecycles:
  quick:
    when: A tiny change.
    stages:
      - kind: spec
      - kind: build
      - { kind: merge, maxRisk: medium, withoutReview: true }
`,
  );
  try {
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    const w = checks.find((c) => c.label === "Merge without review");
    expect(w?.ok).toBe("warn");
    expect(w?.detail).toBe("merge.withoutReview is on (quick)");
    expect(w?.fix).toContain("PRs with no review stage merge");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor names no lifecycle when the repo has just one", async () => {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".orbit/workflow.yaml"), "merge:\n  withoutReview: true\n");
  try {
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    expect(checks.find((c) => c.label === "Merge without review")?.detail).toBe("merge.withoutReview is on");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatChecks wraps a long fix under the arrow's text, ignoring colour codes", () => {
  const fix = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen";
  const checks = [{ group: "Config", label: "Thing", ok: "warn", detail: "d", fix }] as Parameters<
    typeof formatChecks
  >[0];
  for (const colour of [false, true]) {
    const out = formatChecks(checks, { colour, repo: "r", columns: 50 }).split("\n");
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const i = out.findIndex((l) => strip(l).includes("→"));
    const first = strip(out[i]!);
    const col = first.indexOf("→") + 2;
    const rest: string[] = [];
    for (let j = i + 1; out[j] && out[j]!.startsWith(" "); j++) rest.push(strip(out[j]!));
    expect(rest.length).toBeGreaterThan(0);
    for (const l of [first, ...rest]) expect(l.length).toBeLessThanOrEqual(50);
    for (const l of rest) {
      expect(l.slice(0, col).trim()).toBe("");
      expect(l[col]).not.toBe(" ");
    }
    expect([first.slice(col), ...rest.map((l) => l.slice(col))].join(" ")).toBe(fix);
  }
});

/** Puts these skills in a repo's own folder. */
const addSkills = (repo: string, ...names: string[]) =>
  Promise.all(names.map((name) => Bun.write(join(repo, ".claude/skills", name, "SKILL.md"), name)));

test("doctor says how each agent gets its skills, and fails a role only when a skill can't be found", async () => {
  const dir = await tempRepo();
  const lines = async (config: object) => {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
    const all = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    return (agent: string) => all.find((c) => c.label === `Skills (${agent})`)!;
  };
  await addSkills(dir, "code-review", "pdf");
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  review:\n    reviewers:\n      - agent: codex\n        model: gpt-x\n",
  );
  for (const config of [{}, { skills: [{ name: "code-review", roles: ["reviewer"] }, { name: "pdf" }] }]) {
    const at = await lines(config);
    expect(at("claude")).toMatchObject({ ok: true });
    expect(at("codex")).toMatchObject({ ok: "warn" });
    expect(at("codex").detail).toContain("named skills go in the prompt as text");
    expect(at("codex").detail).toContain("may still see skills of its own");
    expect(at("codex").fix).toContain("may not be able to open a named skill's other files");
  }
  const missing = await lines({
    skills: [
      { name: "gone", roles: ["reviewer"] },
      { name: "lost", roles: ["worker", "orchestrator"] },
    ],
  });
  expect(missing("codex")).toMatchObject({ ok: false, detail: "Reviewer 1 · given a skill it can't have" });
  expect(missing("codex").fix).toContain('The skill "gone" can\'t be found');
  expect(missing("codex").fix).toContain(join(dir, ".claude/skills"));
  expect(missing("claude").ok).toBe(false);
  expect(missing("claude").detail).toContain("Orchestrator");
  expect(missing("claude").detail).toContain("Implement");
  expect(missing("claude").fix).toContain('The skill "lost" can\'t be found');
  // A plugin's skill can't reach Codex, whether its plugin is on or off.
  expect((await lines({ skills: [{ name: "tools:lint", roles: ["reviewer"] }] }))("codex")).toMatchObject({
    ok: false,
    fix: "The skill \"tools:lint\" can't be used: it comes from a plugin, and codex can't load those.",
  });
});

test("doctor has a Plugins line for each agent once there's an entry, and fails what would stop a session", async () => {
  const dir = await tempRepo();
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", { "skills/lint/SKILL.md": skillMd("lint") });
  shelf.add("bad@m", { "hooks/hooks.json": { hooks: { PermissionRequest: [] } } });
  const exec: typeof offline = async (cmd, cwd) => (cmd.includes("plugin") ? shelf.exec(cmd, cwd) : offline(cmd, cwd));
  const lines = async (config: object) => {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
    const all = await doctor(dir, undefined, probe, exec, join(dir, "home"));
    return (label: string) => all.find((c) => c.label === label);
  };
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  review:\n    reviewers:\n      - agent: codex\n        model: gpt-x\n",
  );
  expect((await lines({}))("Plugins (claude)")).toBeUndefined();
  let at = await lines({ plugins: [{ name: "tools@m", roles: ["worker"] }] });
  expect(at("Plugins (claude)")).toMatchObject({ ok: true, detail: "turns on tools@m (Implement)" });
  expect(at("Plugins (codex)")).toMatchObject({ ok: true });
  at = await lines({
    plugins: [{ name: "tools@m" }, { name: "bad@m", roles: ["worker"] }, { name: "missing@m", roles: ["spec"] }],
  });
  expect(at("Plugins (claude)")).toMatchObject({ ok: false });
  expect(at("Plugins (claude)")!.detail).toContain("Implement · bad@m can't be turned on");
  expect(at("Plugins (claude)")!.detail).toContain("Spec agent · missing@m can't be turned on");
  expect(at("Plugins (claude)")!.fix).toContain("bad@m: it has a PermissionRequest hook");
  expect(at("Plugins (claude)")!.fix).toContain("missing@m: it isn't installed");
  expect(at("Plugins (codex)")).toMatchObject({ ok: false, detail: "Reviewer 1 · can't load tools@m" });
  // A plugin's skill with its plugin off fails too, with the entry that turns it on, and so does one from a model.
  at = await lines({ skills: [{ name: "tools:lint", roles: ["worker"] }] });
  expect(at("Skills (claude)")).toMatchObject({ ok: false });
  expect(at("Skills (claude)")!.detail).toContain("Implement");
  expect(at("Skills (claude)")!.fix).toContain('{"name":"tools@m","roles":["worker"]}');
  at = await lines({
    skills: [{ name: "tools:lint", roles: ["worker"] }],
    plugins: [{ name: "tools@m", roles: ["worker"] }],
  });
  expect(at("Skills (claude)")).toMatchObject({ ok: true });
  // The orchestrator keeps every skill it has, a plugin's included.
  expect((await lines({ skills: [{ name: "tools:lint", roles: ["orchestrator"] }] }))("Skills (claude)")).toMatchObject(
    { ok: true },
  );
});

test("doctor checks the skills in a Codex stage's instructions.skills", async () => {
  const dir = await tempRepo();
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  build:\n    implement:\n      agent: codex\n      model: gpt-x\n      instructions:\n        skills: [grilling]\n",
  );
  const line = async () =>
    (await doctor(dir, undefined, probe, offline, join(dir, "home"))).find((c) => c.label === "Skills (codex)");
  expect(await line()).toMatchObject({ ok: false });
  await addSkills(dir, "grilling");
  expect(await line()).toMatchObject({ ok: "warn" });
});

test("doctor checks a model's skills only for the stage roles that run on it", async () => {
  const dir = await tempRepo();
  const line = async (models: unknown[], more: object = {}) => {
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ ...more, modelSkills: models }));
    return (await doctor(dir, undefined, probe, offline, join(dir, "home"))).find((c) => c.label === "Skills (codex)")!;
  };
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  review:\n    reviewers:\n      - agent: codex\n        model: gpt-x\n      - agent: codex\n        model: gpt-y\n",
  );
  const got = await line([{ agent: "codex", model: "gpt-x", skills: ["gone"] }]);
  expect(got.ok).toBe(false);
  expect(got.detail).toContain("Reviewer 1");
  expect(got.detail).not.toContain("Reviewer 2");
  expect(got.fix).toContain('The skill "gone" can\'t be found');
  // Another model, another agent, an empty entry, and the orchestrator or helper on the model don't fail it.
  const others = [
    { agent: "codex", model: "gpt-z", skills: ["gone"] },
    { agent: "claude", model: "gpt-x", skills: ["gone"] },
    { agent: "codex", model: "gpt-y", skills: [] },
  ];
  expect((await line(others)).ok).toBe("warn");
  const ref = { agent: "codex", model: "gpt-o" };
  expect((await line([{ ...ref, skills: ["gone"] }], { orchestrator: ref, helper: ref })).ok).toBe("warn");
});

async function noEffect(yaml: string) {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".orbit/workflow.yaml"), yaml);
  try {
    const checks = await doctor(dir, undefined, probe, offline, join(dir, "home"));
    return checks.filter((c) => c.label === "Merge without review" && c.detail.includes("no effect"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("doctor warns when withoutReview has no effect because of a review stage", async () => {
  const [w] = await noEffect("merge:\n  maxRisk: medium\n  withoutReview: true\n");
  expect(w?.ok).toBe("warn");
  expect(w?.detail).toContain("review stage");
  expect(w?.detail).not.toContain("maxRisk");
  expect(w?.fix).toContain("lifecycle:");
});

test("doctor warns when withoutReview has no effect because maxRisk is none", async () => {
  const [w] = await noEffect("lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n    withoutReview: true\n");
  expect(w?.detail).toContain("maxRisk is none, so every PR waits for you");
  expect(w?.detail).not.toContain("review stage");
  expect(w?.fix).toContain("maxRisk: medium");
});

test("doctor names only the lifecycles where withoutReview has no effect", async () => {
  const ws = await noEffect(`defaultLifecycle: quick
lifecycles:
  quick:
    when: A tiny change.
    stages:
      - kind: spec
      - kind: build
      - { kind: merge, maxRisk: medium, withoutReview: true }
  slow:
    when: A big change.
    stages:
      - kind: spec
      - kind: build
      - kind: review
      - { kind: merge, maxRisk: medium, withoutReview: true }
`);
  expect(ws).toHaveLength(1);
  expect(ws[0]!.detail).toContain("in slow");
  expect(ws[0]!.detail).not.toContain("quick");
});

test("doctor gives no no-effect warning when withoutReview applies", async () => {
  expect(
    await noEffect(
      "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: merge\n    maxRisk: medium\n    withoutReview: true\n",
    ),
  ).toHaveLength(0);
});

test("doctor gives each blocked lifecycle its own withoutReview warning", async () => {
  const ws = await noEffect(`defaultLifecycle: a
lifecycles:
  a:
    when: With review.
    stages:
      - kind: spec
      - kind: build
      - kind: review
      - { kind: merge, maxRisk: medium, withoutReview: true }
  b:
    when: No risk.
    stages:
      - kind: spec
      - kind: build
      - { kind: merge, maxRisk: none, withoutReview: true }
`);
  expect(ws).toHaveLength(2);
  const a = ws.find((w) => w.detail.includes(" in a "))!,
    b = ws.find((w) => w.detail.includes(" in b "))!;
  expect(a.ok).toBe("warn");
  expect(a.detail).toContain("review stage");
  expect(a.detail).not.toContain("maxRisk");
  expect(a.fix).toContain("lifecycle:");
  expect(a.fix).not.toContain("maxRisk");
  expect(b.detail).toContain("maxRisk is none");
  expect(b.detail).not.toContain("review stage");
  expect(b.fix).toContain("maxRisk: medium");
  expect(b.fix).not.toContain("lifecycle:");
});

test("doctor shows one unnamed warning for a single lifecycle blocked twice", async () => {
  const ws = await noEffect(
    "lifecycle:\n  - kind: spec\n  - kind: build\n  - kind: review\n  - kind: merge\n    maxRisk: none\n    withoutReview: true\n",
  );
  expect(ws).toHaveLength(1);
  expect(ws[0]!.detail).toContain("review stage");
  expect(ws[0]!.detail).toContain("maxRisk is none");
  expect(ws[0]!.detail).not.toContain(" in ");
});

async function squashLine(origin: string, answer: boolean | undefined | "none") {
  const dir = await tempRepo();
  await $`git remote add origin ${origin}`.cwd(dir).quiet();
  let asked = false;
  const forge = {
    required: async () => ["ci"],
    ...(answer === "none"
      ? {}
      : {
          squashAllowed: async () => {
            asked = true;
            return answer;
          },
        }),
  };
  try {
    const checks = await doctor(dir, forge, probe, offline, join(dir, "home"));
    return { line: checks.find((c) => c.label === "Squash merges"), asked };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("doctor warns when the GitHub repo doesn't allow squash merges", async () => {
  const { line } = await squashLine("https://github.com/o/r.git", false);
  expect(line?.ok).toBe("warn");
  expect(line?.group).toBe("Config");
  expect(line?.fix).toContain("conventional commit");
  expect(line?.fix).toContain("Allow squash merging");
});

test("doctor shows no squash line when they're on, unreadable or the forge can't tell", async () => {
  expect((await squashLine("https://github.com/o/r.git", true)).line).toBeUndefined();
  expect((await squashLine("https://github.com/o/r.git", undefined)).line).toBeUndefined();
  expect((await squashLine("https://github.com/o/r.git", "none")).line).toBeUndefined();
});

test("doctor doesn't ask the forge about squash merges for a non-GitHub origin", async () => {
  const r = await squashLine("https://example.com/o/r.git", false);
  expect(r.asked).toBe(false);
  expect(r.line).toBeUndefined();
});

test("doctor warns when the socket path is too long, and not when it's short", async () => {
  const short = await tempRepo();
  const long = await tempRepo("x".repeat(MAX_SOCKET));
  try {
    const find = async (d: string) =>
      (await doctor(d, undefined, probe, offline, join(d, "home"))).find((c) => c.label === "Serve socket");
    expect(await find(short)).toBeUndefined();
    const w = await find(long);
    expect(w?.ok).toBe("warn");
    expect(w?.group).toBe("Config");
    expect(w?.detail).toContain(String(serveFiles(long).socket.length));
    expect(w?.detail).toContain(String(MAX_SOCKET));
    expect(w?.fix).toContain("shorter path");
  } finally {
    await rm(short, { recursive: true, force: true });
    await rm(join(long, ".."), { recursive: true, force: true });
  }
});

test("doctor checks agy and its login when a role uses Antigravity, passes it as a reviewer and fails every other role", async () => {
  const dir = await tempRepo();
  const bin = join(dir, "bin");
  await Bun.write(join(bin, "agy"), "#!/bin/sh\n");
  await chmod(join(bin, "agy"), 0o755);
  // A PATH with git and no agy, whatever this machine has installed.
  await mkdir(join(dir, "bare"));
  await symlink(Bun.which("git")!, join(dir, "bare/git"));
  const realPath = process.env.PATH;
  const report = async (workflow: string, { onPath = true, loggedIn = true } = {}) => {
    await Bun.write(join(dir, ".orbit/workflow.yaml"), workflow);
    process.env.PATH = onPath ? `${bin}:${realPath}` : join(dir, "bare");
    const exec = async (cmd: string[], cwd: string) =>
      cmd[0] === "agy"
        ? cmd[1] === "models"
          ? { ok: loggedIn, out: "" }
          : { ok: true, out: "1.6.3" }
        : offline(cmd, cwd);
    const offers = async (agent: string) =>
      agent === "antigravity"
        ? [
            { id: "model", values: ["gemini-4-neon"] },
            { id: "thought_level", values: ["low", "high"] },
          ]
        : probe(agent);
    try {
      return await doctor(dir, undefined, offers, exec, join(dir, "home"));
    } finally {
      process.env.PATH = realPath;
    }
  };
  const line = (checks: Check[], label: string) => checks.find((c) => c.label === label);
  const reviewer = (effort: string) =>
    `stages:\n  review:\n    reviewers:\n      - agent: antigravity\n        effort: ${effort}\n    fallback:\n      agent: antigravity\n`;
  try {
    const good = await report(reviewer("low"));
    expect(line(good, "Antigravity adapter")).toMatchObject({ ok: true, detail: "agy 1.6.3 on PATH" });
    expect(line(good, "Antigravity")).toMatchObject({ ok: true, detail: "logged in" });
    expect(line(good, "Reviewer 1")).toMatchObject({
      ok: true,
      detail: expect.stringContaining("read-only, kept by Orbit's hook"),
    });
    expect(line(good, "Review fallback")).toMatchObject({ ok: true });
    expect(line(await report(reviewer("max")), "Reviewer 1")).toMatchObject({
      ok: false,
      fix: "It doesn't offer the effort max. Its efforts: low, high.",
    });

    const bad = await report(reviewer("low"), { onPath: false, loggedIn: false });
    expect(line(bad, "Antigravity adapter")).toMatchObject({
      ok: false,
      detail: "agy isn't on PATH",
      fix: "Install Antigravity so `agy acp` runs.",
    });
    expect(line(bad, "Antigravity")).toMatchObject({ ok: false, fix: expect.stringContaining("Run `agy` and log in") });

    const others = await report(
      "stages:\n  spec:\n    agent: antigravity\n  build:\n    research:\n      agent: antigravity\n    design:\n      agent: antigravity\n    implement:\n      agent: antigravity\n      escalate:\n        agent: antigravity\n",
    );
    for (const label of ["Spec agent", "Research", "Design", "Implement", "Escalate"])
      expect(line(others, label), label).toMatchObject({
        ok: false,
        fix: expect.stringContaining("Antigravity can only review"),
      });
    // With no role on it, doctor says nothing about it. A comment that names it gives it no role.
    const antigravity = (checks: Check[]) =>
      checks.filter((c) => c.label.startsWith("Antigravity")).map((c) => c.label);
    expect(antigravity(await report(""))).toEqual([]);
    const commented =
      "# Then put back { agent: antigravity, model: gemini-4-neon }\nstages:\n  review:\n    reviewers:\n      - agent: claude # or agent: antigravity\n";
    expect(antigravity(await report(commented, { onPath: false, loggedIn: false }))).toEqual([]);

    // Named only in the lifecycle that isn't the default, in any of its places, it's checked.
    const other = (stages: string) => `defaultLifecycle: feature
lifecycles:
  feature:
    when: New behaviour.
    stages: [{ kind: spec }, { kind: build }, { kind: review, reviewers: [{ agent: claude }] }, { kind: merge }]
  bugfix:
    when: A fix.
    stages: [{ kind: spec }, ${stages}, { kind: merge }]
`;
    for (const stages of [
      "{ kind: build, agent: antigravity }",
      "{ kind: build }, { kind: review, reviewers: [{ agent: antigravity }] }",
      "{ kind: build }, { kind: review, reviewers: [{ agent: claude }], fallback: { agent: antigravity } }",
      "{ kind: build, escalate: { agent: antigravity } }",
    ])
      expect(antigravity(await report(other(stages))), stages).toEqual(["Antigravity adapter", "Antigravity"]);

    // A workflow that can't be loaded still gets its report, and the config problem.
    const broken = await report("stages: [\n# agent: antigravity\n");
    expect(line(broken, "Workflow")).toMatchObject({ ok: false, detail: "isn't valid YAML" });
    expect(antigravity(broken)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor says whether the sandbox is on when any role can use it, and a missing one never fails it", async () => {
  const dir = await tempRepo();
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const line = async (reviewer: string) => {
    await Bun.write(
      join(dir, ".orbit/workflow.yaml"),
      `stages:\n  review:\n    reviewers:\n      - agent: ${reviewer}\n`,
    );
    return (await doctor(dir, undefined, probe, offline, join(dir, "home"))).filter((c) => c.label === "Sandbox");
  };
  onMachine("darwin", "installed");
  expect(await line("claude")).toMatchObject([
    {
      ok: true,
      group: "Agents",
      detail: "on · Claude's orchestrator, spec, helper and reviewer sessions, Claude workers and checks run inside it",
    },
  ]);
  // Claude is still the orchestrator, the spec agent, the helper and the worker.
  expect(await line("codex")).toMatchObject([
    {
      ok: true,
      detail: "on · Claude's orchestrator, spec and helper sessions, Claude workers and checks run inside it",
    },
  ]);
  onMachine("darwin");
  expect(await line("claude")).toMatchObject([
    { ok: "warn", detail: expect.stringMatching(/^off · srt's files are missing/) },
  ]);
  onMachine("linux");
  expect(await line("claude")).toMatchObject([
    {
      ok: "warn",
      detail:
        "off · srt's files are missing. Claude's orchestrator, spec, helper and reviewer sessions, Claude workers and checks still run, the agents held only by their own locks, so the system isn't stopping their writes",
      fix: "Run `bun install` in Orbit's folder. Then run `orbit sandbox setup`.",
    },
  ]);
  onMachine("linux", "installed");
  expect(await line("claude")).toMatchObject([
    {
      ok: true,
      detail: "on · Claude's orchestrator, spec, helper and reviewer sessions, Claude workers and checks run inside it",
    },
  ]);
  // A repo the user listed is off by choice, so it isn't a warning.
  onMachine("darwin", "installed");
  await Bun.write(join(dir, "home/.config/orbit/config.json"), JSON.stringify({ reposWithoutSandbox: [dir] }));
  expect(await line("claude")).toMatchObject([
    {
      ok: true,
      detail:
        "on · Claude workers and checks run inside it. This repo is in reposWithoutSandbox in ~/.config/orbit/config.json, so Claude's orchestrator, spec, helper and reviewer sessions are held only by their own locks",
    },
  ]);
  await Bun.write(
    join(dir, "home/.config/orbit/config.json"),
    JSON.stringify({ reposWithoutSandbox: [dir], reposWithoutWorkerSandbox: [dir] }),
  );
  expect(await line("claude")).toMatchObject([
    {
      ok: true,
      detail: expect.stringMatching(
        /^off · this repo is in reposWithoutSandbox .*reposWithoutWorkerSandbox .*so Claude workers and checks run outside it/,
      ),
    },
  ]);
});

/** The bundled agents doctor has an adapter line for, given the repo's workflow.yaml and config.json. Neither is logged in. */
async function agentsChecked(workflow: string, config: object = {}) {
  const dir = await tempRepo();
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await Bun.write(join(dir, ".orbit/workflow.yaml"), workflow);
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
  const loggedOut = async (cmd: string[], cwd: string) =>
    cmd[0] === "git" ? offline(cmd, cwd) : { ok: false, out: "" };
  const checks = await doctor(dir, undefined, probe, loggedOut, join(dir, "home"));
  const labels = checks.map((c) => c.label);
  const agents = ["Claude", "Codex"].filter((agent) => labels.includes(`${agent} adapter`));
  // The login is checked whenever the adapter is.
  expect(["Claude", "Codex"].filter((agent) => labels.includes(agent))).toEqual(agents);
  return { agents, report: JSON.stringify(checks) };
}
const allOn = (agent: string) => ({ defaultAgent: agent, orchestrator: { agent }, helper: { agent } });

test("doctor says nothing about a bundled agent the config doesn't use", async () => {
  const claude = await agentsChecked("");
  expect(claude.agents).toEqual(["Claude"]);
  expect(claude.report).not.toMatch(/codex/i);
  const codex = await agentsChecked("", allOn("codex"));
  expect(codex.agents).toEqual(["Codex"]);
  expect(codex.report).not.toMatch(/claude/i);
});

test("doctor checks an agent used in any one role", async () => {
  const both = ["Claude", "Codex"];
  for (const role of ["orchestrator", "helper"])
    expect((await agentsChecked("", { [role]: { agent: "codex" } })).agents, role).toEqual(both);
  for (const stages of [
    "{ spec: { agent: codex } }",
    "{ build: { implement: { escalate: { agent: codex } } } }",
    "{ review: { reviewers: [{ agent: codex }] } }",
    "{ review: { fallback: { agent: codex } } }",
  ])
    expect((await agentsChecked(`stages: ${stages}\n`)).agents, stages).toEqual(both);
});

test("doctor checks the default agent when only an unnamed step or extra stage runs on it", async () => {
  // Every other role names Claude, so Codex is used only through defaultAgent.
  const config = { ...allOn("claude"), defaultAgent: "codex" };
  const lifecycle = (extra = "") => `lifecycle:
  - { kind: spec, agent: claude }
  - { kind: build, agent: claude }
${extra}  - { kind: review, reviewers: [{ agent: claude }] }
  - kind: merge
`;
  expect((await agentsChecked(lifecycle(), config)).agents).toEqual(["Claude"]);
  for (const kind of ["review", "report"]) {
    const workflows = `workflows:\n  pr:\n    target: pr\n    steps:\n      - kind: ${kind}\n`;
    expect((await agentsChecked(lifecycle() + workflows, config)).agents, kind).toEqual(["Claude", "Codex"]);
  }
  for (const stage of ["{ kind: build, name: polish }", "{ kind: report, name: notes }"])
    expect((await agentsChecked(lifecycle(`  - ${stage}\n`), config)).agents, stage).toEqual(["Claude", "Codex"]);
});

test("with a workflow that can't be loaded, doctor checks the default agent and each one the file names", async () => {
  // Parses, but a number where a list belongs stops it loading.
  const unloadable = "stages:\n  review:\n    reviewers: 3\n";
  expect((await agentsChecked(unloadable)).agents).toEqual(["Claude"]);
  expect((await agentsChecked(`${unloadable}  spec:\n    agent: codex\n`)).agents).toEqual(["Claude", "Codex"]);
  expect((await agentsChecked("stages: [\n# agent: codex\n")).agents).toEqual(["Claude"]);
});
