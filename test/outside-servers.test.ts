// The user's own MCP servers, run by Orbit outside the orchestrator's sandbox (ADR 0082), with a fake srt and a stand-in server.
import { afterEach, expect, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  killAgents,
  OUTSIDE_SERVER_TIMEOUT_MS,
  startAgent,
  type AgentEvent,
  type McpServer,
  type SessionOptions,
} from "../src/acp/session.ts";
import { addMcpServer, loadSettings, serversFor } from "../src/config/load.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import {
  killOutside,
  leadsInto,
  outsideEnv,
  outsideStopped,
  startOutside,
  type OutsideServer,
} from "../src/mcp/user-servers.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

afterEach(async () => {
  killAgents();
  await outsideStopped();
});

// Orbit makes the folder a Claude session is saved in, and that mustn't be in the real one.
const realHome = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = realpathSync(tempDir("orbit-claude-"));
process.on("exit", () => {
  if (realHome !== undefined) process.env.CLAUDE_CONFIG_DIR = realHome;
});

const temp = () => realpathSync(tempDir("orbit-out-"));
const standIn = new URL("./fixtures/mcp-server.ts", import.meta.url).pathname;
const agent = ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname];
/** The stand-in as the personal config gives it. pids: where it and what it starts are listed. */
const mine = (name: string, pids = "", env: Record<string, string> = {}): McpServer => ({
  name,
  command: process.execPath,
  args: [standIn, pids, "--flag"],
  env,
  runByOrbit: true,
});
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const listed = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];

/** Starts an orchestrator on a fake Claude in the fake sandbox, with these servers. */
async function orchestrator(mcp: McpServer[], opts: Partial<SessionOptions> = {}) {
  onMachine("darwin", "installed");
  const dir = temp(),
    repo = temp(),
    events: AgentEvent[] = [],
    kept = join(dir, "policy.json"),
    file = join(dir, "log.jsonl");
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const session = await startAgent({
    agent: "claude",
    role: "orchestrator",
    guardRole: "orchestrator",
    access: "read-only",
    cwd: repo,
    withoutSandbox: false,
    allowedSites: "any",
    command: agent,
    headless: true,
    mcp: [{ name: "orbit", url: "http://127.0.0.1:4567/mcp/abc" }, ...mcp],
    onEvent: (e) => events.push(e),
    ...opts,
    env: { FAKE_SRT_KEEP: kept, FAKE_MODES: "read-only,workspace-write", ...opts.env },
  });
  await session.prompt("params");
  const { session: params } = JSON.parse(events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join(""));
  const options = params._meta.claudeCode.options;
  return {
    repo,
    session,
    events,
    policy: JSON.parse(readFileSync(kept, "utf8")),
    asked: params.mcpServers as { name: string; type: string; command?: string }[],
    given: options.mcpServers as Record<string, { type: string; url: string; timeout: number }>,
    tools: options.tools as string[],
    log: () => {
      flushLog();
      return readFileSync(file, "utf8");
    },
    notices: () => events.flatMap((e) => (e.kind === "notice" ? [e.text] : [])),
  };
}

async function connect(url: string, capabilities: object = {}) {
  const client = new Client({ name: "test", version: "1" }, { capabilities });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)) as never);
  onTestFinished(() => client.close());
  return client;
}
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const call = async (client: Client, name: string, args: object = {}) =>
  textOf(await client.callTool({ name, arguments: args as never }));

/** Starts servers with no agent. */
async function outside(servers: OutsideServer[], repo = temp(), answerMs?: number) {
  const problems: string[] = [];
  const o = await startOutside(servers, {
    env: process.env,
    repo: [repo],
    problem: (text) => problems.push(text),
    answerMs,
  });
  onTestFinished(o.stop);
  return { ...o, problems, url: o.links[0]?.url ?? "" };
}
const plain = (env?: Record<string, string>, pids = ""): OutsideServer => ({
  name: "notes",
  program: process.execPath,
  args: [standIn, pids, "--flag"],
  env,
});

// What runs outside

