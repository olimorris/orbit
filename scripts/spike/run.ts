// Throwaway. Supervisor up, client 1 prompts and is killed mid-turn, client 2 reconnects. See README.md.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { receiver, sender } from "./wire.ts";

const dir = mkdtempSync("/tmp/rspike-");
const socket = join(dir, "s.sock");
const say = (...a: unknown[]) => console.log("[run]", ...a);
const file = (name: string) => new URL(name, import.meta.url).pathname;

/** Runs one script, echoes its output and lets the caller wait for a line. */
function spawn(script: string, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, file(script), ...args], { stdout: "pipe", stderr: "inherit" });
  const lines: string[] = [];
  const waiting: { test: (l: string) => boolean; done: () => void }[] = [];
  const split = receiverLines((line) => {
    console.log(line);
    lines.push(line);
    for (const w of waiting) if (w.test(line)) w.done();
  });
  void (async () => { for await (const c of proc.stdout) split(c); })();
  const until = (test: (l: string) => boolean) => Promise.race([
    new Promise<void>((done) => (lines.some(test) ? done() : waiting.push({ test, done }))),
    proc.exited.then(async () => { await Bun.sleep(200); if (!lines.some(test)) throw new Error(`${script} exited early`); }),
    Bun.sleep(180_000).then(() => { throw new Error(`timed out waiting on ${script}`); }),
  ]);
  return { proc, until };
}
function receiverLines(on: (line: string) => void) {
  let buffer = "";
  const decoder = new TextDecoder();
  return (c: Uint8Array) => { buffer += decoder.decode(c, { stream: true }); const parts = buffer.split("\n"); buffer = parts.pop()!; parts.forEach(on); };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const supervisor = spawn("./supervisor.ts", socket, dir);
let adapters: number[] = [];
try {
  await supervisor.until((l) => l.includes("listening"));

  const first = spawn("./client.ts", socket, "start");
  // Wait until each agent is running a tool, or its turn has already ended.
  const busy = new Set<string>(), over = new Set<string>();
  await first.until((l) => {
    const m = / (claude|codex) (tool|done): /.exec(l);
    if (m) (m[2] === "tool" ? busy : over).add(m[1]!);
    return new Set([...busy, ...over]).size === 2;
  });
  for (const agent of ["claude", "codex"]) say(`${agent} ${over.has(agent) ? "had ALREADY FINISHED: not mid-turn" : "is mid-turn"}`);
  say("SIGKILL the client");
  first.proc.kill("SIGKILL");
  await first.proc.exited;

  await Bun.sleep(15_000);
  say("reconnecting after 15s");
  const second = spawn("./client.ts", socket, "resume");
  await second.until((l) => l.includes("welcome"));
  await spawn("./client.ts", socket, "second").proc.exited;
  await second.until((l) => l.includes("both turns finished"));

  // What happens to the adapters when the supervisor dies without a chance to clean up?
  const ps = await new Response(Bun.spawn(["pgrep", "-P", String(supervisor.proc.pid)], { stdout: "pipe" }).stdout).text();
  adapters = ps.trim().split("\n").map(Number);
  say(`SIGKILL the supervisor. Its children: ${adapters.join(" ")}`);
  supervisor.proc.kill("SIGKILL");
  await Bun.sleep(5000);
  for (const pid of adapters) say(`adapter ${pid} ${alive(pid) ? "is still running" : "exited on its own"}`);
} finally {
  supervisor.proc.kill();
  for (const pid of adapters) if (alive(pid)) process.kill(pid);
  process.exit(0);
}
