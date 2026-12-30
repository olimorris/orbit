import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkConfig, loadSettings, serversFor } from "../src/config/workflow.ts";
import { startRuntime } from "../src/runtime.ts";
import type { SessionOptions } from "../src/acp/session.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { callTool, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

// One test runs a whole task, in a repo with no remote.
skipOriginCheck();

const config = (dir: string) => join(dir, ".config/orbit/config.json");
const temp = () => tempDir("orbit-mcp-");

async function setup(mine?: object) {
  const repo = await temp(),
    home = await temp();
  await $`git init -q -b main`.cwd(repo);
  if (mine) await Bun.write(config(home), JSON.stringify(mine));
  const started: SessionOptions[] = [];
  const closed: number[] = [];
  let finish = () => {};
  const orchestrator: StartAgent = async (o) => {
    const n = started.push(o);
    return {
      prompt: () => new Promise<void>((r) => (finish = r)),
      async cancel() {},
      close() {
        closed.push(n);
      },
    };
  };
  const rt = await startRuntime({ cwd: repo, demo: false, home, agents: { orchestrator } });
  await rt.ready;
  const notices = () => rt.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  return { home, rt, started, closed, notices, finish: () => finish() };
}
const names = (o: SessionOptions) => o.mcp?.map((s) => s.name);

test("orchestrator.mcpServers merges both config files by name, the personal one winning", async () => {
  const repo = await temp(),
    home = await temp();
  await mkdir(join(repo, ".orbit"));
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({
      orchestrator: {
        mcpServers: [
          { name: "a", url: "http://team" },
          { name: "b", command: "team-b" },
          { url: "http://nameless" },
          { name: "empty" },
          { name: "orbit", url: "http://not-ours" },
          null,
        ],
      },
    }),
  );
  await Bun.write(
    config(home),
    JSON.stringify({
      orchestrator: {
        mcpServers: [
          { name: "a", command: "mine", args: ["x"] },
          { name: "c", url: "http://c" },
        ],
      },
    }),
  );
  expect((await loadSettings(repo, home)).orchestrator.mcpServers).toEqual([
    { name: "a", command: "mine", args: ["x"], runByOrbit: true },
    { name: "b", command: "team-b" },
    { name: "c", url: "http://c" },
  ]);
});

test("/mcp add saves the server and starts a fresh orchestrator with every server", async () => {
  const { home, rt, started, closed, notices } = await setup({
    workers: { max: 2 },
    orchestrator: {
      model: "sonnet",
      mcpServers: [
        { name: "old", url: "http://old" },
        { name: "docs", url: "http://before" },
      ],
    },
  });
  try {
    expect(names(started[0]!)).toEqual(["orbit", "old", "docs"]);
    rt.mcpCommand("add docs https://example.com/mcp");
    await rt.ready;
    rt.mcpCommand(`add files bun server.ts "two words"`);
    await rt.ready;
    expect(await Bun.file(config(home)).json()).toEqual({
      workers: { max: 2 },
      orchestrator: {
        model: "sonnet",
        mcpServers: [
          { name: "old", url: "http://old" },
          { name: "docs", url: "https://example.com/mcp" },
          { name: "files", command: "bun", args: ["server.ts", "two words"] },
        ],
      },
    });
    expect(closed).toEqual([1, 2]);
    expect(started).toHaveLength(3);
    expect(names(started[2]!)).toEqual(["orbit", "old", "docs", "files"]);
    expect(notices()).toContain("Added the MCP server docs. The orchestrator starts a fresh conversation to get it.");
    rt.mcpCommand();
    expect(notices().slice(-4)).toEqual([
      "The agent's own MCP servers are off.",
      "MCP server old: http://old",
      "MCP server docs: https://example.com/mcp",
      "MCP server files: bun server.ts two words",
    ]);
  } finally {
    rt.stop();
  }
});

