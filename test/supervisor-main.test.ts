// The supervisor running the real `orbit serve` as its child, with fake agents (ADR 0019).
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startAgent, type AgentSession, type SessionOptions } from "../src/acp/session.ts";
import { remote } from "../src/commands/remote.ts";
import { runningOrbit } from "../src/commands/reset.ts";
import { halt } from "../src/halt/state.ts";
import { flushLog } from "../src/log.ts";
import { markReloaded, runningServe, takeReloaded } from "../src/reload.ts";
import { supervise } from "../src/supervisor/main.ts";
import { receiver, sender, type ClientMessage, type SupervisorMessage } from "../src/supervisor/wire.ts";
import { removeTaskTmp } from "../src/tasks/git.ts";
import { Places } from "../src/tasks/places.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { rpc, specMarkdown } from "./fixtures/stage.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
/** The child is a process of its own, so the preload's block on npm doesn't reach it. */
const noNpm = fileURLToPath(new URL("no-npm.ts", import.meta.url));
const until = async (f: () => unknown, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await f()) && Date.now() < end) await Bun.sleep(25);
  expect(!!(await f())).toBe(true);
};

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  // Tasks need an origin on GitHub. git rewrites this one to a local folder, so nothing leaves the machine.
  await $`git remote add origin https://github.com/o/r.git && git config url.${join(dir, ".git")}.insteadOf https://github.com/o/r.git`.cwd(
    dir,
  );
  return dir;
}

type Fake = { options: SessionOptions; prompts: string[]; closed: boolean; end(text: string): void };

/** Fake agents, held by the supervisor. A prompt runs until the test ends it. */
function agents() {
  const sessions: Fake[] = [];
  const start = async (options: SessionOptions) => {
    let finish = () => {};
    const fake: Fake = {
      options,
      prompts: [],
      closed: false,
      end(text) {
        options.onEvent({ kind: "text", text });
        options.onEvent({ kind: "done", stopReason: "end_turn" });
        finish();
      },
    };
    sessions.push(fake);
    return {
      // As a real agent does: it names its session, and can resume one.
      sessionId: options.resume ?? `acp-${sessions.length}`,
      resumed: !!options.resume,
      prompt: (text: string) => {
        fake.prompts.push(text);
        return new Promise<void>((r) => (finish = r));
      },
      async cancel() {},
      close() {
        fake.closed = true;
      },
    };
  };
  return { sessions, start };
}

const repos: { dir: string; done: Promise<number> }[] = [];
afterEach(async () => {
  for (const { dir, done } of repos.splice(0)) {
    rmSync(join(dir, "broken"), { force: true });
    // A child may still be starting.
    let over = false;
    void done.then(() => {
      over = true;
    });
    while (!over) {
      await remote(dir, "stop", []);
      await Bun.sleep(100);
    }
    // The child made this in its own process, out of reach of the preload's cleanup.
    await removeTaskTmp(realpathSync(dir), "T1");
  }
});

/** `orbit serve` under a supervisor in this process. start: in place of the fake agents. While <repo>/broken exists, a new child fails to start. before: runs on the repo first. on: a repo to use again. */
async function serve(
  source?: string,
  before?: (dir: string) => Promise<unknown>,
  on?: string,
  start?: (options: SessionOptions) => Promise<AgentSession>,
) {
  const dir = on ?? (await tempRepo());
  await before?.(dir);
  const a = agents();
  const done = supervise({
    repo: dir,
    args: ["serve"],
    source,
    start: start ?? a.start,
    tty: false,
    retryMs: 100,
    env: { HOME: dir },
    command: [
      "sh",
      "-c",
      'if [ -e broken ]; then echo >> tries; exit 1; fi; exec "$0" "$@"',
      process.execPath,
      "--preload",
      noNpm,
      cli,
      "serve",
    ],
  });
  repos.push({ dir, done });
  await until(() => runningServe(dir) !== undefined && (start || a.sessions.length));
  return { dir, done, ...a };
}