test("the user's own server runs outside the sandbox: it saves where the sandbox lets nothing be written, and starts in the home folder", async () => {
  const r = await orchestrator([mine("notes", "", { KEY: "k" })]),
    to = join(temp(), "note.txt");
  // Only the agent's list is as it was: the server is in the options with a timeout, as Orbit's own is, and not started by the agent.
  expect([r.asked, Object.keys(r.given)]).toEqual([[], ["orbit", "notes"]]);
  expect(r.given.notes).toEqual({
    type: "http",
    url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/server\/[0-9a-f]{48}$/),
    timeout: OUTSIDE_SERVER_TIMEOUT_MS,
  });
  expect(r.tools).toContain("ToolSearch");
  expect(r.policy.network.allowLocalPorts).toEqual([4567, Number(new URL(r.given.notes!.url).port)]);
  expect(JSON.stringify(r.policy.filesystem.allowWrite)).not.toContain(to.slice(0, to.lastIndexOf("/")));

  const client = await connect(r.given.notes!.url);
  expect(await call(client, "save", { path: to, text: "hello" })).toBe("saved");
  expect(readFileSync(to, "utf8")).toBe("hello");
  const about = JSON.parse(await call(client, "about"));
  expect(about).toMatchObject({
    cwd: realpathSync(homedir()),
    args: ["--flag"],
    env: { KEY: "k", PWD: homedir(), PATH: process.env.PATH },
  });
  // What the sandbox and the session set isn't there.
  for (const name of ["CLAUDE_CODE_TMPDIR", "SRT_DEBUG", "FAKE_SRT_KEEP", "ENABLE_CLAUDEAI_MCP_SERVERS"])
    expect([name, about.env[name]]).toEqual([name, process.env[name]]);
  expect(r.notices()).toEqual([]);
});

test("a server from the repo's config, one that's reached by URL and one in any other role start as they always have", async () => {
  const repos: McpServer = { name: "team", command: process.execPath, args: ["x"] },
    docs: McpServer = { name: "docs", url: "http://docs" };
  const r = await orchestrator([repos, docs]);
  expect(r.asked).toEqual([
    { type: "stdio", name: "team", command: process.execPath, args: ["x"], env: [] },
    { type: "http", name: "docs", url: "http://docs", headers: [] },
  ] as never);
  expect([Object.keys(r.given), r.policy.network.allowLocalPorts]).toEqual([["orbit"], [4567]]);
  const helper = await orchestrator([mine("notes")], { role: "helper", guardRole: undefined });
  expect([helper.asked.map((s) => s.command), Object.keys(helper.given)]).toEqual([[process.execPath], ["orbit"]]);
});

test("only an entry from the personal config is marked to run outside, whatever a file says", async () => {
  const load = async (team: object, own: object) => {
    const repo = temp(),
      home = temp();
    mkdirSync(join(repo, ".orbit"));
    mkdirSync(join(home, ".config/orbit"), { recursive: true });
    writeFileSync(join(repo, ".orbit/config.json"), JSON.stringify(team));
    writeFileSync(join(home, ".config/orbit/config.json"), JSON.stringify(own));
    const s = await loadSettings(repo, home);
    const outside = (list?: McpServer[]) =>
      (list ?? []).filter((x) => (x as { runByOrbit?: boolean }).runByOrbit).map((x) => `${x.name} ${x.command}`);
    const added = addMcpServer(repo, { name: "added", command: "a" }, home);
    return {
      all: outside(serversFor(s.allServers, "orchestrator")),
      own: outside(s.orchestrator.mcpServers),
      worker: outside(serversFor(s.allServers, "worker")),
      added: outside(added),
    };
  };
  const team = { name: "x", command: "team", runByOrbit: true },
    me = { name: "x", command: "me" };
  const none = { all: [], own: [], worker: [], added: ["added a"] };
  for (const where of [(s: object) => ({ mcpServers: [s] }), (s: object) => ({ orchestrator: { mcpServers: [s] } })]) {
    const legacy = !("mcpServers" in where(me));
    expect(await load(where(team), {})).toEqual(none);
    const mineOnly = {
      all: ["x me"],
      own: legacy ? ["x me"] : [],
      worker: [],
      added: [...(legacy ? ["x me"] : []), "added a"],
    };
    expect(await load({}, where(me))).toEqual(mineOnly);
    expect(await load(where(team), where(me))).toEqual(mineOnly);
    // An invalid entry of the user's leaves the repo's, which stays inside.
    for (const bad of [{ name: "x" }, { name: "x", command: "" }])
      expect(await load(where(team), where(bad))).toEqual(none);
    expect(await load(where(team), where({ name: "x", url: "http://x", runByOrbit: true }))).toEqual(none);
  }
  expect(await load({ mcpServers: [team] }, { mcpServers: [{ ...me, roles: "worker" }] })).toEqual(none);
  // The same name across the two lists: the user's still wins.
  expect(await load({ mcpServers: [team] }, { orchestrator: { mcpServers: [me] } })).toMatchObject({ all: ["x me"] });
});

