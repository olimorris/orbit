import { afterAll, afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import type { SessionOptions } from "../src/acp/session.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { loadSettings, loadWorkflow } from "../src/config/load.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { serve } from "../src/commands/serve.ts";
import { startRuntime } from "../src/runtime.ts";
import { doctor } from "../src/commands/doctor.ts";
import { initRepo, offline } from "./repo.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin, skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { instructionsOf } from "./fixtures/orchestrator.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

// Every role runs on its own agent. These tests use fake agents that call Orbit's tools like a real one, and check what Orbit asks of each session and what it does after each turn.

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

async function tempRepo(remote = false) {
  const dir = tempDir();
  await initRepo(dir);
  if (remote) {
    const bare = tempDir("orbit-remote-");
    await $`git init -q --bare`.cwd(bare);
    await githubOrigin(dir, bare);
  }
  return dir;
}

const until = async (f: () => boolean) => {
  for (let i = 0; i < 300 && !f(); i++) await Bun.sleep(25);
  expect(f()).toBe(true);
};
const write = async (o: SessionOptions, files: string[]) => {
  await Promise.all(files.map((f) => $`mkdir -p ${join(o.cwd, f, "..")} && echo x >> ${join(o.cwd, f)}`));
};

type Behaviour = {
  spec?: (o: SessionOptions) => Promise<void>;
  /** What a build step's agent does before it hands in. */
  research?: (o: SessionOptions) => Promise<void>;
  reviewer?: (o: SessionOptions) => Promise<void>;
  /** The worker's n-th turn (0 is the first), with its prompt. */
  worker?: (o: SessionOptions, turn: number, prompt: string) => Promise<void>;
};

/** Starts an engine whose agents are fakes. starts records every session's options, prompts every worker prompt. */
function build(repo: string, workflow: Partial<Workflow>, behaviour: Behaviour = {}) {
  const starts: SessionOptions[] = [];
  const prompts: string[] = [];
  const agents: StartAgent = async (o) => {
    starts.push(o);
    let turn = 0;
    return {
      async prompt(text: string) {
        if (o.role === "spec") {
          await behaviour.spec?.(o);
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC") });
        } else if (o.role === "review") {
          await behaviour.reviewer?.(o);
          await callTool(o, "submit_verdict", verdictArgs());
        } else if (o.role === "research") {
          await behaviour.research?.(o);
          await callTool(o, "submit_report", { report: "NOTES" });
        } else if (o.role === "design") await callTool(o, "submit_report", { report: "PLAN" });
        else {
          prompts.push(text);
          await (behaviour.worker ?? ((w) => write(w, ["src/a.ts"])))(o, turn++, text);
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...workflow }),
    store,
    agents,
    { task: (t) => tasks.set(t.id, t), card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "w", reviewer: "r", spec: "s" },
  );
  servers.push(serveMcp(engine, store));
  const run = async (owned = ["src"]) => {
    await engine.createTask({ title: "Add a", brief: "Make a", owned });
    return () => tasks.get("T1")!;
  };
  return { engine, starts, prompts, run };
}

const codex = (extra: object = {}) => ({ agent: "codex" as const, ...extra });

test("every role starts on its own agent: Codex read-only or workspace-write, Claude with the hook, effort passed on", async () => {
  const repo = await tempRepo();
  const h = build(repo, {
    owned: { alsoEditable: [] },
    spec: { ...codex({ model: "gpt-x" }), advance: "auto", checks: [] },
    research: { ...codex({ effort: "high" }), checks: [] },
    design: { agent: "claude", model: "opus", effort: "low", checks: [] },
    implement: codex({ effort: "medium" }),
    reviewers: [codex(), { agent: "claude" }],
  });
  const task = await h.run();
  await until(() => task().status === "done");
  const by = (role: string, agent?: string) => h.starts.find((s) => s.role === role && (!agent || s.agent === agent))!;
  expect(by("spec")).toMatchObject({ agent: "codex", model: "gpt-x", access: "read-only" });
  expect(by("research")).toMatchObject({ agent: "codex", effort: "high", access: "read-only" });
  expect(by("design")).toMatchObject({ agent: "claude", model: "opus", effort: "low", access: "read-only" });
  expect(by("implement")).toMatchObject({ agent: "codex", effort: "medium", access: "workspace-write" });
  expect(by("review", "codex")).toMatchObject({ access: "read-only" });
  expect(by("review", "claude")).toMatchObject({ access: "read-only" });
  // Every session gets its owned paths and access. The session picks its guard from the registry.
  for (const s of h.starts) expect(s.owned).toBeDefined();
  expect(by("implement").owned).toEqual(["src"]);
  for (const s of h.starts) expect("settings" in s).toBe(false);
});

test("a worker's edit outside its owned paths is put back, and it gets one prompt naming the files and its owned paths", async () => {
  const repo = await tempRepo();
  const h = build(
    repo,
    { implement: codex(), reviewers: [{ agent: "claude" }] },
    {
      worker: (o, turn) => write(o, turn === 0 ? ["src/a.ts", "docs/b.md", "c.txt"] : ["src/a.ts"]),
    },
  );
  const task = await h.run(["src"]);
  await until(() => task().status === "done");
  expect(h.prompts.length).toBe(2);
  expect(h.prompts[1]).toContain("c.txt, docs/b.md");
  expect(h.prompts[1]).toContain("You own: src");
  // What it kept inside its paths was committed, and nothing else was.
  expect(await $`git show --name-only --format= ${task().branch!}`.cwd(repo).text()).toBe("src/a.ts\n");
});

test("a second edit outside owned paths blocks the task, naming the files, with the files put back", async () => {
  const repo = await tempRepo();
  const h = build(
    repo,
    { implement: codex(), reviewers: [{ agent: "claude" }] },
    { worker: (o) => write(o, ["src/a.ts", "docs/b.md"]) },
  );
  const task = await h.run(["src"]);
  await until(() => task().status === "blocked");
  expect(task().note).toContain("docs/b.md");
  expect(task().note).toContain("outside its owned paths twice");
  expect(h.prompts.length).toBe(2);
  expect(existsSync(join(task().worktree!, "docs/b.md"))).toBe(false);
  expect(existsSync(join(task().worktree!, "src/a.ts"))).toBe(true);
});

test("a tracked file edited outside owned paths is restored, not deleted", async () => {
  const repo = await tempRepo();
  const h = build(
    repo,
    { implement: { agent: "claude" }, reviewers: [{ agent: "claude" }] },
    {
      worker: async (o, turn) => {
        await write(o, ["src/a.ts"]);
        if (turn === 0) await $`echo changed >> README.md`.cwd(o.cwd);
      },
    },
  );
  const task = await h.run(["src"]);
  await until(() => task().status === "done");
  expect(await $`git show ${task().branch!}:README.md`.cwd(repo).text()).toBe("hi\n");
});

test("a read-only step that edits the worktree is put back and fails, for Codex and Claude", async () => {
  for (const agent of ["codex", "claude"] as const) {
    const repo = await tempRepo();
    const h = build(repo, { research: { agent, checks: [] } }, { research: (o) => write(o, ["notes.txt"]) });
    const task = await h.run();
    await until(() => task().status === "blocked");
    expect(task().note).toContain("research agent is read-only");
    expect(task().note).toContain("notes.txt");
    expect(existsSync(join(task().worktree!, "notes.txt"))).toBe(false);
    expect(h.prompts.length).toBe(0);
  }
});

test("a reviewer that edits the worktree fails its review twice, and the task blocks with the file put back", async () => {
  const repo = await tempRepo();
  const h = build(repo, { reviewers: [codex()] }, { reviewer: (o) => write(o, ["fix.txt"]) });
  const task = await h.run();
  await until(() => task().status === "blocked");
  expect(task().note).toContain("is read-only, but it changed fix.txt");
  expect(existsSync(join(task().worktree!, "fix.txt"))).toBe(false);
});

for (const agent of ["codex", "claude"] as const) {
  test(`a ${agent} worker that commits moves the branch head, and the task blocks`, async () => {
    const repo = await tempRepo();
    const h = build(
      repo,
      { implement: { agent }, reviewers: [{ agent: "claude" }] },
      {
        worker: async (o) => {
          await write(o, ["src/a.ts"]);
          await $`git add -A && git commit -qm sneaky`.cwd(o.cwd).quiet();
        },
      },
    );
    const task = await h.run();
    await until(() => task().status === "blocked");
    expect(task().note).toContain("moved the branch");
    expect(task().note).toContain("Only Orbit commits");
    expect(task().note).not.toContain("Codex");
  });

  test(`a ${agent} worker that pushes the branch blocks the task`, async () => {
    const repo = await tempRepo(true);
    const h = build(
      repo,
      { implement: { agent }, reviewers: [{ agent: "claude" }] },
      {
        worker: async (o) => {
          await write(o, ["src/a.ts"]);
          await $`git push -q origin HEAD:refs/heads/${(await $`git rev-parse --abbrev-ref HEAD`.cwd(o.cwd).text()).trim()}`
            .cwd(o.cwd)
            .quiet();
        },
      },
    );
    const task = await h.run();
    await until(() => task().status === "blocked");
    expect(task().note).toContain("pushed");
  });
}

const sneak = (o: SessionOptions) =>
  $`git commit -q --allow-empty -m sneaky`
    .cwd(o.cwd)
    .quiet()
    .then(() => {});

test("a Claude read-only step or reviewer that commits fails the step", async () => {
  const cases: [Partial<Workflow>, Behaviour][] = [
    [{ research: { agent: "claude", checks: [] } }, { research: sneak }],
    [{ reviewers: [{ agent: "claude" }] }, { reviewer: sneak }],
  ];
  for (const [workflow, behaviour] of cases) {
    const h = build(await tempRepo(), workflow, behaviour);
    const task = await h.run();
    await until(() => task().status === "blocked");
    expect(task().note).toContain("is read-only, but it moved the branch");
  }
});

test("a spec agent that writes in your checkout fails the step, naming the file, which stays", async () => {
  const repo = await tempRepo();
  const h = build(repo, {}, { spec: (o) => write(o, ["oops.txt"]) });
  const task = await h.run();
  await until(() => task().status === "blocked");
  expect(task().note).toContain("oops.txt changed in your checkout");
  expect(existsSync(join(repo, "oops.txt"))).toBe(true);
});

test("the loader reads agent and effort for every role, config.json's orchestrator too", async () => {
  const repo = await tempRepo();
  // An empty home, so your own ~/.config/orbit stays out of it.
  const home = tempDir("orbit-home-");
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  spec:\n    agent: codex\n    effort: high\n  build:\n    research:\n      agent: codex\n    design:\n      agent: codex\n      effort: low\n    implement:\n      agent: codex\n      model: gpt-x\n      effort: medium\n  review:\n    reviewers:\n      - agent: codex\n        effort: max\n",
  );
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({ orchestrator: { agent: "codex", model: "gpt-x", effort: "high" } }),
  );
  const w = await loadWorkflow(repo, home);
  expect(w.spec).toMatchObject({ agent: "codex", effort: "high" });
  expect(w.research).toMatchObject({ agent: "codex" });
  expect(w.design).toMatchObject({ agent: "codex", effort: "low" });
  expect(w.implement).toMatchObject({ agent: "codex", model: "gpt-x", effort: "medium" });
  expect(w.reviewers).toEqual([{ agent: "codex", model: undefined, effort: "max" }]);
  expect((await loadSettings(repo, home)).orchestrator).toEqual({
    agent: "codex",
    model: "gpt-x",
    effort: "high",
    compactAtTokens: 120000,
    sandboxAllows: {},
    foundIssues: "roadmap",
    reviewNits: "roadmap",
  });
});