const orbitUrl = (s: Fake) => s.options.mcp!.find((m) => m.name === "orbit")!.url!;
const tools = async (url: string): Promise<string[]> =>
  (await rpc(url, "tools/list")).result?.tools.map((t: { name: string }) => t.name) ?? [];
/** That url reaches the orchestrator's tools, and neither /mcp alone nor any of the old ones do. */
async function onlyOpens(url: string, old: string[] = []) {
  expect(await tools(url)).toContain("create_task");
  for (const shut of [new URL("/mcp", url).href, new URL("/mcp/wrong", url).href, ...old]) {
    expect(await tools(shut)).toEqual([]);
    expect((await rpc(shut, "tools/call", { name: "list_tasks", arguments: {} })).result).toBeUndefined();
  }
}
/** No file under .orbit holds the token, log.jsonl included, and no agent was told it. */
async function nowhere(dir: string, sessions: Fake[], url: string) {
  const token = url.split("/").at(-1)!;
  expect(token).toMatch(/^[0-9a-f]{48}$/);
  flushLog();
  expect(readFileSync(join(dir, ".orbit/state/log.jsonl"), "utf8")).toContain("supervisor_child");
  expect((await $`grep -rl ${token} ${join(dir, ".orbit")}`.nothrow().quiet()).stdout.toString()).toBe("");
  const told = sessions.map(({ options: o, prompts }) => [o.instructions, o.instructionsBySandbox, prompts]);
  expect(JSON.stringify(told)).not.toContain(token);
}

const pid = (dir: string) => readFileSync(join(dir, ".orbit/state/orbit.pid"), "utf8");
/** Asks for a reload, and waits for the new part to be serving. */
async function reload(dir: string) {
  const first = runningServe(dir);
  expect((await remote(dir, "reload", [])).out).toContain("Reloading. Agents keep working");
  await until(() => ![undefined, first].includes(runningServe(dir)));
}

test("a reload mid-turn keeps the agent's session, and the new part finishes the turn", async () => {
  const { dir, sessions } = await serve();
  const orchestrator = sessions[0]!;
  const url = orchestrator.options.mcp![0]!.url!;
  void remote(dir, "say", ["hello", "--timeout", "1"]);
  await until(() => orchestrator.prompts.length === 1);
  expect(pid(dir)).toBe(String(process.pid));

  await reload(dir);
  expect(pid(dir)).toBe(String(process.pid));

  orchestrator.end("Still here.");
  await until(
    () => readFileSync(join(dir, ".orbit/state/orchestrator-queue.json"), "utf8") === '{"turns":[],"news":[]}',
  );
  expect((await remote(dir, "chat", [])).out).toContain("Still here.");
  expect(sessions).toHaveLength(1);
  expect(orchestrator.closed).toBe(false);
  // The MCP URL it was given still works.
  expect((await rpc(url, "tools/list")).result.tools.map((t: { name: string }) => t.name)).toContain("create_task");
});

