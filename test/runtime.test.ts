import { afterEach, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { fingerprint, startRuntime, type Runtime } from "../src/runtime.ts";
import { createServer } from "../src/mcp/server.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import type { ClientEvent, SupervisorClient } from "../src/supervisor/client.ts";
import type { SessionInfo } from "../src/supervisor/wire.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { halt, lift } from "../src/halt/state.ts";
import { savePendingChange } from "../src/config/change.ts";
import { savePendingFiles } from "../src/config/files.ts";
import { Machine } from "../src/machine.ts";
import { memoryPath, memoryUpdate, projectMemoryPath } from "../src/memory.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";

setDefaultTimeout(30_000);
skipOriginCheck();

const running: Runtime[] = [];
afterEach(() => { for (const r of running.splice(0)) r.stop(); });

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "orbit-rt-"));
  await $`git init -q -b main`.cwd(dir);
  return dir;
}
const file = (dir: string) => join(dir, ".orbit/state/orchestrator-queue.json");
const saved = (dir: string) => JSON.parse(readFileSync(file(dir), "utf8"));
const seed = (dir: string, queue: object) => Bun.write(file(dir), JSON.stringify(queue));

const orchestratorSession: SessionInfo = { session: "s1", meta: { role: "orchestrator", label: "orchestrator" }, images: true };

/** An agent session that records its prompts. end finishes the oldest one still running. */
function agent() {
  const prompts: string[] = [];
  const ends: (() => void)[] = [];
  let closed = false;
  const session = {
    images: true,
    prompt(text: string) { prompts.push(text); return new Promise<void>((r) => ends.push(r)); },
    async cancel() {},
    close() { closed = true; },
  };
  return { session, prompts, end: () => ends.shift()!(), isClosed: () => closed };
}

/** A fake supervisor client. replay is what it kept: sent on attach, as the client does with held messages. */
/** acp: the agent gives each session this ID, and resumes it unless fails says why not. */
function supervisor(sessions: SessionInfo[] = [], replay: (ClientEvent | { end: string })[] = [], acp?: { id: string; fails?: string }) {
  const a = agent();
  const starts: SessionOptions[] = [];
  let onEvent: (e: ClientEvent) => void = () => {};
  let onEnd: (turn: string, error: string | undefined) => void = () => {};
  const client: Pick<SupervisorClient, "welcome" | "start" | "attach" | "setMeta"> = {
    welcome: { protocol: 1, mcp: "", changed: [], sessions },
    async start(o) {
      starts.push(o);
      onEvent = o.onEvent;
      const resumed = !!acp && !!o.resume && !acp.fails;
      return { id: "new", ...a.session, ...(acp ? { sessionId: resumed ? o.resume : acp.id, resumed, ...(o.resume && !resumed ? { resumeFailed: acp.fails ?? "no such session" } : {}) } : {}) };
    },
    attach(id, event, end) {
      onEvent = event;
      onEnd = end ?? onEnd;
      for (const m of replay) "end" in m ? onEnd(m.end, undefined) : onEvent(m);
      return { id, ...a.session };
    },
    async setMeta() {},
  };
  return { ...a, client, starts, event: (e: ClientEvent) => onEvent(e), turnEnd: (turn: string) => onEnd(turn, undefined) };
}

async function start(dir: string, sup?: ReturnType<typeof supervisor>, orchestrator?: StartAgent, watchMs?: number) {
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, watchMs, supervisor: sup?.client, agents: orchestrator && { orchestrator } });
  running.push(r);
  await r.ready;
  return r;
}

async function until(check: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out");
}

const chat = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "orchestrator" ? [i.text] : i.kind === "tool" ? [`tool ${i.title} ${i.status}`] : []));
/** What the first turn after a reload or a compaction carries, with nothing remembered. */
const NO_MEMORY = memoryUpdate("") + "\n\n";
const tokens = (input: number) => ({ kind: "tokens" as const, input, output: 0, cacheRead: 0, cacheWrite: 0 });

test("without a supervisor nothing is saved, and reload waits for the turn and refuses messages", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  void r.say("one");
  await until(() => a.prompts.length === 1);
  let reloaded = false;
  const reload = r.reload().then(() => { reloaded = true; });
  await r.say("two");
  expect(r.model.state.items.some((i) => i.kind === "notice" && i.text.includes("didn't get that"))).toBe(true);
  await Bun.sleep(200);
  expect(reloaded).toBe(false);
  a.end();
  await reload;
  expect(a.prompts).toEqual(["one"]);
  expect(existsSync(file(dir))).toBe(false);
});

test("a running turn is taken over, rebuilt in the chat and ended", async () => {
  const dir = await repo();
  const sup = supervisor([{ ...orchestratorSession, turn: "t1" }], [
    { kind: "text", text: "Look", seen: true },
    { kind: "tool", id: "a", title: "Read", status: "completed", seen: true },
    { ...tokens(100), seen: true },
    { kind: "text", text: "ing. " },
    tokens(7),
  ]);
  const r = await start(dir, sup);
  expect(sup.starts).toEqual([]);
  expect(r.model.state.busy).toBe(true);
  sup.event({ kind: "text", text: "Done." });
  expect(chat(r)).toEqual(["Look", "tool Read completed", "ing. Done."]);
  expect(JSON.parse(readFileSync(join(dir, ".orbit/state/orchestrator.json"), "utf8")).input).toBe(7);
  sup.turnEnd("t1");
  await r.idle();
  expect(r.model.state.busy).toBe(false);
  expect(sup.prompts).toEqual([]);
});

test("a thread reply's turn rebuilds in its thread and is saved once", async () => {
  const dir = await repo();
  await seed(dir, { turns: [], news: [], running: { thread: "T1" } });
  const sup = supervisor([{ ...orchestratorSession, turn: "t1" }], [{ kind: "text", text: "It's ", seen: true }]);
  const r = await start(dir, sup);
  sup.event({ kind: "text", text: "fine." });
  sup.turnEnd("t1");
  await r.idle();
  expect(chat(r)).toEqual([]);
  const thread = join(dir, ".orbit/state/tasks/T1/thread.jsonl");
  await until(() => existsSync(thread));
  await Bun.sleep(50);
  const lines = readFileSync(thread, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => l.text)).toEqual(["It's fine."]);
  expect(saved(dir).running).toBeUndefined();
});

test("a turn that ended while Orbit was down is closed, then the next message goes", async () => {
  const dir = await repo();
  await seed(dir, { turns: [{ text: "next" }], news: [], running: {} });
  const sup = supervisor([orchestratorSession], [{ kind: "text", text: "All done." }, { end: "t1" }]);
  const r = await start(dir, sup);
  await until(() => sup.prompts.length === 1);
  expect(sup.prompts).toEqual([NO_MEMORY + "next"]);
  sup.event({ kind: "text", text: "On it." });
  sup.end();
  await r.idle();
  expect(chat(r)).toEqual(["All done.\n\nOn it."]);
});

test("queued messages and news survive a reload and go in order after the rejoined turn", async () => {
  const dir = await repo();
  await seed(dir, { turns: [], news: [{ text: "T1 merged" }], running: {} });
  const first = supervisor([{ ...orchestratorSession, turn: "t1" }]);
  const a = await start(dir, first);
  void a.say("two");
  // The turn is still running, and reload doesn't wait for it.
  await a.reload();
  void a.say("three");
  expect(a.model.state.items.some((i) => i.kind === "notice" && i.text.includes("didn't get that"))).toBe(false);
  expect(saved(dir)).toMatchObject({ turns: [{ text: "two\n\nthree", typed: "two\n\nthree" }], news: [{ text: "T1 merged" }], running: {} });
  a.stop();
  running.splice(0);
  expect(first.isClosed()).toBe(false);

  const second = supervisor([{ ...orchestratorSession, turn: "t1" }]);
  const b = await start(dir, second);
  await Bun.sleep(50);
  expect(second.prompts).toEqual([]);
  second.turnEnd("t1");
  await until(() => second.prompts.length === 1);
  second.end();
  await b.idle();
  expect(second.prompts).toEqual([NO_MEMORY + "[Orbit updates]\n- T1 merged\n\ntwo\n\nthree"]);
  expect(saved(dir)).toEqual({ turns: [], news: [] });
});

/** The chat's messages and replies in order, as "you: ..." and "it: ...". */
const talk = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "you" ? ["you: " + i.text] : i.kind === "orchestrator" ? ["it: " + i.text] : []));

test("messages sent during a reply wait as one, then go in the chat below it and to the orchestrator as one prompt", async () => {
  const sup = supervisor();
  const r = await start(await repo(), sup);
  const one = r.say("one");
  // Sent while idle, it's in the chat at once.
  expect(talk(r)).toEqual(["you: one"]);
  await until(() => sup.prompts.length === 1);
  sup.event({ kind: "text", text: "First " });
  r.model.shell("ls", "a.txt", 0);
  const two = r.say("two");
  r.model.shell("pwd", "/x", 0);
  const three = r.say("three");
  sup.event({ kind: "text", text: "answer." });
  expect(r.model.state.queued).toEqual(["two\n\nthree"]);
  expect(talk(r).filter((t) => t.startsWith("you"))).toEqual(["you: one"]);
  sup.end();
  expect(await one).toBe("First answer.");
  await until(() => sup.prompts.length === 2);
  expect(sup.prompts[1]).toBe("[The user ran these shell commands in the repo root]\n$ ls\na.txt\n\n$ pwd\n/x\n\ntwo\n\nthree");
  expect(r.model.state.queued).toEqual([]);
  // Sent once the turn has started, it's a new queued message.
  void r.say("four");
  expect(r.model.state.queued).toEqual(["four"]);
  sup.event({ kind: "text", text: "Second answer." });
  sup.end();
  expect(await Promise.all([two, three])).toEqual(["Second answer.", "Second answer."]);
  await until(() => sup.prompts.length === 3);
  sup.end();
  await r.idle();
  expect(sup.prompts[2]).toBe("four");
  expect(talk(r).slice(-3)).toEqual(["you: two\n\nthree", "it: Second answer.", "you: four"]);
});

test("joined messages carry the open plan question's note once, and none once it has closed", async () => {
  const sup = supervisor();
  const r = await start(await repo(), sup);
  void r.say("one");
  await until(() => sup.prompts.length === 1);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  void r.say("tell me more");
  void r.say("about both");
  sup.end();
  await until(() => sup.prompts.length === 2);
  expect(sup.prompts[1]).toStartWith("tell me more\n\nabout both\n\n[Orbit] Your plan question is still open");
  expect(sup.prompts[1]!.split("[Orbit] Your plan question").length).toBe(2);
  void r.say("wait");
  r.engine.closePlan("Settled.");
  void r.say("never mind");
  sup.end();
  await until(() => sup.prompts.length === 3);
  expect(sup.prompts[2]).toBe("wait\n\nnever mind");
  sup.end();
});

test("a command waits alone, and messages after it, /setup or a plan answer queue behind them", async () => {
  const sup = supervisor();
  const r = await start(await repo(), sup);
  r.model.setCommands([{ name: "review", desc: "" }]);
  void r.say("one");
  await until(() => sup.prompts.length === 1);
  void r.say("two");
  void r.say("/review  src");
  void r.say("three");
  void r.say("four");
  expect(r.model.state.queued).toEqual(["two", "/review  src", "three\n\nfour"]);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  void r.say("b");
  void r.say("five");
  void r.say("/setup");
  void r.say("six");
  // A plan answer and /setup are in the chat at once.
  expect(talk(r)).toEqual(["you: one", "you: b", "you: /setup"]);
  expect(r.model.state.queued).toEqual(["two", "/review  src", "three\n\nfour", "five", "six"]);
  for (let n = 2; n <= 8; n++) { sup.end(); await until(() => sup.prompts.length === n); }
  sup.end();
  await r.idle();
  expect(sup.prompts.slice(1, 4)).toEqual(["two", "/review  src", "three\n\nfour"]);
  expect(sup.prompts[4]).toStartWith("[The user answered your plan question]\nb\n");
  expect(sup.prompts[5]).toBe("five");
  expect(sup.prompts[7]).toBe("six");
});

test("a thread reply sent in between doesn't stop a message joining, and stays out of the queued area", async () => {
  const dir = await repo();
  await new TaskStore(dir).save({ id: "T1", title: "x", stage: "build", step: "build", status: "blocked", owned: ["a.txt"] });
  const sup = supervisor();
  const r = await start(dir, sup);
  void r.say("one");
  await until(() => sup.prompts.length === 1);
  void r.say("two");
  void r.userReply("T1", "why?");
  await until(() => saved(dir).turns.length === 2);
  void r.say("three");
  expect(r.model.state.queued).toEqual(["two\n\nthree"]);
  sup.end();
  await until(() => sup.prompts.length === 2);
  sup.end();
  await until(() => sup.prompts.length === 3);
  // Orbit's own news about T1 can lead either prompt.
  expect(sup.prompts[1]).toEndWith("two\n\nthree");
  expect(sup.prompts[2]).toContain("[The user replied in T1's thread]\nwhy?");
  sup.end();
});

test("a queued message that can't be sent still moves to the chat, with its notice", async () => {
  const notices = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  // No orchestrator.
  const down = await start(await repo(), undefined, async () => { throw new Error("no login"); });
  void down.say("one");
  await Promise.all([down.say("two"), down.say("three")]);
  expect(talk(down)).toEqual(["you: one", "you: two\n\nthree"]);
  expect(down.model.state.queued).toEqual([]);
  expect(notices(down).filter((t) => t.includes("didn't get your message"))).toHaveLength(2);

  // It can't take images, which isn't known until it has started.
  const a = agent();
  const ready = Promise.withResolvers<void>();
  const r = await startRuntime({ cwd: await repo(), demo: false, home: await repo(), agents: { orchestrator: async () => { await ready.promise; return { ...a.session, images: false }; } } });
  running.push(r);
  void r.say("one");
  const two = r.say("[Image 1]", [{ data: "YQ", mimeType: "image/png" }]);
  expect(r.model.state.queued).toEqual(["[Image 1]"]);
  ready.resolve();
  await until(() => a.prompts.length === 1);
  a.end();
  expect(await two).toBe("");
  expect(talk(r)).toEqual(["you: one", "you: [Image 1]"]);
  expect(notices(r).filter((t) => t.includes("can't take images"))).toHaveLength(1);
  expect(a.prompts).toEqual(["one"]);
});

