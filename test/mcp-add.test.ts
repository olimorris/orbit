import { expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "../src/config/workflow.ts";
import { startRuntime } from "../src/runtime.ts";
import type { SessionOptions } from "../src/acp/session.ts";
import type { StartAgent } from "../src/tasks/engine.ts";

setDefaultTimeout(30_000);

const config = (dir: string) => join(dir, ".config/ratchet/config.json");
const temp = () => mkdtemp(join(tmpdir(), "ratchet-mcp-"));

async function setup(mine?: object) {
  const repo = await temp(), home = await temp();
  await $`git init -q -b main`.cwd(repo);
  if (mine) await Bun.write(config(home), JSON.stringify(mine));
  const started: SessionOptions[] = [];
  const closed: number[] = [];
  let finish = () => {};
  const orchestrator: StartAgent = async (o) => {
    const n = started.push(o);
    return { prompt: () => new Promise<void>((r) => (finish = r)), async cancel() {}, close() { closed.push(n); } };
  };
  const rt = await startRuntime({ cwd: repo, demo: false, home, agents: { orchestrator } });
  await rt.ready;
  const notices = () => rt.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  return { home, rt, started, closed, notices, finish: () => finish() };
}
const names = (o: SessionOptions) => o.mcp?.map((s) => s.name);

test("orchestrator.mcpServers merges both config files by name, the personal one winning", async () => {
  const repo = await temp(), home = await temp();
  await mkdir(join(repo, ".ratchet"));
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ orchestrator: { mcpServers: [
    { name: "a", url: "http://team" }, { name: "b", command: "team-b" }, { url: "http://nameless" }, { name: "empty" }, { name: "ratchet", url: "http://not-ours" }, null,
  ] } }));
  await Bun.write(config(home), JSON.stringify({ orchestrator: { mcpServers: [{ name: "a", command: "mine", args: ["x"] }, { name: "c", url: "http://c" }] } }));
  expect((await loadSettings(repo, home)).orchestrator.mcpServers).toEqual([
    { name: "a", command: "mine", args: ["x"] }, { name: "b", command: "team-b" }, { name: "c", url: "http://c" },
  ]);
});

test("/mcp add saves the server and starts a fresh orchestrator with every server", async () => {
  const { home, rt, started, closed, notices } = await setup({ workers: { max: 2 }, orchestrator: { model: "sonnet", mcpServers: [{ name: "old", url: "http://old" }, { name: "docs", url: "http://before" }] } });
  try {
    expect(names(started[0]!)).toEqual(["ratchet", "old", "docs"]);
    rt.mcpCommand("add docs https://example.com/mcp");
    await rt.ready;
    rt.mcpCommand(`add files bun server.ts "two words"`);
    await rt.ready;
    expect(await Bun.file(config(home)).json()).toEqual({ workers: { max: 2 }, orchestrator: { model: "sonnet", mcpServers: [
      { name: "old", url: "http://old" }, { name: "docs", url: "https://example.com/mcp" }, { name: "files", command: "bun", args: ["server.ts", "two words"] },
    ] } });
    expect(closed).toEqual([1, 2]);
    expect(started).toHaveLength(3);
    expect(names(started[2]!)).toEqual(["ratchet", "old", "docs", "files"]);
    expect(notices()).toContain("Added the MCP server docs. The orchestrator starts a fresh conversation to get it.");
    rt.mcpCommand();
    expect(notices().slice(-3)).toEqual(["MCP server old: http://old", "MCP server docs: https://example.com/mcp", "MCP server files: bun server.ts two words"]);
  } finally { rt.stop(); }
});

test("/mcp add is refused, and writes nothing, for a bad line or a busy orchestrator", async () => {
  const { home, rt, started, notices, finish } = await setup();
  try {
    rt.mcpCommand();
    expect(notices().at(-1)).toStartWith("No MCP servers added.");
    for (const args of ["add", "add docs", "add ratchet http://x", "add Ratchet http://x", "add docs no-such-command-here", "remove docs", "add docs http://x extra"]) rt.mcpCommand(args);
    expect(notices()).toHaveLength(8);
    expect(rt.model.state.items.slice(1).every((i) => i.kind === "notice" && i.tone === "bad")).toBe(true);
    const said = rt.say("hello");
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toBe("The orchestrator is busy, so docs wasn't added. Try again when it's idle.");
    expect(existsSync(config(home))).toBe(false);
    expect(started).toHaveLength(1);
    await Bun.sleep(50);
    finish();
    await said;
  } finally { rt.stop(); }
});

test("/mcp add is refused for a config that doesn't parse, while reloading, and in the demo", async () => {
  const { home, rt, started, notices } = await setup();
  try {
    await Bun.write(config(home), "{ nope");
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toStartWith("Couldn't add docs: ~/.config/ratchet/config.json");
    expect(await Bun.file(config(home)).text()).toBe("{ nope");
    await Bun.file(config(home)).delete();
    await rt.reload();
    rt.mcpCommand("add docs http://x");
    expect(notices().at(-1)).toBe("Ratchet is reloading. Add the server once it's back.");
    expect(existsSync(config(home))).toBe(false);
    expect(started).toHaveLength(1);
  } finally { rt.stop(); }
  const demoHome = await temp();
  const demo = await startRuntime({ cwd: await temp(), demo: true, home: demoHome, agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) } });
  try {
    demo.mcpCommand("add docs http://x");
    expect(demo.model.state.items.at(-1)).toMatchObject({ kind: "notice", text: "The demo can't add MCP servers.", tone: "bad" });
    expect(existsSync(config(demoHome))).toBe(false);
  } finally { demo.stop(); }
});