test("the user's own MCP server carries on through a reload as the same process, answers the call it was on, and goes when Orbit stops", async () => {
  // The supervisor starts the real session code here, on a fake agent.
  const urls: string[] = [],
    pids = join(tempDir("orbit-pids-"), "pids");
  const start = async (o: SessionOptions) => {
    const said: string[] = [];
    const s = await startAgent({
      ...o,
      model: undefined,
      withoutSandbox: true,
      env: { FAKE_MODES: "read-only,workspace-write" },
      command: [process.execPath, fileURLToPath(new URL("fixtures/fake-agent.ts", import.meta.url))],
      onEvent: (e) => {
        if (e.kind === "text") said.push(e.text);
        else if (e.kind === "notice") o.onEvent(e);
      },
    });
    await s.prompt("params");
    urls.push(JSON.parse(said.join("")).session._meta.claudeCode.options.mcpServers.notes.url);
    return s;
  };
  const { dir, done } = await serve(
    undefined,
    async (repo) => {
      mkdirSync(join(repo, ".config/orbit"), { recursive: true });
      const server = (name: string, env = {}) => ({
        name,
        command: process.execPath,
        args: [fileURLToPath(new URL("fixtures/mcp-server.ts", import.meta.url)), name === "notes" ? pids : ""],
        env,
      });
      writeFileSync(
        join(repo, ".config/orbit/config.json"),
        JSON.stringify({
          orchestrator: { mcpServers: [server("notes"), server("broken", { FAKE_SERVER: "dies", KEY: "s3cret" })] },
        }),
      );
    },
    undefined,
    start,
  );
  await until(() => urls.length === 1);
  const tool = async (name: string, args: object) =>
    await (
      await fetch(urls[0]!, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      })
    ).text();
  await until(async () =>
    (await remote(dir, "chat", [])).out.includes(
      'The MCP server "broken" didn\'t start: it ended with exit code 7. It said: Error: the key … was refused',
    ),
  );

  const slow = tool("wait", { ms: 4000 });
  await reload(dir);
  expect(await slow).toContain("waited 4000");
  expect(await tool("start", { apart: true })).toContain("result");
  expect(urls).toHaveLength(1);
  const all = readFileSync(pids, "utf8").trim().split("\n").map(Number);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The server, once, and what it started.
  expect(all.map(alive)).toEqual([true, true]);
  await remote(dir, "stop", []);
  await done;
  expect(all.map(alive)).toEqual([false, false]);
}, 40_000);

test("the orchestrator's link outlives a reload, and a full restart resumes its session on a new one", async () => {
  const { dir, sessions, done } = await serve();
  const first = orbitUrl(sessions[0]!);
  await onlyOpens(first);
  await reload(dir);
  expect(sessions).toHaveLength(1);
  await onlyOpens(first);

  await remote(dir, "restart", []);
  expect(await done).toBe(76);
  const again = await serve(undefined, undefined, dir);
  const second = orbitUrl(again.sessions[0]!);
  expect(again.sessions[0]!.options.resume).toBe("acp-1");
  expect(second.split("/").at(-1)).not.toBe(first.split("/").at(-1));
  // The old token on the new port.
  await onlyOpens(second, [new URL(new URL(first).pathname, second).href]);
  for (const url of [first, second]) await nowhere(dir, [...sessions, ...again.sessions], url);
});

test("the first reload from an Orbit with no token shuts /mcp and resumes the orchestrator, cut turn included, on a link of its own", async () => {
  const dir = await tempRepo();
  // Stands in for the old reloadable part: it opens /mcp, starts a session on it with no token in its meta, prompts it and reloads.
  const old = join(dir, "old.ts");
  writeFileSync(
    old,
    `import { connect } from ${JSON.stringify(fileURLToPath(new URL("../src/supervisor/client.ts", import.meta.url)))};
const c = await connect(process.env.ORBIT_SUPERVISOR!);
await c.openPath("/mcp");
const s = await c.start({ cwd: process.cwd(), agent: "claude", role: "orchestrator", mcp: [{ name: "orbit", url: c.welcome.mcp + "/mcp" }], onEvent() {} } as never);
c.ready();
void s.prompt("Old question").catch(() => {});
await c.openPath("/mcp");
process.exit(75);
`,
  );
  const a = agents();
  const done = supervise({
    repo: dir,
    args: ["serve"],
    start: a.start,
    tty: false,
    retryMs: 100,
    env: { HOME: dir },
    command: [
      "sh",
      "-c",
      'if [ ! -e upgraded ]; then touch upgraded; exec "$0" old.ts; fi; exec "$0" "$@"',
      process.execPath,
      "--preload",
      noNpm,
      cli,
      "serve",
    ],
  });
  repos.push({ dir, done });
  await until(() => runningServe(dir) !== undefined && a.sessions.length === 2);
  const [before, after] = a.sessions as [Fake, Fake];
  expect(new URL(orbitUrl(before)).pathname).toBe("/mcp");
  expect(before.prompts).toEqual(["Old question"]);
  expect(before.closed).toBe(true);
  expect(after.options.resume).toBe("acp-1");
  await until(() => after.prompts.length === 1);
  expect(after.prompts[0]).toContain("Carry on from where you were.");
  const url = orbitUrl(after);
  await onlyOpens(url);
  await nowhere(dir, a.sessions, url);
  after.end("Done.");

  // From here on it's an ordinary reload.
  await reload(dir);
  expect(a.sessions).toHaveLength(2);
  await onlyOpens(url);
});

