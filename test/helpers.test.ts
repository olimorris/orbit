// Helpers (ADR 0045), through the runtime with fake agents and Orbit's real MCP server.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, SessionOptions } from "../src/acp/session.ts";
import { status } from "../src/commands/serve.ts";
import { defaultSettings } from "../src/config/workflow.ts";
import { halt, haltFile } from "../src/halt/state.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { Helpers, type HelperDeps, type HelperNews } from "../src/helpers/helpers.ts";
import { Reload } from "../src/tasks/reload.ts";
import { callTool, rpc } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

async function until(check: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (check()) return;
  throw new Error("timed out");
}

type Fake = { options: SessionOptions; prompts: string[]; closed: boolean; end(error?: string): void };

/** Sessions whose turns run until the test ends them. */
function fakes() {
  const sessions: Fake[] = [];
  const start = async (options: SessionOptions) => {
    const turns: PromiseWithResolvers<void>[] = [];
    const fake: Fake = {
      options,
      prompts: [],
      closed: false,
      end: (error) => {
        const t = turns.shift()!;
        if (error) t.reject(new Error(error));
        else t.resolve();
      },
    };
    sessions.push(fake);
    return {
      prompt: (text: string) => {
        fake.prompts.push(text);
        const t = Promise.withResolvers<void>();
        turns.push(t);
        return t.promise;
      },
      async cancel() {},
      close() {
        fake.closed = true;
        for (const t of turns.splice(0)) t.reject(new Error("closed"));
      },
    };
  };
  return { sessions, start };
}

async function repo(config: object = {}) {
  const dir = tempDir("orbit-help-");
  await $`git init -q -b main && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m init`.cwd(
    dir,
  );
  mkdirSync(join(dir, ".orbit"));
  writeFileSync(join(dir, ".orbit/config.json"), JSON.stringify(config));
  return dir;
}

async function orbit(dir: string, start?: (o: SessionOptions) => Promise<any>) {
  const chat = fakes(),
    help = fakes();
  const r = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    agents: { orchestrator: chat.start, start: start ?? help.start },
  });
  running.push(r);
  await r.ready;
  const orchestrator = chat.sessions[0]!;
  const ask = (args: object = {}) =>
    callTool(orchestrator.options, "start_helper", { title: "Architecture review", brief: "Look at src/", ...args });
  /** The helper's session, once its first prompt has been sent. */
  const helper = async (n = 0) => {
    await until(() => help.sessions[n]?.prompts.length);
    return help.sessions[n]!;
  };
  return {
    dir,
    r,
    orchestrator,
    ask,
    helper,
    sessions: help.sessions,
    lines: () => r.model.state.helpers.map((h) => h.title),
  };
}
const stop = (r: Runtime, how?: Parameters<Runtime["stop"]>[0]) => {
  running.splice(running.indexOf(r), 1);
  r.stop(how);
};

const folder = (dir: string) => join(dir, ".orbit/state/helpers");
const files = (dir: string, type: string) => readdirSync(folder(dir)).filter((f) => f.endsWith(type));
const records = (dir: string) => files(dir, ".json").map((f) => JSON.parse(readFileSync(join(folder(dir), f), "utf8")));
const done = (summary = "Two modules overlap.") => ({ summary, findings: "SECRET-DETAIL: src/a.ts:1 and src/b.ts:2" });

test("start_helper returns at once, and the orchestrator answers other messages while the helper works", async () => {
  // A session that never finishes starting.
  const o = await orbit(await repo(), () => new Promise(() => {}));
  const answer = await o.ask();
  expect(answer.isError).toBe(false);
  expect(answer.text).toContain('Started the helper "Architecture review"');
  expect(o.lines()).toEqual(["Architecture review"]);
  const said = o.r.say("What's next?");
  await until(() => o.orchestrator.prompts.length === 1);
  o.orchestrator.options.onEvent({ kind: "text", text: "T1." });
  o.orchestrator.end();
  expect(await said).toBe("T1.");
});