for (const how of ["reload", "restart"] as const) {
  test(`a queued message, its images and a queued command survive a ${how}, and are sent and shown once`, async () => {
    const dir = await repo();
    const png = (data: string) => ({ data, mimeType: "image/png" });
    const first = supervisor([], [], { id: "acp-1" });
    const a = await start(dir, first);
    a.model.setCommands([{ name: "review", desc: "" }]);
    void a.say("one");
    await until(() => first.prompts.length === 1);
    a.model.shell("ls", "a.txt", 0);
    void a.say("two [Image 1]", [png("MQ")]);
    void a.say("three [Image 2]", [png("Mg")]);
    void a.say("/review");
    void a.say("/setup");
    if (how === "reload") {
      await a.reload();
    } else {
      const asked = a.restart();
      if (!("done" in asked)) throw new Error("expected a wait");
      first.event({ kind: "text", text: "Done." });
      first.end();
      expect(await asked.done).toBe(true);
      expect(first.prompts).toHaveLength(1);
    }
    a.stop();
    running.splice(0);

    const got: (string | undefined)[][] = [];
    const second = supervisor(how === "reload" ? [{ ...orchestratorSession, session: "new", turn: "t1" }] : [], [], { id: "acp-1" });
    const prompt = second.session.prompt;
    second.session.prompt = function (text: string, images?: { data: string }[]) { got.push((images ?? []).map((i) => i.data)); return prompt.call(this, text); };
    const b = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: second.client });
    running.push(b);
    if (how === "reload") {
      expect(b.model.state.queued).toEqual(["two [Image 1]\n\nthree [Image 2]", "/review"]);
      expect(talk(b)).toEqual(["you: one", "you: /setup"]);
      second.turnEnd("t1");
    }
    await until(() => second.prompts.length === 1);
    expect(second.prompts[0]).toBe(NO_MEMORY + "[The user ran these shell commands in the repo root]\n$ ls\na.txt\n\ntwo [Image 1]\n\nthree [Image 2]");
    expect(got[0]).toEqual(["MQ", "Mg"]);
    expect(b.model.state.queued).toEqual(["/review"]);
    second.end();
    await until(() => second.prompts.length === 2);
    expect(second.prompts[1]).toBe("/review");
    second.end();
    // A restart drops /setup's turn, as it did.
    if (how === "reload") { await until(() => second.prompts.length === 3); second.end(); }
    await b.idle();
    expect(second.prompts).toHaveLength(how === "reload" ? 3 : 2);
    const shown = talk(b).filter((t) => t.startsWith("you"));
    expect(shown).toEqual(["you: one", "you: /setup", "you: two [Image 1]\n\nthree [Image 2]", "you: /review"]);
    expect(saved(dir)).toEqual({ turns: [], news: [] });
  });
}

test("after a restart a queued message shows as queued until the orchestrator is ready", async () => {
  const dir = await repo();
  await seed(dir, { turns: [{ text: "two", typed: "two" }], news: [] });
  const sup = supervisor();
  const gate = Promise.withResolvers<void>();
  const go = sup.client.start;
  sup.client.start = async (o) => { await gate.promise; return go(o); };
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: sup.client });
  running.push(r);
  expect(r.model.state.queued).toEqual(["two"]);
  expect(talk(r)).toEqual([]);
  // One sent now joins it.
  void r.say("three");
  gate.resolve();
  await until(() => sup.prompts.length === 1);
  expect(sup.prompts[0]).toBe("two\n\nthree");
  expect(talk(r)).toEqual(["you: two\n\nthree"]);
  sup.end();
});

test("quitting drops a queued message, even while a restart waits", async () => {
  for (const restart of [false, true]) {
    const dir = await repo();
    const sup = supervisor();
    const r = await start(dir, sup);
    void r.say("one");
    await until(() => sup.prompts.length === 1);
    void r.say("two");
    expect(saved(dir).turns).toHaveLength(1);
    if (restart) r.restart();
    r.stop();
    running.splice(0);
    expect(existsSync(file(dir))).toBe(false);
  }
});

test("a turn saved by an older Orbit is sent, and not shown in the chat again", async () => {
  const dir = await repo();
  await seed(dir, { turns: [{ text: "old", command: false }], news: [] });
  const sup = supervisor();
  const r = await start(dir, sup);
  await until(() => sup.prompts.length === 1);
  expect(sup.prompts).toEqual(["old"]);
  expect(talk(r)).toEqual([]);
  expect(r.model.state.queued).toEqual([]);
  sup.end();
});

test("an update about a task ends with the moves it allows when the turn starts", async () => {
  const dir = await repo();
  const store = new TaskStore(dir);
  // The news was queued while T1 was working. What it allows is read when the turn starts.
  await store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned: ["a.ts"], sentBack: 1 });
  await seed(dir, { turns: [{ text: "hi" }], news: [{ text: "T1 is blocked.", task: "T1" }, { text: "Main is red." }, { text: "T9 went.", task: "T9" }] });
  const sup = supervisor();
  await start(dir, sup);
  await until(() => sup.prompts.length === 1);
  expect(sup.prompts[0]).toBe("[Orbit updates]\n- T1 is blocked. Moves: send_back, add_owned_paths, ask_user, waive, prioritise, drop_task, recreate_task. Send-backs left: 1.\n- Main is red.\n- T9 went.\n\nhi");
  sup.end();
});

test("with no orchestrator session, a fresh one gets what was saved, and a quit clears the file", async () => {
  const dir = await repo();
  await seed(dir, { turns: [{ text: "hello" }], news: [{ text: "T2 blocked" }], running: {} });
  const sup = supervisor();
  const r = await start(dir, sup);
  await until(() => sup.prompts.length === 1);
  expect(sup.starts.map((o) => o.role)).toEqual(["orchestrator"]);
  expect(sup.prompts).toEqual(["[Orbit updates]\n- T2 blocked\n\nhello"]);
  sup.end();
  await r.idle();
  r.stop();
  running.splice(0);
  expect(existsSync(file(dir))).toBe(false);
  expect(sup.isClosed()).toBe(true);
});

test("a restored wake-up with no news sends nothing and doesn't leave the chat busy", async () => {
  const dir = await repo();
  await seed(dir, { turns: [{}], news: [] });
  const sup = supervisor([orchestratorSession]);
  const r = await start(dir, sup);
  await until(() => saved(dir).turns.length === 0);
  expect(r.model.state.busy).toBe(false);
  expect(r.isIdle()).toBe(true);
  expect(sup.prompts).toEqual([]);
});

test("changed supervisor files are said in red, and nothing is said without any", async () => {
  const notices = async (changed: string[]) => {
    const sup = supervisor();
    sup.client.welcome.changed = changed;
    const r = await start(await repo(), sup);
    return r.model.state.items.filter((i) => i.kind === "notice");
  };
  expect(await notices([])).toEqual([]);
  expect(await notices(["bun.lock", "src/log.ts"])).toMatchObject([
    { kind: "notice", text: "Reloaded. The supervisor changed too (bun.lock, src/log.ts). Run /restart to use it.", tone: "bad" },
  ]);
});

test("a turn that hits the usage limit shows the orchestrator's warning", async () => {
  const dir = await repo();
  const r = await start(dir, undefined, async () => ({ images: true, async prompt() { throw new UsageLimitError("claude", "You've hit your 5-hour limit"); }, async cancel() {}, close() {} }));
  await r.say("hi");
  expect(JSON.stringify(r.model.state)).toContain("The orchestrator's usage limit is reached, so it can't answer until it resets. You've hit your 5-hour limit");
});

test("a thread line goes under the task's own stage, not always build", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const store = new TaskStore(dir);
  await store.save({ id: "T1", title: "a", stage: "merge", status: "needs-you", owned: ["a.ts"] });
  await store.write("T1", "spec.md", "# T\n\n## Acceptance criteria\n1. a");
  await r.engine.waive("T1", "1. a", "Not worth it");
  const line = r.model.state.threads.T1?.find((e) => e.kind === "move");
  expect(line).toMatchObject({ kind: "move", stage: "merge", text: 'The orchestrator waived "1. a": Not worth it' });
});

/** T34 waits on you with a message. Returns what a move adds to the chat, and the line its thread keeps under that message. */
async function waitingOnYou(extra: Partial<Parameters<TaskStore["save"]>[0]> = {}, autonomy?: "hands-off") {
  const dir = await repo();
  if (autonomy) await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy }));
  await $`git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.cwd(dir);
  // A new task needs an origin on GitHub. git rewrites it to this repo, so nothing leaves the machine.
  await $`git remote add origin https://github.com/o/r.git && git config url.${dir}.insteadOf https://github.com/o/r.git`.cwd(dir);
  // Saved before Orbit starts, so the message is the one Orbit posts for it. A task added later could be found by the start's resume, which posts another.
  const store = new TaskStore(dir);
  await store.save({ id: "T34", title: "a", stage: "build", status: "blocked", owned: ["a.ts"], ...extra,
    // An overrule's PR step runs git in the worktree, or where `bun test` was started without one.
    ...(extra.stage === "review" ? { worktree: dir } : {}) });
  await store.write("T34", "spec.md", "# T\n\n## Acceptance criteria\n1. a");
  if (extra.stage === "review") await store.write("T34", "review.json", JSON.stringify(["claude", "codex"].map((reviewer) => ({ reviewer, verdict: "changes", risk: "low", summary: "s", findings: [] }))));
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, agents: { start: async () => agent().session, orchestrator: async () => agent().session } });
  running.push(r);
  await r.ready;
  await until(() => r.model.waiting().some((m) => m.taskId === "T34"));
  const { id } = r.model.waiting().find((m) => m.taskId === "T34")!;
  const before = r.model.state.items.length;
  const chat = () => r.model.state.items.slice(before).flatMap((i) => (i.kind === "record" || i.kind === "notice" ? [i.text] : []));
  const answer = () => r.model.state.threads.T34?.flatMap((e) => (e.kind === "answer" && e.id === id ? [e.answer.text] : []));
  /** The thread's full lines about what was decided for you. */
  const decided = () => r.model.state.threads.T34?.flatMap((e) => (e.kind === "move" && e.text.startsWith("Decided for you") ? [e.text] : []));
  return { r, chat, answer, decided, dir };
}

test("a send-back shows one line in the chat, and the thread keeps the note", async () => {
  const { r, chat, answer } = await waitingOnYou();
  await r.engine.sendBack("T34", "Use tabs.\nThen run the tests.");
  expect(chat()).toEqual(["The orchestrator sent T34 back. A worker is starting."]);
  expect(answer()).toEqual(["the orchestrator sent back: Use tabs.\nThen run the tests."]);
});

test("a send-back says the worker is starting when a queue pass already under way started it", async () => {
  const { r, chat } = await waitingOnYou();
  const pump = r.engine.pump.bind(r.engine);
  // Puts another pass ahead of the send-back's own, after the task is saved as queued.
  spyOn(r.engine, "pump").mockImplementation((id) => { void pump(); return pump(id); });
  await r.engine.sendBack("T34", "Use tabs.");
  expect(chat()).toEqual(["The orchestrator sent T34 back. A worker is starting."]);
});

test("a send-back of a task that has to wait says what it waits for", async () => {
  const { r, chat, dir } = await waitingOnYou({ after: ["T1"] });
  await new TaskStore(dir).save({ id: "T1", title: "b", stage: "build", status: "blocked", owned: ["b.ts"] });
  await r.engine.sendBack("T34", "Use tabs.");
  expect(chat()).toEqual(["The orchestrator sent T34 back. It's queued: waiting for T1 to finish."]);
});

test("a send-back of a task that didn't start and has no waiting note says only that it's queued", async () => {
  const { r, chat } = await waitingOnYou();
  spyOn(r.engine, "pump").mockImplementation(async () => false);
  await r.engine.sendBack("T34", "Use tabs.");
  expect(chat()).toEqual(["The orchestrator sent T34 back. It's queued."]);
});

test("an overrule says so once in the chat, without the reason", async () => {
  const { r, chat, answer } = await waitingOnYou({ stage: "review", status: "needs-you" });
  // The other reviewer still wants changes, so the task stays where it is.
  await expect(r.engine.overrule("T34", "claude", "Wrong about tabs")).rejects.toThrow("codex still want changes");
  expect(chat().filter((l) => l.includes("orchestrator"))).toEqual(["The orchestrator overruled claude on T34."]);
  expect(chat().join()).not.toContain("Wrong about tabs");
  expect(answer()).toEqual(["the orchestrator overruled claude: Wrong about tabs"]);
});

test("a drop says so once in the chat, without the reason", async () => {
  const { r, chat, answer } = await waitingOnYou();
  await r.engine.dropTask("T34", "Not needed");
  expect(chat()).toEqual(["The orchestrator dropped T34."]);
  expect(answer()).toEqual(["the orchestrator dropped: Not needed"]);
});

test("a recreate says so once in the chat, without the reason", async () => {
  const { r, chat, answer } = await waitingOnYou();
  await r.engine.recreateTask("T34", "Stale branch");
  expect(chat().filter((l) => l.includes("T34"))).toEqual(["The orchestrator recreated T34 as T35."]);
  expect(chat().join()).not.toContain("Stale branch");
  expect(answer()).toEqual(["the orchestrator dropped: recreated as T35: Stale branch"]);
});

test("added owned paths say so once in the chat, without the reason", async () => {
  const { r, chat, answer } = await waitingOnYou();
  await r.engine.addOwnedPaths("T34", ["b.ts"], "It needs b");
  expect(chat()).toEqual(["The orchestrator added owned paths to T34."]);
  expect(answer()).toEqual(["the orchestrator added owned paths b.ts: It needs b"]);
});