test("a stage agent hands in after a reload, to the same link", async () => {
  const { dir, sessions } = await serve();
  const url = sessions[0]!.options.mcp![0]!.url!;
  await rpc(url, "tools/call", {
    name: "create_task",
    arguments: { title: "Add a", brief: "Make a", owned: ["src/a.ts"], summary: "Adds a" },
  });
  const found = () => sessions.find((s) => s.options.role === "spec");
  await until(() => found()?.prompts.length);
  const spec = found()!;
  await reload(dir);
  const link = spec.options.mcp!.find((s) => s.name === "orbit")!.url!;
  expect(
    (
      await rpc(link, "tools/call", {
        name: "submit_spec",
        arguments: { markdown: specMarkdown(["src/a.ts"], "SPEC") },
      })
    ).result.isError,
  ).toBeFalsy();
  spec.end("Done.");
  expect((await remote(dir, "wait", ["--timeout", "20"])).out).toContain("  | SPEC");
  expect(spec.prompts).toHaveLength(1);
  expect(spec.closed).toBe(false);
});

/** Starts a helper, and returns its session once its brief is sent, with what the orchestrator has been told of it. */
async function helper(s: Awaited<ReturnType<typeof serve>>) {
  const orchestrator = s.sessions[0]!;
  await rpc(orchestrator.options.mcp![0]!.url!, "tools/call", {
    name: "start_helper",
    arguments: { title: "Audit", brief: "Look" },
  });
  const found = () => s.sessions.find((x) => x.options.role === "helper");
  await until(() => found()?.prompts.length);
  const link = found()!.options.mcp![0]!.url!;
  return {
    session: found()!,
    submit: () =>
      rpc(link, "tools/call", { name: "submit_findings", arguments: { summary: "FOUND", findings: "All of it" } }),
    told: () => orchestrator.prompts.filter((p) => p.includes('The helper "Audit"')),
  };
}
/** Reloads into a start that fails, runs fn while no reloadable part is up, then lets one start. */
async function whileDown(dir: string, fn: () => unknown) {
  writeFileSync(join(dir, "broken"), "");
  await remote(dir, "reload", []);
  await until(() => existsSync(join(dir, "tries")));
  await fn();
  rmSync(join(dir, "broken"));
  await until(() => runningServe(dir) !== undefined);
}

test("a helper survives a reload, and its result arrives once", async () => {
  const s = await serve();
  const h = await helper(s);
  await reload(s.dir);
  expect(h.session.closed).toBe(false);
  expect((await h.submit()).result.isError).toBeFalsy();
  h.session.end("Done.");
  await until(() => h.told().length);
  expect(h.told()[0]).toContain("FOUND");
  expect(h.session.prompts).toHaveLength(1);
  s.sessions[0]!.end("Noted.");
  await reload(s.dir);
  await Bun.sleep(300);
  expect(h.told()).toHaveLength(1);
});