test("a helper isn't a task: no task, worktree, branch or roadmap line", async () => {
  const o = await orbit(await repo());
  await o.ask();
  await o.helper();
  expect(o.r.model.state.tasks).toEqual([]);
  expect((await callTool(o.orchestrator.options, "list_tasks", {})).text).not.toContain("Architecture");
  expect(existsSync(join(o.dir, ".orbit/state/worktrees"))).toBe(false);
  expect(readdirSync(join(o.dir, ".git/refs/heads"))).toEqual(["main"]);
  expect(existsSync(join(o.dir, defaultSettings.roadmap))).toBe(false);
});

test("a helper reads the repo under the orchestrator's guard, with only its own tools", async () => {
  const o = await orbit(
    await repo({
      helper: { agent: "claude", model: "opus", effort: "high" },
      mcpServers: [
        { name: "all", url: "http://x/all" },
        { name: "mine", url: "http://x/mine", roles: ["helper"] },
        { name: "theirs", url: "http://x/theirs", roles: ["worker"] },
      ],
    }),
  );
  await o.ask();
  const { options, prompts } = await o.helper();
  expect(options).toMatchObject({
    cwd: o.dir,
    role: "helper",
    agent: "claude",
    model: "opus",
    effort: "high",
    access: "read-only",
    owned: [],
    guardRole: "orchestrator",
    headless: true,
    skills: [],
  });
  expect(options.mcp!.map((s) => s.name)).toEqual(["orbit", "all", "mine"]);
  expect(prompts[0]).toBe("# Architecture review\n\nLook at src/");
  const url = options.mcp![0]!.url!;
  expect((await rpc(url, "tools/list")).result.tools.map((t: { name: string }) => t.name)).toEqual([
    "submit_findings",
    "report_blocked",
    "knowledge_search",
    "knowledge_read",
    "knowledge_add",
  ]);
  for (const name of ["start_helper", "create_task", "submit_build"])
    expect((await callTool(options, name, {})).isError).toBe(true);
  expect(o.sessions).toHaveLength(1);
});

test("an agent whose guard doesn't cover a helper starts nothing, and says why", async () => {
  for (const [agent, why] of [
    ["antigravity", "can only review"],
    ["gemini", "can't be kept in bounds"],
  ] as const) {
    const o = await orbit(await repo({ helper: { agent } }));
    const answer = await o.ask();
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain(why);
    expect(o.sessions).toEqual([]);
    expect(o.lines()).toEqual([]);
    expect(existsSync(folder(o.dir))).toBe(false);
  }
});

test("findings go to a file, and the orchestrator is woken with the title, the summary and the path alone", async () => {
  const o = await orbit(await repo());
  await o.ask();
  const h = await o.helper();
  h.options.onEvent({ kind: "text", text: "HELPER-TEXT" });
  h.options.onEvent({ kind: "tool", id: "1", title: "HELPER-TOOL", status: "completed" } as AgentEvent);
  const long = await callTool(h.options, "submit_findings", done("x".repeat(1501)));
  expect(long.isError).toBe(true);
  expect(long.text).toContain("1501 characters and the most is 1500");
  expect(files(o.dir, ".md")).toEqual([]);
  expect((await callTool(h.options, "submit_findings", done("x".repeat(1500)))).isError).toBe(false);
  // The last hand-in of the turn counts.
  await callTool(h.options, "submit_findings", done());
  expect(o.orchestrator.prompts).toEqual([]);
  h.end();
  await until(() => o.orchestrator.prompts.length);
  const [name] = files(o.dir, ".md");
  expect(readFileSync(join(folder(o.dir), name!), "utf8")).toBe(
    "# Architecture review\n\nSECRET-DETAIL: src/a.ts:1 and src/b.ts:2\n",
  );
  const prompt = o.orchestrator.prompts[0]!;
  for (const part of [
    "Architecture review",
    "Two modules overlap.",
    `.orbit/state/helpers/${name}`,
    "bring them what it found",
  ])
    expect(prompt).toContain(part);
  expect(prompt).not.toMatch(/SECRET-DETAIL|HELPER-TEXT|HELPER-TOOL|already in front of/);
  expect(JSON.stringify(o.r.model.state.items)).not.toMatch(/HELPER|SECRET/);
  expect(h.closed).toBe(true);
  expect(o.lines()).toEqual([]);
  // Its link is closed.
  expect((await callTool(h.options, "submit_findings", done())).isError).toBe(true);
  // Told once: the next start says nothing.
  o.orchestrator.end();
  await o.r.idle();
  stop(o.r);
  const next = await orbit(o.dir);
  await next.r.idle();
  expect(next.orchestrator.prompts).toEqual([]);
});

