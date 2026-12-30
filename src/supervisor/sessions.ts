// The supervisor's session store (ADR 0019): it holds the agent sessions, drives them for one client at a time, and keeps
// what they say until a client acks it, so a client that reconnects misses nothing.
import {
  GuardError,
  startAgent,
  type AgentCommand,
  type AgentEvent,
  type AgentSession,
  type SessionOptions,
} from "../acp/session.ts";
import { logError } from "../log.ts";
import { PROTOCOL, type ClientMessage, type SessionMeta, type SupervisorMessage } from "./wire.ts";

/** A client's connection: somewhere to send a message, and a way to drop it. */
export type Connection = { send(message: SupervisorMessage): void; close(): void };

/** The text that stands in for what a full buffer dropped. */
export const GAP = "\n[Some earlier output was dropped.]\n";

const LIMIT = 10 * 1024 * 1024;

type Kept = Extract<SupervisorMessage, { kind: "event" | "turn.end" }>;
/** sent: a client has been given it, so nothing more is joined onto it. */
type Entry = { message: Kept; size: number; sent: boolean; gap?: true };
type Session = {
  id: string;
  meta: SessionMeta;
  /** Resolves when the agent has started. */
  started: Promise<AgentSession>;
  agent?: AgentSession;
  turn?: string;
  commands?: AgentCommand[];
  buffer: Entry[];
  size: number;
};

const sizeOf = (message: Kept) => Buffer.byteLength(JSON.stringify(message));
const entry = (message: Kept, sent: boolean): Entry => ({ message, size: sizeOf(message), sent });
const isText = (m: Kept): m is Extract<Kept, { kind: "event" }> & { event: Extract<AgentEvent, { kind: "text" }> } =>
  m.kind === "event" && m.event.kind === "text";