test("a helper that hands in and ends its turn while Orbit is reloading still delivers once", async () => {
  const s = await serve();
  const h = await helper(s);
  let answer: Promise<any>;
  // The hand-in is held until the new part is up, as a real one would be. The turn's end comes while it's down.
  await whileDown(s.dir, async () => {
    answer = h.submit();
    await Bun.sleep(100);
  });
  expect((await answer!).result.isError).toBeFalsy();
  h.session.end("Done.");
  await until(() => h.told().length);

  const again = await serve();
  const early = await helper(again);
  await early.submit();
  await whileDown(again.dir, () => early.session.end("Done."));
  await until(() => early.told().length);
  await Bun.sleep(300);
  for (const x of [h, early]) {
    expect(x.told()).toHaveLength(1);
    expect(x.told()[0]).toContain("FOUND");
    expect(x.session.prompts).toHaveLength(1);
    expect(x.session.closed).toBe(true);
  }
});

test("a helper that ends its turn with no hand-in while Orbit is reloading is reminded", async () => {
  const s = await serve();
  const h = await helper(s);
  await whileDown(s.dir, () => h.session.end("Done."));
  await until(() => h.session.prompts.length === 2);
  expect(h.session.prompts[1]).toContain("You ended without calling submit_findings");
  expect(h.told()).toEqual([]);
});

test("a halt while Orbit is reloading stops the helper, and the next start doesn't wake the orchestrator", async () => {
  const s = await serve();
  const h = await helper(s);
  await whileDown(s.dir, async () => {
    halt(s.dir);
    await until(() => h.session.closed);
  });
  await Bun.sleep(300);
  expect(s.sessions.flatMap((x) => x.prompts).filter((p) => p.includes('The helper "Audit"'))).toEqual([]);
  void remote(s.dir, "say", ["hello", "--timeout", "1"]);
  await until(() =>
    s.sessions.some((x) => x.prompts.some((p) => p.includes('The helper "Audit" stopped before it finished'))),
  );
});

test("a working task keeps its shared place through a reload, even while no reloadable part is up", async () => {
  const { dir, sessions } = await serve(undefined, async (dir) => {
    await Bun.write(join(dir, ".config/orbit/config.json"), JSON.stringify({ workers: { maxAcrossRepos: 1 } }));
    await new TaskStore(dir).save({ id: "T1", title: "Add a", stage: "build", status: "queued", owned: ["a.txt"] });
  });
  const worker = () => sessions.find((s) => s.options.role === "implement");
  await until(() => worker()?.prompts.length);
  const other = await Places.open({ home: dir, repo: "/other", max: 1 });
  await other.refresh();
  expect(other.take("T1")).toBe(false);
  await whileDown(dir, async () => {
    expect(await other.free()).toBe(false);
    // Its checks aren't running, so their slots are free.
    expect(other.takeCheck("c", 1)).toBe(true);
  });
  expect(await other.free()).toBe(false);
  expect(worker()!.prompts).toHaveLength(1);

  expect((await remote(dir, "stop", [])).code).toBe(0);
  await until(() => other.take("T1"));
});

test("a failed start keeps the agents and tries again", async () => {
  const { dir, sessions, done } = await serve();
  writeFileSync(join(dir, "broken"), "");
  await remote(dir, "reload", []);
  await until(() => existsSync(join(dir, "tries")) && readFileSync(join(dir, "tries"), "utf8").length >= 2);
  expect(sessions[0]!.closed).toBe(false);
  // orbit reset still refuses with no reloadable part running.
  expect(pid(dir)).toBe(String(process.pid));
  rmSync(join(dir, "broken"));
  await until(() => runningServe(dir) !== undefined);
  expect((await remote(dir, "status", [])).code).toBe(0);
  expect(sessions).toHaveLength(1);

  // A quit stops every session and clears up.
  await remote(dir, "stop", []);
  expect(await done).toBe(0);
  expect(sessions[0]!.closed).toBe(true);
  expect(runningOrbit(dir)).toBeUndefined();
  expect(existsSync(join(dir, ".orbit/state/orbit.pid"))).toBe(false);
});

