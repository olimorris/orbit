// The real TUI under the real supervisor, with a fake orchestrator, for the tests that record what a reload writes to the
// terminal. Run as a process of its own: bun reload-app.ts <repo>. While the repo has a file named broken, a new child
// fails to start. While it has one named slow, a new child takes a second longer. restart has it ask for a full restart, and
// old has it start as it would under a supervisor from before this one could look after a screen.
import { fileURLToPath } from "node:url";
import type { SessionOptions } from "../../src/acp/session.ts";
import { supervise } from "../../src/supervisor/main.ts";

const repo = process.argv[2]!;
let replies = 0;
/** Answers each message with a reply long enough to scroll. Code and a table take OpenTUI a few frames to lay out. */
const start = async (options: SessionOptions) => ({
  sessionId: "acp-1",
  resumed: !!options.resume,
  async prompt() {
    const n = ++replies;
    const lines = Array.from({ length: 12 }, (_, i) => `Reply ${n} line ${i + 1}.`).join("\n\n");
    options.onEvent({ kind: "text", text: `${lines}\n\n\`\`\`ts\nconst n = ${n};\n\`\`\`\n\n| a | b |\n| --- | --- |\n| ${n} | wide 日本 |` });
    options.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const child = [
  'if [ -e slow ]; then sleep 1; fi',
  'if [ -e restart ]; then exit 76; fi',
  'if [ -e old ]; then unset ORBIT_SCREEN ORBIT_TTY; fi',
  'if [ -e broken ]; then echo "SyntaxError: the new code is broken" >&2; exit 1; fi',
  'exec "$0" "$@"',
].join("; ");
// As src/cli.ts does: the agent sessions' own handler would exit before the supervisor's.
for (const sig of ["SIGHUP", "SIGTERM"] as const) process.removeAllListeners(sig);
const code = await supervise({
  repo, args: [], start: start as never, tty: true, env: { HOME: repo },
  command: ["sh", "-c", child, process.execPath, "--preload", file("../no-npm.ts"), file("../../src/cli.ts")],
});
console.log(`\nSUPERVISOR EXIT ${code}`);
process.exit(code);