test("at hands-off, each decision is one short line in the chat, and the thread has it in full", async () => {
  const note = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the note.`).join("\n");
  type Case = [move: (r: Runtime) => unknown, chat: string, thread: string, extra?: Parameters<typeof waitingOnYou>[0]];
  const cases: Case[] = [
    [(r) => r.engine.sendBack("T34", note), "The orchestrator sent T34 back. A worker is starting.", `Decided for you: Sent it back to the worker with the note: ${note}`],
    [(r) => r.engine.addOwnedPaths("T34", ["b.ts"], "It needs b"), "The orchestrator added owned paths to T34.", "Decided for you: Added owned paths b.ts. Reason: It needs b"],
    [(r) => r.engine.waive("T34", "1. a", "Not worth it"), "The orchestrator waived one of T34's criteria.", 'Decided for you: Waived "1. a". Reason: Not worth it'],
    [(r) => r.engine.dropTask("T34", "Not needed"), "The orchestrator dropped T34.", "Decided for you: Dropped the task. Reason: Not needed"],
    // The other reviewer still wants changes, so the task stays where it is.
    [(r) => expect(r.engine.overrule("T34", "claude", "Wrong about tabs")).rejects.toThrow("codex still want changes"), "The orchestrator overruled claude on T34.", "Decided for you: Overruled claude. Reason: Wrong about tabs", { stage: "review", status: "needs-you" }],
  ];
  for (const [move, line, full, extra] of cases) {
    const { r, chat, decided } = await waitingOnYou(extra, "hands-off");
    await move(r);
    expect(chat()).toEqual([line]);
    expect(decided()).toEqual([full]);
    // The waiting card's answer is in the thread too, and doesn't repeat the note.
    if (full.includes(note)) expect(JSON.stringify(r.model.state.threads.T34).split(JSON.stringify(note).slice(1, -1))).toHaveLength(2);
  }
});

test("a move is decided for you by the level in the home Orbit was given, as it is when the move is made", async () => {
  // The machine's own home says otherwise, so reading it would record nothing.
  const own = await mkdtemp(join(tmpdir(), "orbit-own-home-"));
  await Bun.write(join(own, ".config/orbit/config.json"), JSON.stringify({ autonomy: "hands-on" }));
  const was = process.env.HOME;
  process.env.HOME = own;
  onTestFinished(() => { process.env.HOME = was; });
  const { r, decided, dir } = await waitingOnYou();
  // Written after launch. The runtime's home is dir.
  await Bun.write(join(dir, ".config/orbit/config.json"), JSON.stringify({ autonomy: "hands-off" }));
  await r.engine.dropTask("T34", "Not needed");
  expect(decided()).toEqual(["Decided for you: Dropped the task. Reason: Not needed"]);
});

/** Runs a first Orbit with a turn in hand, with something of every kind in the chat, and reloads it. late arrives after reload(). */
async function reloadedChat(dir: string) {
  const first = supervisor();
  const a = await start(dir, first);
  a.model.shell("ls", "a.ts", 0);
  void a.say("hello");
  await until(() => first.prompts.length === 1);
  first.event({ kind: "text", text: "Looking. " });
  first.event({ kind: "tool", id: "a", title: "Read", status: "in_progress" });
  a.model.record("yes", "You approved T1's spec");
  a.model.warn("Careful");
  a.model.notice("Reloading. Agents keep working.");
  await a.reload();
  first.event({ kind: "text", text: "Nearly. " });
  a.stop();
  running.splice(0);
  first.event({ kind: "tool", id: "a", title: "Read", status: "completed" });
  return JSON.parse(JSON.stringify(a.model.state.items)) as Runtime["model"]["state"]["items"];
}
const chatFile = (dir: string) => JSON.parse(readFileSync(join(dir, ".orbit/state/chat.json"), "utf8"));
const items = (r: Runtime) => JSON.parse(JSON.stringify(r.model.state.items));
/** What the supervisor replays of that turn: all of it, the delivered part marked seen, then what came while Orbit was down. */
const replayed: ClientEvent[] = [
  { kind: "text", text: "Looking. ", seen: true },
  { kind: "tool", id: "a", title: "Read", status: "in_progress", seen: true },
  { kind: "text", text: "Nearly. ", seen: true },
  { kind: "tool", id: "a", title: "Read", status: "completed", seen: true },
  { kind: "text", text: "Found it." },
];

test("the chat comes back after a reload during a turn, with nothing shown twice", async () => {
  const dir = await repo();
  const before = await reloadedChat(dir);
  expect(before.map((i) => i.kind)).toEqual(["shell", "you", "orchestrator", "tool", "record", "warning", "notice", "orchestrator"]);
  expect(chatFile(dir)).toMatchObject({ session: "new", items: before });

  const second = supervisor([{ ...orchestratorSession, session: "new", turn: "t1" }], replayed);
  second.client.welcome.changed = ["src/log.ts"];
  const b = await start(dir, second);
  // The start's own notice follows the restored chat. Only the text that's new is added, to the reply still in hand.
  expect(items(b).slice(0, before.length)).toEqual([...before.slice(0, -1), { ...before.at(-1), text: "Nearly. Found it." }]);
  expect(items(b).slice(before.length)).toMatchObject([{ kind: "notice", tone: "bad" }]);
  // The turn in hand keeps its number, and the next one gets its own.
  second.event({ kind: "tool", id: "b", title: "Grep", status: "completed" });
  second.turnEnd("t1");
  await b.idle();
  void b.say("more");
  await until(() => second.prompts.length === 1);
  second.event({ kind: "tool", id: "c", title: "Edit", status: "completed" });
  const turns = new Map(b.model.state.items.flatMap((i) => (i.kind === "tool" ? [[i.id, i.turn] as const] : [])));
  expect(turns.get("b")).toBe(turns.get("a"));
  expect(turns.get("c")).toBe(turns.get("a")! + 1);
});

test("the image count comes back with the chat, and starts again with a chat that doesn't", async () => {
  const dir = await repo();
  await reloadedChat(dir);
  const file = join(dir, ".orbit/state/chat.json");
  writeFileSync(file, JSON.stringify({ ...chatFile(dir), images: 7 }));
  const kept = await start(dir, supervisor([{ ...orchestratorSession, session: "new", turn: "t1" }], replayed));
  expect(kept.model.chat().images).toBe(7);
  expect(kept.model.nextImage()).toBe(8);
  kept.stop();
  writeFileSync(file, JSON.stringify({ ...chatFile(dir), session: "other", images: 7 }));
  const fresh = await start(dir, supervisor());
  expect(fresh.model.nextImage()).toBe(1);
});

test("a saved chat isn't shown to a new orchestrator session, which replaces it", async () => {
  const dir = await repo();
  await reloadedChat(dir);
  const r = await start(dir, supervisor());
  expect(r.model.state.items).toEqual([]);
  expect(chatFile(dir)).toMatchObject({ session: "new", items: [] });
});

test("a saved chat of another session than the one kept isn't shown", async () => {
  const dir = await repo();
  await reloadedChat(dir);
  const r = await start(dir, supervisor([orchestratorSession]));
  expect(r.model.state.items.filter((i) => i.kind !== "notice")).toEqual([]);
});

test("a saved chat isn't shown when the kept session can't be adopted", async () => {
  const dir = await repo();
  await reloadedChat(dir);
  const sup = supervisor([{ ...orchestratorSession, session: "new" }]);
  sup.client.setMeta = async () => { throw new Error("gone"); };
  const r = await start(dir, sup);
  expect(sup.starts.length).toBe(1);
  expect(r.model.state.items).toEqual([]);
});

const printFile = (dir: string) => join(dir, ".orbit/state/orchestrator-fingerprint.json");
const print = (dir: string) => JSON.parse(readFileSync(printFile(dir), "utf8"));
const offered = (r: Runtime) => r.model.state.items.filter((i) => i.kind === "notice" && i.text.includes("/new"));
const kept: SessionInfo = { ...orchestratorSession, session: "new" };

/** Starts a session, then reloads onto it, with what was saved changed by edit. */
async function adopted(edit: (dir: string) => unknown = () => {}) {
  const dir = await repo();
  const a = await start(dir, supervisor());
  await a.reload();
  a.stop();
  running.splice(0);
  await edit(dir);
  const sup = supervisor([kept]);
  return { dir, sup, r: await start(dir, sup) };
}
const outdated = (dir: string) => Bun.write(printFile(dir), JSON.stringify({ session: "new", fingerprint: "old" }));

test("a kept session whose prompt or tools changed gets one notice that points to /new", async () => {
  const { r, sup } = await adopted(outdated);
  expect(offered(r)).toMatchObject([{ text: "The orchestrator's prompt or tools changed, but its session still has the old ones. /new starts a fresh conversation." }]);
  expect(sup.starts).toEqual([]);
});

test("a changed prompt is noticed after a reload", async () => {
  const { r } = await adopted((dir) => Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ orchestrator: { instructions: "Be brief." } })));
  expect(offered(r)).toHaveLength(1);
});

test("a kept session that's current, or has no fingerprint of its own, gets no notice", async () => {
  expect(offered((await adopted()).r)).toEqual([]);
  expect(offered((await adopted((dir) => rm(printFile(dir)))).r)).toEqual([]);
  expect(offered((await adopted((dir) => Bun.write(printFile(dir), JSON.stringify({ session: "other", fingerprint: "old" })))).r)).toEqual([]);
});

test("the fingerprint changes with a tool's name, description or schema alone", async () => {
  const dir = await repo();
  const server = createServer({} as never, new TaskStore(dir));
  const { result } = (await server.respond({ id: 1, method: "tools/list" })) as { result: { tools: { name: string; description: string; inputSchema: { required: string[] } }[] } };
  const [first, ...rest] = result.tools;
  const same = fingerprint("prompt", result.tools);
  expect(fingerprint("prompt", structuredClone(result.tools))).toBe(same);
  for (const changed of [{ name: "other" }, { description: "other" }, { inputSchema: { ...first!.inputSchema, required: [] } }])
    expect(fingerprint("prompt", [{ ...first!, ...changed }, ...rest])).not.toBe(same);
});

test("/new and /clear clear the context count, and a refused one keeps it", async () => {
  const sup = supervisor();
  const r = await start(await repo(), sup);
  const count = () => [r.model.state.tokens, r.model.state.context];
  for (const name of ["new", "clear"] as const) {
    void r.say("hello");
    await until(() => r.model.state.busy && sup.prompts.length > 0);
    sup.event({ kind: "usage", used: 500_000, size: 1_000_000 });
    r.newCommand(name);
    expect(count()).toEqual([500_000, 50]);
    sup.end();
    await r.idle();
    r.model.setRun(900, 1000);
    r.newCommand(name);
    expect(count()).toEqual([0, undefined]);
    expect(r.model.state.run).toEqual({ tokens: 900, budget: 1000 });
    await r.ready;
    sup.prompts.length = 0;
  }
  sup.event({ kind: "usage", used: 20_000, size: 1_000_000 });
  expect(count()).toEqual([20_000, 2]);
});

test("/new starts the image count again at 1", async () => {
  const { r } = await adopted(outdated);
  r.model.nextImage();
  r.model.nextImage();
  r.newCommand();
  await r.ready;
  expect(r.model.chat().images).toBe(0);
  expect(r.model.nextImage()).toBe(1);
  r.stop();
  running.splice(0);
});

test("/new closes the kept session, starts a fresh one and saves its fingerprint", async () => {
  const { dir, r, sup } = await adopted(outdated);
  r.newCommand();
  await r.ready;
  expect(sup.isClosed()).toBe(true);
  expect(sup.starts.map((o) => o.role)).toEqual(["orchestrator"]);
  expect(print(dir)).toMatchObject({ session: "new" });
  expect(print(dir).fingerprint).not.toBe("old");
  await r.reload();
  r.stop();
  running.splice(0);
  // /new emptied the chat, so the restored chat has no notice.
  expect(offered(await start(dir, supervisor([kept])))).toHaveLength(0);
});

test("/new is refused while the orchestrator is busy, while reloading and in the demo", async () => {
  const dir = await repo();
  const sup = supervisor();
  const r = await start(dir, sup);
  const last = () => r.model.state.items.at(-1);
  void r.say("hello");
  await until(() => sup.prompts.length === 1);
  r.newCommand();
  expect(last()).toMatchObject({ kind: "notice", tone: "bad", text: expect.stringContaining("busy") });
  sup.end();
  await r.idle();
  await r.reload();
  r.newCommand();
  expect(last()).toMatchObject({ kind: "notice", tone: "bad", text: expect.stringContaining("reloading") });
  await r.ready;
  expect(sup.starts).toHaveLength(1);
  expect(sup.isClosed()).toBe(false);

  const a = agent();
  let started = 0;
  const demo = await startRuntime({ cwd: await repo(), demo: true, home: dir, agents: { orchestrator: async () => (started++, a.session) } });
  running.push(demo);
  demo.newCommand();
  await demo.ready;
  expect(demo.model.state.items.at(-1)).toMatchObject({ kind: "notice", tone: "bad", text: "The demo can't start a new conversation." });
  expect(started).toBe(1);
  expect(a.isClosed()).toBe(false);
});

const questions = (r: Runtime) => r.model.state.items.filter((i) => i.kind === "question");

test("a plan question survives a restart, and your next chat message answers it as one turn", async () => {
  const dir = await repo();
  const first = await start(dir, undefined, async () => agent().session);
  first.engine.askPlan("One PR or two?", ["one", "two"]);
  expect(first.model.state.plan?.text).toBe("One PR or two?\na) one\nb) two");
  expect(questions(first)).toHaveLength(1);
  first.stop();

  const a = agent();
  let event: (e: ClientEvent) => void = () => {};
  const r = await start(dir, undefined, async (o) => { event = o.onEvent; return a.session; });
  await until(() => r.model.state.plan);
  expect(questions(r)).toHaveLength(1);
  const said = r.say("b, but keep the old flag");
  expect(r.model.state.plan).toBeUndefined();
  expect(new TaskStore(dir).planQuestion()).toBeUndefined();
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toStartWith("[The user answered your plan question]\nb, but keep the old flag\n\n");
  expect(a.prompts[0]).toContain("One PR or two?\na) one\nb) two");
  event({ kind: "text", text: "Two it is." });
  a.end();
  expect(await said).toBe("Two it is.");
  expect(chat(r)).toEqual(["Two it is."]);
  expect(r.model.state.items.some((i) => i.kind === "you" && i.text === "b, but keep the old flag")).toBe(true);
  expect(existsSync(join(dir, ".orbit/state/tasks"))).toBe(false);

  // With none open, a message is an ordinary one.
  void r.say("a");
  await until(() => a.prompts.length === 2);
  expect(a.prompts[1]).toBe("a");
  a.end();
});

test("an agent's slash command runs as usual while a plan question is open", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  r.model.setCommands([{ name: "compact", desc: "" }]);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  void r.say("/compact");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toBe("/compact");
  expect(r.model.state.plan).toBeDefined();
  expect(new TaskStore(dir).planQuestion()).toBeDefined();
  a.end();
});

test("each way of naming an option answers the plan question", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  for (const answer of ["b", " B) ", "b) two", "b, but keep the old flag", "a) whatever", "Keep it as is", "yes", "NO"]) {
    r.engine.askPlan("Change it?", ["yes, change it", "no, not yet", "keep it as is"]);
    const n = a.prompts.length;
    const said = r.say(answer);
    expect(r.model.state.plan).toBeUndefined();
    await until(() => a.prompts.length > n);
    expect(a.prompts[n]).toStartWith(`[The user answered your plan question]\n${answer}\n`);
    a.end();
    await said;
  }
});

test("any other message leaves the plan question and its config change open, and tells the orchestrator", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const config = join(dir, ".orbit/config.json");
  const pending = join(dir, ".orbit/state/config-change.json");
  r.engine.askPlan("Change the config?", ["Yes, write it", "No, leave it"]);
  savePendingChange(dir, { file: ".orbit/config.json", content: "{}", question: r.model.state.plan!.id });
  for (const text of ["a new idea: add dark mode", "c", "b but", "yess", "it", "write it"]) {
    const n = a.prompts.length;
    const said = r.say(text);
    expect(r.model.state.plan).toBeDefined();
    expect(new TaskStore(dir).planQuestion()).toBeDefined();
    expect(existsSync(pending)).toBe(true);
    expect(existsSync(config)).toBe(false);
    expect(r.model.state.items.some((i) => i.kind === "you" && i.text === text)).toBe(true);
    await until(() => a.prompts.length > n);
    expect(a.prompts[n]).toStartWith(`${text}\n\n[Orbit] Your plan question is still open`);
    expect(a.prompts[n]).toContain("close_question");
    expect(a.prompts[n]).toContain("Change the config?\na) Yes, write it\nb) No, leave it");
    a.end();
    await said;
  }
  // The picker's words answer whatever they say.
  void r.say("add dark mode", undefined, true);
  expect(r.model.state.plan).toBeUndefined();
  expect(existsSync(pending)).toBe(false);
  expect(existsSync(config)).toBe(false);
});

test("a config change is written only by a yes, and an answer that adds more writes nothing", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const config = join(dir, ".orbit/config.json");
  for (const [answer, writes] of [["a, but change the budget too", false], ["a", true], ["a)", true], ["yes", true], ["Yes, write it", true]] as const) {
    rmSync(config, { force: true });
    r.engine.askPlan("Change the config?", ["Yes, write it", "No, leave it"]);
    savePendingChange(dir, { file: ".orbit/config.json", content: "{}", question: r.model.state.plan!.id });
    void r.say(answer);
    expect(r.model.state.plan).toBeUndefined();
    expect(existsSync(config)).toBe(writes);
  }
});

const DISMISSED = "The user dismissed your plan question without answering it.";

test("dismissing the plan question clears it and what waits on it, writes nothing, and tells only the next turn", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const outside = join(dir, "outside.txt");
  r.engine.askPlan("Change the config?", ["Yes, write it", "No, leave it"]);
  const question = r.model.state.plan!.id;
  savePendingChange(dir, { file: ".orbit/config.json", content: "{}", question });
  savePendingFiles(dir, { files: [{ path: outside, real: outside, before: null, content: "x" }], question });
  const before = r.model.state.items.length;
  r.dismissQuestion();
  expect(r.model.state.plan).toBeUndefined();
  expect(new TaskStore(dir).planQuestion()).toBeUndefined();
  for (const f of [".orbit/state/config-change.json", ".orbit/state/file-change.json", ".orbit/config.json", "outside.txt"]) expect(existsSync(join(dir, f))).toBe(false);
  expect(r.model.state.items.slice(before).map((i) => [i.kind, "text" in i && i.text])).toEqual([["notice", "You dismissed the plan question."]]);
  // A second one finds nothing open.
  r.dismissQuestion();
  expect(r.model.state.items.length).toBe(before + 1);
  await Bun.sleep(50);
  expect(a.prompts).toEqual([]);
  expect(r.model.state.busy).toBe(false);

  const one = r.say("hello");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toStartWith(`[Orbit updates]\n- ${DISMISSED}`);
  for (const part of ["neither a yes nor a no", "Don't ask it again unless they bring it up", "Change the config?\na) Yes, write it\nb) No, leave it"]) expect(a.prompts[0]).toContain(part);
  expect(a.prompts[0]).toEndWith("\n\nhello");
  a.end();
  await one;
  void r.say("again");
  await until(() => a.prompts.length === 2);
  expect(a.prompts[1]).toBe("again");
  a.end();
});

test("a dismissed plan question goes with the next wake-up, but a wake-up with no other news sends nothing", async () => {
  const dir = await repo();
  const sup = supervisor();
  const r = await start(dir, sup);
  void r.say("one");
  await until(() => sup.prompts.length === 1);
  // Two wake-ups for one turn's news: the first takes it all, so the second has only the dismissal.
  r.engine["on"].update?.("T1 stopped.", true);
  r.engine["on"].update?.("T2 stopped.", true);
  sup.end();
  await until(() => sup.prompts.length === 2);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  r.dismissQuestion();
  sup.end();
  await r.idle();
  expect(sup.prompts).toHaveLength(2);
  r.engine["on"].update?.("T3 stopped.", true);
  await until(() => sup.prompts.length === 3);
  expect(sup.prompts[2]).toContain(DISMISSED);
  expect(sup.prompts[2]).toContain("- T3 stopped.");
  sup.end();
});

test("a message queued with the plan question open doesn't say it's still open once you dismiss it", async () => {
  const sup = supervisor();
  const r = await start(await repo(), sup);
  void r.say("one");
  await until(() => sup.prompts.length === 1);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  void r.say("tell me more");
  r.dismissQuestion();
  sup.end();
  await until(() => sup.prompts.length === 2);
  expect(sup.prompts[1]).toContain(DISMISSED);
  expect(sup.prompts[1]).not.toContain("still open");
  expect(sup.prompts[1]).toEndWith("\n\ntell me more");
  sup.end();
});

test("a dismissed plan question stays closed after a reload or a restart, and the next message still tells of it", async () => {
  for (const how of ["reload", "restart"] as const) {
    const dir = await repo();
    const first = await start(dir, supervisor([orchestratorSession]));
    first.engine.askPlan("One PR or two?", ["one", "two"]);
    first.dismissQuestion();
    if (how === "reload") await first.reload();
    else {
      const asked = first.restart();
      expect("done" in asked && (await asked.done)).toBe(true);
    }
    first.stop();

    const next = supervisor([orchestratorSession]);
    const r = await start(dir, next);
    expect(r.model.state.plan).toBeUndefined();
    await Bun.sleep(50);
    expect(next.prompts).toEqual([]);
    void r.say("b");
    await until(() => next.prompts.length === 1);
    expect(next.prompts[0]).toContain(DISMISSED);
    expect(next.prompts[0]).toEndWith("\n\nb");
    next.end();
  }
});

test("closing the plan question draws one line with the reason", async () => {
  const dir = await repo();
  const r = await start(dir, undefined, async () => agent().session);
  r.engine.askPlan("One PR or two?", ["one", "two"]);
  r.engine.closePlan("You asked for\nsomething else.");
  expect(r.model.state.plan).toBeUndefined();
  expect(new TaskStore(dir).planQuestion()).toBeUndefined();
  expect(r.model.state.items.filter((i) => i.kind === "notice").map((i) => i.text)).toContain("The orchestrator closed its plan question: You asked for something else.");
  r.engine.askPlan("Another?", ["x", "y"]);
  expect(r.model.state.plan?.text).toStartWith("Another?");
});

test("after a reload the restored chat shows the plan question once, and the next message answers it", async () => {
  const dir = await repo();
  const first = await start(dir, supervisor([orchestratorSession]));
  first.engine.askPlan("One PR or two?", ["one", "two"]);
  await first.reload();
  first.stop();

  const next = supervisor([orchestratorSession]);
  const r = await start(dir, next);
  await until(() => r.model.state.plan);
  expect(questions(r)).toHaveLength(1);
  void r.say("b");
  expect(r.model.state.plan).toBeUndefined();
  await until(() => next.prompts.length === 1);
  expect(next.prompts[0]).toContain("[The user answered your plan question]\nb\n\n");
});

test("a plan question stays in the chat when the saved chat is dropped with its session", async () => {
  const dir = await repo();
  const first = await start(dir, supervisor([orchestratorSession]));
  first.engine.askPlan("One PR or two?", ["one", "two"]);
  await first.reload();
  first.stop();

  const sup = supervisor([orchestratorSession]);
  let fail = () => {};
  sup.client.setMeta = () => new Promise<void>((_, reject) => { fail = () => reject(new Error("gone")); });
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: sup.client });
  running.push(r);
  // The question is back before the session turns out to be gone.
  await until(() => r.model.state.plan);
  fail();
  await r.ready;
  expect(questions(r)).toHaveLength(1);
});

/** A runtime on a repo with a task stopped at build (no worktree, so no worker turn starts) and the orchestrator's prompts. */
async function replying(autonomy: string | undefined, task: Partial<import("../src/tasks/store.ts").Task> = {}, watchMs?: number) {
  const dir = await repo();
  if (autonomy) await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy }));
  await new TaskStore(dir).save({ id: "T1", title: "x", stage: "build", step: "build", status: "blocked", owned: ["a.txt"], ...task });
  const a = agent();
  const r = await start(dir, undefined, async () => a.session, watchMs);
  const said = join(dir, ".orbit/state/tasks/T1/worker-messages.json");
  return { dir, r, a, said };
}

test("at hands-on, a reply on a build stage goes to the worker, not the orchestrator", async () => {
  const { r, a, said } = await replying("hands-on");
  const routed = await r.userReply("T1", "Use tabs");
  expect(routed).toEqual({ to: "worker", sent: true, text: "" });
  // Saved before it's sent, and in the thread.
  expect(JSON.parse(readFileSync(said, "utf8"))[0]).toMatchObject({ text: "Use tabs" });
  expect(r.model.state.threads.T1?.some((e) => e.kind === "say" && e.from === "you" && e.text === "Use tabs")).toBe(true);
  await Bun.sleep(50);
  expect(a.prompts).toEqual([]);
  // The orchestrator reads it in its next updates, word for word, and wasn't woken.
  void r.say("anything new?");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain("[Orbit updates]");
  expect(a.prompts[0]).toContain("Use tabs");
});

test("a reply goes to the orchestrator at balanced and hands-off, and when no autonomy is set", async () => {
  for (const level of ["balanced", "hands-off", undefined]) {
    const { r, a, said } = await replying(level);
    const routed = r.userReply("T1", "hello");
    await until(() => a.prompts.length === 1);
    expect(a.prompts[0]).toContain("hello");
    expect(existsSync(said)).toBe(false);
    a.end();
    expect((await routed).to).toBe("orchestrator");
  }
});

test("at hands-on, a reply at a non-build stage goes to the orchestrator", async () => {
  const { r, a, said } = await replying("hands-on", { stage: "review", step: "review", status: "needs-you" });
  const routed = r.userReply("T1", "hello");
  await until(() => a.prompts.length === 1);
  expect(existsSync(said)).toBe(false);
  a.end();
  expect((await routed).to).toBe("orchestrator");
});

test("at hands-on, an open orchestrator question is still answered to the orchestrator", async () => {
  const { r, a, said } = await replying("hands-on");
  r.model.message({ id: "T1-question-1", taskId: "T1", stage: "build", from: "Orchestrator", title: "Which?", summary: "a or b" });
  const routed = r.userReply("T1", "a");
  await until(() => a.prompts.length === 1);
  expect(existsSync(said)).toBe(false);
  a.end();
  expect((await routed).to).toBe("orchestrator");
});

test("a restart waits for the orchestrator's turn, refuses messages, and asks again quietly", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  void r.say("one");
  await until(() => a.prompts.length === 1);
  const asked = r.restart();
  if (!("done" in asked)) throw new Error("expected a wait");
  expect(asked.waitingFor).toBe(1);
  const notices = () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  expect(notices()).toContain("Restarting once 1 agent finishes its turn. Nothing new starts.");
  expect(r.restart()).toEqual({ already: true });
  await r.say("two");
  expect(notices().some((t) => t.includes("Orbit is restarting, so the orchestrator didn't get that"))).toBe(true);
  expect(notices().filter((t) => t.startsWith("Restarting")).length).toBe(1);
  let done: boolean | undefined;
  void asked.done.then((d) => (done = d));
  await Bun.sleep(100);
  expect(done).toBeUndefined();
  a.end();
  await until(() => done !== undefined);
  expect(done).toBe(true);
  expect(notices()).toContain("Restarting.");
  expect(a.prompts).toEqual(["one"]);
});

test("a restart with no running turns is ready at once", async () => {
  const dir = await repo();
  const r = await start(dir, undefined, async () => agent().session);
  const asked = r.restart();
  if (!("done" in asked)) throw new Error("expected a wait");
  expect(await asked.done).toBe(true);
  expect(r.model.state.items.some((i) => i.kind === "notice" && i.text.includes("Restarting once"))).toBe(false);
});

test("cancelling a restart lets a held turn go, and says so; with none waiting it says there's nothing", async () => {
  const dir = await repo();
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const notices = () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  expect(r.cancelRestart()).toBe(false);
  expect(notices()).toContain("No restart is waiting, so there's nothing to cancel.");
  void r.say("one");
  await until(() => a.prompts.length === 1);
  const asked = r.restart();
  if (!("done" in asked)) throw new Error("expected a wait");
  expect(r.cancelRestart()).toBe(true);
  expect(await asked.done).toBe(false);
  expect(r.restarting).toBe(false);
  expect(notices()).toContain("Restart cancelled. Work carries on.");
  a.end();
  void r.say("two");
  await until(() => a.prompts.length === 2);
});

test("after a full restart the orchestrator's saved session is resumed, and its chat shows", async () => {
  const dir = await repo();
  const first = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, first);
  expect(first.starts[0]!.resume).toBeUndefined();
  a.model.notice("Before the restart.");
  await a.reload();
  a.stop();
  running.splice(0);
  expect(JSON.parse(readFileSync(join(dir, ".orbit/state/orchestrator-session.json"), "utf8"))).toMatchObject({ sessionId: "acp-1" });
  expect(chatFile(dir)).toMatchObject({ acp: "acp-1" });

  // The supervisor went too: no session is kept.
  const second = supervisor([], [], { id: "acp-2" });
  const b = await start(dir, second);
  expect(second.starts[0]!.resume).toBe("acp-1");
  expect(items(b).some((i: { kind: string; text?: string }) => i.kind === "notice" && i.text === "Before the restart.")).toBe(true);
  expect(items(b).some((i: { kind: string; text?: string }) => i.text?.includes("Couldn't resume"))).toBe(false);
});

test("an orchestrator session that can't be resumed starts fresh, with a line in the chat", async () => {
  const dir = await repo();
  const first = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, first);
  a.model.notice("Before the restart.");
  await a.reload();
  a.stop();
  running.splice(0);

  const second = supervisor([], [], { id: "acp-2", fails: "session not found" });
  const b = await start(dir, second);
  expect(second.starts[0]!.resume).toBe("acp-1");
  const texts = items(b).map((i: { text?: string }) => i.text);
  expect(texts).toContain("Couldn't resume the orchestrator's session: session not found. Started a fresh one.");
  // The old chat stays readable above the notice, though its session is gone.
  expect(texts.indexOf("Before the restart.")).toBeGreaterThanOrEqual(0);
  expect(texts.indexOf("Before the restart.")).toBeLessThan(texts.indexOf("Couldn't resume the orchestrator's session: session not found. Started a fresh one."));
  expect(JSON.parse(readFileSync(join(dir, ".orbit/state/orchestrator-session.json"), "utf8"))).toMatchObject({ sessionId: "acp-2" });
});

test("a rejoin after a reload saves the held session's ID and the chat's link to it, so a full restart resumes it", async () => {
  const dir = await repo();
  const first = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, first);
  a.model.notice("Before the reload.");
  await a.reload();
  a.stop();
  running.splice(0);

  // The supervisor kept the session, so the new runtime starts none. Its welcome carries the agent's ID.
  const second = supervisor([{ ...orchestratorSession, session: "new", sessionId: "acp-1" }]);
  const b = await start(dir, second);
  expect(second.starts).toEqual([]);
  b.model.notice("After the reload.");
  await b.reload();
  b.stop();
  running.splice(0);
  expect(JSON.parse(readFileSync(join(dir, ".orbit/state/orchestrator-session.json"), "utf8"))).toMatchObject({ sessionId: "acp-1" });
  expect(chatFile(dir)).toMatchObject({ session: "new", acp: "acp-1" });

  const third = supervisor([], [], { id: "acp-3" });
  const c = await start(dir, third);
  expect(third.starts[0]!.resume).toBe("acp-1");
  const texts = items(c).map((i: { text?: string }) => i.text);
  expect(texts).toContain("Before the reload.");
  expect(texts).toContain("After the reload.");
});

test("when the saved session ID disagrees with the one the chat was with, the chat's is resumed", async () => {
  const dir = await repo();
  const first = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, first);
  a.model.notice("Before the restart.");
  await a.reload();
  a.stop();
  running.splice(0);
  // Something saved an ID the chat never talked to.
  writeFileSync(join(dir, ".orbit/state/orchestrator-session.json"), JSON.stringify({ sessionId: "wrong-id", agent: "claude" }));

  const second = supervisor([], [], { id: "acp-2" });
  const b = await start(dir, second);
  expect(second.starts[0]!.resume).toBe("acp-1");
  expect(items(b).some((i: { text?: string }) => i.text === "Before the restart.")).toBe(true);
});

test("/new forgets the saved session, so a restart doesn't resume the old conversation", async () => {
  const dir = await repo();
  const sup = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, sup);
  const saved = join(dir, ".orbit/state/orchestrator-session.json");
  expect(existsSync(saved)).toBe(true);
  // The new session fails to start, so nothing writes the file again.
  sup.client.start = async () => { throw new Error("no agent"); };
  a.newCommand();
  await a.ready;
  expect(existsSync(saved)).toBe(false);
});

test("/clear does what /new does, and a refusal names /clear", async () => {
  const acp = { id: "acp-1" };
  const sup = supervisor([], [], acp);
  const r = await start(await repo(), sup);
  void r.say("hello one");
  await until(() => sup.prompts.length === 1);
  r.newCommand("clear");
  expect(r.model.state.items.at(-1)).toMatchObject({ kind: "notice", tone: "bad", text: expect.stringContaining("busy") });
  sup.end();
  await r.idle();
  acp.id = "acp-2";
  r.newCommand("clear");
  await r.ready;
  expect(sup.starts).toHaveLength(2);
  expect(r.model.state.items).toEqual([]);
  r.resumeCommand();
  expect(picker(r)!.chats.map((c) => c.first)).toEqual(["hello one"]);
  await r.reload();
  r.newCommand("clear");
  expect(r.model.state.items.at(-1)).toMatchObject({ text: "Orbit is reloading. Run /clear once it's back." });
});

/** A runtime with a first conversation "hello one" saved under acp-1, then /new into acp-2 with "hello two". */
async function twoChats() {
  const dir = await repo();
  const acp = { id: "acp-1", fails: undefined as string | undefined };
  const sup = supervisor([], [], acp);
  const r = await start(dir, sup);
  void r.say("hello one");
  await until(() => sup.prompts.length === 1);
  sup.end();
  await r.idle();
  acp.id = "acp-2";
  r.newCommand();
  await r.ready;
  return { dir, acp, sup, r };
}
const texts = (r: Runtime) => items(r).map((i: { text?: string }) => i.text);

const picker = (r: Runtime) => r.model.state.resumePicker;

test("/new empties the chat, and the chat it left is in the /resume picker, without a notice", async () => {
  const { r, sup } = await twoChats();
  // No items at all, so the TUI shows the logo.
  expect(r.model.state.items).toEqual([]);
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  sup.end();
  await r.idle();
  const before = items(r).length;
  r.resumeCommand();
  // The conversation you're in isn't listed.
  expect(picker(r)!.chats.map((c) => c.first)).toEqual(["hello one"]);
  expect(items(r).length).toBe(before);
});

test("/resume with no past conversations opens an empty picker", async () => {
  const r = await start(await repo(), supervisor([], [], { id: "acp-1" }));
  r.resumeCommand();
  expect(picker(r)).toEqual({ chats: [], row: 0 });
});

test("resuming a session shows that chat and resumes that agent session", async () => {
  const { dir, sup, r } = await twoChats();
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  sup.end();
  await r.idle();
  r.resumeSession("acp-1");
  await r.ready;
  expect(sup.starts.at(-1)!.resume).toBe("acp-1");
  expect(texts(r)).toContain("hello one");
  expect(texts(r)).not.toContain("hello two");
  expect(JSON.parse(readFileSync(join(dir, ".orbit/state/orchestrator-session.json"), "utf8"))).toMatchObject({ sessionId: "acp-1" });
  expect(chatFile(dir)).toMatchObject({ acp: "acp-1" });
  // The chat left behind is in the picker now.
  r.resumeCommand();
  expect(picker(r)!.chats.map((c) => c.first)).toEqual(["hello two"]);
});

test("/resume clears the context count until the resumed session reports, and a refused one keeps it", async () => {
  const { sup, r } = await twoChats();
  const count = () => [r.model.state.tokens, r.model.state.context];
  sup.event({ kind: "usage", used: 500_000, size: 1_000_000 });
  r.model.setRun(900, 1000);
  r.resumeSession("nope");
  expect(count()).toEqual([500_000, 50]);
  r.resumeSession("acp-1");
  expect(count()).toEqual([0, undefined]);
  await r.ready;
  expect(count()).toEqual([0, undefined]);
  expect(r.model.state.run).toEqual({ tokens: 900, budget: 1000 });
  sup.event({ kind: "usage", used: 20_000, size: 1_000_000 });
  expect(count()).toEqual([20_000, 2]);
});

test("resuming an unknown session says so and changes nothing", async () => {
  const { sup, r } = await twoChats();
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  sup.end();
  await r.idle();
  const before = sup.starts.length;
  r.resumeSession("nope");
  expect(r.model.state.items.at(-1)).toMatchObject({ kind: "notice", tone: "bad", text: "That conversation is gone." });
  await r.ready;
  expect(sup.starts.length).toBe(before);
  expect(texts(r)).toContain("hello two");
});

test("a /resume that can't resume starts fresh with an empty chat", async () => {
  const { acp, sup, r } = await twoChats();
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  sup.end();
  await r.idle();
  acp.fails = "session not found";
  acp.id = "acp-3";
  r.resumeSession("acp-1");
  await r.ready;
  expect(texts(r)).toContain("Couldn't resume the orchestrator's session: session not found. Started a fresh one.");
  expect(texts(r)).not.toContain("hello one");
  expect(texts(r)).not.toContain("hello two");
  expect(r.model.state.items.some((i) => i.kind === "you")).toBe(false);
});

test("/resume is refused while busy, while reloading and in the demo, and no picker opens", async () => {
  const { sup, r } = await twoChats();
  const last = () => r.model.state.items.at(-1);
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  r.resumeCommand();
  expect(last()).toMatchObject({ kind: "notice", tone: "bad", text: expect.stringContaining("busy") });
  expect(picker(r)).toBeUndefined();
  sup.end();
  await r.idle();
  const starts = sup.starts.length;
  await r.reload();
  r.resumeCommand();
  expect(last()).toMatchObject({ kind: "notice", tone: "bad", text: expect.stringContaining("reloading") });
  expect(picker(r)).toBeUndefined();
  expect(sup.starts.length).toBe(starts);
  const demo = await startRuntime({ cwd: await repo(), demo: true, home: await repo(), agents: { orchestrator: async () => agent().session } });
  running.push(demo);
  demo.resumeCommand();
  expect(demo.model.state.items.at(-1)).toMatchObject({ kind: "notice", tone: "bad", text: "The demo can't resume a conversation." });
  expect(picker(demo)).toBeUndefined();
});

test("after /resume a full restart resumes that session and shows its chat", async () => {
  const { dir, sup, r } = await twoChats();
  void r.say("hello two");
  await until(() => sup.prompts.length === 2);
  sup.end();
  await r.idle();
  r.resumeSession("acp-1");
  await r.ready;
  await r.reload();
  r.stop();
  running.splice(0);
  const second = supervisor([], [], { id: "acp-9" });
  const b = await start(dir, second);
  expect(second.starts[0]!.resume).toBe("acp-1");
  expect(texts(b)).toContain("hello one");
});

/** An orchestrator whose prompts each report the context they leave behind, and that advertises commands. */
function compactAgent(dir: string, opts: { used: number[]; commands?: string[]; compactAtTokens?: number; failCompact?: boolean }) {
  const prompts: string[] = [];
  const used = [...opts.used];
  const start: StartAgent = async (o: SessionOptions) => {
    if (opts.commands) o.onEvent({ kind: "commands", commands: opts.commands.map((name) => ({ name, desc: "" })) });
    return {
      images: true,
      async prompt(text: string) {
        prompts.push(text);
        if (text === "/compact") o.onEvent({ kind: "text", text: "Compacting output" });
        if (text === "/compact" && opts.failCompact) throw new Error("compact failed");
        o.onEvent({ kind: "usage", used: used.shift() ?? 0, size: 1_000_000 });
      },
      async cancel() {}, close() {},
    } as never;
  };
  return { prompts, start, ready: Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ orchestrator: { compactAtTokens: opts.compactAtTokens ?? 100_000 } })) };
}
const notices = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));

test("a turn that ends above compactAtTokens is followed by one compact turn, shown as one quiet line", async () => {
  const dir = await repo();
  const a = compactAgent(dir, { used: [412_000, 20_000, 30_000], commands: ["compact"] });
  await a.ready;
  const r = await start(dir, undefined, a.start);
  await r.say("one");
  await until(() => notices(r).some((t) => t.includes("Compacted")));
  expect(a.prompts).toEqual(["one", "/compact"]);
  expect(notices(r)).toContain("Compacted the orchestrator's context (412k tokens).");
  expect(JSON.stringify(r.model.state.items)).not.toContain("Compacting output");
  // The compact turn left the context low, so the next turn queues none.
  await r.say("two");
  await Bun.sleep(50);
  expect(a.prompts).toEqual(["one", "/compact", NO_MEMORY + "two"]);
});

test("no compact turn at or below the limit, or when compactAtTokens is 0", async () => {
  for (const [used, compactAtTokens] of [[100_000, 100_000], [900_000, 0]] as [number, number][]) {
    const dir = await repo();
    const a = compactAgent(dir, { used: [used], commands: ["compact"], compactAtTokens });
    await a.ready;
    const r = await start(dir, undefined, a.start);
    await r.say("one");
    await Bun.sleep(50);
    expect(a.prompts).toEqual(["one"]);
    expect(notices(r)).toEqual([]);
  }
});

test("past the limit with no compact command, nothing is sent and the chat says so once", async () => {
  const dir = await repo();
  const a = compactAgent(dir, { used: [500_000, 600_000], commands: ["init"] });
  await a.ready;
  const r = await start(dir, undefined, a.start);
  await r.say("one");
  await r.say("two");
  expect(a.prompts).toEqual(["one", "two"]);
  expect(notices(r).filter((t) => t.includes("offers no compact command"))).toHaveLength(1);
  expect(notices(r)[0]).toContain("orchestrator.compactAtTokens to 0");
});

test("the orchestrator's prompt shows the spec template for small tasks, and leaves them out when the spec stage turns them off", async () => {
  const { fillOrchestratorPrompt } = await import("../src/runtime.ts");
  const { defaultSettings, defaultWorkflow, defaultSpecTemplate } = await import("../src/config/workflow.ts");
  const prompt = readFileSync(join(import.meta.dir, "../prompts/orchestrator.md"), "utf8");
  const cwd = await mkdtemp(join(tmpdir(), "orbit-rt-"));
  const on = await fillOrchestratorPrompt(prompt, cwd, defaultWorkflow, defaultSettings);
  expect(on).toContain("`small`");
  expect(on).toContain(defaultSpecTemplate.trim());
  expect(on).not.toContain("{{small-tasks}}");
  const off = await fillOrchestratorPrompt(prompt, cwd, { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, smallTasks: false } }, defaultSettings);
  expect(off).not.toContain("`small`");
  expect(off).not.toContain("{{small-tasks}}");
});

test("the orchestrator picks relevant skills only with pickSkillsForTasks on, and always passes on named ones", async () => {
  const { fillOrchestratorPrompt } = await import("../src/runtime.ts");
  const { defaultSettings, defaultWorkflow } = await import("../src/config/workflow.ts");
  const prompt = readFileSync(join(import.meta.dir, "../prompts/orchestrator.md"), "utf8");
  const cwd = await mkdtemp(join(tmpdir(), "orbit-rt-"));
  const fill = (pickSkillsForTasks?: boolean) => fillOrchestratorPrompt(prompt, cwd, defaultWorkflow, { ...defaultSettings, orchestrator: { ...defaultSettings.orchestrator, pickSkillsForTasks } });
  for (const off of [await fill(), await fill(false)]) {
    expect(off).toContain("Pass on every skill the user names");
    expect(off).toContain("Don't pick any yourself");
    expect(off).not.toContain("Pick one yourself");
    expect(off).not.toContain("{{relevant-skills}}");
  }
  const on = await fill(true);
  expect(on).toContain("Pass on every skill the user names");
  expect(on).toContain("Pick one yourself, unasked, only when it clearly fits");
  expect(on).not.toContain("Don't pick any yourself");
});

test("news of a dropped task wakes nobody, and rides in the next prompt after a message", async () => {
  const { dir, r, a } = await started("balanced");
  // Another task still runs, so the run isn't idle.
  await new TaskStore(dir).save({ id: "T2", title: "y", stage: "build", step: "build", status: "working", owned: ["b.txt"] });
  await r.engine.decide("T1-blocked-x0", "reject");
  await Bun.sleep(50);
  expect(a.prompts).toEqual([]);
  void r.say("what now?");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toMatch(/^\[Orbit updates\]\n- .*T1.*\n\nwhat now\?$/s);
  a.end();
});

test("a task that needs a decision wakes the orchestrator at once, and the queued drop news rides in that wake-up", async () => {
  const { dir, r, a } = await started("balanced");
  await new TaskStore(dir).save({ id: "T2", title: "y", stage: "build", step: "build", status: "working", owned: ["b.txt"] });
  await r.engine.decide("T1-blocked-x0", "reject");
  // The drop is judged while T2 still works, so it isn't news of an idle run. Judged after T2 stops, it would go out on its own.
  await until(() => pendingIdle(dir).length === 0);
  expect(a.prompts).toEqual([]);
  const t2 = (await new TaskStore(dir).load("T2"))!;
  await r.engine.moves.block(t2, "needs a call");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toMatch(/^\[Orbit updates\]\n- .*T1.*\n- T2 is blocked at build: needs a call/s);
  a.end();
});

test("a new task's skills land in its thread with the brief, and are there after a restart", async () => {
  const { r, dir } = await waitingOnYou({ skills: [{ name: "pdf", roles: ["reviewer"] }] });
  await Bun.write(join(dir, ".claude/skills/pdf/SKILL.md"), "x");
  await r.engine.recreateTask("T34", "Stale branch");
  const brief = { kind: "brief", skills: [{ name: "pdf", roles: ["reviewer"] }] };
  // A plain copy: the matcher can't compare the store's proxied arrays.
  const first = (x: Runtime) => JSON.parse(JSON.stringify(x.model.state.threads.T35![0]));
  expect(first(r)).toMatchObject(brief);
  const store = new TaskStore(dir);
  for (let i = 0; i < 400 && !(await store.threads()).T35?.length; i++) await Bun.sleep(5);
  running.splice(running.indexOf(r), 1);
  r.stop();
  const next = await start(dir, undefined, async () => agent().session);
  expect(first(next)).toMatchObject(brief);
});

test("the orchestrator gets all skills unless a skills entry names it", async () => {
  const seen: unknown[] = [];
  const grab = (dir: string) => start(dir, undefined, async (o) => { seen.push(o.skills); return agent().session; });
  const plain = await repo();
  await grab(plain);
  const named = await repo();
  mkdirSync(join(named, ".orbit"), { recursive: true });
  writeFileSync(join(named, ".orbit/config.json"), JSON.stringify({ skills: [{ name: "grilling", roles: ["orchestrator"] }, { name: "code-review", roles: ["reviewer"] }] }));
  await grab(named);
  expect(seen).toEqual(["all", ["grilling"]]);
});

// update_config: the orchestrator proposes a config file, and only the user's yes writes it (ADR 0034).
const WORKFLOW = ".orbit/workflow.yaml";
const CONFIG = ".orbit/config.json";
const GOOD_JSON = '{\n  "autonomy": "hands-off"\n}\n';
async function proposer(dir: string, r: Runtime) {
  const server = createServer(r.engine, new TaskStore(dir), "all", undefined, dir);
  let id = 0;
  return async (args: object) => (await server.respond({ id: ++id, method: "tools/call", params: { name: "update_config", arguments: args } }) as any).result;
}
const configAt = (dir: string, rel: string) => join(dir, rel);

test("update_config refuses a file outside the three, and a change that can't load, and asks nothing", async () => {
  const dir = await repo();
  const r = await start(dir, undefined, async () => agent().session);
  const propose = await proposer(dir, r);
  const other = await propose({ file: "src/x.ts", content: "x" });
  expect(other.isError).toBe(true);
  expect(existsSync(join(dir, "src/x.ts"))).toBe(false);

  const yaml = await propose({ file: WORKFLOW, content: "stages:\n  spec:\n    agent: nope\n" });
  expect(yaml.isError).toBe(true);
  expect(yaml.content[0].text).toContain("nope");
  const broken = await propose({ file: WORKFLOW, content: "stages: [unclosed" });
  expect(broken.isError).toBe(true);
  expect(broken.content[0].text).toContain("doesn't parse");

  const json = await propose({ file: CONFIG, content: '{ "autonomy": "reckless" }' });
  expect(json.isError).toBe(true);
  expect(json.content[0].text).toContain("autonomy");
  const budget = await propose({ file: CONFIG, content: '{ "budget": { "tokensPerTask": -1 } }' });
  expect(budget.isError).toBe(true);
  const bad = await propose({ file: CONFIG, content: "{ nope" });
  expect(bad.isError).toBe(true);

  expect(r.model.state.plan).toBeUndefined();
  expect(new TaskStore(dir).planQuestion()).toBeUndefined();
  expect(existsSync(configAt(dir, CONFIG))).toBe(false);
  expect(existsSync(configAt(dir, WORKFLOW))).toBe(false);
});

test("update_config opens a plan question with the diff, and writes nothing until yes", async () => {
  const dir = await repo();
  mkdirSync(join(dir, ".orbit"), { recursive: true });
  writeFileSync(configAt(dir, CONFIG), '{\n  "autonomy": "balanced"\n}\n');
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const propose = await proposer(dir, r);
  const res = await propose({ file: CONFIG, content: GOOD_JSON });
  expect(res.isError).toBeUndefined();
  const text = r.model.state.plan!.text;
  expect(text).toMatch(/\n```diff\n[\s\S]*\n```(\n|$)/);
  expect(text.match(/```/g)).toHaveLength(2);
  expect(text).toContain('-  "autonomy": "balanced"');
  expect(text).toContain('+  "autonomy": "hands-off"');
  expect(text).toContain(`a) ${"Yes, write it"}`);
  expect(text).toContain("b) No, leave it");
  expect(readFileSync(configAt(dir, CONFIG), "utf8")).toBe('{\n  "autonomy": "balanced"\n}\n');
  // One plan question at a time.
  expect((await propose({ file: CONFIG, content: '{ "autonomy": "hands-on" }' })).isError).toBe(true);

  void r.say("a");
  await until(() => a.prompts.length === 1);
  expect(readFileSync(configAt(dir, CONFIG), "utf8")).toBe(GOOD_JSON);
  expect(a.prompts[0]).toContain("[Orbit] Orbit wrote .orbit/config.json. It takes effect now");
  expect(r.model.state.items.some((i) => i.kind === "notice" && i.text.includes("takes effect now"))).toBe(true);
  expect(existsSync(join(dir, ".orbit/state/config-change.json"))).toBe(false);
  a.end();
});