test("a halt while the reloadable part is down stops every session", async () => {
  const { dir, sessions } = await serve();
  writeFileSync(join(dir, "broken"), "");
  await remote(dir, "reload", []);
  await until(() => existsSync(join(dir, "tries")));
  expect(sessions[0]!.closed).toBe(false);
  halt(dir);
  await until(() => sessions[0]!.closed);
});

test("a child that exits 76 stops the supervisor with 76, and its socket folder goes", async () => {
  const dir = await tempRepo();
  expect(
    await supervise({ repo: dir, args: [], command: ["sh", "-c", 'echo "$ORBIT_SUPERVISOR" > socket; exit 76'] }),
  ).toBe(76);
  const path = readFileSync(join(dir, "socket"), "utf8").trim();
  expect(path).toStartWith("/tmp/orbit-");
  expect(existsSync(join(path, ".."))).toBe(false);
});

test("only an orbit that nothing will restart says to start it again, and its child isn't told", async () => {
  const dir = await tempRepo();
  // Loaded by both processes. In the child, it notes what it was given and asks for a full restart.
  const preload = join(dir, "restart.ts");
  writeFileSync(
    preload,
    'if (process.env.ORBIT_SUPERVISOR) { await Bun.write("given", process.env.ORBIT_RESTARTS ?? "unset"); process.exit(76); }\n',
  );
  for (const [restarts, said] of [
    ["1", ""],
    [undefined, "Start Orbit again to carry on.\n"],
  ] as const) {
    const env = {
      ...process.env,
      HOME: dir,
      BUN_OPTIONS: `--preload ${preload}`,
      ORBIT_RESTARTS: restarts,
      ORBIT_SUPERVISOR: undefined,
      ORBIT_SUPERVISOR_PID: undefined,
    };
    const orbit = Bun.spawn([process.execPath, cli, "serve"], { cwd: dir, env, stderr: "pipe" });
    expect(await orbit.exited).toBe(76);
    expect(await new Response(orbit.stderr).text()).toBe(said);
    expect(readFileSync(join(dir, "given"), "utf8")).toBe("unset");
    rmSync(join(dir, "given"));
  }
});

