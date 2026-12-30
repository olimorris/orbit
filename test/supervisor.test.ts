import { expect, test } from "bun:test";
import { join } from "node:path";
import { GuardError, startAgent, type AgentSession, type SessionOptions } from "../src/acp/session.ts";
import { GAP, sessionStore } from "../src/supervisor/sessions.ts";
import { PROTOCOL, type ClientMessage, type SessionMeta, type SupervisorMessage } from "../src/supervisor/wire.ts";

const meta: SessionMeta = { task: "T1", role: "orchestrator", label: "one" };
const fake = ["bun", join(import.meta.dir, "fixtures/fake-agent.ts")];

type Store = ReturnType<typeof sessionStore>;
type Kept = Extract<SupervisorMessage, { kind: "event" | "turn.end" }>;

function client(store: Store, protocol = PROTOCOL) {
  const got: SupervisorMessage[] = [];
  const state = { closed: false };
  const link = store.connect({
    send: (m) => got.push(m),
    close: () => {
      state.closed = true;
    },
  });
  link.receive({ kind: "hello", protocol });
  return {
    got,
    state,
    send: (m: ClientMessage) => link.receive(m),
    disconnect: () => link.closed(),
    kept: () => got.filter((m): m is Kept => m.kind === "event" || m.kind === "turn.end"),
  };
}