test("a helper's step is its latest tool call, and only its own line shows it", async () => {
  const o = await orbit(await repo());
  await o.ask();
  await o.ask({ title: "Test audit" });
  const a = await o.helper(0),
    b = await o.helper(1);
  const tool = (h: Fake, id: string, title: string, status?: string) =>
    h.options.onEvent({ kind: "tool", id, title, status } as AgentEvent);
  const steps = () => o.r.model.state.helpers.map((h) => h.step);
  expect(steps()).toEqual([undefined, undefined]);
  expect(o.r.model.state.helpers.every((h) => !("step" in h))).toBe(true);
  tool(a, "1", "Read STEP-one");
  expect(steps()).toEqual(["Read STEP-one", undefined]);
  // The other helper's calls have IDs of their own.
  tool(b, "1", "Run STEP-other");
  expect(steps()).toEqual(["Read STEP-one", "Run STEP-other"]);
  // A later title replaces the text. An empty one doesn't, and a finished call stays.
  tool(a, "1", "Read STEP-one.ts");
  tool(a, "1", "", "completed");
  expect(steps()[0]).toBe("Read STEP-one.ts");
  // Calls overlap: an update to the older one changes nothing.
  tool(a, "2", "Grep STEP-two");
  tool(a, "1", "Read STEP-late", "completed");
  expect(steps()[0]).toBe("Grep STEP-two");
  // A call that starts with no title shows once it has one.
  tool(a, "3", "");
  expect(steps()[0]).toBe("Grep STEP-two");
  tool(a, "3", "Read STEP-three");
  expect(steps()).toEqual(["Read STEP-three", "Run STEP-other"]);
  // The reminder writes the record again.
  a.end();
  await until(() => a.prompts.length === 2);
  await callTool(a.options, "submit_findings", done());
  a.end();
  await until(() => o.orchestrator.prompts.length);
  expect(steps()).toEqual(["Run STEP-other"]);
  expect(o.orchestrator.prompts.join()).not.toContain("STEP");
  expect(JSON.stringify(o.r.model.state.items)).not.toContain("STEP");
  expect(records(o.dir)).toHaveLength(2);
  expect(JSON.stringify(records(o.dir))).not.toContain("STEP");
});

test("a helper that fails wakes the orchestrator with the title and the reason", async () => {
  const failures: [string, (o: Awaited<ReturnType<typeof orbit>>) => Promise<unknown>][] = [
    ["its turn ended in an error: boom", async (o) => (await o.helper()).end("boom")],
    [
      "No access to the logs",
      async (o) => {
        const h = await o.helper();
        await callTool(h.options, "report_blocked", { reason: "No access to the logs" });
        h.end();
      },
    ],
    [
      "without calling submit_findings, even after a reminder",
      async (o) => {
        const h = await o.helper();
        h.end();
        await until(() => h.prompts.length === 2);
        expect(h.prompts[1]).toContain("You ended without calling submit_findings");
        expect(o.orchestrator.prompts).toEqual([]);
        h.end();
      },
    ],
  ];
  for (const [reason, fail] of failures) {
    const o = await orbit(await repo());
    await o.ask();
    await fail(o);
    await until(() => o.orchestrator.prompts.length);
    expect(o.orchestrator.prompts[0]).toContain(`The helper "Architecture review" didn't finish: `);
    expect(o.orchestrator.prompts[0]).toContain(reason);
    expect(o.orchestrator.prompts[0]).not.toContain("already in front of");
    expect(o.lines()).toEqual([]);
  }
  const o = await orbit(await repo(), async () => {
    throw new Error("no login");
  });
  expect((await o.ask()).isError).toBe(false);
  await until(() => o.orchestrator.prompts.length);
  expect(o.orchestrator.prompts[0]).toContain("its session couldn't start: no login");
});

