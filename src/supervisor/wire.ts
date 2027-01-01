// What the supervisor and the reloadable part send each other (ADR 0019): one JSON object per line, in UTF-8.
import type { AgentCommand, AgentEvent, Image, OfferedOption, SandboxState, SessionOptions } from "../acp/session.ts";
import type { GrantContext, StageRole } from "../tasks/results/stage-tools.ts";

/** Raise it when a change means an old supervisor and a new client can't talk. */
export const PROTOCOL = 1;

/** What the reloadable part needs to take a session over again. The supervisor keeps it and never reads it. */
export type SessionMeta = {
  /** The orchestrator and a helper have none. */
  task?: string;
  role: StageRole | "orchestrator" | "helper";
  label: string;
  /** A stage session's way to hand in its work. waiting: its step is waiting for the hand-in. */
  grant?: { token: string; task: string; role: StageRole; context: GrantContext; waiting: boolean };
  /** A helper's record, and the token of its link to hand in on. */
  helper?: { id: string; token: string };
  /** The orchestrator's link to its tools. None on a session an Orbit from before ADR 0066 started. */
  orchestrator?: { token: string };
};

/** A request carries req, and its ok or failed repeats it. */
type Request = { req: number };

export type ClientMessage =
  /** The first message. */
  | { kind: "hello"; protocol: number }
  /** State is restored, so held MCP calls can be delivered. */
  | { kind: "ready" }
  /** Every message up to seq is applied and saved. */
  | { kind: "ack"; seq: number }
  /** The client picks the session's ID, so it can route events that arrive before the ok. */
  | (Request & { kind: "session.start"; session: string; options: Omit<SessionOptions, "onEvent">; meta: SessionMeta })
  | (Request & { kind: "session.meta"; session: string; meta: SessionMeta })
  | (Request & {
      kind: "session.prompt";
      session: string;
      turn: string;
      text: string;
      images?: Image[];
      command?: boolean;
    })
  | (Request & { kind: "session.cancel"; session: string })
  /** Sets the session's model or effort through its config option, so its conversation stays. The ok carries the options as they stand. */
  | (Request & { kind: "session.config"; session: string; what: "model" | "effort"; value: string })
  | (Request & { kind: "session.close"; session: string })
  | (Request & { kind: "mcp.open"; path: string })
  | (Request & { kind: "mcp.close"; path: string })
  /** The JSON-RPC answer to an mcp.call. No message when the call takes none, as a notification does. */
  | { kind: "mcp.reply"; id: string; message?: unknown }
  /** Deliver no more MCP calls to me. */
  | { kind: "reloading" }
  /** The TUI has the terminal, and puts it back when it quits. Sent only to a supervisor that set ORBIT_SCREEN. */
  | { kind: "screen.taken" }
  /** The TUI has stopped with its screen still up, for the next one to draw over. End me and start it. */
  | { kind: "screen.left" }
  /** Close every session and exit. */
  | (Request & { kind: "stop" });

/** A live session, as welcome lists it. */
export type SessionInfo = {
  session: string;
  meta: SessionMeta;
  /** The running turn's ID, if one is running. */
  turn?: string;
  images?: boolean;
  options?: OfferedOption[];
  commands?: AgentCommand[];
  /** The agent's own ID for the session (ACP), saved so a full restart can resume it. */
  sessionId?: string;
};

/** A message that's kept until it's acked. seen: a replay of one the old client had acked. */
type Buffered = { seq: number; session: string; seen?: true };

export type SupervisorMessage =
  /**
   * changed: the supervisor's own files that differ from the ones it started with.
   * picksInstructions: session.start can carry instructionsBySandbox. A supervisor from before that field never sends it,
   * and would start the session with no instructions.
   */
  | {
      kind: "welcome";
      protocol: number;
      mcp: string;
      changed: string[];
      sessions: SessionInfo[];
      picksInstructions?: true;
    }
  /** Why this client can't connect. */
  | { kind: "refused"; reason: string }
  /** images and sandbox answer session.start: whether the agent takes images in a prompt, and where it runs. */
  | {
      kind: "ok";
      req: number;
      images?: boolean;
      options?: OfferedOption[];
      sessionId?: string;
      resumed?: boolean;
      resumeFailed?: string;
      sandbox?: SandboxState;
    }
  /** guard: the session was refused because its guard check failed. A supervisor from before this field never sends it. */
  | { kind: "failed"; req: number; error: string; guard?: true }
  /** No turn: the agent said it between turns, such as its commands at the start. */
  | (Buffered & { kind: "event"; turn?: string; event: AgentEvent })
  | (Buffered & { kind: "turn.end"; turn: string; error?: string })
  /** message is the JSON-RPC message. */
  | { kind: "mcp.call"; id: string; path: string; message: unknown };

/** Writes messages to a socket. Bun's socket.write takes only what fits, so call flush from drain to send the rest. */
export function sender<M extends ClientMessage | SupervisorMessage>(socket: { write(bytes: Uint8Array): number }) {
  const queue: Uint8Array[] = [];
  const encoder = new TextEncoder();
  const flush = () => {
    while (queue.length) {
      const head = queue[0]!;
      // write returns -1 on a closed socket.
      const took = Math.max(0, socket.write(head));
      if (took < head.length) {
        queue[0] = head.subarray(took);
        return;
      }
      queue.shift();
    }
  };
  return {
    send(message: M) {
      queue.push(encoder.encode(JSON.stringify(message) + "\n"));
      flush();
    },
    flush,
  };
}

/**
 * Takes a socket's chunks and calls onMessage once per line. It decodes across chunks, so a split character survives.
 * The other end is Orbit's own code, so a message's shape isn't checked. A line that isn't JSON throws.
 */
export function receiver<M extends ClientMessage | SupervisorMessage>(onMessage: (message: M) => void) {
  const decoder = new TextDecoder();
  let buffer = "";
  return (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      onMessage(JSON.parse(line) as M);
    }
  };
}
