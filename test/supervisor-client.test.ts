import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "bun";
import { GuardError, type SessionOptions } from "../src/acp/session.ts";
import { sessionStore } from "../src/supervisor/sessions.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { Stages } from "../src/tasks/results/stage-tools.ts";
import { connect, type ClientEvent, type SupervisorClient } from "../src/supervisor/client.ts";
import {
  PROTOCOL,
  receiver,
  sender,
  type ClientMessage,
  type SessionInfo,
  type SupervisorMessage,
} from "../src/supervisor/wire.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

/** A supervisor on a real socket. It welcomes and says ok to every request, unless answer returns true. */
function fake(
  opts: {
    sessions?: SessionInfo[];
    refuse?: string;
    after?: SupervisorMessage[];
    answer?: (m: ClientMessage) => boolean | void;
  } = {},
) {
  const dir = mkdtempSync("/tmp/rsc-");
  const path = `${dir}/s`;
  const got: ClientMessage[] = [];
  let out: ReturnType<typeof sender<SupervisorMessage>>;
  let peer: Socket<undefined>;
  const send = (m: SupervisorMessage) => out.send(m);
  const receive = receiver<ClientMessage>((m) => {
    got.push(m);
    if (opts.answer?.(m)) return;
    if (m.kind === "hello") {
      if (opts.refuse) return send({ kind: "refused", reason: opts.refuse });
      send({
        kind: "welcome",
        protocol: PROTOCOL,
        mcp: "http://127.0.0.1:5",
        changed: ["bun.lock"],
        sessions: opts.sessions ?? [],
      });
      for (const next of opts.after ?? []) send(next);
    } else if ("req" in m) send({ kind: "ok", req: m.req, ...(m.kind === "session.start" ? { images: true } : {}) });
  });
  const server = Bun.listen<undefined>({
    unix: path,
    socket: {
      open: (s) => {
        peer = s;
        out = sender<SupervisorMessage>(s);
      },
      data: (_, chunk) => receive(chunk),
      drain: () => out.flush(),
    },
  });
  cleanup.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const of = <K extends ClientMessage["kind"]>(kind: K) =>
    got.filter((m): m is Extract<ClientMessage, { kind: K }> => m.kind === kind);
  return { path, got, send, of, hangUp: () => peer.end() };
}

async function until(check: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out");
}

async function join(path: string): Promise<SupervisorClient> {
  const client = await connect(path);
  cleanup.push(() => client.disconnect());
  return client;
}

const text = (t: string) => ({ kind: "text" as const, text: t });

test("connect says hello and returns the welcome", async () => {
  const sessions: SessionInfo[] = [
    { session: "s1", meta: { role: "orchestrator", label: "orchestrator" }, turn: "t1", images: true },
  ];
  const sup = fake({ sessions });
  const client = await join(sup.path);
  expect(sup.got[0]).toEqual({ kind: "hello", protocol: PROTOCOL });
  expect(client.welcome).toEqual({ protocol: PROTOCOL, mcp: "http://127.0.0.1:5", changed: ["bun.lock"], sessions });
});

test("connect rejects with the reason when refused", async () => {
  const sup = fake({ refuse: "Another client is connected." });
  await expect(connect(sup.path)).rejects.toThrow("Another client is connected.");
});