test("update_config takes replacements, and a yes changes only that text", async () => {
  const dir = await repo();
  mkdirSync(join(dir, ".orbit"), { recursive: true });
  const before = '{ "autonomy":   "balanced",\r\n\t"budget": { "tokensPerTask": 5 } }';
  writeFileSync(configAt(dir, CONFIG), before);
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const propose = await proposer(dir, r);
  const change = (find: string, replace: string, file = CONFIG) => propose({ file, replacements: [{ find, replace }] });

  const refused: [Promise<any>, string][] = [
    [change("nope", "x"), `${CONFIG}: replacement 1 of 1 failed: its find is missing`],
    [change('"', "x"), `${CONFIG}: replacement 1 of 1 failed: its find is repeated`],
    // The result is checked as whole content is.
    [change('"balanced"', '"$&"'), "Orbit couldn't launch"],
    [change("a", "b", WORKFLOW), "Send content"],
    [propose({ file: CONFIG, content: GOOD_JSON, replacements: [{ find: "a", replace: "b" }] }), "not both"],
    [propose({ file: CONFIG }), "one of the two"],
  ];
  for (const [call, why] of refused) {
    const res = await call;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(why);
  }
  expect(r.model.state.plan).toBeUndefined();
  expect(existsSync(join(dir, ".orbit/state/config-change.json"))).toBe(false);

  expect((await change('"balanced"', '"hands-off"')).isError).toBeUndefined();
  expect(readFileSync(configAt(dir, CONFIG), "utf8")).toBe(before);
  void r.say("a");
  await until(() => a.prompts.length === 1);
  expect(readFileSync(configAt(dir, CONFIG), "utf8")).toBe(before.replace('"balanced"', '"hands-off"'));
  a.end();
});