test("a hand-in after the reminder counts", async () => {
  const o = await orbit(await repo());
  await o.ask();
  const h = await o.helper();
  h.end();
  await until(() => h.prompts.length === 2);
  await callTool(h.options, "submit_findings", done());
  h.end();
  await until(() => o.orchestrator.prompts.length);
  expect(o.orchestrator.prompts[0]).toContain("Two modules overlap.");
});

test("skills follow create_task's rules, and an agent that can't limit them is only told the names", async () => {
  const dir = await repo();
  mkdirSync(join(dir, ".claude/skills/audit"), { recursive: true });
  writeFileSync(join(dir, ".claude/skills/audit/SKILL.md"), "---\nname: audit\n---\n");
  const o = await orbit(dir);
  for (const [name, why] of [
    ["team:audit", "plugin"],
    ["no-such-skill", "it isn't in"],
    ["two words", "it has a space"],
  ] as const) {
    const answer = await o.ask({ skills: [name] });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain(why);
  }
  expect(o.sessions).toEqual([]);
  await o.ask({ skills: ["audit"] });
  const claude = await o.helper();
  expect(claude.options.skills).toEqual(["audit"]);
  expect(claude.options.instructions).toContain("Use these skills: audit.");

  const codex = await orbit(await repo({ helper: { agent: "codex" } }));
  await codex.ask({ skills: ["audit"] });
  const told = await codex.helper();
  expect(told.options.skills).toEqual([]);
  expect(told.options.instructions).toContain("Use these skills: audit.");
});

test("a helper's tokens count towards the run budget, after a restart too, and a spent budget starts none", async () => {
  const dir = await repo({ budget: { totalTokens: 1000 } });
  const o = await orbit(dir);
  await o.ask();
  const h = await o.helper();
  h.options.onEvent({ kind: "tokens", input: 900, output: 200, cacheRead: 5, cacheWrite: 0 });
  expect((await o.r.engine.usage()).tokens).toBe(1100);
  const answer = await o.ask({ title: "Second" });
  expect(answer.isError).toBe(true);
  expect(answer.text).toContain("budget is spent");
  expect(o.sessions).toHaveLength(1);
  // The one already running carries on.
  expect(h.closed).toBe(false);
  stop(o.r);
  expect(await new TaskStore(dir).lifetimeTokens()).toBe(1100);
  expect((await (await orbit(dir)).r.engine.usage()).tokens).toBe(1100);
});

test("orbit halt stops every helper without waking the orchestrator, and none starts until it's lifted", async () => {
  const o = await orbit(await repo());
  await o.ask();
  await o.ask({ title: "Test audit" });
  const helpers = [await o.helper(0), await o.helper(1)];
  halt(o.dir);
  await until(() => helpers.every((h) => h.closed));
  expect(o.lines()).toEqual([]);
  const refused = await o.ask();
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("halted");
  await Bun.sleep(100);
  expect(o.orchestrator.prompts).toEqual([]);
  void o.r.say("Hello");
  await until(() => o.orchestrator.prompts.length);
  expect(o.orchestrator.prompts[0]).toContain(
    'The helper "Architecture review" stopped before it finished: the user ran orbit halt.',
  );
  expect(o.orchestrator.prompts[0]).toContain('The helper "Test audit" stopped');
  expect(o.orchestrator.prompts[0]).toEndWith("Hello");
  rmSync(haltFile(o.dir));
  expect((await o.ask()).isError).toBe(false);
});

test("a helper still starting when Orbit is halted never gets its prompt", async () => {
  const f = fakes();
  const gate = Promise.withResolvers<void>();
  const o = await orbit(await repo(), async (options) => {
    await gate.promise;
    return f.start(options);
  });
  await o.ask();
  halt(o.dir);
  await until(() => !o.lines().length);
  gate.resolve();
  await until(() => f.sessions[0]?.closed);
  expect(f.sessions[0]!.prompts).toEqual([]);
});