test("config.json's orchestrator instructions read like a stage's", async () => {
  const repo = await tempRepo();
  const home = tempDir("orbit-home-");
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({
      orchestrator: {
        instructions: { rules: { always: ["Keep briefs to three lines"] }, prompt: "Plan in small tasks." },
      },
    }),
  );
  expect((await loadSettings(repo, home)).orchestrator.instructions).toBe(
    "Always: Keep briefs to three lines\nPlan in small tasks.",
  );
});

test("an orchestrator switched to another agent with no model drops Claude's default model", async () => {
  const repo = await tempRepo();
  const home = tempDir("orbit-home-");
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ orchestrator: { agent: "codex" } }));
  expect((await loadSettings(repo, home)).orchestrator).toMatchObject({ agent: "codex", model: undefined });
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ orchestrator: { model: "sonnet" } }));
  expect((await loadSettings(repo, home)).orchestrator).toMatchObject({ agent: "claude", model: "sonnet" });
});

const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

test("the orchestrator starts on its configured agent, read-only, with its effort", async () => {
  const seen: SessionOptions[] = [];
  const spy: StartAgent = async (o) => {
    seen.push(o);
    return { async prompt() {}, async cancel() {}, close() {} };
  };
  for (const [config, expected] of [
    [{}, { agent: "claude", model: undefined }],
    [
      { orchestrator: { agent: "codex", model: "gpt-x", effort: "high" } },
      { agent: "codex", model: "gpt-x", effort: "high" },
    ],
  ] as const) {
    seen.length = 0;
    const dir = await tempRepo();
    await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
    running.push(await serve(dir, { agents: { orchestrator: spy } }));
    await until(() => seen.length === 1);
    expect(seen[0]).toMatchObject({ ...expected, role: "orchestrator", access: "read-only" });
    // The guard allows no edit at all: the roadmap goes through update_roadmap.
    expect(seen[0]).toMatchObject({ owned: [], guardRole: "orchestrator" });
  }
});