test("update_config leaves the file alone on no, or on a written reply", async () => {
  for (const answer of ["b", "a, but change the budget too"]) {
    const dir = await repo();
    mkdirSync(join(dir, ".orbit"), { recursive: true });
    writeFileSync(configAt(dir, CONFIG), '{"autonomy":"balanced"}');
    const a = agent();
    const r = await start(dir, undefined, async () => a.session);
    await (await proposer(dir, r))({ file: CONFIG, content: GOOD_JSON });
    void r.say(answer);
    await until(() => a.prompts.length === 1);
    expect(readFileSync(configAt(dir, CONFIG), "utf8")).toBe('{"autonomy":"balanced"}');
    expect(a.prompts[0]).toContain("[Orbit] Orbit left .orbit/config.json as it was.");
    expect(existsSync(join(dir, ".orbit/state/config-change.json"))).toBe(false);
    a.end();
    r.stop();
  }
});

test("a pending config change survives a reload, and a yes writes it with the reload wording", async () => {
  const dir = await repo();
  const first = await start(dir, supervisor([orchestratorSession]));
  await (await proposer(dir, first))({ file: WORKFLOW, content: "done:\n  checkRetries: 3\n" });
  await first.reload();
  first.stop();

  const next = supervisor([orchestratorSession]);
  const r = await start(dir, next);
  await until(() => r.model.state.plan);
  void r.say("a");
  await until(() => next.prompts.length === 1);
  expect(readFileSync(configAt(dir, WORKFLOW), "utf8")).toBe("done:\n  checkRetries: 3\n");
  expect(next.prompts[0]).toContain("It takes effect after /reload or a restart.");
});