test("a helper running when Orbit quit is failed by the next start, once, and never shows as running", async () => {
  const dir = await repo();
  const o = await orbit(dir);
  await o.ask();
  const h = await o.helper();
  stop(o.r);
  expect(h.closed).toBe(true);
  const next = await orbit(dir);
  expect(next.lines()).toEqual([]);
  await until(() => next.orchestrator.prompts.length);
  expect(next.orchestrator.prompts[0]).toContain(
    `The helper "Architecture review" didn't finish: Orbit closed while it was running.`,
  );
  expect(records(dir)).toMatchObject([{ outcome: { how: "failed" }, told: true }]);
  next.orchestrator.end();
  await next.r.idle();
  stop(next.r);
  const last = await orbit(dir);
  await last.r.idle();
  expect(last.orchestrator.prompts).toEqual([]);
});

test("a restart waits for the helper's turn, and its result reaches the next Orbit's orchestrator", async () => {
  const dir = await repo();
  const o = await orbit(dir);
  await o.ask();
  const h = await o.helper();
  const asked = o.r.restart();
  if (!("done" in asked)) throw new Error("no restart");
  expect(asked.waitingFor).toBe(1);
  expect((await o.ask({ title: "Second" })).text).toContain("reloading or restarting");
  let ready = false;
  void asked.done.then(() => {
    ready = true;
  });
  await Bun.sleep(100);
  expect(ready).toBe(false);
  await callTool(h.options, "submit_findings", done());
  h.end();
  expect(await asked.done).toBe(true);
  expect(o.orchestrator.prompts).toEqual([]);
  stop(o.r, { restarts: true });
  const next = await orbit(dir);
  await until(() => next.orchestrator.prompts.length);
  expect(next.orchestrator.prompts[0]).toContain("Two modules overlap.");
});

test("a helper owed its reminder during a restart gets it once the restart is cancelled", async () => {
  const o = await orbit(await repo());
  await o.ask();
  const h = await o.helper();
  // The orchestrator's own turn holds the restart, so there's something to cancel.
  void o.r.say("Hi");
  await until(() => o.orchestrator.prompts.length);
  o.r.restart();
  h.end();
  await Bun.sleep(50);
  expect(h.prompts).toHaveLength(1);
  expect(o.r.cancelRestart()).toBe(true);
  await until(() => h.prompts.length === 2);
});

/** The helpers of one Orbit, with no runtime, so a test can hand over at an exact moment. */
function alone(dir: string, start: HelperDeps["start"]) {
  const news: HelperNews[] = [],
    opened: string[] = [],
    reload = new Reload();
  const helpers = new Helpers({
    repo: dir,
    store: new TaskStore(dir),
    reload,
    links: { base: "http://x", onOpen: (path) => opened.push(path) },
    start,
    agent: { agent: "claude" },
    prompt: "",
    usage: async () => ({ tokens: 0 }),
    unmetered: async () => {},
    news: (n) => news.push(n),
    changed: () => {},
  });
  return { helpers, news, reload, find: () => helpers.find(opened[0]!.slice("/stage/".length))! };
}
/** The session as the next Orbit gets it: already running, with no turn in hand. */
const outlived = (meta: any, session: any) => ({ meta, attach: () => ({ session, turn: undefined }) });

test("a turn that ends in the handover itself isn't lost: a hand-in is delivered, and none gets the reminder", async () => {
  for (const handsIn of [true, false]) {
    const dir = await repo(),
      f = fakes();
    let session: any;
    const old = alone(dir, async (o) => (session = await f.start(o)));
    await old.helpers.start({ title: "Audit", brief: "Look" });
    await until(() => f.sessions[0]?.prompts.length);
    const { meta } = f.sessions[0]!.options as any;
    await old.reload.handOver();
    if (handsIn) old.find().call("submit_findings", done());
    f.sessions[0]!.end();
    await until(() => records(dir)[0].turnEnded);
    expect(old.news).toEqual([]);
    expect(f.sessions[0]!.closed).toBe(false);

    const next = alone(dir, f.start);
    next.helpers.resume([outlived(meta, session)], new Set());
    if (handsIn) {
      await until(() => next.news.length);
      expect(next.news[0]!.text).toContain("Two modules overlap.");
      expect(f.sessions[0]!.prompts).toHaveLength(1);
    } else await until(() => f.sessions[0]!.prompts[1]?.startsWith("You ended without calling"));
  }
});