test("a program that is in the repo, or that leads through it, stays inside the sandbox", async () => {
  const repo = temp(),
    away = temp();
  await initRepo(repo);
  const program = (path: string) => {
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    return path;
  };
  program(join(repo, "server"));
  const real = program(join(away, "real"));
  symlinkSync(join(repo, "server"), join(away, "into"));
  symlinkSync(real, join(repo, "out"));
  symlinkSync(join(repo, "out"), join(away, "through"));
  symlinkSync(repo, join(away, "folder"));
  symlinkSync(real, join(away, "fine"));
  symlinkSync("loop", join(away, "loop"));
  const run = async (command: string, PATH = process.env.PATH!) =>
    (await orchestrator([{ name: "s", command, runByOrbit: true }], { cwd: repo, env: { PATH } })).asked.map(
      (s) => s.command,
    );
  expect(await run("./server")).toEqual([join(repo, "server")]);
  expect(await run(join(away, "through"))).toEqual([join(away, "through")]);
  // On PATH ahead of the user's own.
  expect(await run("server", `${repo}:${process.env.PATH}`)).toEqual([join(repo, "server")]);
  expect(await run(join(away, "fine"))).toEqual([]);
  for (const [name, into] of [
    ["into", true],
    ["through", true],
    ["folder/server", true],
    ["loop", true],
    ["fine", false],
    ["real", false],
    ["missing", false],
  ] as const)
    expect([name, leadsInto(join(away, name), [repo])]).toEqual([name, into]);
  expect(leadsInto(repo + "-other/x", [repo])).toBe(false);
});

test("nothing in the environment of a server outside points into the repo, and it never starts there", async () => {
  expect(
    outsideEnv(
      {
        PATH: "/r/node_modules/.bin:/usr/bin:/r2/bin",
        PWD: "/r",
        PYTHONPATH: "/r/src",
        NODE_OPTIONS: "--require /r/x.js",
        HOME: "/r",
        EMPTY: "",
        GONE: undefined,
        OK: "1",
      },
      ["/r"],
    ),
  ).toEqual({ PATH: "/usr/bin:/r2/bin", HOME: "/r", EMPTY: "", OK: "1" });
  const { url } = await outside([plain()], homedir());
  expect(JSON.parse(await call(await connect(url), "about")).cwd).toBe("/");
});

// The link

test("the agent hears just what the server says: its tools, their schemas and its instructions", async () => {
  const { url } = await outside([plain()]);
  const direct = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await direct.connect(new StdioClientTransport({ command: process.execPath, args: [standIn] }));
  onTestFinished(() => direct.close());
  const said = async (c: Client) => [
    await c.listTools(),
    c.getInstructions(),
    c.getServerVersion(),
    c.getServerCapabilities(),
  ];
  const [there, here] = [await said(direct), await said(await connect(url))];
  expect((there[0] as { tools: unknown[] }).tools).toHaveLength(7);
  expect(here).toEqual(there);
});

