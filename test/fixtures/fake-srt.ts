export {};
// Stands in for srt in the sandbox tests. It takes the same command line and policy file, but holds nothing for real: it
// refuses only a `touch` outside the policy's allowWrite, which is how Orbit checks that srt works. FAKE_SRT changes that:
// "leaky" lets every touch through, "broken" fails every command, "writes" lets every write to GitHub through, and
// FAKE_SRT_KEEP copies each session's policy there, with `asks` when it was given a callback for sites that no list names, and
// `judges` for one that judges a request. Beside it, in <file>.run, is what srt was started with. A `curl` goes nowhere: srt's
// own rules say what they'd make of it. FAKE_ASK_SITES=<hosts> prints what the callback for sites answers.
// FAKE_SRT_SAYS=<text> is what it writes to stderr as a session starts, when SRT_DEBUG is on.
import { writeFileSync } from "node:fs";
import { refusalOfRequest } from "@anthropic-ai/sandbox-runtime/dist/sandbox/network-rules.js";

const args = process.argv.slice(2);
if (args[0] !== "--settings" || args[2] !== "--") {
  console.error("Error: fake srt got other arguments");
  process.exit(1);
}
const file = args[1]!,
  command = args.slice(3);
const policy = await Bun.file(file).json();
if (process.env.FAKE_SRT === "broken") {
  console.error("Error: sandbox-exec didn't start");
  process.exit(1);
}
if (command[0]!.endsWith("/touch")) {
  const allowed = policy.filesystem.allowWrite.some((p: string) => command[1]!.startsWith(p + "/"));
  if (!allowed && process.env.FAKE_SRT !== "leaky") {
    console.error(`touch: ${command[1]}: Operation not permitted`);
    process.exit(1);
  }
  writeFileSync(command[1]!, "");
  process.exit(0);
}
const { ask, holds } = (
  globalThis as unknown as {
    callbacks: {
      ask?: (at: { host: string; port: number }) => Promise<unknown>;
      holds?: (when: unknown, request: Request) => Promise<boolean>;
    };
  }
).callbacks;
if (command[0]!.endsWith("/curl")) {
  const after = (flag: string) => command.flatMap((a, n) => (a === flag ? [command[n + 1]!] : []));
  for (const [n, url] of command.filter((a) => a.startsWith("https://")).entries()) {
    const [name, value] = after("-H")[n]!.split(": ");
    const request = new Request(url, { method: "POST", headers: { [name!]: value! }, body: after("-d")[n] });
    const refusal =
      process.env.FAKE_SRT === "writes"
        ? undefined
        : await refusalOfRequest({ ...policy.network, ruleCallbacks: { holds } }, request, {} as never);
    console.log(refusal ?? '{"message":"Not Found"}');
  }
  process.exit(0);
}
if (process.env.FAKE_ASK_SITES) {
  const hosts = process.env.FAKE_ASK_SITES.split(" ");
  console.log(
    JSON.stringify(ask && (await Promise.all(hosts.map(async (host) => [host, await ask({ host, port: 443 })])))),
  );
  process.exit(0);
}
if (process.env.FAKE_SRT_KEEP) {
  writeFileSync(
    process.env.FAKE_SRT_KEEP,
    JSON.stringify({ ...policy, ...(ask ? { asks: true } : {}), ...(holds ? { judges: true } : {}) }),
  );
  writeFileSync(
    process.env.FAKE_SRT_KEEP + ".run",
    JSON.stringify({ command, preloads: process.execArgv, env: process.env }),
  );
}
if (process.env.FAKE_SRT_SAYS && process.env.SRT_DEBUG) console.error(process.env.FAKE_SRT_SAYS);
const child = Bun.spawn(command, {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env, TMPDIR: process.env.CLAUDE_CODE_TMPDIR },
});
process.on("SIGTERM", () => child.kill());
process.exit(await child.exited);