test("a /compact that rejects posts no Compacted line", async () => {
  const dir = await repo();
  const a = compactAgent(dir, { used: [412_000, 20_000], commands: ["compact"], failCompact: true });
  await a.ready;
  const r = await start(dir, undefined, a.start);
  await r.say("one");
  await until(() => a.prompts.includes("/compact"));
  await r.idle();
  expect(notices(r).some((t) => t.includes("Compacted"))).toBe(false);
  expect(JSON.stringify(r.model.state.items)).not.toContain("Compacting output");
  expect(r.model.state.busy).toBe(false);
});

/** A first Orbit over compactAtTokens whose first turn has ended, so its compact turn is in hand. */
async function compactInHand(dir: string, commands: string[]) {
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ orchestrator: { compactAtTokens: 100_000 } }));
  const first = supervisor();
  const a = await start(dir, first);
  first.event({ kind: "commands", commands: commands.map((name) => ({ name, desc: "" })) });
  void a.say("one");
  await until(() => first.prompts.length === 1);
  first.event({ kind: "usage", used: 500_000, size: 1_000_000 });
  first.end();
  return { first, a };
}

test("a reload during /compact keeps its text and tools out of the chat and leaves no stuck state", async () => {
  const dir = await repo();
  const { first, a } = await compactInHand(dir, ["compact"]);
  await until(() => first.prompts.length === 2);
  expect(first.prompts[1]).toBe("/compact");
  first.event({ kind: "text", text: "Compacting output" });
  first.event({ kind: "tool", id: "c", title: "Summarise", status: "in_progress" });
  expect(chat(a)).toEqual([]);
  await a.reload();
  expect(saved(dir).running).toMatchObject({ compact: true });
  expect(saved(dir).turns).toEqual([]);
  first.event({ kind: "text", text: " more" });
  a.stop();
  running.splice(0);
  const second = supervisor([{ ...orchestratorSession, session: "new", turn: "t1" }], [
    { kind: "text", text: "Compacting output", seen: true },
    { kind: "text", text: " later" },
    { kind: "tool", id: "d", title: "Summarise", status: "completed" },
  ]);
  const b = await start(dir, second);
  expect(b.model.state.busy).toBe(true);
  second.event({ kind: "text", text: " last" });
  second.turnEnd("t1");
  await b.idle();
  expect(b.model.state.busy).toBe(false);
  expect(JSON.stringify(b.model.state.items)).not.toMatch(/Compacting|later|last|Summarise/);
  expect(saved(dir)).toMatchObject({ turns: [] });
  // The next message runs as usual.
  void b.say("two");
  await until(() => second.prompts.length === 1);
  expect(second.prompts[0]).toBe(NO_MEMORY + "two");
});