test("a helper whose session was starting at a reload gets its brief from the next Orbit, once", async () => {
  const dir = await repo(),
    f = fakes(),
    gate = Promise.withResolvers<void>();
  let session: any;
  const old = alone(dir, async (o) => {
    await gate.promise;
    return (session = await f.start(o));
  });
  await old.helpers.start({ title: "Audit", brief: "Look" });
  let over = false;
  const handed = old.reload.handOver().then(() => {
    over = true;
  });
  await Bun.sleep(20);
  // The reload waits for it, so the next Orbit finds it whole.
  expect(over).toBe(false);
  gate.resolve();
  await handed;
  expect(f.sessions[0]!.prompts).toEqual([]);
  const next = alone(dir, f.start);
  next.helpers.resume([outlived((f.sessions[0]!.options as any).meta, session)], new Set());
  await until(() => f.sessions[0]!.prompts.length);
  expect(f.sessions[0]!.prompts).toEqual(["# Audit\n\nLook"]);
});

test("a session with no record on the go is closed, and an outcome already in the saved updates isn't told twice", async () => {
  const dir = await repo(),
    f = fakes();
  const session = await f.start({} as SessionOptions);
  const old = alone(dir, async () => {
    throw new Error("no login");
  });
  await old.helpers.start({ title: "Audit", brief: "Look" });
  await until(() => old.news.length);
  const next = alone(dir, f.start);
  next.helpers.resume(
    [outlived({ role: "helper", label: "Audit", helper: { id: "gone", token: "t" } }, session)],
    new Set([old.news[0]!.helper]),
  );
  expect(f.sessions[0]!.closed).toBe(true);
  expect(next.news).toEqual([]);
});

