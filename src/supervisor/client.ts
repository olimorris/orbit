// The reloadable part's end of the supervisor's socket (ADR 0019).
import {
  GuardError,
  type AgentEvent,
  type AgentSession,
  type OfferedOption,
  type SessionOptions,
} from "../acp/session.ts";
import { logError } from "../log.ts";
import type { StartAgent } from "../tasks/engine.ts";
import { PROTOCOL, receiver, sender, type ClientMessage, type SessionMeta, type SupervisorMessage } from "./wire.ts";

export type Welcome = Omit<Extract<SupervisorMessage, { kind: "welcome" }>, "kind">;

/** What onEvent gets. seen: a replay of one the old client had acked, so don't count or save it again. */
export type ClientEvent = AgentEvent & { seen?: true };

/** A session held by the supervisor. id names it in setMeta and in welcome. */
export type ClientSession = AgentSession & { id: string };

/** Answers an mcp.call with its JSON-RPC answer, or undefined when it takes none. */
export type McpHandler = (path: string, message: unknown) => unknown;

type TurnEnd = (turn: string, error: string | undefined, seen?: true) => void;
type Buffered = Extract<SupervisorMessage, { kind: "event" | "turn.end" }>;
type McpCall = Extract<SupervisorMessage, { kind: "mcp.call" }>;
type Settle<T> = { resolve: (value: T) => void; reject: (error: Error) => void };
type Ok = Extract<SupervisorMessage, { kind: "ok" }>;
/** A request before it's given its req. */
type Unnumbered<M> = M extends { req: number } ? Omit<M, "req"> : never;

export type SupervisorClient = {
  welcome: Welcome;
  start: StartAgent;
  /**
   * Gives a session from welcome somewhere to send what the supervisor kept for it. Until then its messages are held and
   * not acked. onTurnEnd takes the end of each turn this client didn't prompt.
   */
  attach(session: string, onEvent: (e: ClientEvent) => void, onTurnEnd?: TurnEnd): ClientSession;
  setMeta(session: string, meta: SessionMeta): Promise<void>;
  openPath(path: string): Promise<void>;
  closePath(path: string): Promise<void>;
  /** Calls that arrive before a handler is set wait for it. */
  onMcpCall(handler: McpHandler): void;
  ack(seq: number): void;
  ready(): void;
  reloading(): void;
  /** The TUI has the terminal. */
  tookScreen(): void;
  /** The TUI left its screen up for the next one. The supervisor ends this process. */
  leftScreen(): void;
  stop(): Promise<void>;
  disconnect(): void;
};