test("bin/orbit tells only the Orbit it starts again that it was relaunched", async () => {
  const dir = tempDir("orbit-bin-");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "src"));
  cpSync(fileURLToPath(new URL("../bin/orbit", import.meta.url)), join(dir, "bin/orbit"));
  // Notes what it was given, and asks for one restart.
  writeFileSync(
    join(dir, "src/cli.ts"),
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync("given", (process.env.ORBIT_RELAUNCHED ?? "unset") + "\\n");
process.exit(readFileSync("given", "utf8").split("\\n").length === 2 ? 76 : 0);
`,
  );
  const start = async () => {
    // Set around it, as by a shell that got it from somewhere, it means nothing.
    expect(
      await Bun.spawn(["sh", join(dir, "bin/orbit")], {
        cwd: dir,
        env: { ...process.env, HOME: dir, ORBIT_RELAUNCHED: "1" },
      }).exited,
    ).toBe(0);
    return readFileSync(join(dir, "given"), "utf8");
  };
  expect(await start()).toBe("unset\n1\n");
  // Quit, then started by hand.
  expect(await start()).toBe("unset\n1\nunset\n");
});

test("the supervisor tells its child about a relaunch, keeps it from agents, and drops a stale reload note on a fresh start", async () => {
  const child = ["sh", "-c", 'echo "${ORBIT_RELAUNCHED-unset}" > given; exit 76'];
  for (const [relaunched, given] of [
    ["1", "1"],
    [undefined, "unset"],
  ] as const) {
    const dir = await tempRepo();
    // Left by a reload that ended with no new child.
    markReloaded(dir);
    if (relaunched) process.env.ORBIT_RELAUNCHED = relaunched;
    try {
      const done = supervise({ repo: dir, args: [], command: child });
      // Agents are started with this process's environment.
      expect(process.env.ORBIT_RELAUNCHED).toBeUndefined();
      expect(await done).toBe(76);
    } finally {
      delete process.env.ORBIT_RELAUNCHED;
    }
    expect(readFileSync(join(dir, "given"), "utf8").trim()).toBe(given);
    expect(takeReloaded(dir)).toBe(!!relaunched);
  }
});

test("a supervisor with another protocol makes the reloadable part say why and exit 76", async () => {
  const dir = await tempRepo();
  const path = `/tmp/rsm-${process.pid}`;
  let out: ReturnType<typeof sender<SupervisorMessage>>;
  const receive = receiver<ClientMessage>(() =>
    out.send({ kind: "refused", reason: "The supervisor speaks protocol 99, not 1." }),
  );
  const server = Bun.listen<undefined>({
    unix: path,
    socket: {
      open: (s) => {
        out = sender<SupervisorMessage>(s);
      },
      data: (_, c) => receive(c),
    },
  });
  try {
    // Orbit's own checks inherit its supervisor's PID, which would make this child ignore the socket.
    const child = Bun.spawn([process.execPath, cli, "serve"], {
      cwd: dir,
      env: { ...process.env, HOME: dir, ORBIT_SUPERVISOR: path, ORBIT_SUPERVISOR_PID: undefined },
      stderr: "pipe",
    });
    expect(await child.exited).toBe(76);
    expect(await new Response(child.stderr).text()).toContain("protocol 99, not 1. Orbit has to start again in full.");
  } finally {
    server.stop(true);
    rmSync(path, { force: true });
  }
});

test("an orbit that only inherited the supervisor's variables doesn't join it", async () => {
  const { dir, sessions } = await serve();
  const nested = Bun.spawn([process.execPath, cli, "serve"], {
    cwd: dir,
    env: { ...process.env, HOME: dir, ORBIT_SUPERVISOR: "/tmp/nowhere", ORBIT_SUPERVISOR_PID: "1" },
    stderr: "pipe",
  });
  expect(await nested.exited).toBe(1);
  expect(await new Response(nested.stderr).text()).toContain("already running");
  expect(sessions[0]!.closed).toBe(false);
});

test("a reload after a supervisor file changed says to restart, in the chat and in status", async () => {
  // A copy to hash and edit. The code that runs is still this checkout's.
  const source = tempDir("orbit-src-");
  for (const path of ["src", "package.json", "bun.lock"])
    cpSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), join(source, path), { recursive: true });
  const { dir } = await serve(source);
  const notice = "Reloaded. The supervisor changed too (src/acp/session.ts). Run /restart to use it.";
  const said = async () =>
    [(await remote(dir, "status", [])).out, (await remote(dir, "chat", [])).out].map((out) =>
      out.includes("The supervisor changed"),
    );

  appendFileSync(join(source, "src/tui/app.tsx"), "\n// edited\n");
  await reload(dir);
  expect(await said()).toEqual([false, false]);

  appendFileSync(join(source, "src/acp/session.ts"), "\n// edited\n");
  for (let i = 0; i < 2; i++) {
    await reload(dir);
    expect((await remote(dir, "status", [])).out).toContain(notice);
    expect((await remote(dir, "chat", [])).out).toContain("notice: " + notice);
  }
});

test("a child that exits with 0 before it's ready has quit, and one that exits with an error is started again", async () => {
  const dir = await tempRepo();
  const run = (script: string) =>
    supervise({
      repo: dir,
      args: ["serve"],
      tty: false,
      retryMs: 10,
      start: agents().start,
      command: ["sh", "-c", script],
    });
  expect(await run("exit 0")).toBe(0);
  expect(await run("if [ -e tried ]; then exit 0; fi; touch tried; exit 3")).toBe(0);
  expect(existsSync(join(dir, "tried"))).toBe(true);
});
