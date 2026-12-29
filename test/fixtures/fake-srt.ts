export {};
// Stands in for srt in the sandbox tests. It takes the same command line and policy file, but holds nothing for real: it
// refuses only a `touch` outside the policy's allowWrite, which is how Orbit checks that srt works. FAKE_SRT changes that:
// "leaky" lets every touch through, "broken" fails every command, and FAKE_SRT_KEEP copies each session's policy there.
// FAKE_SRT_SAYS=<text> is what it writes to stderr as a session starts, when SRT_DEBUG is on.
import { copyFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] !== "--settings" || args[2] !== "--") { console.error("Error: fake srt got other arguments"); process.exit(1); }
const file = args[1]!, command = args.slice(3);
const policy = await Bun.file(file).json();
if (process.env.FAKE_SRT === "broken") { console.error("Error: sandbox-exec didn't start"); process.exit(1); }
if (command[0]!.endsWith("/touch")) {
  const allowed = policy.filesystem.allowWrite.some((p: string) => command[1]!.startsWith(p + "/"));
  if (!allowed && process.env.FAKE_SRT !== "leaky") { console.error(`touch: ${command[1]}: Operation not permitted`); process.exit(1); }
  writeFileSync(command[1]!, "");
  process.exit(0);
}
if (process.env.FAKE_SRT_KEEP) copyFileSync(file, process.env.FAKE_SRT_KEEP);
if (process.env.FAKE_SRT_SAYS && process.env.SRT_DEBUG) console.error(process.env.FAKE_SRT_SAYS);
const child = Bun.spawn(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: { ...process.env, TMPDIR: process.env.CLAUDE_CODE_TMPDIR } });
process.on("SIGTERM", () => child.kill());
process.exit(await child.exited);