/** Connects to the supervisor's socket and says hello. Rejects with the supervisor's reason when it refuses. */
export async function connect(path: string): Promise<SupervisorClient> {
  /** Where each session's messages go. A welcomed session has no entry until it's attached. */
  const sessions = new Map<string, { onEvent: (e: ClientEvent) => void; onTurnEnd?: TurnEnd }>();
  const unattached = new Set<string>();
  let held: Buffered[] = [];
  const requests = new Map<number, Settle<Ok>>();
  const turns = new Map<string, Settle<void> & { session: string }>();
  let nextReq = 1;
  let lastSeq = 0;
  let acked = 0;
  let handler: McpHandler | undefined;
  let calls: McpCall[] = [];
  let gone: Error | undefined;

  const greeting = Promise.withResolvers<Welcome>();
  let out: ReturnType<typeof sender<ClientMessage>>;

  const send = (message: ClientMessage) => {
    if (!gone) out.send(message);
  };

  const request = (message: Unnumbered<ClientMessage>) =>
    new Promise<Ok>((resolve, reject) => {
      if (gone) return reject(gone);
      const req = nextReq++;
      requests.set(req, { resolve, reject });
      send({ ...message, req } as ClientMessage);
    });
  const done = async (message: Unnumbered<ClientMessage>) => {
    await request(message);
  };

  const ack = (seq: number) => {
    if (seq <= acked) return;
    acked = seq;
    send({ kind: "ack", seq });
  };
  /** An ack covers everything before it, so it stops short of the oldest message still held. */
  const ackDelivered = () => ack(held.length ? held[0]!.seq - 1 : lastSeq);

  const deliver = (m: Buffered) => {
    const to = sessions.get(m.session);
    try {
      if (m.kind === "event") to?.onEvent(m.seen ? { ...m.event, seen: true } : m.event);
      else {
        const turn = turns.get(m.turn);
        turns.delete(m.turn);
        if (!turn) to?.onTurnEnd?.(m.turn, m.error, m.seen);
        else if (m.error !== undefined) turn.reject(new Error(m.error));
        else turn.resolve();
      }
    } catch (e) {
      logError("acp", "supervisor_delivery_failed", e);
    }
  };

  const answer = async (call: McpCall) => {
    let message: unknown;
    try {
      message = await handler!(call.path, call.message);
    } catch (e) {
      logError("mcp", "supervisor_call_failed", e);
      const id = (call.message as { id?: unknown } | null)?.id;
      if (id !== undefined)
        message = { jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } };
    }
    send({ kind: "mcp.reply", id: call.id, message });
  };

  const onMessage = (m: SupervisorMessage) => {
    switch (m.kind) {
      case "welcome": {
        const { kind: _, ...welcome } = m;
        if (welcome.protocol !== PROTOCOL)
          return greeting.reject(
            new Error(`The supervisor speaks protocol ${welcome.protocol} and this is ${PROTOCOL}.`),
          );
        for (const s of welcome.sessions) unattached.add(s.session);
        return greeting.resolve(welcome);
      }
      case "refused":
        return greeting.reject(new Error(m.reason));
      case "ok":
      case "failed": {
        const waiting = requests.get(m.req);
        requests.delete(m.req);
        if (m.kind === "ok") waiting?.resolve(m);
        else waiting?.reject(m.guard ? new GuardError(m.error) : new Error(m.error));
        return;
      }
      case "event":
      case "turn.end":
        lastSeq = m.seq;
        if (unattached.has(m.session)) held.push(m);
        else deliver(m);
        return ackDelivered();
      case "mcp.call":
        if (handler) void answer(m);
        else calls.push(m);
    }
  };

  const lost = (error = new Error("The connection to the supervisor closed.")) => {
    if (gone) return;
    gone = error;
    greeting.reject(error);
    for (const waiting of [...requests.values(), ...turns.values()]) waiting.reject(error);
    requests.clear();
    turns.clear();
  };

  const receive = receiver<SupervisorMessage>(onMessage);
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data: (_, chunk) => receive(chunk),
      drain: () => out.flush(),
      close: () => lost(),
      error: (_, e) => lost(e),
    },
  });
  out = sender<ClientMessage>(socket);
  send({ kind: "hello", protocol: PROTOCOL });
  const welcome = await greeting.promise.catch((e) => {
    socket.end();
    throw e;
  });

  /** Forgets a session. Whatever is held or still comes for it is acked and dropped. */
  const forget = (id: string) => {
    sessions.delete(id);
    unattached.delete(id);
    held = held.filter((m) => m.session !== id);
    for (const [turn, waiting] of turns) {
      if (waiting.session !== id) continue;
      turns.delete(turn);
      waiting.reject(new Error("The session closed."));
    }
  };

  const proxy = (
    id: string,
    images?: boolean,
    acp: Pick<AgentSession, "sessionId" | "resumed" | "resumeFailed" | "sandbox" | "options"> = {},
  ): ClientSession => {
    const session: ClientSession = {
      id,
      images,
      ...acp,
      setOption: async (what, value) => {
        const ok = await request({ kind: "session.config", session: id, what, value });
        if (ok.options) session.options = ok.options;
      },
      prompt: (text, images, opts) =>
        new Promise<void>((resolve, reject) => {
          const turn = crypto.randomUUID();
          turns.set(turn, { resolve, reject, session: id });
          request({ kind: "session.prompt", session: id, turn, text, images, command: opts?.command }).catch((e) => {
            turns.delete(turn);
            reject(e);
          });
        }),
      cancel: () => done({ kind: "session.cancel", session: id }),
      close: () => {
        forget(id);
        ackDelivered();
        done({ kind: "session.close", session: id }).catch((e) => logError("acp", "supervisor_close_failed", e));
      },
    };
    return session;
  };

  return {
    welcome,
    async start({ onEvent, meta: given, ...options }: SessionOptions & { meta?: SessionMeta }) {
      const id = crypto.randomUUID();
      // Sent with the start, so a session never exists without the token its link needs.
      const meta: SessionMeta = given ?? {
        task: options.task,
        role: (options.role ?? "orchestrator") as SessionMeta["role"],
        label: options.role ?? "orchestrator",
      };
      // Registered first: events can arrive before the ok.
      sessions.set(id, { onEvent });
      try {
        const ok = await request({ kind: "session.start", session: id, options, meta });
        return proxy(id, ok.images, {
          options: ok.options,
          sessionId: ok.sessionId,
          resumed: ok.resumed,
          ...(ok.resumeFailed ? { resumeFailed: ok.resumeFailed } : {}),
          sandbox: ok.sandbox,
        });
      } catch (e) {
        sessions.delete(id);
        throw e;
      }
    },
    attach(id, onEvent, onTurnEnd) {
      sessions.set(id, { onEvent, onTurnEnd });
      unattached.delete(id);
      const mine = held.filter((m) => m.session === id);
      held = held.filter((m) => m.session !== id);
      for (const m of mine) deliver(m);
      ackDelivered();
      const info = welcome.sessions.find((s) => s.session === id);
      return proxy(id, info?.images, { options: info?.options, sessionId: info?.sessionId });
    },
    setMeta: (session, meta) => done({ kind: "session.meta", session, meta }),
    openPath: (path) => done({ kind: "mcp.open", path }),
    closePath: (path) => done({ kind: "mcp.close", path }),
    onMcpCall(next) {
      handler = next;
      for (const call of calls.splice(0)) void answer(call);
    },
    ack,
    ready: () => send({ kind: "ready" }),
    reloading: () => send({ kind: "reloading" }),
    tookScreen: () => send({ kind: "screen.taken" }),
    leftScreen: () => send({ kind: "screen.left" }),
    // The supervisor exits, so the socket closing is an answer too.
    stop: () =>
      done({ kind: "stop" }).catch((e) => {
        if (e !== gone) throw e;
      }),
    disconnect() {
      lost();
      socket.end();
    },
  };
}