test("the no-compact notice isn't shown again after a reload that adopts the same session", async () => {
  const dir = await repo();
  const { first, a } = await compactInHand(dir, ["init"]);
  await a.idle();
  expect(notices(a).filter((t) => t.includes("offers no compact command"))).toHaveLength(1);
  await a.reload();
  a.stop();
  running.splice(0);
  const second = supervisor([{ ...orchestratorSession, session: "new", commands: [{ name: "init", desc: "" }] }]);
  const b = await start(dir, second);
  const told = () => notices(b).filter((t) => t.includes("offers no compact command")).length;
  // The restored chat has the first one.
  expect(told()).toBe(1);
  void b.say("two");
  await until(() => second.prompts.length === 1);
  second.event({ kind: "usage", used: 600_000, size: 1_000_000 });
  second.end();
  await b.idle();
  expect(told()).toBe(1);
});

test("update_config's diff fence is longer than any backtick run in the diff, so a fence in the file can't close it", async () => {
  const dir = await repo();
  mkdirSync(join(dir, ".orbit"), { recursive: true });
  // Both versions hold a line that is a bare ``` fence, so it's an unchanged context line of the diff.
  const wf = (kind: string) => `lifecycle:\n  - kind: spec\n  - kind: build\n    instructions:\n      prompt: |\n        Example:\n        \`\`\`\n        x\n        \`\`\`\n        ${kind}\n  - kind: review\n  - kind: merge\n`;
  writeFileSync(configAt(dir, WORKFLOW), wf("one"));
  const a = agent();
  const r = await start(dir, undefined, async () => a.session);
  const res = await (await proposer(dir, r))({ file: WORKFLOW, content: wf("two") });
  expect(res.isError).toBeUndefined();
  const { mdBlocks } = await import("../src/tui/tools.ts");
  const blocks = mdBlocks(r.model.state.plan!.text);
  const code = blocks.filter((b) => b.kind === "code");
  expect(code).toHaveLength(1);
  expect(code[0]).toMatchObject({ lang: "diff" });
  expect((code[0] as { lines: string[] }).lines.some((l) => l.trim() === "```")).toBe(true);
  expect(r.model.state.plan!.text).toContain("````diff");
});

const remember = async (dir: string, text: string) => { await Bun.write(memoryPath(dir), text); };
/** Sends a message and ends its turn. Returns the prompt the agent got. */
async function ask(r: Runtime, sup: { prompts: string[]; end(): void }, text: string) {
  const at = sup.prompts.length;
  const said = r.say(text);
  await until(() => sup.prompts.length > at);
  sup.end();
  await said;
  return sup.prompts[at]!;
}
/** What Orbit reads back from a global file holding this, with no project memory. */
const everywhere = (text: string) => (text ? `For every repo (~/.config/orbit/memory.md):\n\n${text}` : "");
const given = (memory: string, text: string) => `${memoryUpdate(everywhere(memory))}\n\n${text}`;

test("a new session's instructions hold the memory as it is when the session starts", async () => {
  const dir = await repo();
  const sup = supervisor();
  const r = await start(dir, sup);
  expect(sup.starts[0]!.instructions).toContain("## Memory\n\nNothing is remembered.");
  await remember(dir, "- Use tabs\n");
  r.newCommand("clear");
  await r.ready;
  expect(sup.starts[1]!.instructions).toContain(`this project's wins.\n\n${everywhere("- Use tabs")}`);
  // It's in the instructions, so no turn repeats it.
  expect(await ask(r, sup, "one")).toBe("one");
  await remember(dir, "- Use spaces\n");
  r.newCommand();
  await r.ready;
  expect(sup.starts[2]!.instructions).toContain("- Use spaces");
});

test("both levels reach a new session, and a hand edit to the project's file reaches a live one once", async () => {
  const dir = await repo();
  await remember(dir, "- Use tabs\n");
  await Bun.write(projectMemoryPath(dir), "- Use spaces\n");
  const sup = supervisor();
  const r = await start(dir, sup);
  const project = (text: string) => `For this project (.orbit/memory.md):\n\n${text}\n\n${everywhere("- Use tabs")}`;
  expect(sup.starts[0]!.instructions).toContain(`this project's wins.\n\n${project("- Use spaces")}`);
  expect(await ask(r, sup, "one")).toBe("one");
  await Bun.write(projectMemoryPath(dir), "- Be brief\n");
  expect(await ask(r, sup, "two")).toBe(`${memoryUpdate(project("- Be brief"))}\n\ntwo`);
  expect(await ask(r, sup, "three")).toBe("three");
});

test("an empty memory file tells a new session of no preferences", async () => {
  const dir = await repo();
  await remember(dir, "");
  const sup = supervisor();
  await start(dir, sup);
  expect(sup.starts[0]!.instructions).toContain("Nothing is remembered.");
});

test("a live session gets the memory with its next ordinary turn when it changes, and then not again", async () => {
  const dir = await repo();
  const sup = supervisor();
  const r = await start(dir, sup);
  sup.event({ kind: "commands", commands: [{ name: "cost", desc: "" }] });
  expect(await ask(r, sup, "one")).toBe("one");
  await remember(dir, "- Use tabs\n");
  // A slash command goes exactly as typed, and the memory waits.
  expect(await ask(r, sup, "/cost")).toBe("/cost");
  expect(await ask(r, sup, "two")).toBe(given("- Use tabs", "two"));
  expect(await ask(r, sup, "three")).toBe("three");
  await remember(dir, "");
  expect(await ask(r, sup, "four")).toBe(given("", "four"));
  expect(await ask(r, sup, "five")).toBe("five");
});

test("the next ordinary turn after a /compact gets the memory again", async () => {
  const dir = await repo();
  await remember(dir, "- Use tabs\n");
  const sup = supervisor();
  const r = await start(dir, sup);
  sup.event({ kind: "commands", commands: [{ name: "compact", desc: "" }] });
  expect(await ask(r, sup, "one")).toBe("one");
  expect(await ask(r, sup, "/compact")).toBe("/compact");
  expect(await ask(r, sup, "two")).toBe(given("- Use tabs", "two"));
  expect(await ask(r, sup, "three")).toBe("three");
});

test("the next ordinary turn after a reload or a resume gets the memory, and a memory change alone gets no notice", async () => {
  const dir = await repo();
  const first = supervisor([], [], { id: "acp-1" });
  const a = await start(dir, first);
  await a.reload();
  a.stop();
  running.splice(0);
  await remember(dir, "- Use tabs\n");

  const second = supervisor([kept]);
  const b = await start(dir, second);
  expect(offered(b)).toEqual([]);
  expect(await ask(b, second, "one")).toBe(given("- Use tabs", "one"));
  expect(await ask(b, second, "two")).toBe("two");
  await b.reload();
  b.stop();
  running.splice(0);

  const third = supervisor([], [], { id: "acp-2" });
  const c = await start(dir, third);
  expect(third.starts[0]!.resume).toBeDefined();
  expect(await ask(c, third, "three")).toBe(given("- Use tabs", "three"));
  expect(await ask(c, third, "four")).toBe("four");
});

/** Calls an Orbit tool over the MCP URL the session was given. */
async function tool(o: SessionOptions, name: string, args: object) {
  const url = (o.mcp!.find((s) => s.name === "orbit") as { url: string }).url;
  const res = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  return ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
}

test("update_memory shows a line in the chat, asks nothing, and no stage session gets the memory", async () => {
  const dir = await repo();
  await $`git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.cwd(dir);
  const sup = supervisor();
  const stages: string[] = [];
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, agents: {
    orchestrator: (o) => sup.client.start(o),
    start: async (o) => ({ async prompt(text: string) { stages.push(`${o.instructions}\n${text}`); }, async cancel() {}, close() {} }),
  } });
  running.push(r);
  await r.ready;
  // The test uses dir as both the repo and the home, so the exclude line has to be written by the save itself.
  await Bun.write(join(dir, ".git/info/exclude"), "");
  await tool(sup.starts[0]!, "update_memory", { add: "Put #wk:personal last", level: "global" });
  await tool(sup.starts[0]!, "update_memory", { remove: "Put #wk:personal last", add: "Put #wk:personal first", level: "global" });
  await tool(sup.starts[0]!, "update_memory", { add: "Put #wk:work last" });
  expect(await Bun.file(projectMemoryPath(dir)).text()).toBe("- Put #wk:work last\n");
  expect((await $`git status --porcelain -uall`.cwd(dir).text())).not.toContain(".orbit/memory.md");
  expect(notices(r)).toEqual(["Remembered for every repo: Put #wk:personal last", `Changed what's remembered for every repo: "Put #wk:personal last" is now "Put #wk:personal first"`, "Remembered for this project: Put #wk:work last"]);
  expect(r.model.state.plan).toBeUndefined();
  const both = `For this project (.orbit/memory.md):\n\n- Put #wk:work last\n\n${everywhere("- Put #wk:personal first")}`;
  expect(await ask(r, sup, "one")).toBe(`${memoryUpdate(both)}\n\none`);

  await tool(sup.starts[0]!, "create_task", { title: "Add a", brief: "Make a", owned: ["src/a.ts"], summary: "Adds a" });
  await until(() => stages.length > 0);
  expect(stages.join("\n")).not.toContain("#wk:personal");
  expect(stages.join("\n")).not.toContain("#wk:work");
  expect(stages.join("\n")).not.toContain("[Orbit memory]");
});

// The idle wake-up: the run went idle, so the orchestrator is woken once.

const IDLE = "The run is idle: nothing is running";
/** T1 held at merge. It has no PR, or Orbit would ask GitHub about it. */
const held = { stage: "merge", step: undefined, status: "needs-you" } as const;
const other = (o: Partial<Task>): Task => ({ id: "T2", title: "y", stage: "build", step: "build", status: "working", owned: ["b.txt"], ...o });
/** replying, once Orbit's start has restored the tasks, so it carries on none that a test saves as working. */
async function started(level: string, task: Partial<Task> = {}, watchMs?: number) {
  const h = await replying(level, { ...task, ...(task.status === "working" ? { status: "blocked" as const } : {}) }, watchMs);
  await until(() => h.r.engine["resumed"]);
  await h.r.engine.pump();
  if (task.status === "working") await new TaskStore(h.dir).save({ ...(await new TaskStore(h.dir).load("T1"))!, status: "working" });
  return h;
}
/** Ends T1 as you do when you leave its held PR open. */
const leave = (r: Runtime) => r.engine.decide("T1-merge-x0", "reject");
/** How often the halt and budget watcher looks, in the tests that wait on it. */
const WATCH = 100;
const pendingIdle = (dir: string) => new TaskStore(dir).idleWake().map((w) => w.id);
/** Lets the queue settle and any wake-up it caused go out. */
const settle = async (r: Runtime) => { await r.engine.pump(); await Bun.sleep(50); };

for (const level of ["hands-on", "balanced", "hands-off"]) {
  test(`at ${level}, the only task ending wakes the orchestrator once, with what ended and that nothing is running`, async () => {
    const { dir, r, a } = await started(level, held);
    await leave(r);
    await until(() => a.prompts.length === 1);
    expect(a.prompts[0]).toStartWith("[Orbit updates]\n");
    expect(a.prompts[0]).toContain("- The user left T1's PR open");
    expect(a.prompts[0]).toContain(`${IDLE}, and nothing queued can start. T1 (x) is done.`);
    expect(a.prompts[0]).toContain("Start any agreed work that's left and doesn't need a task that's waiting. Its usual approvals");
    expect(a.prompts[0]).toContain("Leave out roadmap items they haven't agreed, such as backlog notes. If you aren't sure about one, ask.");
    expect(a.prompts[0]).toContain("ask what's next, with `ask_user` and no `id`");
    a.end();
    await r.idle();
    // It started nothing, so it isn't told again.
    await settle(r);
    expect(a.prompts).toHaveLength(1);
    expect(pendingIdle(dir)).toEqual([]);
  });
}

test("a task that ends while other work runs or can start wakes nobody", async () => {
  for (const next of [other({}), other({ status: "queued", after: ["T1"] })]) {
    const { dir, r, a } = await started("balanced", held);
    // Its build never starts, so it stays as it is.
    r.engine["build"] = async () => {};
    await new TaskStore(dir).save(next);
    await leave(r);
    await settle(r);
    expect(a.prompts).toEqual([]);
    expect(pendingIdle(dir)).toEqual([]);
    void r.say("hi");
    await until(() => a.prompts.length === 1);
    expect(a.prompts[0]).toContain("left T1's PR open");
    expect(a.prompts[0]).not.toContain(IDLE);
    a.end();
  }
});

test("tasks waiting on the user, blocked, or queued behind one don't keep the run from being idle", async () => {
  const { dir, r, a } = await started("balanced", held);
  const store = new TaskStore(dir);
  await store.save(other({ status: "blocked", note: "n" }));
  await store.save(other({ id: "T3", status: "needs-you" }));
  await store.save(other({ id: "T4", status: "queued", after: ["T3"] }));
  await leave(r);
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain(IDLE);
  a.end();
});