test("start sends the options without onEvent, and prompt follows its turn.end", async () => {
  const sup = fake();
  const client = await join(sup.path);
  const start: StartAgent = client.start;
  const session = await start({ cwd: "/x", role: "implement", task: "T1", onEvent: () => {} });
  const started = sup.of("session.start")[0]!;
  expect(started.options).toEqual({ cwd: "/x", role: "implement", task: "T1" });
  expect(started.meta).toEqual({ task: "T1", role: "implement", label: "implement" });
  expect(session.images).toBe(true);

  let settled = false;
  const first = session.prompt("go", undefined, { command: true }).then(() => {
    settled = true;
  });
  await until(() => sup.of("session.prompt").length === 1);
  const prompt = sup.of("session.prompt")[0]!;
  expect(prompt).toMatchObject({ session: started.session, text: "go", command: true });
  sup.send({ kind: "turn.end", seq: 1, session: started.session, turn: "another" });
  await until(() => sup.of("ack").length === 1);
  expect(settled).toBe(false);
  sup.send({ kind: "turn.end", seq: 2, session: started.session, turn: prompt.turn });
  await first;

  const second = session.prompt("again");
  second.catch(() => {});
  await until(() => sup.of("session.prompt").length === 2);
  const next = sup.of("session.prompt")[1]!;
  expect(next.turn).not.toBe(prompt.turn);
  sup.send({ kind: "turn.end", seq: 3, session: started.session, turn: next.turn, error: "agent died" });
  await expect(second).rejects.toThrow("agent died");

  await session.cancel();
  session.close();
  await until(() => sup.of("session.close").length === 1);
  expect(sup.of("session.cancel")[0]!.session).toBe(started.session);
  expect(sup.of("session.close")[0]!.session).toBe(started.session);
});

test("a refused start or prompt rejects, and so does a prompt when the supervisor goes", async () => {
  let fail = true;
  const sup = fake({
    answer: (m) => {
      if (fail && "req" in m) {
        sup.send({ kind: "failed", req: m.req, error: "no such model" });
        return true;
      }
    },
  });
  const client = await join(sup.path);
  await expect(client.start({ cwd: "/x", onEvent: () => {} })).rejects.toThrow("no such model");
  fail = false;
  const session = await client.start({ cwd: "/x", onEvent: () => {} });
  fail = true;
  await expect(session.prompt("go")).rejects.toThrow("no such model");
  fail = false;
  const running = session.prompt("go");
  running.catch(() => {});
  await until(() => sup.of("session.prompt").length === 2);
  sup.hangUp();
  await expect(running).rejects.toThrow("closed");
});

test("a failed guard check keeps its type across the supervisor's socket, and any other failed start doesn't get it", async () => {
  // The real store on a real socket.
  const store = sessionStore({
    start: async (o) => {
      throw o.task === "T1" ? new GuardError("no proof") : new Error("no proof");
    },
  });
  let link: ReturnType<typeof store.connect> | undefined;
  const sup = fake({
    answer: (m) => {
      (link ??= store.connect({ send: sup.send, close: () => {} })).receive(m);
      return true;
    },
  });
  const client = await join(sup.path);
  const start = (task: string) =>
    client.start({ cwd: "/x", task, onEvent: () => {} }).then(
      () => undefined,
      (e: Error) => e,
    );
  const [guard, other] = [await start("T1"), await start("T2")];
  expect(guard).toBeInstanceOf(GuardError);
  expect(guard!.message).toBe("no proof");
  expect(other).not.toBeInstanceOf(GuardError);
  expect(other!.message).toBe("no proof");
});

test("the supervisor says it can pick the instructions, and where a session it started runs", async () => {
  const wordings = { inside: "in", outside: "out", none: "" };
  let given: SessionOptions | undefined;
  const store = sessionStore({
    start: async (o) => {
      given = o;
      return { prompt: async () => {}, cancel: async () => {}, close: () => {}, resumed: true, sandbox: "outside" };
    },
  });
  let link: ReturnType<typeof store.connect> | undefined;
  const sup = fake({
    answer: (m) => {
      (link ??= store.connect({ send: sup.send, close: () => {} })).receive(m);
      return true;
    },
  });
  const client = await join(sup.path);
  expect(client.welcome.picksInstructions).toBe(true);
  const session = await client.start({
    cwd: "/x",
    role: "orchestrator",
    resume: "acp-1",
    instructionsBySandbox: wordings,
    onEvent: () => {},
  });
  expect(given!.instructionsBySandbox).toEqual(wordings);
  expect(session).toMatchObject({ resumed: true, sandbox: "outside" });
});

