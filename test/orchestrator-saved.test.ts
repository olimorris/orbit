import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import type { Saved } from "../src/orchestrator/files.ts";
import { SavedConversation, type Ending } from "../src/orchestrator/saved.ts";
import type { AgentRef } from "../src/config/workflow.ts";
import { createModel } from "../src/tui/model.ts";
import { tempDir } from "./temp.ts";

const dirs: string[] = [];
const open: SavedConversation[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.stop("quit", { turns: [], news: [] });
  stopLog();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo() {
  const dir = tempDir("orbit-conv-");
  dirs.push(dir);
  return dir;
}
const at = (dir: string, name: string) => join(dir, ".orbit/state", name);
const has = (dir: string, name: string) => existsSync(at(dir, name));
const json = (dir: string, name: string) => JSON.parse(readFileSync(at(dir, name), "utf8"));
/** Writes state files as an earlier Orbit left them. */
function seed(dir: string, files: Record<string, unknown>) {
  mkdirSync(at(dir, "orchestrator-chats"), { recursive: true });
  for (const [name, value] of Object.entries(files))
    writeFileSync(at(dir, name), typeof value === "string" ? value : JSON.stringify(value));
}

type Setup = {
  supervised?: boolean;
  held?: { session: string; turn?: string };
  agent?: AgentRef["agent"];
  flush?: (model: ReturnType<typeof createModel>) => void;
};
function conversation(dir: string, { supervised = true, held, agent = "claude", flush }: Setup = {}) {
  const model = createModel();
  const settings: AgentRef = { agent };
  const c = new SavedConversation({ repo: dir, model, settings, supervised, held, flush: () => flush?.(model) });
  open.push(c);
  return { c, model, settings, texts: () => model.state.items.map((i) => (i as { text?: string }).text) };
}

const you = (text: string) => ({ kind: "you", text, at: 1 });
/** chat.json as Orbit writes it today. */
const CHAT = {
  session: "s1",
  acp: "acp-1",
  items: [you("hello"), { kind: "orchestrator", text: "Hi.", at: 2 }],
  turn: 3,
  images: 2,
};
const { images: _, ...OLD_CHAT } = CHAT;
const past = (acp: string, when: number, more: object = {}) => ({
  acp,
  agent: "claude",
  at: when,
  first: `first of ${acp}`,
  items: [you(`first of ${acp}`)],
  turn: 1,
  images: 4,
  ...more,
});

test("a chat comes back by the supervisor's session after a reload, with nothing to resume", () => {
  const dir = repo();
  seed(dir, { "chat.json": CHAT, "orchestrator-session.json": { sessionId: "acp-1", agent: "claude" } });
  const { c, model, texts } = conversation(dir, { held: { session: "s1" } });
  expect(c.restoreChat()).toBeUndefined();
  expect(texts()).toEqual(["hello", "Hi."]);
  expect(model.chat()).toMatchObject({ turn: 3, images: 2 });
  expect(c.restored).toBe(true);
});

test("a chat comes back by the agent's session after a restart, and that session is resumed", () => {
  const dir = repo();
  seed(dir, { "chat.json": CHAT, "orchestrator-session.json": { sessionId: "acp-1", agent: "claude" } });
  const { c, texts } = conversation(dir);
  expect(c.restoreChat()).toBe("acp-1");
  expect(texts()).toEqual(["hello", "Hi."]);
});

test("a chat saved without images loads, and its next image is the first", () => {
  const dir = repo();
  seed(dir, { "chat.json": OLD_CHAT });
  const { c, model, texts } = conversation(dir, { held: { session: "s1" } });
  c.restoreChat();
  expect(texts()).toEqual(["hello", "Hi."]);
  expect(model.nextImage()).toBe(1);
});

test("another session's chat isn't shown", () => {
  const dir = repo();
  seed(dir, { "chat.json": CHAT, "orchestrator-session.json": { sessionId: "acp-1", agent: "claude" } });
  const kept = conversation(dir, { held: { session: "s2" } });
  expect(kept.c.restoreChat()).toBeUndefined();
  expect(kept.texts()).toEqual([]);
  expect(kept.c.restored).toBe(false);
  // Another agent can't resume the session, so its chat stays away too.
  const other = conversation(dir, { agent: "codex" });
  expect(other.c.restoreChat()).toBeUndefined();
  expect(other.texts()).toEqual([]);
  // The chat names no agent session, so the saved one is resumed without it.
  seed(dir, { "chat.json": { ...CHAT, acp: undefined } });
  const unlinked = conversation(dir);
  expect(unlinked.c.restoreChat()).toBe("acp-1");
  expect(unlinked.texts()).toEqual([]);
});

test("when the session file and the chat disagree, the chat's session is resumed and the mismatch is logged", () => {
  const dir = repo();
  seed(dir, { "chat.json": CHAT, "orchestrator-session.json": { sessionId: "wrong", agent: "claude" } });
  initLog(dir, {});
  const { c, texts } = conversation(dir);
  expect(c.restoreChat()).toBe("acp-1");
  expect(texts()).toEqual(["hello", "Hi."]);
  flushLog();
  expect(readFileSync(at(dir, "log.jsonl"), "utf8")).toMatch(
    /"event":"orchestrator_session_mismatch","saved":"wrong","chat":"acp-1"/,
  );
});

test("past chats are this agent's only, newest first, without the current one", async () => {
  const dir = repo();
  const { images: _, ...old } = past("old", 10);
  seed(dir, {
    "orchestrator-chats/old.json": old,
    "orchestrator-chats/new.json": past("new", 30),
    "orchestrator-chats/mid.json": past("mid", 20),
    "orchestrator-chats/now.json": past("now", 40),
    "orchestrator-chats/codex.json": past("codex", 50, { agent: "codex" }),
    "orchestrator-chats/broken.json": "{",
    "orchestrator-chats/notes.txt": "not a chat",
  });
  const { c, model, texts } = conversation(dir);
  await c.started({ id: "s1", sessionId: "now" });
  expect(c.past()).toEqual(
    [30, 20, 10].map((when, i) => ({
      acp: ["new", "mid", "old"][i]!,
      at: when,
      first: `first of ${["new", "mid", "old"][i]}`,
    })),
  );
  // One saved without images opens too.
  expect(c.switchTo("old")).toMatchObject({ acp: "old", first: "first of old" });
  expect(texts()).toEqual(["first of old"]);
  expect(model.chat().images).toBe(0);
});

test("leaving a chat saves it for /resume with its streamed text, empties it, and saves nothing until the next session", async () => {
  const dir = repo();
  let streamed: string | undefined = " And the rest.";
  const { c, model } = conversation(dir, {
    flush: (m) => {
      const text = streamed;
      streamed = undefined;
      if (text) m.stream(text);
    },
  });
  streamed = undefined;
  await c.started({ id: "s1", sessionId: "acp/1" });
  model.say("  hello\n" + "x".repeat(80));
  model.stream("Hi.");
  streamed = " And the rest.";
  c.leave();
  expect(model.state.items).toEqual([]);
  const saved = json(dir, "orchestrator-chats/acp%2F1.json");
  expect(saved).toEqual({
    acp: "acp/1",
    agent: "claude",
    at: expect.any(Number),
    first: "hello " + "x".repeat(53) + "…",
    items: expect.any(Array),
    turn: expect.any(Number),
    images: 0,
  });
  expect(saved.items.at(-1)).toMatchObject({ kind: "orchestrator", text: "Hi. And the rest." });
  expect(json(dir, "chat.json")).toEqual({
    session: "s1",
    acp: "acp/1",
    items: saved.items,
    turn: saved.turn,
    images: 0,
  });

  model.notice("Between sessions.");
  c.handingOver();
  expect(json(dir, "chat.json").items).toEqual(saved.items);
  await c.started({ id: "s2", sessionId: "acp-2" });
  expect(json(dir, "chat.json")).toMatchObject({ session: "s2", acp: "acp-2", items: [{ text: "Between sessions." }] });
  // Nothing from you in it, so /resume wouldn't list it.
  expect(readdirSync(at(dir, "orchestrator-chats"))).toEqual(["acp%2F1.json"]);
});

test("switching to a chat that's gone changes nothing", async () => {
  const dir = repo();
  const { c, model, texts } = conversation(dir);
  await c.started({ id: "s1", sessionId: "acp-1" });
  model.say("hello");
  expect(c.switchTo("nope")).toBeUndefined();
  expect(texts()).toEqual(["hello"]);
});

test("a /resume that fails takes its chat off the screen, and a failed resume at start-up keeps it", async () => {
  const dir = repo();
  seed(dir, {
    "chat.json": CHAT,
    "orchestrator-session.json": { sessionId: "acp-1", agent: "claude" },
    "orchestrator-chats/old.json": past("old", 10),
  });
  const { c, texts } = conversation(dir);
  const failed = { id: "s2", sessionId: "acp-2", resumeFailed: "not found" };
  const line = "Couldn't resume the orchestrator's session: not found. Started a fresh one.";
  await c.started(failed, c.restoreChat());
  expect(texts()).toEqual(["hello", "Hi.", line]);
  c.switchTo("old");
  c.starting();
  await c.started({ ...failed, id: "s3", sessionId: "acp-3" }, "old");
  expect(texts()).toEqual([line]);
  expect(c.restored).toBe(false);
});

test("a rejoin saves the agent's session first, and the chat only once the supervisor has handed it over", () => {
  const dir = repo();
  const { c, model } = conversation(dir, { held: { session: "s1" } });
  model.say("hello");
  c.rejoins("acp-1");
  c.handingOver();
  expect(json(dir, "orchestrator-session.json")).toEqual({ sessionId: "acp-1", agent: "claude" });
  expect(has(dir, "chat.json")).toBe(false);
  c.rejoined("s1");
  expect(json(dir, "chat.json")).toMatchObject({ session: "s1", acp: "acp-1", items: [{ text: "hello" }] });
});

test("changes to the chat are saved together, half a second after the first", async () => {
  const dir = repo();
  const { c, model } = conversation(dir);
  await c.started({ id: "s1", sessionId: "acp-1" });
  model.say("one");
  model.say("two");
  expect(json(dir, "chat.json").items).toEqual([]);
  for (let i = 0; i < 400 && !json(dir, "chat.json").items.length; i++) await Bun.sleep(5);
  expect(json(dir, "chat.json").items).toMatchObject([{ text: "one" }, { text: "two" }]);
});

/** A queue with one of each kind the endings tell apart. */
const QUEUE: Saved = {
  turns: [
    { text: "typed prompt", typed: "typed" },
    { text: "/help", command: true, typed: "/help" },
    { text: "a thread reply", thread: "T1" },
    { text: "a plan answer", typed: "yes", closed: true },
    { text: "in the chat already" },
    { text: "/review", command: true, yours: true },
    { text: "/compact", command: true },
    {},
  ],
  news: [
    { text: "T1 stopped", task: "T1" },
    { text: "dismissed", quiet: true },
  ],
  running: { thread: "T2" },
};
function endsWith(ending: Ending, queue: Saved = QUEUE) {
  const dir = repo();
  const { c } = conversation(dir);
  c.queued(queue);
  expect(json(dir, "orchestrator-queue.json")).toEqual(queue);
  c.stop(ending, queue);
  // A turn that ends as Orbit goes.
  c.queued({ turns: [], news: [{ text: "late" }] });
  return dir;
}

test("a quit deletes the queue file", () => {
  expect(has(endsWith("quit"), "orchestrator-queue.json")).toBe(false);
});

test("a restart keeps every turn with your words and quiet news, and drops wake-ups, other news and its own /compact", () => {
  const dir = endsWith("restart");
  expect(json(dir, "orchestrator-queue.json")).toEqual({ turns: QUEUE.turns.slice(0, 6), news: [QUEUE.news[1]] });
  expect(
    has(
      endsWith("restart", { turns: [{}, { text: "/compact", command: true }], news: [{ text: "T1 stopped" }] }),
      "orchestrator-queue.json",
    ),
  ).toBe(false);
});

test("a reload keeps the whole queue, still saves its changes, and the next runtime reads it", () => {
  const dir = repo();
  const { c } = conversation(dir);
  c.queued(QUEUE);
  c.stop("reload", QUEUE);
  expect(json(dir, "orchestrator-queue.json")).toEqual(QUEUE);
  const next = conversation(dir, { held: { session: "s1" } });
  expect(next.c.left).toEqual(QUEUE);
  expect(next.c.rejoining).toBe(true);
  c.queued({ turns: [], news: [{ text: "late" }] });
  expect(json(dir, "orchestrator-queue.json")).toEqual({ turns: [], news: [{ text: "late" }] });
});

test("once a reload has stopped it, each event is saved at once, and after a quit none is", async () => {
  for (const [ending, last] of [
    ["reload", "late"],
    ["quit", "hello"],
  ] as const) {
    const dir = repo();
    const { c, model } = conversation(dir);
    await c.started({ id: "s1", sessionId: "acp-1" });
    model.say("hello");
    c.handingOver();
    c.stop(ending, { turns: [], news: [] });
    model.notice("late");
    c.eventHandled();
    expect(json(dir, "chat.json").items.at(-1)).toMatchObject({ text: last });
  }
});

test("without a supervisor only the session ID and the /model pick are written", async () => {
  const dir = repo();
  const { c, model } = conversation(dir, { supervised: false });
  await c.started({ sessionId: "acp-1" }, undefined, Promise.resolve("print"));
  model.say("hello");
  c.queued(QUEUE);
  c.handingOver();
  expect(c.firstNoCompact()).toBe(true);
  expect(c.firstNoCompact()).toBe(false);
  c.pickedModel({ agent: "claude", model: "opus" });
  c.leave();
  c.stop("reload", QUEUE);
  expect(readdirSync(join(dir, ".orbit/state")).sort()).toEqual([
    "orchestrator-pick.json",
    "orchestrator-session.json",
  ]);
});

test("a /model pick comes back after a reload, and any other start forgets it", () => {
  const dir = repo();
  conversation(dir).c.pickedModel({ agent: "codex", model: "m1", effort: "high" });
  expect(json(dir, "orchestrator-pick.json")).toEqual({ agent: "codex", model: "m1", effort: "high" });
  const reloaded = conversation(dir, { held: { session: "s1" } });
  expect(reloaded.c.restorePick()).toBe(true);
  expect(reloaded.settings).toEqual({ agent: "codex", model: "m1", effort: "high" });
  const fresh = conversation(dir);
  expect(fresh.c.restorePick()).toBe(false);
  expect(fresh.settings).toEqual({ agent: "claude" });
  expect(has(dir, "orchestrator-pick.json")).toBe(false);
});

test("a session is outdated only when its own saved fingerprint differs", async () => {
  const dir = repo();
  await conversation(dir).c.started({ id: "s1" }, undefined, Promise.resolve("a"));
  expect(json(dir, "orchestrator-fingerprint.json")).toEqual({ session: "s1", fingerprint: "a" });
  const { c } = conversation(dir, { held: { session: "s1" } });
  c.rejoined("s1");
  expect(await c.outdated(Promise.resolve("a"))).toBe(false);
  expect(await c.outdated(Promise.resolve("b"))).toBe(true);
  c.rejoined("s2");
  expect(await c.outdated(Promise.resolve("b"))).toBe(false);
});

test("a missing compact command is said once a session, across a reload", async () => {
  const dir = repo();
  const first = conversation(dir).c;
  await first.started({ id: "s1" });
  expect(first.firstNoCompact()).toBe(true);
  expect(json(dir, "orchestrator-no-compact.json")).toEqual({ session: "s1" });
  const next = conversation(dir, { held: { session: "s1" } }).c;
  next.rejoined("s1");
  expect(next.firstNoCompact()).toBe(false);
  next.rejoined("s2");
  expect(next.firstNoCompact()).toBe(true);
});

test("state files that can't be read or written stop nothing, and are logged", async () => {
  const dir = repo();
  seed(dir, {
    "chat.json": "{",
    "orchestrator-session.json": "{",
    "orchestrator-queue.json": "{",
    "orchestrator-pick.json": "{",
    "orchestrator-fingerprint.json": "{",
    "orchestrator-no-compact.json": "{",
  });
  const log = join(dir, "log.jsonl");
  initLog(dir, {}, log);
  const { c } = conversation(dir, { held: { session: "s1" } });
  expect(c.left).toEqual({ turns: [], news: [] });
  c.restorePick();
  c.restoreChat();
  c.rejoined("s1");
  expect(await c.outdated(Promise.resolve("a"))).toBe(false);
  expect(conversation(dir).c.restoreChat()).toBeUndefined();

  // A file where the folder goes, so every write fails.
  rmSync(join(dir, ".orbit/state"), { recursive: true });
  writeFileSync(join(dir, ".orbit/state"), "");
  const { c: b, model } = conversation(dir);
  model.say("hello");
  await b.started({ id: "s1", sessionId: "acp-1" }, undefined, Promise.resolve("a"));
  b.queued(QUEUE);
  b.pickedModel({ agent: "claude" });
  b.firstNoCompact();
  flushLog();
  const wheres = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).where);
  for (const where of [
    "read_orchestrator_queue",
    "read_orchestrator_pick",
    "read_chat",
    "read_fingerprint",
    "read_orchestrator_session",
    "save_chat",
    "save_past_chat",
    "save_orchestrator_session",
    "save_fingerprint",
    "save_orchestrator_queue",
    "save_orchestrator_pick",
    "save_no_compact",
  ])
    expect(wheres).toContain(where);
});