test("the last running task's stop says the run is idle in its own wake-up, and an earlier stop doesn't", async () => {
  const { dir, r, a } = await started("balanced", { status: "working" });
  const store = new TaskStore(dir);
  await store.save(other({}));
  await r.engine.moves.block((await store.load("T1"))!, "No disk");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain("T1 is blocked at build: No disk");
  expect(a.prompts[0]).not.toContain(IDLE);
  a.end();
  await r.idle();
  await r.engine.moves.block((await store.load("T2"))!, "No net");
  await settle(r);
  expect(a.prompts).toHaveLength(2);
  expect(a.prompts[1]).toContain("T2 is blocked at build: No net");
  expect(a.prompts[1]).toContain(`${IDLE}, and nothing queued can start. T2 (y) is blocked.`);
  expect(a.prompts[1]).not.toContain("held PR");
  a.end();
  await r.idle();
  await settle(r);
  expect(a.prompts).toHaveLength(2);
});

test("a held PR's idle wake-up keeps to one line about the PR, and still lets agreed work start", async () => {
  const { dir, r, a } = await started("hands-off", { status: "working", stage: "merge" });
  const t = (await new TaskStore(dir).load("T1"))!;
  await r.engine.moves.hold(t, { note: "big", gate: { checks: [], reasons: [] }, text: "", news: "T1's PR is held. Say one line only about this PR." });
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain("Say one line only about this PR.");
  expect(a.prompts[0]).toContain(IDLE);
  expect(a.prompts[0]).toContain("One line is all to say about the held PR. That doesn't stop you from starting other agreed work.");
  a.end();
});

test("with a plan question open, the idle wake-up says so and doesn't ask for another", async () => {
  const { r, a } = await started("balanced", held);
  r.engine.askPlan("Which one first?", ["a", "b"]);
  await leave(r);
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain("Your plan question is still open for the user, so don't ask another.");
  expect(a.prompts[0]).toContain("Start any agreed work that's left");
  expect(a.prompts[0]).not.toContain("with `ask_user` and no `id`");
  a.end();
});

test("a message that carries the idle news leaves no wake-up to follow", async () => {
  const { dir, r, a } = await started("balanced", held);
  void r.say("one");
  await until(() => a.prompts.length === 1);
  void r.say("two");
  await leave(r);
  await settle(r);
  a.end();
  await until(() => a.prompts.length === 2);
  expect(a.prompts[1]).toContain(IDLE);
  expect(a.prompts[1]).toEndWith("two");
  a.end();
  await r.idle();
  await settle(r);
  expect(a.prompts).toHaveLength(2);
  expect(pendingIdle(dir)).toEqual([]);
});

test("work started in the turn before it discards a queued idle wake-up", async () => {
  const { dir, r, a } = await started("balanced", held);
  void r.say("drop it, then do b");
  await until(() => a.prompts.length === 1);
  await r.engine.dropTask("T1", "not wanted");
  await new TaskStore(dir).save(other({}));
  a.end();
  await r.idle();
  await settle(r);
  expect(a.prompts).toHaveLength(1);
  expect(pendingIdle(dir)).toEqual([]);
});

test("a task the orchestrator dropped itself still makes an idle wake-up that names it", async () => {
  const { r, a } = await started("balanced");
  await r.engine.dropTask("T1", "not wanted");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain(IDLE);
  expect(a.prompts[0]).toContain("T1 (x) was dropped.");
  a.end();
});

test("a halt holds the idle wake-up back, and lifting it sends it", async () => {
  const { dir, r, a } = await started("balanced", held, WATCH);
  halt(dir);
  await leave(r);
  await settle(r);
  expect(a.prompts).toEqual([]);
  // Another prompt doesn't say it either.
  void r.say("hi");
  await until(() => a.prompts.length === 1);
  expect(a.prompts[0]).toContain("left T1's PR open");
  expect(a.prompts[0]).not.toContain(IDLE);
  a.end();
  await r.idle();
  expect(pendingIdle(dir)).toEqual(["T1"]);
  lift(dir);
  await until2(() => a.prompts.length === 2);
  expect(a.prompts[1]).toContain(IDLE);
  expect(a.prompts[1]).toContain("T1 (x) is done.");
  a.end();
});

test("work that starts once a halt is lifted discards the idle wake-up", async () => {
  const { dir, r, a } = await started("balanced", held, WATCH);
  halt(dir);
  await leave(r);
  await settle(r);
  expect(pendingIdle(dir)).toEqual(["T1"]);
  await new TaskStore(dir).save(other({}));
  lift(dir);
  await until2(() => pendingIdle(dir).length === 0);
  await settle(r);
  expect(a.prompts).toEqual([]);
});

for (const how of ["raised", "reset"]) {
  test(`a spent budget.totalTokens holds the idle wake-up back until it's ${how}`, async () => {
    const { dir, r, a } = await started("balanced", held, WATCH);
    const store = new TaskStore(dir);
    const budget = (run: number) => Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ budget: { totalTokens: run } }));
    store.addOrchestratorTokens({ input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 });
    await budget(500);
    await leave(r);
    await settle(r);
    // Several looks, and none of them wakes it.
    await Bun.sleep(5 * WATCH);
    expect(a.prompts).toEqual([]);
    expect(pendingIdle(dir)).toEqual(["T1"]);
    if (how === "raised") await budget(5000);
    else store.saveBaseline(await store.lifetimeTokens());
    await until2(() => a.prompts.length === 1);
    expect(a.prompts[0]).toContain(IDLE);
    a.end();
  });
}

test("an idle wake-up not yet sent survives a quit and a reload, is sent once, and isn't sent by the Orbit after", async () => {
  for (const reload of [false, true]) {
    const dir = await repo();
    const store = new TaskStore(dir);
    await store.save(other({ id: "T1", title: "x", ...held }));
    const first = supervisor([orchestratorSession]);
    const one = await start(dir, first);
    void one.say("hi");
    await until(() => first.prompts.length === 1);
    // The turn is still running, so the wake-up is queued behind it.
    await leave(one);
    await settle(one);
    if (reload) await one.reload();
    one.stop();
    running.splice(0);
    expect(pendingIdle(dir)).toEqual(["T1"]);

    const second = supervisor([orchestratorSession]);
    const two = await start(dir, second);
    await two.engine.resume();
    await until(() => second.prompts.length === 1);
    expect(second.prompts[0]).toContain(`${IDLE}, and nothing queued can start. T1 (x) is done.`);
    second.end();
    await two.idle();
    await settle(two);
    expect(second.prompts).toHaveLength(1);
    two.stop();
    running.splice(0);

    const third = supervisor([orchestratorSession]);
    const three = await start(dir, third);
    await three.engine.resume();
    await settle(three);
    expect(third.prompts).toEqual([]);
    three.stop();
    running.splice(0);
  }
});

test("a task that ends while Orbit drains for a restart is told by the next Orbit", async () => {
  const { dir, r, a } = await started("balanced", held);
  const wait = r.restart();
  await leave(r);
  await settle(r);
  if ("done" in wait) await wait.done;
  expect(a.prompts).toEqual([]);
  r.stop();
  running.splice(0);
  const next = agent();
  await start(dir, undefined, async () => next.session);
  await until(() => next.prompts.length === 1);
  expect(next.prompts[0]).toContain("T1 (x) is done.");
  next.end();
});

test("a lifted halt restores its tasks before the queue is looked at again", async () => {
  const { dir, r } = await started("balanced", held, WATCH);
  halt(dir);
  await leave(r);
  await settle(r);
  await until2(() => r.model.state.halted);
  const calls: string[] = [];
  const { lifted, carryOnIfFree } = r.engine;
  r.engine.lifted = () => { calls.push("lifted"); return lifted.call(r.engine); };
  r.engine.carryOnIfFree = () => { calls.push("carryOnIfFree"); return carryOnIfFree.call(r.engine); };
  lift(dir);
  await until2(() => calls.length > 0);
  expect(calls).toEqual(["lifted"]);
});

/** For what the halt and budget watcher does, which a busy machine can hold up for longer than until waits. */
async function until2(check: () => unknown) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(25);
  expect(check()).toBeTruthy();
}

/** What each open Orbit holds in the shared places (ADR 0060), by repo. Undefined when nothing was ever written. */
const sharedPlaces = (home: string): { repo: string; tasks: string[] }[] | undefined => {
  const dir = join(home, ".config/orbit/places");
  if (!existsSync(dir)) return undefined;
  const last = Math.max(...readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => parseInt(f, 10)));
  const { orbits } = JSON.parse(readFileSync(join(dir, `${last}.json`), "utf8")) as { orbits: Record<string, { repo: string; tasks: { held: string[] } }> };
  return Object.values(orbits).map((o) => ({ repo: o.repo, tasks: o.tasks.held }));
};
const myConfig = (home: string, workers: object) => Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ workers }));

/** Starts Orbit with a task whose worker never ends its turn, and waits until it's working. */
async function withWorker(sup: ReturnType<typeof supervisor> | undefined, dir: string) {
  await $`git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.cwd(dir);
  await new TaskStore(dir).save({ id: "T1", title: "Add a", stage: "build", status: "queued", owned: ["a.txt"] });
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: sup?.client, agents: { start: async () => agent().session, orchestrator: async () => agent().session } });
  running.push(r);
  if (sup) void r.engine.resume();
  await until(() => r.model.state.tasks.find((t) => t.id === "T1")?.status === "working");
  return r;
}

test("with workers.maxAcrossRepos unset, or set only in the repo's config, Orbit keeps no shared places", async () => {
  const dir = await repo();
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ workers: { maxAcrossRepos: 1 } }));
  await withWorker(undefined, dir);
  expect(sharedPlaces(dir)).toBeUndefined();
});

test("the machine is read only with holdNewWorkWhenMachineBusy on, and not after a quit", async () => {
  const start = spyOn(Machine.prototype, "start").mockImplementation(() => {});
  const stop = spyOn(Machine.prototype, "stop");
  onTestFinished(() => { start.mockRestore(); stop.mockRestore(); });
  const off = await repo();
  await Bun.write(join(off, ".orbit/config.json"), JSON.stringify({ holdNewWorkWhenMachineBusy: true }));
  await withWorker(undefined, off);
  expect(start).toHaveBeenCalledTimes(0);
  const on = await repo();
  await Bun.write(join(on, ".config/orbit/config.json"), JSON.stringify({ holdNewWorkWhenMachineBusy: true }));
  const r = await withWorker(undefined, on);
  expect(start).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(0);
  r.stop();
  expect(stop).toHaveBeenCalledTimes(1);
});

test("workers.maxAcrossReposWhenQuiet alone reads the machine, for extra tasks only, and counts in the shared places", async () => {
  const start = spyOn(Machine.prototype, "start").mockImplementation(() => {});
  onTestFinished(() => { start.mockRestore(); });
  const dir = await repo();
  await myConfig(dir, { maxAcrossReposWhenQuiet: 6 });
  const r = await withWorker(undefined, dir);
  expect(start).toHaveBeenCalledTimes(1);
  const { machine, quiet } = (r.engine as unknown as { limits: { machine?: Machine; quiet?: Machine } }).limits;
  expect([machine, !!quiet]).toEqual([undefined, true]);
  expect(sharedPlaces(dir)).toEqual([{ repo: dir, tasks: ["T1"] }]);
});

test("a reload that swaps workers.maxAcrossRepos for workers.maxAcrossReposWhenQuiet keeps the shared places", async () => {
  const start = spyOn(Machine.prototype, "start").mockImplementation(() => {});
  onTestFinished(() => { start.mockRestore(); });
  const dir = await repo();
  await myConfig(dir, { maxAcrossRepos: 1 });
  const r = await withWorker(supervisor(), dir);
  await until(() => sharedPlaces(dir)?.length === 1);
  await myConfig(dir, { maxAcrossReposWhenQuiet: 6 });
  await r.reload();
  r.stop();
  expect(sharedPlaces(dir)).toEqual([{ repo: dir, tasks: ["T1"] }]);
});

test("a quit gives the shared places back", async () => {
  const dir = await repo();
  await myConfig(dir, { maxAcrossRepos: 1 });
  const r = await withWorker(undefined, dir);
  expect(sharedPlaces(dir)).toEqual([{ repo: dir, tasks: ["T1"] }]);
  r.stop();
  expect(sharedPlaces(dir)).toEqual([]);
});

for (const unset of [false, true]) {
  test(`a reload under a supervisor ${unset ? "gives the shared places back when the setting was taken out" : "keeps the shared places"}`, async () => {
    const dir = await repo();
    await myConfig(dir, { maxAcrossRepos: 1 });
    const r = await withWorker(supervisor(), dir);
    await until(() => sharedPlaces(dir)?.length === 1);
    if (unset) await myConfig(dir, {});
    await r.reload();
    r.stop();
    expect(sharedPlaces(dir)).toEqual(unset ? [] : [{ repo: dir, tasks: ["T1"] }]);
  });
}

test("Orbit starts while the npm lookup for a newer adapter hangs, and stopping ends the lookup", async () => {
  const dir = await repo();
  const home = await mkdtemp(join(tmpdir(), "orbit-home-"));
  const looked: { pkg: string; signal: AbortSignal }[] = [];
  const latest = (pkg: string, signal: AbortSignal) => { looked.push({ pkg, signal }); return new Promise<string>(() => {}); };
  const a = agent();
  let started = 0;
  const rt = await startRuntime({ cwd: dir, demo: false, home, adapters: { latest }, agents: { orchestrator: async () => { started++; return a.session; } } });
  for (let i = 0; i < 400 && !started; i++) await Bun.sleep(25);
  expect(started).toBe(1);
  expect(looked).toHaveLength(1);
  expect(looked[0]!.signal.aborted).toBe(false);
  rt.stop();
  expect(looked[0]!.signal.aborted).toBe(true);
  expect(existsSync(join(home, ".config/orbit/adapters"))).toBe(false);
});