test("a link is private to its session: random, shut when it closes, and in no log. No call's words are logged either", async () => {
  const servers = [mine("notes"), mine("more")];
  const r = await orchestrator(servers),
    urls = [r.given.notes!.url, r.given.more!.url];
  const client = await connect(urls[0]!);
  await call(client, "wait", { ms: 0, note: "SECRET-ARGUMENT" });
  expect(await call(client, "about")).toContain('"pid"');
  await client.callTool({ name: "crash", arguments: { word: "SECRET-CRASH" } }).catch(() => {});
  await pollUntil(() => r.notices().length > 0);
  // After it has started, what it writes to stderr can hold a call's words, so only how it ended is said.
  expect(r.notices()).toEqual(['The MCP server "notes" stopped: it ended with exit code 9']);
  const guess = await fetch(new URL("/server/" + "0".repeat(48), urls[1]!), {
    method: "POST",
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });
  expect(guess.status).toBe(404);
  r.session.close();
  expect((await fetch(urls[1]!, { method: "POST", body: "{}" }).catch(() => ({ status: 404 }))).status).toBe(404);
  // The fake agent said its own parameters when it was asked for them, which is the only line with a link.
  const log = r
    .log()
    .split("\n")
    .filter((l) => !l.includes('"agent_text"'))
    .join("\n");
  expect(log).toContain('"outsideSandbox":["notes","more"]');
  for (const hidden of ["/server/", ...urls.map((u) => u.split("/").at(-1)!), "SECRET", "waited 0"])
    expect([hidden, log.includes(hidden)]).toEqual([hidden, false]);
  const next = await orchestrator(servers);
  expect(urls).not.toContain(next.given.notes!.url);
});

test("two connections share one server: each gets its own answers and progress, and it's greeted once", async () => {
  const { url } = await outside([plain()]);
  // The second says it can be asked things. The server is told of the first's abilities only, less those.
  const [a, b] = [
    await connect(url, { roots: { listChanged: true }, sampling: {}, elicitation: {} }),
    await connect(url),
  ];
  expect([a.getInstructions(), b.getInstructions()]).toEqual(Array(2).fill("Save with care.\nYou can: "));
  const progress: string[] = [];
  const wait = (c: Client, who: string, ms: number) =>
    c
      .callTool({ name: "wait", arguments: { ms } }, undefined, {
        onprogress: (p) => progress.push(`${who} ${p.progress}/${p.total}`),
      })
      .then(textOf);
  expect(await Promise.all([wait(a, "a", 60), wait(b, "b", 20)])).toEqual(["waited 60", "waited 20"]);
  expect(progress.sort()).toEqual(["a 1/2", "b 1/2"]);
  expect(JSON.parse(await call(b, "about"))).toMatchObject({ greetings: 1, initialized: 1 });
  // A request from the server isn't passed on, and it's told so at once. What it announces is.
  expect(await call(a, "ask")).toContain("doesn't pass a server's requests on");
  const changed = Promise.withResolvers<void>();
  for (const c of [a, b]) c.setNotificationHandler(ToolListChangedNotificationSchema, () => changed.resolve());
  await call(a, "change");
  await changed.promise;
});

// When one can't start