test("events reach their own session in order and are acked", async () => {
  const sup = fake();
  const client = await join(sup.path);
  const a: ClientEvent[] = [],
    b: ClientEvent[] = [];
  await client.start({ cwd: "/x", onEvent: (e) => a.push(e) });
  await client.start({ cwd: "/x", onEvent: (e) => b.push(e) });
  const [one, two] = sup.of("session.start").map((m) => m.session) as [string, string];
  sup.send({ kind: "event", seq: 1, session: one, event: text("a1"), seen: true });
  sup.send({ kind: "event", seq: 2, session: two, event: text("b1") });
  sup.send({ kind: "event", seq: 3, session: one, event: text("a2") });
  await until(() => sup.of("ack").at(-1)?.seq === 3);
  expect(a).toEqual([{ ...text("a1"), seen: true }, text("a2")]);
  expect(b).toEqual([text("b1")]);
});

test("a welcomed session's messages are held, unacked, until it's attached", async () => {
  const meta = { role: "implement" as const, label: "worker", task: "T1" };
  const sup = fake({
    sessions: [
      { session: "old", meta, turn: "t1" },
      { session: "other", meta },
    ],
    after: [
      { kind: "event", seq: 1, session: "other", event: text("x") },
      { kind: "event", seq: 2, session: "old", event: text("kept") },
      { kind: "turn.end", seq: 3, session: "old", turn: "t1" },
    ],
  });
  const client = await join(sup.path);
  const events: ClientEvent[] = [],
    ends: string[] = [];
  await client.setMeta("old", meta);
  expect(sup.of("ack")).toEqual([]);
  client.attach(
    "old",
    (e) => events.push(e),
    (turn) => ends.push(turn),
  );
  expect(events).toEqual([text("kept")]);
  expect(ends).toEqual(["t1"]);
  await client.setMeta("old", meta);
  expect(sup.of("ack")).toEqual([]);
  client.attach("other", () => {});
  await until(() => sup.of("ack").at(-1)?.seq === 3);
});

test("the client sends its other messages and answers mcp.call", async () => {
  const sup = fake({ after: [{ kind: "mcp.call", id: "early", path: "/mcp", message: { id: 1 } }] });
  const client = await join(sup.path);
  client.onMcpCall(async (path, message) => {
    const { id } = message as { id?: number };
    if (id === 3) throw new Error("boom");
    return id === undefined ? undefined : { id, path };
  });
  sup.send({ kind: "mcp.call", id: "note", path: "/mcp", message: {} });
  sup.send({ kind: "mcp.call", id: "bad", path: "/mcp", message: { id: 3 } });
  await until(() => sup.of("mcp.reply").length === 3);
  const replies = Object.fromEntries(sup.of("mcp.reply").map((m) => [m.id, m.message]));
  expect(replies.early).toEqual({ id: 1, path: "/mcp" });
  expect(replies.note).toBeUndefined();
  expect(replies.bad).toMatchObject({ id: 3, error: { message: "boom" } });

  const meta = { role: "orchestrator" as const, label: "chat" };
  await client.setMeta("s", meta);
  await client.openPath("/stage/a");
  await client.closePath("/stage/a");
  client.ack(9);
  client.ready();
  client.reloading();
  await client.stop();
  expect(sup.got.slice(-7)).toMatchObject([
    { kind: "session.meta", session: "s", meta },
    { kind: "mcp.open", path: "/stage/a" },
    { kind: "mcp.close", path: "/stage/a" },
    { kind: "ack", seq: 9 },
    { kind: "ready" },
    { kind: "reloading" },
    { kind: "stop" },
  ]);
});