test("the log has each helper's start and end, with its title and how it ended", async () => {
  const o = await orbit(await repo());
  await o.ask();
  const h = await o.helper();
  await callTool(h.options, "submit_findings", done());
  h.end();
  await until(() => !o.lines().length);
  stop(o.r);
  const log = readFileSync(join(o.dir, ".orbit/state/log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const events = log.filter((l) => /^helper_(started|ended)$/.test(l.event));
  expect(events.map((l) => l.event)).toEqual(["helper_started", "helper_ended"]);
  expect(JSON.stringify(events[0])).toContain("Architecture review");
  expect(JSON.stringify(events[1])).toMatch(/Architecture review.*finished/);
});

test("the run isn't settled while a helper is running", async () => {
  const o = await orbit(await repo());
  expect(status(o.r).settled).toBe(true);
  await o.ask();
  const h = await o.helper();
  expect(status(o.r)).toMatchObject({ settled: false, orchestrator: "idle" });
  await callTool(h.options, "submit_findings", done());
  h.end();
  await until(() => o.orchestrator.prompts.length);
  expect(status(o.r).settled).toBe(false);
  o.orchestrator.end();
  await o.r.idle();
  expect(status(o.r).settled).toBe(true);
});

/** The ID in start_helper's result. */
const idIn = (text: string) => text.match(/Its ID is (\S+)\. /)![1]!;

test("stop_helper stops the one it names, and the other can still hand in", async () => {
  const o = await orbit(await repo());
  // The same title twice: only the ID tells them apart.
  const first = idIn((await o.ask()).text);
  const a = await o.helper(0);
  const second = idIn((await o.ask()).text);
  const b = await o.helper(1);
  const answer = await callTool(o.orchestrator.options, "stop_helper", { id: first });
  expect(answer).toMatchObject({ isError: false, text: 'Stopped the helper "Architecture review".' });
  expect(a.closed).toBe(true);
  expect((await callTool(a.options, "submit_findings", done())).isError).toBe(true);
  expect(b.closed).toBe(false);
  expect(o.r.model.state.helpers.map((h) => h.id)).toEqual([second]);
  expect((await callTool(b.options, "submit_findings", done())).isError).toBe(false);
  b.end();
  await until(() => o.orchestrator.prompts.length);
  expect(o.orchestrator.prompts[0]).toContain("Two modules overlap.");
  expect(o.orchestrator.prompts[0]).not.toContain("stopped before it finished");
});

test("the orchestrator gets no news of a helper it stopped, and the next start neither tells it nor runs it", async () => {
  const dir = await repo();
  const o = await orbit(dir);
  const id = idIn((await o.ask()).text);
  await o.helper();
  expect((await callTool(o.orchestrator.options, "stop_helper", { id })).isError).toBe(false);
  await Bun.sleep(100);
  expect(o.orchestrator.prompts).toEqual([]);
  void o.r.say("Hello");
  await until(() => o.orchestrator.prompts.length);
  expect(o.orchestrator.prompts[0]).not.toContain("Architecture review");
  o.orchestrator.end();
  await o.r.idle();
  stop(o.r);
  expect(records(dir)).toMatchObject([{ id, outcome: { how: "stopped" }, told: true }]);
  const next = await orbit(dir);
  await next.r.idle();
  expect(next.orchestrator.prompts).toEqual([]);
  expect(next.sessions).toEqual([]);
  expect(next.lines()).toEqual([]);
  void next.r.say("Hello again");
  await until(() => next.orchestrator.prompts.length);
  expect(next.orchestrator.prompts[0]).not.toContain("Architecture review");
});

test("a stopped helper whose session outlives a reload is closed, not carried on or told", async () => {
  const dir = await repo(),
    f = fakes();
  const old = alone(dir, f.start);
  const id = idIn(await old.helpers.start({ title: "Audit", brief: "Look" }));
  await until(() => f.sessions[0]?.prompts.length);
  old.helpers.stop(id);
  expect(old.news).toEqual([]);
  // The supervisor still has a session for it.
  const left = await f.start({} as SessionOptions);
  const next = alone(dir, f.start);
  next.helpers.resume([outlived((f.sessions[0]!.options as any).meta, left)], new Set());
  expect(f.sessions[1]).toMatchObject({ closed: true, prompts: [] });
  expect(next.helpers.running).toEqual([]);
  expect(next.news).toEqual([]);
  expect(records(dir)[0].outcome.how).toBe("stopped");
});

test("a helper stopped while its session is starting never gets its prompt", async () => {
  const f = fakes(),
    gate = Promise.withResolvers<void>();
  const o = await orbit(await repo(), async (options) => {
    await gate.promise;
    return f.start(options);
  });
  const id = idIn((await o.ask()).text);
  expect((await callTool(o.orchestrator.options, "stop_helper", { id })).isError).toBe(false);
  expect(o.lines()).toEqual([]);
  gate.resolve();
  await until(() => f.sessions[0]?.closed);
  expect(f.sessions[0]!.prompts).toEqual([]);
  expect(o.orchestrator.prompts).toEqual([]);
});

test("stop_helper with an ID that isn't running stops nothing, and lists what is", async () => {
  const o = await orbit(await repo());
  // A title isn't an ID.
  const wrong = () => callTool(o.orchestrator.options, "stop_helper", { id: "Architecture review" });
  const none = await wrong();
  expect(none.isError).toBe(true);
  expect(none.text).toContain("No helper is running.");
  const ids = [idIn((await o.ask()).text), idIn((await o.ask({ title: "Test audit" })).text)];
  const helpers = [await o.helper(0), await o.helper(1)];
  const some = await wrong();
  expect(some.isError).toBe(true);
  expect(some.text).toContain(`Running: ${ids[0]} ("Architecture review"), ${ids[1]} ("Test audit").`);
  expect(helpers.map((h) => h.closed)).toEqual([false, false]);
  expect(o.lines()).toEqual(["Architecture review", "Test audit"]);
});

test("the prompt's helper bullet and the tool's descriptions stay short", async () => {
  const words = (s: string) => s.trim().split(/\s+/).length;
  const o = await orbit(await repo());
  const tool = (await rpc(o.orchestrator.options.mcp![0]!.url!, "tools/list")).result.tools.find(
    (t: { name: string }) => t.name === "start_helper",
  );
  expect(
    words(
      [
        tool.description,
        ...Object.values<{ description: string }>(tool.inputSchema.properties).map((p) => p.description),
      ].join(" "),
    ),
  ).toBeLessThanOrEqual(120);
  const bullets = readFileSync(join(import.meta.dir, "../prompts/orchestrator.md"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("- Work that changes no code"));
  expect(bullets).toHaveLength(1);
  expect(words(bullets[0]!.slice(2))).toBeLessThanOrEqual(100);
});
