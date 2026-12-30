import type { SandboxState, SessionOptions } from "../../src/acp/session.ts";
import { memoryUpdate } from "../../src/memory.ts";
import type { ClientEvent, SupervisorClient } from "../../src/supervisor/client.ts";
import type { SessionInfo } from "../../src/supervisor/wire.ts";

export const orchestratorSession: SessionInfo = {
  session: "s1",
  meta: { role: "orchestrator", label: "orchestrator", orchestrator: { token: "kept" } },
  images: true,
};

/** An agent session that records its prompts. end finishes the oldest one still running, and fail ends it with an error. */
export function agent() {
  const prompts: string[] = [];
  const turns: PromiseWithResolvers<void>[] = [];
  let closed = false;
  const session = {
    images: true,
    prompt(text: string) {
      prompts.push(text);
      const turn = Promise.withResolvers<void>();
      turns.push(turn);
      return turn.promise;
    },
    async cancel() {},
    close() {
      closed = true;
    },
  };
  return {
    session,
    prompts,
    end: () => turns.shift()!.resolve(),
    fail: (e: unknown) => turns.shift()!.reject(e),
    isClosed: () => closed,
  };
}

/**
 * A fake supervisor client. replay is what it kept: sent on attach, as the client does with held messages.
 * acp: the agent gives each session this ID, and resumes it unless fails says why not.
 * runs: where each start finds its session runs. starts then holds the instructions it picked. "older": the supervisor is
 * from before it could pick any.
 */
export function supervisor(
  sessions: SessionInfo[] = [],
  replay: (ClientEvent | { end: string })[] = [],
  acp?: { id: string; fails?: string },
  runs: (() => SandboxState) | "older" = () => "none",
) {
  const a = agent();
  const starts: SessionOptions[] = [];
  let onEvent: (e: ClientEvent) => void = () => {};
  let onEnd: (turn: string, error: string | undefined) => void = () => {};
  const client: Pick<SupervisorClient, "welcome" | "start" | "attach" | "setMeta"> = {
    welcome: {
      protocol: 1,
      mcp: "",
      changed: [],
      sessions,
      ...(runs === "older" ? {} : { picksInstructions: true as const }),
    },
    async start({ instructionsBySandbox, ...o }) {
      const sandbox = runs === "older" ? undefined : runs();
      starts.push(sandbox && instructionsBySandbox ? { ...o, instructions: instructionsBySandbox[sandbox] } : o);
      onEvent = o.onEvent;
      const resumed = !!acp && !!o.resume && !acp.fails;
      return {
        id: "new",
        ...a.session,
        sandbox,
        ...(acp
          ? {
              sessionId: resumed ? o.resume : acp.id,
              resumed,
              ...(o.resume && !resumed ? { resumeFailed: acp.fails ?? "no such session" } : {}),
            }
          : {}),
      };
    },
    attach(id, event, end) {
      onEvent = event;
      onEnd = end ?? onEnd;
      for (const m of replay) "end" in m ? onEnd(m.end, undefined) : onEvent(m);
      return { id, ...a.session };
    },
    async setMeta() {},
  };
  return {
    ...a,
    client,
    starts,
    event: (e: ClientEvent) => onEvent(e),
    turnEnd: (turn: string) => onEnd(turn, undefined),
  };
}

/** The instructions an orchestrator's start uses for a session that runs there. Tests are on a machine with no sandbox unless they say otherwise. */
export const instructionsOf = (o: SessionOptions, runs: SandboxState = "none") =>
  o.instructionsBySandbox?.[runs] ?? o.instructions;

export async function until(check: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out");
}

/** What the first turn after a reload or a compaction carries, with nothing remembered. */
export const NO_MEMORY = memoryUpdate("") + "\n\n";
/** What Orbit reads back from a global memory file holding this, with no project memory. */
export const everywhere = (text: string) => (text ? `For every repo (~/.config/orbit/memory.md):\n\n${text}` : "");
