// The supervisor's MCP listener (ADR 0019). It passes each call to the reloadable part, holds calls while that's down,
// and never reads a tool's arguments.
import type { SupervisorMessage } from "./wire.ts";

export type McpCall = Extract<SupervisorMessage, { kind: "mcp.call" }>;

/** How long a call is held for a client, in milliseconds. */
const HOLD = 45_000;

const RELOADING = "Orbit is reloading. Nothing happened. Call this again.";
const RESTARTED = "Orbit restarted during this call. It may or may not have happened. Check before you call it again.";

type Rpc = { id?: string | number | null; method?: string } | null;
type Pending = { call: McpCall; answer: (response: Response) => void; timer?: ReturnType<typeof setTimeout> };

const rpcError = (message: Rpc, code: number, text: string, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: message?.id ?? null, error: { code, message: text } }, { status });

const notOpen = (message: Rpc) =>
  rpcError(message, -32001, "This stage link isn't open. Its session is over, or the link is wrong.", 404);

/** A tool call fails in its result, so the agent reads why. Anything else fails as a JSON-RPC error. */
function fail({ call, answer }: Pending, text: string) {
  const message = call.message as Rpc;
  answer(
    message?.method === "tools/call"
      ? Response.json({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: true } })
      : rpcError(message, -32000, text),
  );
}

export function serveSupervisorMcp({ holdMs = HOLD }: { holdMs?: number } = {}) {
  const paths = new Set<string>();
  // Both are in arrival order.
  const held = new Map<string, Pending>();
  const delivered = new Map<string, Pending>();
  let send: ((call: McpCall) => void) | undefined;
  let isReady = false;
  let count = 0;

  const deliver = (id: string, pending: Pending) => {
    clearTimeout(pending.timer);
    held.delete(id);
    delivered.set(id, pending);
    send!(pending.call);
  };

  const forward = (path: string, message: Rpc) =>
    new Promise<Response>((answer) => {
      const id = String(++count);
      const pending: Pending = { call: { kind: "mcp.call", id, path, message }, answer };
      if (isReady) return deliver(id, pending);
      held.set(id, pending);
      pending.timer = setTimeout(() => {
        held.delete(id);
        fail(pending, RELOADING);
      }, holdMs);
    });

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // a call can be held, or a tool can take longer than Bun's 10-second default
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      let message: Rpc;
      try {
        message = (await req.json()) as Rpc;
      } catch {
        return rpcError(null, -32700, "parse error", 400);
      }
      const path = new URL(req.url).pathname;
      if (!paths.has(path)) return notOpen(message);
      // A notification takes no answer, and Orbit does nothing with one.
      if (message?.id === undefined || message.id === null) return new Response(null, { status: 202 });
      return forward(path, message);
    },
  });

  return {
    /** The base URL. It stays the same for as long as the supervisor runs. */
    url: `http://127.0.0.1:${http.port}`,
    open(path: string) {
      paths.add(path);
    },
    close(path: string) {
      paths.delete(path);
      for (const [id, pending] of held) {
        if (pending.call.path !== path) continue;
        clearTimeout(pending.timer);
        held.delete(id);
        pending.answer(notOpen(pending.call.message as Rpc));
      }
    },
    /** A client connected. Calls are held until it's ready. */
    attach(sender: (call: McpCall) => void) {
      send = sender;
      isReady = false;
    },
    ready() {
      if (!send) return;
      isReady = true;
      for (const [id, pending] of held) {
        if (!isReady) break;
        deliver(id, pending);
      }
    },
    /** The client takes no more calls. It can still answer the ones it has. */
    reloading() {
      isReady = false;
    },
    /** The client is gone. What it had may or may not have happened, so it's never delivered again. */
    detach() {
      send = undefined;
      isReady = false;
      for (const pending of delivered.values()) fail(pending, RESTARTED);
      delivered.clear();
    },
    /** Answers a delivered call. No message when the call takes none. */
    reply(id: string, message?: unknown) {
      const pending = delivered.get(id);
      if (!pending) return;
      delivered.delete(id);
      pending.answer(message === undefined ? new Response(null, { status: 202 }) : Response.json(message));
    },
    stop() {
      for (const { timer } of held.values()) clearTimeout(timer);
      held.clear();
      delivered.clear();
      http.stop(true);
    },
  };
}