async function orchestratorOf(config: object) {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify(config));
  let seen: SessionOptions | undefined;
  const spy: StartAgent = async (o) => {
    seen = o;
    return { async prompt() {}, async cancel() {}, close() {} };
  };
  // A temp home, so your own config can't move the roadmap.
  const rt = await startRuntime({ cwd: dir, demo: false, agents: { orchestrator: spy }, home: tempDir("orbit-home-") });
  running.push({ stop: async () => rt.stop() });
  await until(() => seen !== undefined);
  const call = (markdown: string) => callTool(seen!, "update_roadmap", { markdown });
  return { dir, options: { ...seen!, instructions: instructionsOf(seen!) }, call };
}

const description = async (url: string) => {
  const res = await fetch(url, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return ((await res.json()) as any).result.tools.find((t: any) => t.name === "update_roadmap").description as string;
};

test("update_roadmap writes docs/ROADMAP.md by default, making the folder, and refuses an empty one", async () => {
  const { dir, call } = await orchestratorOf({});
  expect(existsSync(join(dir, "docs"))).toBe(false);
  expect((await call("# Roadmap\n\n- T1")).text).toBe("Wrote docs/ROADMAP.md (3 lines).");
  expect(await Bun.file(join(dir, "docs/ROADMAP.md")).text()).toBe("# Roadmap\n\n- T1\n");
  expect((await call("  ")).isError).toBe(true);
  expect(await Bun.file(join(dir, "docs/ROADMAP.md")).text()).toBe("# Roadmap\n\n- T1\n");
  expect(existsSync(join(dir, "ROADMAP.md"))).toBe(false);
});

test("update_roadmap writes the configured roadmap path", async () => {
  const { dir, call } = await orchestratorOf({ roadmap: "plans/road.md" });
  expect((await call("# Roadmap")).text).toBe("Wrote plans/road.md (1 lines).");
  expect(await Bun.file(join(dir, "plans/road.md")).text()).toBe("# Roadmap\n");
});

test("the update_roadmap description and the orchestrator's prompt name the roadmap's path", async () => {
  for (const [config, path] of [
    [{}, "docs/ROADMAP.md"],
    [{ roadmap: "plans/road.md" }, "plans/road.md"],
  ] as const) {
    const { options } = await orchestratorOf(config);
    expect(options.instructions).toContain(`Keep the plan in ${path} with`);
    expect(options.instructions).not.toContain("{{roadmap}}");
    expect(await description(options.mcp![0]!.url!)).toContain(`Write the roadmap to ${path} in the repo`);
  }
});

test("each foundIssues value puts its own rule into the orchestrator's prompt", async () => {
  const rules = {
    ask: "ask whether to add it to the roadmap or make it a task",
    roadmap: "Don't create a task for it",
    task: "Create a fix task for it",
  };
  for (const [value, text] of Object.entries(rules)) {
    const { options } = await orchestratorOf({ orchestrator: { foundIssues: value } });
    expect(options.instructions).toContain(text);
    for (const [other, t] of Object.entries(rules)) if (other !== value) expect(options.instructions).not.toContain(t);
    expect(options.instructions).not.toMatch(/\{\{[^}]*\}\}/);
  }
  const { options } = await orchestratorOf({});
  expect(options.instructions).toContain(rules.roadmap);
  // A plan question is short, whichever rule asks it.
  expect(options.instructions).toContain("keep the `question` text to a line or two");
  expect(options.instructions).toContain("Background, terms and reasoning go in your reply");
});