test("/mcp add is refused, and writes nothing, for a bad line or a busy orchestrator", async () => {
  const { home, rt, started, notices, finish } = await setup();
  try {
    rt.mcpCommand();
    expect(notices().slice(-2)).toEqual([
      "The agent's own MCP servers are off.",
      expect.stringMatching(/^No MCP servers added\..*\/mcp agent on\|off/),
    ]);
    for (const args of [
      "add",
      "add docs",
      "add orbit http://x",
      "add Orbit http://x",
      "add docs no-such-command-here",
      "remove docs",
      "add docs http://x extra",
    ])
      rt.mcpCommand(args);
    expect(notices()).toHaveLength(9);
    expect(rt.model.state.items.slice(2).every((i) => i.kind === "notice" && i.tone === "bad")).toBe(true);
    const said = rt.say("hello");
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toBe("The orchestrator is busy, so docs wasn't added. Try again when it's idle.");
    expect(existsSync(config(home))).toBe(false);
    expect(started).toHaveLength(1);
    await Bun.sleep(50);
    finish();
    await said;
  } finally {
    rt.stop();
  }
});

test("/mcp add is refused for a config that doesn't parse, while reloading, and in the demo", async () => {
  const { home, rt, started, notices } = await setup();
  try {
    await Bun.write(config(home), "{ nope");
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toStartWith("Couldn't add docs: ~/.config/orbit/config.json");
    expect(await Bun.file(config(home)).text()).toBe("{ nope");
    await Bun.file(config(home)).delete();
    await rt.reload();
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toBe("Orbit is reloading. Add the server once it's back.");
    expect(existsSync(config(home))).toBe(false);
    expect(started).toHaveLength(1);
  } finally {
    rt.stop();
  }
  const demoHome = await temp();
  const demo = await startRuntime({
    cwd: await temp(),
    demo: true,
    home: demoHome,
    agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    demo.mcpCommand("add docs http://x");
    expect(demo.model.state.items.at(-1)).toMatchObject({
      kind: "notice",
      text: "The demo can't add MCP servers.",
      tone: "bad",
    });
    expect(existsSync(config(demoHome))).toBe(false);
  } finally {
    demo.stop();
  }
});

test("/mcp agent on and off save the setting and start a fresh orchestrator that has it", async () => {
  const { home, rt, started, closed, notices } = await setup({
    workers: { max: 2 },
    orchestrator: { model: "sonnet", mcpServers: [{ name: "docs", url: "http://docs" }] },
  });
  const saved = async () => await Bun.file(config(home)).json();
  try {
    expect(started[0]!.agentMcp).toBe(false);
    rt.mcpCommand("agent off");
    expect(notices().at(-1)).toBe("The agent's own MCP servers are already off.");
    rt.mcpCommand("agent on");
    expect(notices().at(-1)).toBe(
      "The agent's own MCP servers are on. The orchestrator starts a fresh conversation to get them.",
    );
    await rt.ready;
    expect(await saved()).toEqual({
      workers: { max: 2 },
      orchestrator: {
        model: "sonnet",
        mcpServers: [{ name: "docs", url: "http://docs" }],
        useAgentsOwnMcpServers: true,
      },
    });
    expect(closed).toEqual([1]);
    expect(started[1]!.agentMcp).toBe(true);
    expect(names(started[1]!)).toEqual(["orbit", "docs"]);
    rt.mcpCommand();
    expect(notices().slice(-2)).toEqual(["The agent's own MCP servers are on.", "MCP server docs: http://docs"]);
    rt.mcpCommand("agent on");
    expect(notices().at(-1)).toBe("The agent's own MCP servers are already on.");
    expect(started).toHaveLength(2);
    // Adding a server restarts with the setting kept.
    rt.mcpCommand("add more http://more");
    await rt.ready;
    expect(started[2]!.agentMcp).toBe(true);
    rt.mcpCommand("agent off");
    expect(notices().at(-1)).toBe(
      "The agent's own MCP servers are off. The orchestrator starts a fresh conversation without them.",
    );
    await rt.ready;
    expect((await saved()).orchestrator.useAgentsOwnMcpServers).toBe(false);
    expect(closed).toEqual([1, 2, 3]);
    expect(started[3]!.agentMcp).toBe(false);
  } finally {
    rt.stop();
  }
});

test("an /mcp change that starts a new conversation clears the context count, and one that doesn't keeps it", async () => {
  const { rt, started } = await setup();
  const count = () => [rt.model.state.tokens, rt.model.state.context];
  const report = () => started.at(-1)!.onEvent({ kind: "usage", used: 500_000, size: 1_000_000 });
  try {
    rt.model.setRun(900, 1000);
    report();
    for (const args of ["", "agent off", "add docs", "add docs no-such-command-here"]) rt.mcpCommand(args);
    expect(count()).toEqual([500_000, 50]);
    for (const args of ["add docs http://docs", "agent on", "agent off"]) {
      report();
      rt.mcpCommand(args);
      expect(count()).toEqual([0, undefined]);
      await rt.ready;
      expect(count()).toEqual([0, undefined]);
    }
    expect(started).toHaveLength(4);
    expect(rt.model.state.run).toEqual({ tokens: 900, budget: 1000 });
  } finally {
    rt.stop();
  }
});

test("/mcp agent is refused, and writes nothing, for a bad argument, a busy orchestrator, a broken config, a reload and the demo", async () => {
  const { home, rt, started, notices, finish } = await setup();
  try {
    for (const args of ["agent", "agent maybe", "agent on now", "agent ON"]) {
      rt.mcpCommand(args);
      expect(rt.model.state.items.at(-1)).toMatchObject({
        kind: "notice",
        tone: "bad",
        text: expect.stringContaining("Usage:"),
      });
    }
    const said = rt.say("hello");
    rt.mcpCommand("agent on");
    expect(notices().at(-1)).toBe("The orchestrator is busy, so the setting wasn't changed. Try again when it's idle.");
    expect(existsSync(config(home))).toBe(false);
    await Bun.sleep(50);
    finish();
    await said;
    await Bun.write(config(home), "{ nope");
    rt.mcpCommand("agent on");
    expect(notices().at(-1)).toStartWith("Couldn't change the setting: ~/.config/orbit/config.json");
    expect(await Bun.file(config(home)).text()).toBe("{ nope");
    await Bun.file(config(home)).delete();
    await rt.reload();
    rt.mcpCommand("agent on");
    expect(notices().at(-1)).toBe("Orbit is reloading. Change it once it's back.");
    expect(existsSync(config(home))).toBe(false);
    expect(started).toHaveLength(1);
  } finally {
    rt.stop();
  }
  const demoHome = await temp();
  const demo = await startRuntime({
    cwd: await temp(),
    demo: true,
    home: demoHome,
    agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    demo.mcpCommand("agent on");
    expect(demo.model.state.items.at(-1)).toMatchObject({
      kind: "notice",
      text: "The demo can't change MCP servers.",
      tone: "bad",
    });
    expect(existsSync(config(demoHome))).toBe(false);
  } finally {
    demo.stop();
  }
});

test("orchestrator.useAgentsOwnMcpServers: the personal file wins, and a value that isn't true or false is off and reported", async () => {
  const repo = await temp(),
    home = await temp();
  const load = async (team?: unknown, mine?: unknown) => {
    await Bun.write(
      join(repo, ".orbit/config.json"),
      JSON.stringify({ orchestrator: { useAgentsOwnMcpServers: team } }),
    );
    await Bun.write(config(home), JSON.stringify({ orchestrator: { useAgentsOwnMcpServers: mine } }));
    return {
      on: (await loadSettings(repo, home)).orchestrator.useAgentsOwnMcpServers ?? false,
      skipped: (await checkConfig(repo, home)).skipped.map((p) => p.message),
    };
  };
  expect(await load()).toEqual({ on: false, skipped: [] });
  expect(await load(true)).toEqual({ on: true, skipped: [] });
  expect(await load(true, false)).toEqual({ on: false, skipped: [] });
  expect(await load(false, true)).toEqual({ on: true, skipped: [] });
  expect(await load(undefined, "yes")).toEqual({
    on: false,
    skipped: ["~/.config/orbit/config.json: orchestrator.useAgentsOwnMcpServers isn't true or false, so it's off."],
  });
});

test("with the setting on, only the orchestrator keeps the agent's own MCP servers", async () => {
  // The temp repo has no remote, so nothing can reach GitHub.
  const repo = await temp(),
    home = await temp();
  await initRepo(repo);
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  spec:\n    advance: auto\n  build:\n    research: {}\n    design: {}\n    implement: {}\n",
  );
  await Bun.write(config(home), JSON.stringify({ orchestrator: { useAgentsOwnMcpServers: true } }));
  const started: SessionOptions[] = [];
  const idle = { async prompt() {}, async cancel() {}, close() {} };
  const start: StartAgent = async (o) => {
    started.push(o);
    return {
      ...idle,
      async prompt() {
        if (o.role === "spec") await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"], "SPEC") });
        else if (o.role === "research") await callTool(o, "submit_report", { report: "NOTES" });
        else if (o.role === "design") await callTool(o, "submit_report", { report: "PLAN" });
        else if (o.role === "review") await callTool(o, "submit_verdict", verdictArgs());
        else {
          await $`echo x >> a.txt`.cwd(o.cwd);
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    home,
    agents: { start, orchestrator: async (o) => (started.push(o), idle) },
  });
  try {
    await rt.ready;
    await rt.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
    const end = Date.now() + 20_000;
    while (!started.some((o) => o.role === "review") && Date.now() < end) await Bun.sleep(25);
    expect([...new Set(started.map((o) => o.role))]).toEqual([
      "orchestrator",
      "spec",
      "research",
      "design",
      "implement",
      "review",
    ]);
    expect(started.filter((o) => o.agentMcp).map((o) => o.role)).toEqual(["orchestrator"]);
    expect(started.every((o) => o.lean !== false)).toBe(true);
  } finally {
    rt.stop();
  }
});

test("top-level mcpServers merge both files by name, keep roles and drop bad ones", async () => {
  const repo = await temp(),
    home = await temp();
  await mkdir(join(repo, ".orbit"));
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({
      mcpServers: [
        { name: "a", url: "http://team" },
        { name: "b", command: "team-b", roles: ["worker", "nope"] },
        { name: "orbit", url: "http://x" },
        { name: "empty" },
      ],
      orchestrator: { mcpServers: [{ name: "bear", command: "bear" }] },
    }),
  );
  await Bun.write(
    config(home),
    JSON.stringify({
      mcpServers: [
        { name: "a", command: "mine", roles: ["reviewer"] },
        { name: "c", url: "http://c" },
      ],
    }),
  );
  const s = await loadSettings(repo, home);
  expect(s.mcpServers).toEqual([
    { name: "a", command: "mine", roles: ["reviewer"], runByOrbit: true },
    { name: "b", command: "team-b", roles: ["worker"] },
    { name: "c", url: "http://c" },
  ]);
  // orchestrator.mcpServers stays orchestrator-only.
  expect(s.orchestrator.mcpServers).toEqual([{ name: "bear", command: "bear" }]);
  expect(serversFor(s.allServers, "orchestrator").map((x) => x.name)).toEqual(["bear", "c"]);
  expect(serversFor(s.allServers, "worker").map((x) => x.name)).toEqual(["b", "c"]);
  expect(serversFor(s.allServers, "reviewer").map((x) => x.name)).toEqual(["a", "c"]);
});

test("checkConfig warns about bad top-level mcpServers and bad roles", async () => {
  const repo = await temp(),
    home = await temp();
  await mkdir(join(repo, ".orbit"));
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({
      mcpServers: [
        { name: "orbit", url: "http://x" },
        { url: "http://n" },
        { name: "empty" },
        { name: "r", url: "http://r", roles: ["worker", "boss"] },
        { name: "s", url: "http://s", roles: "worker" },
      ],
    }),
  );
  const found = JSON.stringify(await checkConfig(repo, home));
  for (const m of ["mcpServers[0]", "mcpServers[1]", "mcpServers[2]", 'unknown roles \\"boss\\"', "roles isn't a list"])
    expect(found).toContain(m);
});

test("a top-level server whose roles isn't a list is skipped, not given to every role", async () => {
  const repo = await temp(),
    home = await temp();
  await mkdir(join(repo, ".orbit"));
  await Bun.write(
    join(repo, ".orbit/config.json"),
    JSON.stringify({
      mcpServers: [
        { name: "s", url: "http://s", roles: "worker" },
        { name: "ok", url: "http://ok" },
      ],
    }),
  );
  const s = await loadSettings(repo, home);
  expect(s.mcpServers?.map((x) => x.name)).toEqual(["ok"]);
  expect(serversFor(s.allServers, "reviewer").map((x) => x.name)).toEqual(["ok"]);
});