export function sessionStore(
  opts: {
    start?: (options: SessionOptions) => Promise<AgentSession>;
    /** The most one session's buffer holds, in bytes. */
    limit?: number;
    /** What welcome says beside the sessions. */
    welcome?: () => { mcp: string; changed: string[] };
    /** Called once stop has closed every session. */
    onStop?: () => void;
  } = {},
) {
  const { start = startAgent, limit = LIMIT } = opts;
  const sessions = new Map<string, Session>();
  let client: Connection | undefined;
  let seq = 0;
  let acked = 0;
  let stopped = false;

  /** Drops the oldest text and tool events until the buffer fits. Each turn that lost some keeps one marker where the first was. */
  function trim(s: Session) {
    for (let i = 0; s.size > limit && i < s.buffer.length; i++) {
      const { message, size, sent, gap } = s.buffer[i]!;
      if (gap || message.kind !== "event" || (message.event.kind !== "text" && message.event.kind !== "tool")) continue;
      s.size -= size;
      if (s.buffer.some((e) => e.gap && e.message.turn === message.turn)) s.buffer.splice(i--, 1);
      else {
        const marker: Entry = { ...entry({ ...message, event: { kind: "text", text: GAP } }, sent), gap: true };
        s.buffer[i] = marker;
        s.size += marker.size;
      }
    }
  }

  function keep(s: Session, message: Kept) {
    const last = s.buffer.at(-1);
    // With no client, text chunks are joined. A joined chunk stays small, so a full buffer doesn't lose all of it at once.
    if (
      !client &&
      last &&
      !last.sent &&
      !last.gap &&
      isText(message) &&
      isText(last.message) &&
      last.message.turn === message.turn &&
      last.size + message.event.text.length <= limit / 10
    ) {
      const joined = entry(
        { ...last.message, event: { kind: "text", text: last.message.event.text + message.event.text } },
        false,
      );
      s.buffer[s.buffer.length - 1] = joined;
      s.size += joined.size - last.size;
    } else {
      const added = entry(message, !!client);
      s.buffer.push(added);
      s.size += added.size;
      client?.send(message);
    }
    trim(s);
  }

  /** A running turn is kept whole, and a finished one until its end is acked. Anything between turns goes once it's acked. */
  function ack(upTo: number) {
    acked = Math.max(acked, upTo);
    for (const s of sessions.values()) {
      const done = new Set(
        s.buffer.flatMap((e) => (e.message.kind === "turn.end" && e.message.seq <= acked ? [e.message.turn] : [])),
      );
      s.buffer = s.buffer.filter((e) =>
        e.message.turn === undefined ? e.message.seq > acked : !done.has(e.message.turn),
      );
      s.size = s.buffer.reduce((sum, e) => sum + e.size, 0);
    }
  }

  function welcome(to: Connection) {
    to.send({
      kind: "welcome",
      protocol: PROTOCOL,
      picksInstructions: true,
      ...(opts.welcome?.() ?? { mcp: "", changed: [] }),
      sessions: [...sessions.values()].map((s) => ({
        session: s.id,
        meta: s.meta,
        turn: s.turn,
        images: s.agent?.images,
        options: s.agent?.options,
        commands: s.commands,
        sessionId: s.agent?.sessionId,
      })),
    });
    const kept = [...sessions.values()].flatMap((s) => s.buffer).sort((a, b) => a.message.seq - b.message.seq);
    for (const e of kept) {
      e.sent = true;
      to.send(e.message.seq <= acked ? { ...e.message, seen: true } : e.message);
    }
  }

  const find = (id: string) => {
    const s = sessions.get(id);
    if (!s) throw new Error(`There's no session "${id}".`);
    return s;
  };

  async function startSession(m: Extract<ClientMessage, { kind: "session.start" }>) {
    if (stopped) throw new Error("The supervisor is stopping.");
    if (sessions.has(m.session)) throw new Error(`There's already a session "${m.session}".`);
    const s: Session = { id: m.session, meta: m.meta, buffer: [], size: 0, started: undefined as never };
    sessions.set(s.id, s);
    const onEvent = (event: AgentEvent) => {
      if (event.kind === "commands") s.commands = event.commands;
      keep(s, { kind: "event", seq: ++seq, session: s.id, turn: s.turn, event });
    };
    try {
      s.started = start({ ...m.options, onEvent });
      s.agent = await s.started;
    } catch (e) {
      if (sessions.get(s.id) === s) sessions.delete(s.id);
      throw e;
    }
    // Closed or stopped while it was starting.
    if (sessions.get(s.id) !== s) {
      s.agent.close();
      throw new Error("The session was closed while it was starting.");
    }
    return {
      images: s.agent.images,
      options: s.agent.options,
      sessionId: s.agent.sessionId,
      resumed: s.agent.resumed,
      resumeFailed: s.agent.resumeFailed,
      sandbox: s.agent.sandbox,
    };
  }

  async function runTurn(s: Session, m: Extract<ClientMessage, { kind: "session.prompt" }>) {
    let error: string | undefined;
    try {
      const agent = s.agent ?? (await s.started);
      await agent.prompt(m.text, m.images, { command: m.command });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    s.turn = undefined;
    keep(s, { kind: "turn.end", seq: ++seq, session: s.id, turn: m.turn, error });
  }

  function closeSession(s: Session) {
    sessions.delete(s.id);
    // One still starting is closed by startSession when it arrives.
    try {
      s.agent?.close();
    } catch (e) {
      logError("acp", "close", e, s.meta.task);
    }
  }

  async function handle(from: Connection, m: Exclude<ClientMessage, { kind: "hello" }>) {
    if (m.kind === "ack") return ack(m.seq);
    if (!("req" in m)) return;
    // Only to the client that asked: a later one numbers its own requests.
    const reply = (message: SupervisorMessage) => {
      if (client === from) from.send(message);
    };
    const ok = (more: Omit<Extract<SupervisorMessage, { kind: "ok" }>, "kind" | "req"> = {}) =>
      reply({ kind: "ok", req: m.req, ...more });
    try {
      switch (m.kind) {
        case "session.start":
          return ok(await startSession(m));
        case "session.meta":
          find(m.session).meta = m.meta;
          return ok();
        case "session.prompt": {
          const s = find(m.session);
          if (s.turn !== undefined)
            throw new Error("The agent is already working on a prompt. Prompts run one at a time.");
          s.turn = m.turn;
          ok();
          return void runTurn(s, m);
        }
        case "session.cancel": {
          const s = find(m.session);
          await (s.agent ?? (await s.started)).cancel();
          return ok();
        }
        case "session.config": {
          const s = find(m.session);
          const agent = s.agent ?? (await s.started);
          if (!agent.setOption) throw new Error("The agent can't change its model or effort in a running session.");
          await agent.setOption(m.what, m.value);
          return ok({ options: agent.options });
        }
        case "session.close":
          closeSession(find(m.session));
          return ok();
        case "stop":
          stopped = true;
          for (const s of [...sessions.values()]) closeSession(s);
          ok();
          return opts.onStop?.();
        default:
          throw new Error(`The supervisor can't do "${m.kind}" yet.`);
      }
    } catch (e) {
      reply({
        kind: "failed",
        req: m.req,
        error: e instanceof Error ? e.message : String(e),
        ...(e instanceof GuardError ? { guard: true } : {}),
      });
    }
  }

  return {
    /** Takes a new connection. Pass it what the client sends, and say when it has closed. */
    connect(connection: Connection) {
      const refuse = (reason: string) => {
        connection.send({ kind: "refused", reason });
        connection.close();
      };
      return {
        receive(m: ClientMessage) {
          if (client === connection) {
            if (m.kind !== "hello") void handle(connection, m);
          } else if (m.kind !== "hello") refuse("Say hello first.");
          else if (m.protocol !== PROTOCOL) refuse(`The supervisor speaks protocol ${PROTOCOL}, not ${m.protocol}.`);
          else if (client) refuse("Another client is already connected.");
          else {
            welcome(connection);
            client = connection;
          }
        },
        closed() {
          if (client === connection) client = undefined;
        },
      };
    },
  };
}