test("each reviewNits value puts its own rule into the orchestrator's prompt", async () => {
  const rules = {
    ignore: "Leave them alone",
    roadmap: "Don't create a task or add them to a send-back",
    task: "Create a follow-up task for them",
  };
  for (const [value, text] of Object.entries(rules)) {
    const { options } = await orchestratorOf({ orchestrator: { reviewNits: value } });
    expect(options.instructions).toContain(text);
    for (const [other, t] of Object.entries(rules)) if (other !== value) expect(options.instructions).not.toContain(t);
    expect(options.instructions).not.toMatch(/\{\{[^}]*\}\}/);
  }
  const { options } = await orchestratorOf({});
  expect(options.instructions).toContain(rules.roadmap);
});

test("doctor probes each role, and fails a Codex that offers no mode", async () => {
  const dir = await tempRepo();
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  spec:\n    agent: codex\n    model: gpt-x\n    effort: high\n  build:\n    implement:\n      agent: codex\n  review:\n    reviewers:\n      - agent: claude\n        effort: ultra\n",
  );
  const good = { id: "mode", values: ["read-only", "workspace-write", "agent"] };
  const probe = (modes: boolean) => async (agent: string) =>
    agent === "codex"
      ? [
          ...(modes ? [good] : []),
          { id: "model", values: ["gpt-x"] },
          { id: "reasoning_effort", values: ["low", "high"] },
        ]
      : [{ id: "effort", values: ["low", "high"] }];
  const find = (checks: Awaited<ReturnType<typeof doctor>>, label: string) => checks.find((c) => c.label === label)!;
  // The origin check is skipped here, so doctor asks the forge about squash merges. The default one runs the real gh.
  const forge = { required: async () => [] };
  let checks = await doctor(dir, forge, probe(true), offline);
  expect(find(checks, "Spec agent")).toMatchObject({ ok: true });
  // A role that passes its probe doesn't repeat its settings. `orbit config` shows those.
  expect(find(checks, "Spec agent").detail).not.toContain("gpt-x");
  expect(find(checks, "Spec agent").detail).toContain("sandbox mode read-only");
  expect(find(checks, "Implement").detail).toContain("sandbox mode workspace-write");
  expect(find(checks, "Orchestrator").detail).toContain("claude");
  // A reviewer on Claude with an effort Claude doesn't offer.
  expect(find(checks, "Reviewer 1").ok).toBe(false);
  expect(find(checks, "Reviewer 1").fix).toContain("Its efforts: low, high");
  // A failing role names what it asked for.
  expect(find(checks, "Reviewer 1").detail).toContain("effort ultra");
  checks = await doctor(dir, forge, probe(false), offline);
  expect(find(checks, "Spec agent").ok).toBe(false);
  expect(find(checks, "Spec agent").fix).toContain("no mode option");
  expect(find(checks, "Implement").fix).toContain("refuses to start it");
  // An agent that can't start is a warning, not a verdict.
  checks = await doctor(
    dir,
    forge,
    async () => {
      throw new Error("not logged in");
    },
    offline,
  );
  expect(find(checks, "Spec agent")).toMatchObject({ ok: "warn", fix: "not logged in" });
});