async function until(check: () => unknown) {
  for (let i = 0; i < 500 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBeTruthy();
}

const startMessage = (session = "a", options: Partial<SessionOptions> = {}): ClientMessage => ({
  kind: "session.start",
  req: 1,
  session,
  options: { cwd: process.cwd(), command: fake, lean: false, ...options },
  meta,
});
const promptMessage = (text: string, turn = "t1", session = "a"): ClientMessage => ({
  kind: "session.prompt",
  req: 2,
  session,
  turn,
  text,
});

/** Agents the test drives by hand: it says events through them and ends their turns. */
function scripted(limit?: number) {
  const agents: { say: SessionOptions["onEvent"]; end(): void; closed: boolean }[] = [];
  const store = sessionStore({
    limit,
    start: async (options): Promise<AgentSession> => {
      const agent = { say: options.onEvent, end: () => {}, closed: false };
      agents.push(agent);
      return {
        images: true,
        prompt: () =>
          new Promise<void>((resolve) => {
            agent.end = resolve;
          }),
        cancel: async () => {},
        close: () => {
          agent.closed = true;
        },
      };
    },
  });
  return { store, agents };
}

/** A client with one started session and a running turn. */
async function running(limit?: number) {
  const { store, agents } = scripted(limit);
  const first = client(store);
  first.send(startMessage());
  await until(() => first.got.some((m) => m.kind === "ok" && m.req === 1));
  first.send(promptMessage("go"));
  await until(() => first.got.some((m) => m.kind === "ok" && m.req === 2));
  return { store, first, agent: agents[0]! };
}

const text = (t: string) => ({ kind: "text" as const, text: t });
const textOf = (m: Kept) => (m.kind === "event" && m.event.kind === "text" ? m.event.text : undefined);
const tick = () => Bun.sleep(1);

test("a prompt gets ok, then events and a turn.end with rising seq", async () => {
  const store = sessionStore({ start: startAgent });
  const c = client(store);
  c.send(startMessage());
  await until(() => c.got.some((m) => m.kind === "ok"));
  c.send(promptMessage("ok"));
  await until(() => c.got.some((m) => m.kind === "turn.end"));

  const after = c.got.slice(c.got.findIndex((m) => m.kind === "ok" && m.req === 2));
  expect(after[0]!.kind).toBe("ok");
  expect(after.at(-1)!.kind).toBe("turn.end");
  expect(after.length).toBeGreaterThan(2);
  const kept = c.kept();
  for (const m of kept) expect(m).toMatchObject({ session: "a", turn: "t1" });
  for (let i = 1; i < kept.length; i++) expect(kept[i]!.seq).toBeGreaterThan(kept[i - 1]!.seq);
  c.send({ kind: "stop", req: 3 });
});

test("a refused permission is answered with no client, and buffered", async () => {
  const store = sessionStore();
  const first = client(store);
  first.send(startMessage("a", { readOnly: true }));
  await until(() => first.got.some((m) => m.kind === "ok"));
  first.send(promptMessage("perm:edit"));
  first.disconnect();

  // Each look is a fresh client, which is gone again at once.
  let replay: Kept[] = [];
  await until(() => {
    const c = client(store);
    replay = c.kept();
    c.disconnect();
    return replay.some((m) => m.kind === "turn.end");
  });
  expect(replay.some((m) => m.kind === "event" && m.event.kind === "denied")).toBe(true);
  expect(replay.map(textOf).join("")).toContain('outcome:{"outcome":"selected","optionId":"reject"}');
  client(store).send({ kind: "stop", req: 3 });
});

test("a reconnect gets welcome, the buffer with acked messages marked seen, then live events", async () => {
  const { store, first, agent } = await running();
  agent.say(text("one"));
  agent.say({ kind: "commands", commands: [{ name: "x", desc: "does x" }] });
  const acked = first.kept()[0]!.seq;
  first.send({ kind: "ack", seq: acked });
  agent.say({ kind: "tool", id: "1", title: "Read" });
  first.disconnect();
  agent.say(text("two"));

  const mid = client(store);
  expect(mid.got[0]).toMatchObject({
    kind: "welcome",
    protocol: PROTOCOL,
    picksInstructions: true,
    mcp: "",
    changed: [],
    sessions: [{ session: "a", meta, turn: "t1", images: true, commands: [{ name: "x", desc: "does x" }] }],
  });
  mid.disconnect();
  agent.end();
  await tick();

  const second = client(store);
  expect(second.got[0]).toMatchObject({ kind: "welcome", sessions: [{ session: "a", meta }] });
  const replay = second.kept();
  expect(replay.map((m) => m.kind)).toEqual(["event", "event", "event", "event", "turn.end"]);
  expect(replay.map((m) => m.seen)).toEqual([true, undefined, undefined, undefined, undefined]);
  expect(replay.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
  agent.say(text("live"));
  expect(textOf(second.kept().at(-1)!)).toBe("live");
});

test("an acked finished turn isn't replayed", async () => {
  const { store, first, agent } = await running();
  agent.say(text("one"));
  agent.end();
  await tick();
  agent.say({ kind: "usage", used: 1, size: 2 });
  first.send({ kind: "ack", seq: first.kept().at(-1)!.seq });
  first.disconnect();
  expect(client(store).kept()).toEqual([]);
});

test("text buffered with no client is joined", async () => {
  const { store, first, agent } = await running();
  first.disconnect();
  agent.say(text("hello "));
  agent.say(text("world"));
  agent.say({ kind: "tool", id: "1", title: "Read" });
  agent.say(text("!"));
  expect(client(store).kept().map(textOf)).toEqual(["hello world", undefined, "!"]);
});

test("a full buffer drops its oldest text and tools for one gap marker", async () => {
  const { store, first, agent } = await running(2000);
  first.disconnect();
  const tokens = { kind: "tokens" as const, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  agent.say(tokens);
  for (let i = 0; i < 100; i++) agent.say(i % 2 ? text(`chunk ${i}`) : { kind: "tool", id: String(i), title: "Read" });
  agent.say(tokens);
  agent.end();
  await tick();

  const replay = client(store).kept();
  expect(replay.filter((m) => textOf(m) === GAP)).toHaveLength(1);
  expect(replay.filter((m) => m.kind === "event" && m.event.kind === "tokens")).toHaveLength(2);
  expect(replay.at(-1)!.kind).toBe("turn.end");
  expect(replay.map(textOf)).toContain("chunk 99");
  expect(replay.map(textOf)).not.toContain("chunk 1");
  expect(replay.reduce((sum, m) => sum + JSON.stringify(m).length, 0)).toBeLessThanOrEqual(2000);
});

test("a second client and a wrong protocol are refused", async () => {
  const { store, first, agent } = await running();
  const second = client(store);
  expect(second.got.map((m) => m.kind)).toEqual(["refused"]);
  expect(second.state.closed).toBe(true);
  second.disconnect();
  agent.say(text("still here"));
  expect(textOf(first.kept().at(-1)!)).toBe("still here");

  first.disconnect();
  const old = client(store, PROTOCOL + 1);
  expect(old.got.map((m) => m.kind)).toEqual(["refused"]);
  expect(old.state.closed).toBe(true);
});

test("stop closes every session", async () => {
  const { store, agents } = scripted();
  const c = client(store);
  c.send(startMessage("a"));
  c.send(startMessage("b"));
  await until(() => c.got.filter((m) => m.kind === "ok").length === 2);
  c.send({ kind: "stop", req: 9 });
  expect(agents.map((a) => a.closed)).toEqual([true, true]);
  expect(c.got.at(-1)).toEqual({ kind: "ok", req: 9 });
});

test("a failed start and an unknown session get failed", async () => {
  const store = sessionStore({
    start: async () => {
      throw new Error("no agent");
    },
  });
  const c = client(store);
  c.send(startMessage());
  c.send(promptMessage("go", "t1", "nope"));
  await until(() => c.got.filter((m) => m.kind === "failed").length === 2);
  expect(c.got).toContainEqual({ kind: "failed", req: 1, error: "no agent" });
  c.disconnect();
  expect(client(store).got[0]).toMatchObject({ sessions: [] });
});

test("a start refused by its guard check says so in a field, beside the text", async () => {
  const c = client(
    sessionStore({
      start: async () => {
        throw new GuardError("no proof");
      },
    }),
  );
  c.send(startMessage());
  await until(() => c.got.some((m) => m.kind === "failed"));
  expect(c.got).toContainEqual({ kind: "failed", req: 1, error: "no proof", guard: true });
});

test("session.config sets the model or effort on the agent and answers with its options; one that can't fails", async () => {
  const calls: string[] = [];
  const store = sessionStore({
    start: async (options): Promise<AgentSession> => ({
      options: options.role === "fixed" ? undefined : [{ id: "model", current: "opus", values: ["opus", "sonnet"] }],
      ...(options.role === "fixed"
        ? {}
        : {
            async setOption(what, value) {
              calls.push(`${what}=${value}`);
              if (value === "bad") throw new Error("not offered");
            },
          }),
      prompt: async () => {},
      cancel: async () => {},
      close: () => {},
    }),
  });
  const c = client(store);
  c.send(startMessage("a"));
  c.send({ ...(startMessage("b", { role: "fixed" }) as Extract<ClientMessage, { kind: "session.start" }>), req: 2 });
  await until(() => c.got.filter((m) => m.kind === "ok").length === 2);
  expect(c.got.find((m) => m.kind === "ok" && m.req === 1)).toMatchObject({
    options: [{ id: "model", current: "opus" }],
  });
  c.send({ kind: "session.config", req: 3, session: "a", what: "model", value: "sonnet" });
  c.send({ kind: "session.config", req: 4, session: "a", what: "effort", value: "bad" });
  c.send({ kind: "session.config", req: 5, session: "b", what: "model", value: "sonnet" });
  await until(() => c.got.some((m) => m.kind === "failed" && m.req === 5));
  expect(calls).toEqual(["model=sonnet", "effort=bad"]);
  expect(c.got.find((m) => m.kind === "ok" && m.req === 3)).toMatchObject({ options: expect.any(Array) });
  expect(c.got.find((m) => m.kind === "failed" && m.req === 4)).toMatchObject({ error: "not offered" });
  expect(c.got.find((m) => m.kind === "failed" && m.req === 5)).toMatchObject({
    error: expect.stringContaining("can't change its model or effort"),
  });
});

test("session.meta with a new grant is what a reconnect's welcome carries", async () => {
  const { store, first } = await running();
  const grant = {
    token: "tok",
    task: "T1",
    role: "implement" as const,
    context: { template: "## What" },
    waiting: true,
  };
  const next: SessionMeta = { ...meta, role: "implement", label: "worker", grant };
  first.send({ kind: "session.meta", req: 9, session: "a", meta: next });
  await until(() => first.got.some((m) => m.kind === "ok" && m.req === 9));
  first.disconnect();
  const second = client(store);
  const welcome = second.got[0] as Extract<SupervisorMessage, { kind: "welcome" }>;
  expect(welcome.sessions[0]!.meta).toEqual(next);
});