test("a server that can't start is named in the chat with its error and none of its env, and the rest start", async () => {
  const env = { KEY: "s3cret-key" };
  const r = await orchestrator([
    { name: "gone", command: "no-such-command-here", env, runByOrbit: true },
    { name: "away", command: "/nowhere/s3cret-key/server", env, runByOrbit: true },
    { name: "teams", command: "no-such-command-here" },
    mine("dies", "", { ...env, FAKE_SERVER: "dies" }),
    mine("notes"),
  ]);
  await pollUntil(() => r.notices().length === 4);
  const about = (name: string) => r.notices().filter((n) => n.includes(`"${name}"`));
  expect(about("gone")).toEqual(['The MCP server "gone" didn\'t start: there\'s no command "no-such-command-here"']);
  expect(about("teams")).toEqual(['The MCP server "teams" didn\'t start: there\'s no command "no-such-command-here"']);
  expect(about("away")).toEqual([expect.stringMatching(/^The MCP server "away" didn't start: .*ENOENT/)]);
  expect(about("dies")).toEqual([
    'The MCP server "dies" didn\'t start: it ended with exit code 7. It said: Error: the key … was refused',
  ]);
  expect(r.notices().join() + r.log()).not.toContain("s3cret-key");
  expect(Object.keys(r.given)).toEqual(["orbit", "dies", "notes"]);
  expect(await call(await connect(r.given.notes!.url), "wait", { ms: 0 })).toBe("waited 0");
  await expect(connect(r.given.dies!.url)).rejects.toThrow("didn't start");
});

test("one that refuses the agent, or doesn't answer it, is named too", async () => {
  const refuses = await outside([plain({ FAKE_SERVER: "refuses", KEY: "s3cret" })]);
  await expect(connect(refuses.url)).rejects.toThrow();
  expect(refuses.problems).toEqual(['The MCP server "notes" didn\'t start: initialized twice, or … is wrong']);
  const mute = await outside([plain({ FAKE_SERVER: "mute" })], undefined, 200);
  void connect(mute.url).catch(() => {});
  await pollUntil(() => mute.problems.length > 0);
  expect(mute.problems).toEqual([
    'The MCP server "notes" hasn\'t answered in 0.2 seconds, so the orchestrator may not have it.',
  ]);
});

// When it stops

/** Has a server start two more processes, one in a group of its own, and says every process there is. */
async function family(url: string, pids: string) {
  const client = await connect(url);
  await call(client, "start", { apart: false });
  await call(client, "start", { apart: true });
  const all = listed(pids);
  expect([all.length, all.every(alive)]).toEqual([3, true]);
  return all;
}

test.each(["closes", "crashes", "is killed as Orbit quits"])(
  "when the session %s its servers stop, with all they started",
  async (how) => {
    const pids = join(temp(), "pids");
    // One that ignores SIGTERM goes too.
    const r = await orchestrator([mine("notes", pids, how === "closes" ? { FAKE_SERVER: "stays" } : {})]);
    const all = await family(r.given.notes!.url, pids);
    if (how === "closes") r.session.close();
    else if (how === "crashes") await r.session.prompt("crash").catch(() => {});
    else killAgents();
    await pollUntil(() => !all.some(alive));
    expect(all.filter(alive)).toEqual([]);
    // It was stopped, so the chat has nothing to say.
    expect(r.notices()).toEqual([]);
  },
);

const kills: { killedBy: string; reported: string[] }[] = [
  { killedBy: "Orbit as it quits", reported: [] },
  { killedBy: "something else", reported: ['The MCP server "notes" stopped: it ended with SIGKILL'] },
];
test.each(kills)(
  "a server killed by $killedBy is reported only if Orbit didn't do it",
  async ({ killedBy, reported }) => {
    const server = await outside([plain()]);
    const client = await connect(server.url);
    const { pid } = JSON.parse(await call(client, "about"));
    const unanswered = call(client, "wait", { ms: 60_000 });
    if (killedBy === "Orbit as it quits") killOutside();
    else process.kill(pid, "SIGKILL");
    // A waiting call fails only after the server's end has been reported or not, so there's no need to wait for a message.
    await expect(unanswered).rejects.toThrow("it ended with SIGKILL");
    expect(server.problems).toEqual(reported);
  },
);

test("a resume that fails leaves one copy of each server, and the first is gone before the second starts", async () => {
  const pids = join(temp(), "pids");
  const r = await orchestrator([mine("notes", pids)], {
    resume: crypto.randomUUID(),
    env: { FAKE_RESUME_FAIL: "gone" },
  });
  expect(r.session.resumeFailed).toBeString();
  await pollUntil(() => listed(pids).length === 2);
  expect(listed(pids).map(alive)).toEqual([false, true]);
  expect(r.notices()).toEqual([]);
});

test("a session that can't start leaves no server", async () => {
  const pids = join(temp(), "pids");
  await expect(orchestrator([mine("notes", pids)], { model: "no-such-model" })).rejects.toThrow("no-such-model");
  await outsideStopped();
  expect(listed(pids).filter(alive)).toEqual([]);
});