test("agentCommand runs the adapter on PATH, falls back to the bundled copy, and leaves Gemini alone", async () => {
  const { agentCommand, bundledBin } = await import("../src/agents/registry.ts");
  const { chmod } = await import("node:fs/promises");
  const dir = tempDir("orbit-cmd-");
  try {
    await Bun.write(join(dir, "bin/claude-agent-acp"), "#!/bin/sh\n");
    await Bun.write(join(dir, "bin/gemini"), "#!/bin/sh\n");
    await chmod(join(dir, "bin/claude-agent-acp"), 0o755);
    await chmod(join(dir, "bin/gemini"), 0o755);
    const exec = async () => ({ ok: true, out: "claude-agent-acp 999.0.0\n" });
    // An empty home, so an adapter Orbit installed for you can't be the one picked.
    const run = (kind: "claude" | "gemini", path: string) =>
      agentCommand(kind, { path, home: join(dir, "home"), exec });
    expect(await run("claude", join(dir, "bin"))).toEqual([join(dir, "bin/claude-agent-acp")]);
    expect(await run("claude", join(dir, "none"))).toEqual([bundledBin("claude")]);
    expect(await run("claude", "")).toEqual([bundledBin("claude")]);
    // Orbit's own node_modules/.bin on PATH (as under `bun run`) is the bundled copy. Only checkable where it is installed.
    if (existsSync(bundledBin("claude")))
      expect(await run("claude", dirname(bundledBin("claude")))).toEqual([bundledBin("claude")]);
    expect(await run("gemini", join(dir, "bin"))).toEqual(["gemini", "--acp"]);
    expect(await run("gemini", join(dir, "none"))).toEqual(["gemini", "--acp"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the bundled adapters are in a clone's own node_modules, and beside the package in an npm install", async () => {
  const { bundledBin, modulesDir, pathBin } = await import("../src/agents/registry.ts");
  const { chmod, realpath } = await import("node:fs/promises");
  const tmp = await realpath(tempDir("orbit-layout-"));
  const adapters = [
    ["claude", "@agentclientprotocol/claude-agent-acp", "claude-agent-acp"],
    ["codex", "@agentclientprotocol/codex-acp", "codex-acp"],
  ] as const;
  try {
    const clone = join(tmp, "clone");
    const global = join(tmp, "g/node_modules");
    const installed = join(global, "@olimorris/orbit");
    for (const [kind, pkg, bin] of adapters) {
      expect(bundledBin(kind, clone)).toBe(join(clone, "node_modules/.bin", bin));
      await Bun.write(join(global, pkg, "package.json"), "{}");
      await Bun.write(join(global, ".bin", bin), "#!/bin/sh\n");
      await chmod(join(global, ".bin", bin), 0o755);
      expect(bundledBin(kind, installed)).toBe(join(global, ".bin", bin));
      expect(existsSync(bundledBin(kind, installed))).toBe(true);
      // The bundled copy on PATH is still the bundled copy.
      expect(pathBin(kind, join(global, ".bin"), installed)).toBeUndefined();
      // A copy Bun had to nest inside the package wins, as it does for an import.
      await Bun.write(join(installed, "node_modules", pkg, "package.json"), "{}");
      expect(modulesDir(pkg, installed)).toBe(join(installed, "node_modules"));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