test("a grant round-trips through meta and takes its hand-in", () => {
  const before = new Stages();
  before.base = "http://127.0.0.1:5";
  const grant = before.open("T1", "implement", "worker", { template: "## What" });
  grant.expect();
  const meta = JSON.parse(JSON.stringify(grant.meta()));

  const after = new Stages();
  after.base = before.base;
  const paths: string[] = [];
  after.onOpen = (p) => paths.push(`open ${p}`);
  after.onRevoke = (p) => paths.push(`revoke ${p}`);
  const restored = after.restore(meta)!;
  expect(restored.meta()).toEqual(grant.meta());
  expect(restored).toMatchObject({
    token: grant.token,
    url: grant.url,
    task: "T1",
    role: "implement",
    session: "worker",
    context: { template: "## What" },
  });
  expect(after.find(grant.token)).toBe(restored);
  expect(restored.submit("submit_build", { summary: "done" }).ok).toBe(true);
  expect(restored.take()).toEqual({ kind: "submitted", tool: "submit_build", value: { summary: "done" } });
  expect(restored.meta().grant!.waiting).toBe(false);
  restored.close();
  restored.close();
  expect(paths).toEqual([`open /stage/${grant.token}`, `revoke /stage/${grant.token}`]);

  const idle = after.restore(restored.meta())!;
  expect(idle.submit("submit_build", { summary: "done" }).ok).toBe(false);
  expect(after.restore({ role: "orchestrator", label: "chat" })).toBeUndefined();
});

test("open and revoke call the callbacks", () => {
  const stages = new Stages();
  stages.base = "http://127.0.0.1:5";
  const paths: string[] = [];
  stages.onOpen = (p) => paths.push(p);
  stages.onRevoke = (p) => paths.push(p);
  const grant = stages.open("T1", "spec", "spec");
  grant.close();
  expect(paths).toEqual([`/stage/${grant.token}`, `/stage/${grant.token}`]);
});

test("start passes a session to resume, and the session reports the agent's ID and whether it resumed", async () => {
  const sup = fake({
    answer: (m) => {
      if (m.kind === "session.start") {
        sup.send({ kind: "ok", req: m.req, images: true, sessionId: "acp-9", resumed: false, resumeFailed: "gone" });
        return true;
      }
    },
  });
  const client = await join(sup.path);
  const session = await client.start({ cwd: "/w", role: "implement", task: "T1", resume: "acp-1", onEvent: () => {} });
  expect(sup.of("session.start")[0]!.options.resume).toBe("acp-1");
  expect(session).toMatchObject({ sessionId: "acp-9", resumed: false, resumeFailed: "gone" });
});

test("setOption sends session.config and takes the options the supervisor answers with", async () => {
  const after = [{ id: "model", current: "sonnet", values: ["opus", "sonnet"] }];
  const sup = fake({
    answer: (m) => {
      if (m.kind === "session.start") {
        sup.send({
          kind: "ok",
          req: m.req,
          images: true,
          options: [{ id: "model", current: "opus", values: ["opus", "sonnet"] }],
        });
        return true;
      }
      if (m.kind === "session.config") {
        sup.send({ kind: "ok", req: m.req, options: after });
        return true;
      }
    },
  });
  const client = await join(sup.path);
  const session = await client.start({ cwd: "/w", role: "orchestrator", onEvent: () => {} });
  expect(session.options?.[0]?.current).toBe("opus");
  await session.setOption!("model", "sonnet");
  expect(sup.of("session.config")).toMatchObject([
    { session: (session as { id?: string }).id, what: "model", value: "sonnet" },
  ]);
  expect(session.options).toEqual(after);
});

test("a session attached from welcome has the options welcome carried, and a failed setOption rejects", async () => {
  const options = [{ id: "effort", current: "low", values: ["low", "high"] }];
  const sup = fake({
    sessions: [{ session: "s1", meta: { role: "orchestrator", label: "orchestrator" }, options }],
    answer: (m) => {
      if (m.kind === "session.config") {
        sup.send({ kind: "failed", req: m.req, error: "nope" });
        return true;
      }
    },
  });
  const client = await join(sup.path);
  const session = client.attach("s1", () => {});
  expect(session.options).toEqual(options);
  await expect(session.setOption!("effort", "high")).rejects.toThrow("nope");
});
