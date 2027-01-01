import { TaskStore } from "../src/tasks/store.ts";
import { afterEach, expect, onTestFinished, spyOn, test, type Mock } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pickChoice, serve, serveFiles } from "../src/commands/serve.ts";
import { remote } from "../src/commands/remote.ts";
import { YES, savePendingChange, type ConfigFile } from "../src/config/change.ts";
import { savePendingFiles } from "../src/config/outside-write.ts";
import { flushLog } from "../src/log.ts";
import * as runtime from "../src/runtime.ts";
import type { SupervisorClient } from "../src/supervisor/client.ts";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { supervisor } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

// serve takes no home, and your own config would add its warnings to the chat.
const { startRuntime } = runtime;
const home = tempDir("orbit-home-");
spyOn(runtime, "startRuntime").mockImplementation((o) => startRuntime({ home, ...o }));

// A spec agent that drafts "SPEC", a spec agent that never finishes, and an orchestrator that echoes.
const drafts: StartAgent = async (o) => ({
  async prompt() {
    await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "SPEC") });
    o.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});
const hangs: StartAgent = async () => ({ prompt: () => new Promise<void>(() => {}), async cancel() {}, close() {} });
const echoes: StartAgent = async (o) => ({
  async prompt(text: string) {
    o.onEvent({ kind: "text", text: "echo:" + text });
    o.onEvent({ kind: "usage", used: 1000, size: 200000 });
    o.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

// Each test starts a serve and a git repo, which can be slow on a busy machine. The waits below are on conditions.

/** Polls f every 25ms until it holds, for up to 10 seconds, then asserts it. */
const until = async (f: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});
async function start(start: StartAgent = drafts) {
  const dir = await tempRepo();
  const s = await serve(dir, { agents: { start, orchestrator: echoes } });
  running.push(s);
  return { dir, s };
}
const task = (s: Awaited<ReturnType<typeof start>>["s"]) =>
  s.runtime.engine.createTask({ title: "Add a", brief: "Make a", owned: ["src/a.ts"] });
const idOf = (out: string) => out.match(/T1-spec-\w+/)![0];

test("status, wait, decide and stop work over the socket", async () => {
  const { dir, s } = await start();
  expect((await remote(dir, "status", [])).out).toContain("No tasks yet.");
  await task(s);
  // The spec agent drafts in the background. Once its draft is waiting, wait answers on its first look.
  await until(() => s.runtime.model.waiting().length > 0);

  // wait returns as soon as the spec needs you, and says what it offers
  const waited = await remote(dir, "wait", ["--timeout", "20"]);
  expect(waited.code).toBe(0);
  expect(waited.out).toContain("Needs you: 1 waiting.");
  expect(waited.out).toContain("T1 [waiting on you] Add a - stage spec");
  expect(waited.out).toContain("choices: approve | reject");
  expect(waited.out).toContain("  | SPEC");

  const json = JSON.parse((await remote(dir, "status", ["--json"])).out);
  expect(json.needsYou).toBe(true);
  expect(json.waiting[0]).toMatchObject({
    task: "T1",
    kind: "spec",
    choices: ["approve", "reject"],
    body: expect.stringContaining("SPEC"),
  });
  const id = idOf(waited.out);

  // a wrong choice says what the message offers, and changes nothing
  const wrong = await remote(dir, "decide", [id, "merge"]);
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain("offers: approve, reject");

  const decided = await remote(dir, "decide", [id, "reject"]);
  expect(decided.code).toBe(0);
  expect(decided.out).toContain(`Answered ${id} with "reject". T1 is now at spec, dropped`);
  expect((await remote(dir, "decide", [id, "reject"])).out).toContain("No message " + id + " is waiting");

  // the task is dropped and the orchestrator has answered the news, so everything has settled
  await s.runtime.idle();
  const settled = await remote(dir, "wait", ["--timeout", "20"]);
  expect(settled.code).toBe(0);
  expect(settled.out).toContain("Settled");
  expect(settled.out).not.toContain("[waiting on you]");

  // the thread and the chat show what happened
  expect((await remote(dir, "thread", ["T1"])).out).toContain(`answer to ${id}: no - rejected`);
  expect((await remote(dir, "thread", ["T9"])).out).toBe("There's no task T9.");
  expect((await remote(dir, "thread", ["T1", "--since", "2999-01-01T00:00:00Z"])).out).toBe("Nothing in T1's thread.");

  const { socket, info } = serveFiles(dir);
  expect(existsSync(socket) && existsSync(info)).toBe(true);
  expect((await remote(dir, "stop", [])).out).toBe("Stopped orbit serve.");
  expect(existsSync(socket) || existsSync(info)).toBe(false);
  expect(await remote(dir, "status", [])).toEqual({
    out: "No orbit serve running in this repo. Start one with: orbit serve",
    code: 1,
  });
});

test("news of a dropped task rides in the next chat prompt, answered in the chat, not the task's thread", async () => {
  const { dir, s } = await start();
  await task(s);
  const waited = await remote(dir, "wait", ["--timeout", "20"]);
  // Another task still runs, so the run isn't idle and the drop wakes nobody.
  await new TaskStore(dir).save({
    id: "T9",
    title: "Busy",
    stage: "build",
    step: "build",
    status: "working",
    owned: ["b"],
  });
  await remote(dir, "decide", [idOf(waited.out), "reject"]);
  await s.runtime.engine.pump();
  await s.runtime.idle();
  expect((await remote(dir, "chat", [])).out).not.toContain("echo:[Orbit updates]");
  await remote(dir, "say", ["what now?"]);
  expect((await remote(dir, "chat", [])).out).toContain(
    "orchestrator: echo:[Orbit updates]\n- The user rejected T1's spec",
  );
  expect((await remote(dir, "thread", ["T1"])).out).not.toContain("orchestrator: echo:[Orbit updates]");
  // Chat messages answer in the chat too.
  await remote(dir, "say", ["hello"]);
  expect((await remote(dir, "chat", [])).out).toContain("you: hello\norchestrator: echo:hello");
});

test("wait gives up at the timeout with exit 2 while work is still going", async () => {
  const { dir, s } = await start(hangs);
  await task(s);
  const r = await remote(dir, "wait", ["--timeout", "1"]);
  expect(r.code).toBe(2);
  expect(r.out).toContain("Timed out after 1 seconds");
  expect(r.out).toContain("T1 Add a - stage spec, status working");
  expect(JSON.parse((await remote(dir, "wait", ["--timeout", "1", "--json"])).out).reason).toBe("timeout");
});

test("say prints the orchestrator's reply, and the chat keeps it", async () => {
  const { dir } = await start();
  const before = new Date().toISOString();
  await Bun.sleep(5);
  const r = await remote(dir, "say", ["hello", "there"]);
  expect(r).toEqual({ out: "echo:hello there", code: 0 });
  const chat = (await remote(dir, "chat", [])).out;
  expect(chat).toBe("you: hello there\norchestrator: echo:hello there");
  expect((await remote(dir, "chat", ["--since", before])).out).toBe(chat);
  expect((await remote(dir, "chat", ["--since", "2999-01-01T00:00:00Z"])).out).toBe("Nothing in the chat.");
  expect((await remote(dir, "chat", ["--since", "soon"])).out).toContain("--since needs a time");
  expect(JSON.parse((await remote(dir, "say", ["again", "--json"])).out)).toEqual({ reply: "echo:again" });
  expect((await remote(dir, "say", [])).code).toBe(1);
});

test("a reply in the spec stage goes to the spec agent and leaves the message waiting", async () => {
  const { dir, s } = await start();
  await task(s);
  const first = idOf((await remote(dir, "wait", ["--timeout", "20"])).out);
  const r = await remote(dir, "reply", ["T1", "also", "cover", "b"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Sent to T1's spec agent");
  expect((await remote(dir, "thread", ["T1"])).out).toContain("you: also cover b");
  expect((await remote(dir, "reply", ["T9", "hi"])).out).toBe("There's no task T9.");
  // the revised draft is a new message waiting on you
  const again = await remote(dir, "wait", ["--timeout", "20"]);
  expect(again.out).toContain("Needs you: 1 waiting.");
  expect(idOf(again.out)).not.toBe(first);
});

test("a replied-to message stays listed and decidable, but wait doesn't return for it", async () => {
  // The spec agent drafts once, then never comes back from the revision.
  let prompts = 0;
  const once: StartAgent = async (o) => {
    const agent = await drafts(o);
    return { ...agent, prompt: (text: string) => (prompts++ ? new Promise<void>(() => {}) : agent.prompt(text)) };
  };
  const { dir, s } = await start(once);
  await task(s);
  const id = idOf((await remote(dir, "wait", ["--timeout", "20"])).out);
  // With no reply after it, wait returns at once.
  expect((await remote(dir, "wait", ["--timeout", "1"])).code).toBe(0);
  await remote(dir, "reply", ["T1", "also", "cover", "b"]);
  const waited = await remote(dir, "wait", ["--timeout", "1"]);
  expect(waited.code).toBe(2);
  expect(waited.out).toContain("Timed out");
  expect((await remote(dir, "status", [])).out).toContain(id);
  expect((await remote(dir, "decide", [id, "reject"])).code).toBe(0);
});

test("a reply outside the spec stage waits for the orchestrator's answer", async () => {
  const { dir, s } = await start();
  await task(s);
  await remote(dir, "wait", ["--timeout", "20"]);
  await s.runtime.engine.decide(idOf((await remote(dir, "status", [])).out), "reject");
  s.runtime.model.upsertTask({ ...s.runtime.model.state.tasks[0]!, stage: "build", status: "blocked" });
  const r = await remote(dir, "reply", ["T1", "why?"]);
  expect(r.out).toContain("[The user replied in T1's thread]");
  expect((await remote(dir, "thread", ["T1"])).out).toContain("orchestrator: echo:");
});

test("at hands-on, a reply on a build stage goes to the worker at once, and the CLI says so", async () => {
  const dir = await tempRepo();
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy: "hands-on" }));
  await new TaskStore(dir).save({
    id: "T1",
    title: "x",
    stage: "build",
    step: "build",
    status: "blocked",
    owned: ["a.txt"],
  });
  const s = await serve(dir, { agents: { start: drafts, orchestrator: echoes } });
  running.push(s);
  const r = await remote(dir, "reply", ["T1", "use", "tabs"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Sent to T1's worker");
  expect(r.out).not.toContain("orchestrator");
  expect((await remote(dir, "thread", ["T1"])).out).toContain("you: use tabs");
});

test("a spec the orchestrator is reading first keeps its card but isn't something that needs you", async () => {
  const { dir, s } = await start();
  await task(s);
  await until(() => s.runtime.model.waiting().length > 0);
  s.runtime.model.delegate("T1", true);
  expect(JSON.parse((await remote(dir, "status", ["--json"])).out).needsYou).toBe(false);
  s.runtime.model.delegate("T1", false);
  expect(JSON.parse((await remote(dir, "status", ["--json"])).out).needsYou).toBe(true);
});

test("serve clears a stale socket, and refuses while another serve is alive", async () => {
  const dir = await tempRepo();
  const { socket, info } = serveFiles(dir);
  await Bun.write(socket, "stale");
  await Bun.write(info, JSON.stringify({ pid: 2 ** 22 + 12345, socket }));
  const s = await serve(dir, { agents: { start: drafts, orchestrator: echoes } });
  running.push(s);
  expect((await remote(dir, "status", [])).code).toBe(0);
  expect(JSON.parse(await Bun.file(info).text())).toEqual({ pid: process.pid, socket });
  await s.stop();

  // the parent process is alive, so a serve that says it's running there blocks a new one
  await Bun.write(info, JSON.stringify({ pid: process.ppid, socket }));
  await expect(serve(dir, { agents: { start: drafts, orchestrator: echoes } })).rejects.toThrow(
    `already running in this repo (pid ${process.ppid})`,
  );
  // a pid that is alive with nothing listening is still "no server" to the client
  expect(await remote(dir, "status", [])).toMatchObject({ code: 1 });
});

test("with no serve, every client command says how to start one", async () => {
  const dir = await tempRepo();
  for (const cmd of ["status", "say", "thread", "chat", "decide", "reply", "wait", "stop"]) {
    const r = await remote(
      dir,
      cmd,
      cmd === "say"
        ? ["hi"]
        : cmd === "decide"
          ? ["T1-spec-a", "approve"]
          : cmd === "reply"
            ? ["T1", "hi"]
            : cmd === "thread"
              ? ["T1"]
              : [],
    );
    expect(r).toEqual({ out: "No orbit serve running in this repo. Start one with: orbit serve", code: 1 });
  }
});

test("a typed choice is the key's label, approve or reject, or a or r", () => {
  const retry = { actions: ["retry", "drop"] as [string, string] };
  expect(["retry", "Drop", "a", "reject", "merge"].map((c) => pickChoice(retry, c))).toEqual([
    "approve",
    "reject",
    "approve",
    "reject",
    undefined,
  ]);
  expect(pickChoice({ actions: ["open PR anyway", "stop"] }, "open-pr-anyway")).toBe("approve");
  expect(pickChoice({}, "approve")).toBe("approve");
  const checks = { actions: ["open PR anyway", "stop", "run checks again"] as [string, string, string] };
  expect(["run checks again", "run-checks-again", "e"].map((c) => pickChoice(checks, c))).toEqual([
    "again",
    "again",
    "again",
  ]);
  const ranOut = { actions: ["merge", "leave it", "review again"] as [string, string, string] };
  expect(["review again", "review-again", "e", "run checks again"].map((c) => pickChoice(ranOut, c))).toEqual([
    "again",
    "again",
    "again",
    undefined,
  ]);
  expect(["run checks again", "e"].map((c) => pickChoice(retry, c))).toEqual([undefined, undefined]);
});

test("orchestrator tokens are saved, add up across restarts, and stay off the rule", async () => {
  const dir = await tempRepo();
  const spends: StartAgent = async (o) => ({
    async prompt() {
      o.onEvent({ kind: "tokens", input: 100, output: 50, cacheRead: 1000, cacheWrite: 25 });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const file = join(dir, ".orbit/state/orchestrator.json");
  const s1 = await serve(dir, { agents: { start: drafts, orchestrator: spends } });
  await remote(dir, "say", ["hi"]);
  await s1.runtime.idle();
  expect(s1.runtime.model.state.tokens).toBe(0);
  expect(await Bun.file(file).json()).toEqual({ input: 100, output: 50, cacheRead: 1000, cacheWrite: 25 });
  await s1.stop();
  // The rule shows context tokens, so neither the saved total nor a task's tokens reach it.
  await new TaskStore(dir).save({
    id: "T9",
    title: "x",
    stage: "merge",
    status: "done",
    owned: [],
    tokens: { implement: { input: 5000, output: 500, cacheRead: 0 } },
  });

  const s2 = await serve(dir, { agents: { start: drafts, orchestrator: spends } });
  running.push(s2);
  await remote(dir, "say", ["again"]);
  await s2.runtime.idle();
  expect(s2.runtime.model.state.tokens).toBe(0);
  expect(await Bun.file(file).json()).toEqual({ input: 200, output: 100, cacheRead: 2000, cacheWrite: 50 });
});

test("orbit reload stops serve once nothing runs, and the next Orbit logs that it reloaded", async () => {
  const dir = await tempRepo();
  const s1 = await serve(dir, { agents: { start: drafts, orchestrator: drafts } });
  const r = await remote(dir, "reload", []);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Reloading");
  await s1.stopped;
  expect(s1.reloaded()).toBe(true);
  const s2 = await serve(dir, { agents: { start: drafts, orchestrator: drafts } });
  running.push(s2);
  expect(s2.runtime.model.state.items.some((i) => i.kind === "notice" && i.text.startsWith("Reloaded"))).toBe(false);
  flushLog();
  expect(await Bun.file(join(dir, ".orbit/state/log.jsonl")).text()).toContain('"src":"engine","event":"reloaded"');
});

test("an agent command is sent exactly as typed, and the news and shell output wait for the next message", async () => {
  const prompts: { text: string; command?: boolean }[] = [];
  const offers: StartAgent = async (o) => {
    o.onEvent({
      kind: "commands",
      commands: [
        { name: "review", desc: "review a PR" },
        { name: "halt", desc: "clashes" },
      ],
    });
    return {
      async prompt(text: string, _images?: unknown, how?: { command?: boolean }) {
        prompts.push({ text, command: how?.command });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const dir = await tempRepo();
  const s = await serve(dir, { agents: { start: drafts, orchestrator: offers } });
  running.push(s);
  await s.runtime.ready;
  expect(s.runtime.model.state.commands.map((c) => c.name)).toEqual(["review"]);
  s.runtime.model.shell("ls", "a.ts", 0);
  await s.runtime.say("/review 12");
  expect(prompts).toEqual([{ text: "/review 12", command: true }]);
  expect((await remote(dir, "chat", [])).out).toContain("you: /review 12");
  await s.runtime.say("hello");
  expect(prompts[1]).toEqual({
    text: "[The user ran these shell commands in the repo root]\n$ ls\na.ts\n\nhello",
    command: false,
  });
});

test("after the orchestrator fails to start, every message gets the reason again", async () => {
  let fail!: (e: Error) => void;
  const broken: StartAgent = () =>
    new Promise((_, reject) => {
      fail = reject;
    });
  const dir = await tempRepo();
  const s = await serve(dir, { agents: { start: drafts, orchestrator: broken } });
  running.push(s);
  // Sent while it's still starting: only the start's own notice follows.
  const early = remote(dir, "say", ["early"]);
  await until(() => s.runtime.model.state.busy);
  fail(new Error("no such agent"));
  await early;
  const repeats = async () =>
    (await remote(dir, "chat", [])).out.split("it didn't get your message: Error: no such agent").length - 1;
  expect((await remote(dir, "chat", [])).out).toContain("Couldn't start the orchestrator: Error: no such agent");
  expect(await repeats()).toBe(0);
  await remote(dir, "say", ["one"]);
  expect(await repeats()).toBe(1);
  await remote(dir, "say", ["two"]);
  expect(await repeats()).toBe(2);
  expect((await remote(dir, "chat", [])).out).toContain("/reload or restart Orbit");
});

test("a question has no choices over the socket, decide refuses it, and a reply answers it", async () => {
  const { dir, s } = await start();
  // pump() waits for start-up restoring to end. Until then T1 could be taken for the last run's, and its question posted again under a new ID.
  await s.runtime.engine.pump();
  await new TaskStore(dir).save({
    id: "T1",
    title: "Add a",
    stage: "build",
    status: "blocked",
    owned: ["src/a.ts"],
    note: "No tests.",
  });
  await s.runtime.engine.askUser("T1", "Which?", ["keep", "remove"]);
  const status = (await remote(dir, "status", [])).out;
  expect(status).toContain('answer with: orbit reply T1 "<text>", a letter or words');
  expect(status).not.toContain("choices:");
  const id = status.match(/T1-question-\w+/)![0];
  const decided = await remote(dir, "decide", [id, "approve"]);
  expect(decided.code).toBe(1);
  expect(decided.out).toContain("orbit reply T1");

  const replied = await remote(dir, "reply", ["T1", "b, but keep the old flag"]);
  expect(replied.out).toContain("[The user replied in T1's thread]\nb, but keep the old flag");
  expect((await new TaskStore(dir).load("T1"))!.question).toBeUndefined();
  expect(s.runtime.model.state.messages.find((m) => m.id === id)!.answer).toEqual({
    kind: "reply",
    text: "b, but keep the old flag",
  });
  expect(s.runtime.model.waiting().map((m) => m.id.split("-")[1])).toEqual(["blocked"]);
});

test("a warning offers dismiss alone, and decide removes it and leaves the task done", async () => {
  const { dir, s } = await start();
  // pump() waits for start-up restoring to end. Until then T1 could be taken for the last run's, and its warning posted again under a new ID.
  await s.runtime.engine.pump();
  const store = new TaskStore(dir);
  const merged = { id: "T1", title: "Add a", stage: "merge" as const, status: "done" as const, owned: ["src/a.ts"] };
  await store.save(merged);
  s.runtime.model.upsertTask(merged);
  await s.runtime.engine.moves.warn(merged, "`a.ts` is in a stash.");
  const status = (await remote(dir, "status", [])).out;
  expect(status).toContain("choices: dismiss\n");
  const id = status.match(/T1-warning-\w+/)![0];
  const refused = await remote(dir, "decide", [id, "reject"]);
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("offers: dismiss");
  expect((await remote(dir, "decide", [id, "dismiss"])).out).toContain(
    `Answered ${id} with "dismiss". T1 is now at merge, done`,
  );
  expect(store.warning("T1")).toBeUndefined();
  expect((await store.load("T1"))!.status).toBe("done");
});

/** A spec agent whose turns the test ends by hand. */
function gated() {
  const ends: (() => void)[] = [];
  const state = { starts: 0 };
  const agent: StartAgent = async (o) => {
    state.starts++;
    return {
      async prompt() {
        await new Promise<void>((r) => ends.push(r));
        await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "SPEC") });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  return { agent, ends, state };
}
const said = (s: Awaited<ReturnType<typeof start>>["s"], text: string) =>
  s.runtime.model.state.items.filter((i) => i.kind === "notice" && i.text.includes(text)).length;

test("a task created while Orbit is still restoring at start-up gets one spec turn, and only the last run's task is picked up", async () => {
  const dir = await tempRepo();
  await new TaskStore(dir).save({ id: "T1", title: "Left over", stage: "spec", status: "working", owned: ["b"] });
  // Restoring waits until the new task is saved.
  const [hold, restored] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const engine = Engine.prototype as unknown as { restore(live: unknown[]): Promise<void> };
  const restore = engine.restore;
  const spy = spyOn(engine, "restore").mockImplementation(async function (this: typeof engine, live) {
    await hold.promise;
    await restore.call(this, live).then(restored.resolve, restored.reject);
  });
  onTestFinished(() => {
    hold.resolve();
    spy.mockRestore();
  });
  const g = gated();
  const serving = serve(dir, { agents: { start: g.agent, orchestrator: echoes } });
  const starts = (runtime.startRuntime as unknown as Mock<typeof startRuntime>).mock.results;
  const rt = await (starts.at(-1)!.value as ReturnType<typeof startRuntime>);
  expect((await rt.engine.createTask({ title: "Add a", brief: "Make a", owned: ["src/a.ts"] })).id).toBe("T2");
  await until(() => g.ends.length === 1);
  // It takes no command until then.
  expect((await remote(dir, "status", [])).code).toBe(1);
  hold.resolve();
  const s = await serving;
  running.push(s);
  await restored.promise;
  await until(() => g.ends.length === 2);
  // One turn each. A second one for T2 would count here.
  await Bun.sleep(300);
  expect(g.ends.length).toBe(2);
  expect((await remote(dir, "restart", [])).out).toContain("Restarting once 2 agents finish");
  expect((await remote(dir, "restart", ["--cancel"])).code).toBe(0);
  const said = (await remote(dir, "say", ["hi"])).out;
  expect(said).toContain("Picked up from the last run: T1 carried on at spec.");
  const carried = async (id: string) =>
    (await remote(dir, "thread", [id])).out.includes("Orbit closed while this was at spec");
  expect([await carried("T1"), await carried("T2")]).toEqual([true, false]);
  for (const end of g.ends) end();
  await until(() => s.runtime.model.state.tasks.every((t) => t.status === "needs-you"));
  expect(g.ends.length).toBe(2);
});

test("orbit restart waits for a running turn, starts nothing new, and exits for a restart once it ends", async () => {
  const g = gated();
  const { dir, s } = await start(g.agent);
  await task(s);
  await until(() => g.ends.length === 1);
  const r = await remote(dir, "restart", []);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Restarting once 1 agent finishes its turn.");
  // Asking again changes nothing and adds no line.
  expect((await remote(dir, "restart", [])).out).toContain("Already waiting");
  expect(said(s, "Restarting once")).toBe(1);
  // A new task's spec agent doesn't start.
  await s.runtime.engine.createTask({ title: "Add b", brief: "Make b", owned: ["src/b.ts"] });
  await Bun.sleep(300);
  expect(g.state.starts).toBe(1);
  expect(s.restarted()).toBe(false);
  // The turn that ends still hands in.
  g.ends[0]!();
  await s.stopped;
  expect(s.restarted()).toBe(true);
  expect(s.reloaded()).toBe(false);
  expect(said(s, "Restarting.")).toBe(1);
  expect(g.state.starts).toBe(1);
  expect(s.runtime.model.state.tasks.find((t) => t.title === "Add a")?.status).toBe("needs-you");
  // The task that was still working is parked, so the next Orbit carries it on.
  const parked = await new TaskStore(dir).list();
  expect(parked.find((t) => t.title === "Add b")?.parked).toBe(true);
});

test("orbit restart with nothing running exits at once", async () => {
  const { dir, s } = await start();
  const r = await remote(dir, "restart", []);
  expect(r.out).toContain("Restarting.");
  await s.stopped;
  expect(s.restarted()).toBe(true);
});

test("orbit restart --cancel ends the wait, and a task that stopped at its next prompt carries on", async () => {
  const g = gated();
  const { dir, s } = await start(g.agent);
  expect((await remote(dir, "restart", ["--cancel"])).out).toContain("nothing to cancel");
  await task(s);
  await until(() => g.ends.length === 1);
  await remote(dir, "restart", []);
  await s.runtime.engine.createTask({ title: "Add b", brief: "Make b", owned: ["src/b.ts"] });
  await Bun.sleep(300);
  expect(g.state.starts).toBe(1);
  const r = await remote(dir, "restart", ["--cancel"]);
  expect(r.out).toContain("Restart cancelled");
  expect(said(s, "Restart cancelled")).toBe(1);
  // Task b's spec agent starts now, with no restart.
  await until(() => g.state.starts === 2);
  g.ends[0]!();
  await Bun.sleep(300);
  expect(s.restarted()).toBe(false);
  expect(s.runtime.restarting).toBe(false);
  await until(() => g.ends.length === 2);
  g.ends[1]!();
  await until(() => s.runtime.model.state.tasks.every((t) => t.status === "needs-you"));
});

test("orbit reload while a restart waits refuses, and orbit restart --cancel after it committed says it's too late", async () => {
  const g = gated();
  const { dir, s } = await start(g.agent);
  await task(s);
  await until(() => g.ends.length === 1);
  await remote(dir, "restart", []);
  const r = await remote(dir, "reload", []);
  expect(r.out).toContain("waiting to restart, so it won't reload");
  expect(r.out).not.toContain("Reloading.");
  expect(r.code).not.toBe(0);
  expect(s.reloaded()).toBe(false);
  // Hold the parking, so the restart has committed but the server still answers.
  const hold = Promise.withResolvers<void>();
  const park = s.runtime.engine.park.bind(s.runtime.engine);
  s.runtime.engine.park = async () => {
    await hold.promise;
    return park();
  };
  g.ends[0]!();
  await until(() => s.runtime.restartCommitted);
  const c = await remote(dir, "restart", ["--cancel"]);
  expect(c.out).toContain("already restarting");
  expect(c.out).not.toContain("nothing to cancel");
  expect(c.code).not.toBe(0);
  expect(s.runtime.restarting).toBe(true);
  hold.resolve();
  await s.stopped;
  expect(s.restarted()).toBe(true);
});

test("orbit restart keeps a message queued while it waited for the next Orbit", async () => {
  const dir = await tempRepo();
  const sup = supervisor([], [], { id: "acp-1" });
  const s = await serve(dir, { supervisor: sup.client as SupervisorClient });
  running.push(s);
  void s.runtime.say("one");
  await until(() => sup.prompts.length === 1);
  await remote(dir, "restart", []);
  expect(await remote(dir, "say", ["two"])).toEqual(HELD_SAY);
  sup.end();
  await s.stopped;
  expect(s.restarted()).toBe(true);

  const next = supervisor([], [], { id: "acp-1" });
  running.push(await serve(dir, { supervisor: next.client as SupervisorClient }));
  await until(() => next.prompts.length === 1);
  expect(next.prompts[0]).toEndWith("two");
  next.end();
});

/** Serves with an orchestrator whose turns end only when told to, answering "answer N". */
async function answering(agent: StartAgent = hangs) {
  const dir = await tempRepo();
  const prompts: string[] = [];
  const ends: (() => void)[] = [];
  const orchestrator: StartAgent = async (o) => ({
    prompt(text: string) {
      const n = prompts.push(text);
      return new Promise<void>((r) =>
        ends.push(() => {
          o.onEvent({ kind: "text", text: `answer ${n}` });
          r();
        }),
      );
    },
    async cancel() {},
    close() {},
  });
  const s = await serve(dir, { agents: { start: agent, orchestrator } });
  running.push(s);
  return { dir, s, prompts, ends };
}
const HELD_SAY = {
  out: "Orbit is waiting to restart. The orchestrator gets your message once it's back. Read the answer then with: orbit chat",
  code: 0,
};

test("while a restart waits, orbit say and orbit reply return at once and say where to read the answer", async () => {
  const g = gated();
  const { dir, s, prompts, ends } = await answering(g.agent);
  await task(s);
  await until(() => g.ends.length === 1);
  await new TaskStore(dir).save({ id: "T9", title: "Busy", stage: "merge", status: "needs-you", owned: ["b"] });
  s.runtime.model.upsertTask({ id: "T9", title: "Busy", stage: "merge", status: "needs-you", owned: ["b"] });
  await remote(dir, "restart", []);

  expect(await remote(dir, "say", ["hello"])).toEqual(HELD_SAY);
  expect(JSON.parse((await remote(dir, "say", ["again", "--json"])).out)).toEqual({ reply: null, held: true });
  expect(await remote(dir, "reply", ["T9", "why?"])).toEqual({
    out: HELD_SAY.out.replace("orbit chat", "orbit thread T9"),
    code: 0,
  });
  expect(JSON.parse((await remote(dir, "reply", ["T9", "well?", "--json"])).out)).toMatchObject({
    to: "orchestrator",
    sent: true,
    reply: null,
    held: true,
  });
  expect(s.runtime.model.state.queued).toEqual(["hello\n\nagain"]);
  expect(prompts).toEqual([]);

  // A cancel sends it with no restart.
  await remote(dir, "restart", ["--cancel"]);
  await until(() => prompts.length === 1);
  expect(prompts[0]).toEndWith("hello\n\nagain");
  ends[0]!();
  await until(() => prompts.length === 2);
  expect((await remote(dir, "chat", [])).out).toContain("you: hello\n\nagain\norchestrator: answer 1");
});

test("a restart lets the running say print its answer, and one behind it return as held", async () => {
  const { dir, s, prompts, ends } = await answering();
  const one = remote(dir, "say", ["one"]);
  await until(() => prompts.length === 1);
  const two = remote(dir, "say", ["two"]);
  await until(() => s.runtime.model.state.queued.length === 1);
  await remote(dir, "restart", []);
  // Before the running turn ends.
  expect(await two).toEqual(HELD_SAY);
  expect(s.restarted()).toBe(false);
  ends[0]!();
  expect(await one).toEqual({ out: "answer 1", code: 0 });
  await s.stopped;
  expect(s.restarted()).toBe(true);
  expect(prompts).toHaveLength(1);
});

/** A serve with a config change waiting on the user's answer. answer gives it, and resolves to what the orchestrator was sent. */
async function proposed(
  content: string,
  o: { file?: ConfigFile; quietMs?: number; dir?: string; start?: StartAgent } = {},
) {
  const dir = o.dir ?? (await tempRepo());
  const sup = supervisor([], [], { id: "acp-1" });
  const s = await serve(dir, {
    agents: { start: o.start ?? drafts },
    supervisor: sup.client as SupervisorClient,
    reloadQuietMs: o.quietMs ?? 100,
  });
  running.push(s);
  const propose = (text: string, file: ConfigFile = o.file ?? ".orbit/config.json") => {
    s.runtime.engine.askPlan("Change the config?", [YES, "No, leave it"]);
    savePendingChange(dir, { file, content: text, question: s.runtime.model.state.plan!.id });
  };
  propose(content);
  const answer = async (text = YES) => {
    const n = sup.prompts.length;
    void s.runtime.say(text);
    await until(() => sup.prompts.length > n);
    return sup.prompts[n]!;
  };
  return { dir, s, sup, propose, answer };
}
const MODEL = JSON.stringify({ orchestrator: { agent: "claude", model: "haiku" } });
const OWED = "Orbit wrote .orbit/config.json. Orbit will reload by itself to apply it.";

test("a yes to a config change reloads orbit serve by itself, with a turn still running, and the next one runs with it", async () => {
  const t = await proposed(MODEL);
  expect(t.s.runtime.orchestratorName).not.toContain("haiku");
  expect(await t.answer()).toContain(`[Orbit] ${OWED}\n`);
  expect(said(t.s, OWED)).toBe(1);
  await t.s.stopped;
  expect(t.s.reloaded()).toBe(true);
  const next = await serve(t.dir, { supervisor: supervisor([], [], { id: "acp-1" }).client as SupervisorClient });
  running.push(next);
  expect([next.runtime.reloaded, next.runtime.orchestratorName.includes("haiku")]).toEqual([true, true]);
});

for (const [what, content, line] of [
  [
    "only part of it needs one",
    JSON.stringify({ autonomy: "hands-off", roadmap: "docs/next.md" }),
    "autonomy takes effect now. Orbit will reload by itself to apply the rest.",
  ],
  [
    "a skills entry names the orchestrator",
    JSON.stringify({ skills: [{ name: "pdf", roles: ["orchestrator"] }] }),
    "Orbit will reload by itself to apply the orchestrator's part of skills.",
  ],
] as const)
  test(`a config change reloads orbit serve when ${what}`, async () => {
    const t = await proposed(content);
    expect(await t.answer()).toContain(line);
    await t.s.stopped;
    expect(t.s.reloaded()).toBe(true);
  });

test("nothing reloads by itself after a no, a dismissal, a failed write, a hand edit, files outside the repo or a change that needs no reload", async () => {
  const t = await proposed(MODEL, { quietMs: 50 });
  const config = join(t.dir, ".orbit/config.json");
  expect(await t.answer("b")).toContain("Orbit left .orbit/config.json as it was.");
  t.propose(MODEL);
  t.s.runtime.dismissQuestion();
  for (const content of [
    { autonomy: "hands-off" },
    { autonomy: "hands-off", skills: [{ name: "pdf", roles: ["worker"] }] },
  ]) {
    t.propose(JSON.stringify(content));
    t.sup.end();
    expect(await t.answer()).not.toContain("reload");
  }
  await Bun.write(config, MODEL);
  t.s.runtime.engine.askPlan("Write this file?", [YES, "No, leave it"]);
  savePendingFiles(t.dir, {
    files: [{ path: join(t.dir, "../x"), real: join(t.dir, "../x"), before: null, content: "x" }],
    question: t.s.runtime.model.state.plan!.id,
  });
  t.sup.end();
  expect(await t.answer()).not.toContain("reload");
  // A folder is where the file would go.
  mkdirSync(join(t.dir, ".orbit/workflow.yaml"), { recursive: true });
  t.propose("done:\n  checkRetries: 3\n", ".orbit/workflow.yaml");
  t.sup.end();
  expect(await t.answer()).toContain("Orbit couldn't write .orbit/workflow.yaml");
  await Bun.sleep(400);
  expect([t.s.reloaded(), said(t.s, "reload by itself")]).toEqual([false, 0]);
});

test("orbit reload while a config change's reload is owed goes at once, and is the only one", async () => {
  const t = await proposed(MODEL, { quietMs: 60_000 });
  const reload = spyOn(t.s.runtime, "reload");
  await t.answer();
  expect((await remote(t.dir, "reload", [])).code).toBe(0);
  await t.s.stopped;
  expect([t.s.reloaded(), reload.mock.calls.length]).toEqual([true, 1]);
});

test("a restart takes over from an owed reload, says so to a later yes, and gives it back when it's cancelled", async () => {
  const g = gated();
  const t = await proposed(MODEL, { quietMs: 400, start: g.agent });
  await task(t.s);
  await until(() => g.ends.length === 1);
  await t.answer();
  await remote(t.dir, "restart", []);
  t.propose(JSON.stringify({ orchestrator: { agent: "claude", model: "opus" } }));
  void t.s.runtime.say(YES);
  await until(() => said(t.s, "Orbit wrote .orbit/config.json. The restart that's waiting will apply it.") === 1);
  await Bun.sleep(800);
  expect([t.s.reloaded(), t.s.restarted()]).toEqual([false, false]);
  await remote(t.dir, "restart", ["--cancel"]);
  await t.s.stopped;
  expect([t.s.reloaded(), t.s.restarted()]).toEqual([true, false]);
});
