// Throwaway. The "reloadable part": "start" prompts both agents, "resume" only listens.
import { receiver, sender } from "./wire.ts";

const [socketPath, mode] = process.argv.slice(2) as [string, "start" | "resume" | "second"];
const say = (...a: unknown[]) => console.log(`[client ${mode} ${process.pid}]`, ...a);

// Claude Code refuses a bare `sleep 25`, so the waits go through bun.
const prompt = (agent: string) =>
  `Run these three commands with your shell tool, one call each, in the foreground: \`bun -e "await Bun.sleep(5000)"\`, then \`echo while-down\`, then \`bun -e "await Bun.sleep(25000)"\`. Then reply with exactly: DONE ${agent}`;

const done = new Set<string>();
const text: Record<string, string> = {};
let replay = 0, out: ReturnType<typeof sender>;
const read = receiver((m) => {
  if (m.type === "refused") { say("refused:", m.reason); process.exit(0); }
  if (m.type === "welcome") {
    replay = m.lastSeq;
    say(`welcome: sessions ${m.sessions.join(", ")}, ${m.buffered} buffered`);
    // A turn whose end the old client already acked isn't sent again.
    for (const agent of m.finished) { done.add(agent); say(`${agent} had finished before this client connected`); }
    if (mode === "start") for (const agent of m.sessions) out.send({ type: "prompt", agent, text: prompt(agent) });
    return;
  }
  const buffered = mode === "resume" && m.seq <= replay;
  say(`#${m.seq} ${buffered ? "BUFFERED" : "live    "} ${m.agent} ${m.kind}: ${JSON.stringify(m.text).slice(0, 90)}`);
  out.send({ type: "ack", seq: m.seq });
  if (m.kind === "text") text[m.agent] = (text[m.agent] ?? "") + m.text;
  if (m.kind === "done") done.add(m.agent);
  if (done.size === 2) {
    for (const [agent, t] of Object.entries(text)) say(`${agent} said since reconnecting: ${JSON.stringify(t.slice(-120))}`);
    say("both turns finished");
    process.exit(0);
  }
});
const socket = await Bun.connect({ unix: socketPath, socket: { data: (_s, c) => read(c), drain: () => out.flush(), close: () => process.exit(1) } });
out = sender(socket);
out.send({ type: "hello" });
