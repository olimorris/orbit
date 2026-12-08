// Throwaway. Holds a live Claude and Codex session, and buffers their updates for whoever connects.
import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { rmSync } from "node:fs";
import { receiver, sender } from "./wire.ts";

const [socketPath, cwd] = process.argv.slice(2) as [string, string];
const say = (...a: unknown[]) => console.log("[supervisor]", ...a);

// Events stay here until the client acks them.
let seq = 0;
const unacked: any[] = [];
let client: ReturnType<typeof sender> | undefined;
let current: unknown;
const ended = new Set<string>();
const emit = (agent: string, e: object) => {
  const m = { type: "event", seq: ++seq, agent, ...e };
  unacked.push(m);
  client?.send(m);
};

// Without these, an agent started from inside Claude Code thinks it's nested.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|REX_|TMUX)/.test(k) || k === "CLAUDE_CONFIG_DIR"));

async function start(agent: "claude" | "codex") {
  const bin = new URL(`../../node_modules/.bin/${agent === "codex" ? "codex-acp" : "claude-agent-acp"}`, import.meta.url).pathname;
  const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore", cwd, env });
  void proc.exited.then((code) => say(`${agent} adapter exited`, code));
  const output = new WritableStream<Uint8Array>({ write(c) { proc.stdin.write(c); proc.stdin.flush(); } });
  const conn = acp.client({ name: "ratchet-spike" })
    .onRequest("session/request_permission", async ({ params }: any) => {
      const allow = params.options.find((o: any) => o.kind === "allow_once") ?? params.options[0];
      emit(agent, { kind: "permission", text: params.title });
      return { outcome: { outcome: "selected" as const, optionId: allow.optionId } };
    })
    .connect(acp.ndJsonStream(output, proc.stdout as ReadableStream<Uint8Array>));
  await conn.agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, info: { name: "ratchet-spike", version: "0" }, capabilities: {} });
  const session = await conn.agent.buildSession({ cwd, mcpServers: [], ...(agent === "claude" ? { _meta: { claudeCode: { options: { strictMcpConfig: true } } } } : {}) }).start();
  if (agent === "claude") await session.setConfigOption({ configId: "model", type: "id", value: "haiku" });
  say(`${agent} session ${session.sessionId} on pid ${proc.pid}`);

  let prompted = false;
  void (async () => {
    for (;;) {
      const m: any = await session.nextUpdate().catch(() => null);
      if (!m) return;
      const u = m.update;
      if (m.kind === "stop") { if (prompted) { prompted = false; ended.add(agent); emit(agent, { kind: "done", text: u.stopReason ?? "(no stopReason)" }); } }
      else if (u.sessionUpdate === "agent_message_chunk") emit(agent, { kind: "text", text: u.content.text ?? "" });
      else if (u.sessionUpdate === "tool_call_update") emit(agent, { kind: "tool", text: `${u.title ?? u.toolCallId} ${u.status ?? ""}`.trim() });
      else if (u.sessionUpdate === "state_update") emit(agent, { kind: "state", text: u.state });
    }
  })();

  return { proc, prompt: async (text: string) => { prompted = true; await session.prompt(text); say(`${agent} accepted the prompt`); } };
}

const agents = { claude: await start("claude"), codex: await start("codex") };

rmSync(socketPath, { force: true });
Bun.listen<{ out: ReturnType<typeof sender>; read: (b: Uint8Array) => void }>({
  unix: socketPath,
  socket: {
    open(socket) {
      const out = sender(socket);
      socket.data = { out, read: receiver((m) => {
        if (m.type === "hello") {
          if (client) { out.send({ type: "refused", reason: "another client is connected" }); socket.end(); return; }
          client = out; current = socket;
          say(`client connected, replaying ${unacked.length} buffered events`);
          const finished = [...ended].filter((a) => !unacked.some((e) => e.agent === a && e.kind === "done"));
          out.send({ type: "welcome", buffered: unacked.length, lastSeq: seq, sessions: Object.keys(agents), finished });
          for (const e of unacked) out.send(e);
        }
        else if (m.type === "ack") { while (unacked.length && unacked[0].seq <= m.seq) unacked.shift(); }
        else if (m.type === "prompt") void agents[m.agent as "claude"].prompt(m.text);
        else if (m.type === "quit") process.exit(0);
      }) };
    },
    data(socket, chunk) { socket.data.read(chunk); },
    drain(socket) { socket.data.out.flush(); },
    close(socket) { if (socket === current) { client = undefined; current = undefined; say("client gone, buffering"); } },
  },
});
say("listening", `pid ${process.pid}`, `adapters ${agents.claude.proc.pid} ${agents.codex.proc.pid}`);
