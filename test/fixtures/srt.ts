import { onTestFinished, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Env } from "../../src/sandbox/interface.ts";
import { machine } from "../../src/sandbox/machine.ts";
import * as refusals from "../../src/sandbox/refusals.ts";
import { checkedRuntimes } from "../../src/sandbox/srt.ts";
import * as systems from "../../src/sandbox/systems.ts";

const SRT = "@anthropic-ai/sandbox-runtime",
  VERSION = "0.0.84";

/** A file of the real srt. It's found by the package's name, because a task's worktree has no node_modules of its own. */
export const realSrt = (file: string) => Bun.resolveSync(`${SRT}/${file}`, import.meta.dir);

/** Writes the fake srt as the npm package lays it out, in a node_modules folder. */
export function fakeSrt(modules: string, version = VERSION) {
  const dir = join(modules, SRT);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: SRT, version, bin: { srt: "dist/cli.js" }, engines: { node: ">=22.12.0" } }),
  );
  // It holds the callbacks for sites that no list names and for a rule's condition, when it's given them. The rest is the real srt's.
  writeFileSync(
    join(dir, "dist/index.js"),
    "export const SandboxManager = { initialize: async (config, ask) => ({ ask, holds: config.network?.ruleCallbacks?.holds }) };\n",
  );
  mkdirSync(join(dir, "dist/sandbox"), { recursive: true });
  mkdirSync(join(dir, "dist/utils"), { recursive: true });
  writeFileSync(
    join(dir, "dist/utils/shell-quote.js"),
    `export * from ${JSON.stringify(realSrt("dist/utils/shell-quote.js"))};\n`,
  );
  for (const f of ["address", "parent-proxy", "resolved-address-guard", "tls-terminate-proxy"])
    writeFileSync(
      join(dir, `dist/sandbox/${f}.js`),
      `export * from ${JSON.stringify(realSrt(`dist/sandbox/${f}.js`))};\n`,
    );
  writeFileSync(
    join(dir, "dist/cli.js"),
    `import { SandboxManager } from "./index.js";\nglobalThis.callbacks = await SandboxManager.initialize({});\nawait import(${JSON.stringify(join(import.meta.dir, "fake-srt.ts"))});\n`,
  );
  return dir;
}

function script(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
}

/** Puts what srt needs on Linux on a test machine's PATH. They do nothing. */
export function addLinuxPrograms(bin: string) {
  for (const program of ["bwrap", "socat", "rg"]) script(join(bin, program), "exit 0");
}

/**
 * Puts Orbit on a machine of this kind for one test (none: a system Orbit's sandbox doesn't run on): its own folder, with the fake srt or none, and a node of this version
 * on PATH, or none. Every other test is on neither, with none of it (test/no-npm.ts). layout: where Orbit is, a clone or an
 * npm install. reported: what macOS's log says the sandbox refused, whichever session asks. every: how many it says at a
 * time, 60 ms apart. All at once without.
 */
export function onMachine(
  platform: "darwin" | "linux" | "none",
  srt?: "installed",
  {
    node = "26.13.1",
    layout = "clone",
    reported = [],
    every = 0,
  }: { node?: string | null; layout?: "clone" | "npm"; reported?: string[]; every?: number } = {},
) {
  const before = { ...machine };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-srt-")));
  onTestFinished(() => {
    delete machine.path;
    delete machine.root;
    delete machine.log;
    Object.assign(machine, before);
    rmSync(dir, { recursive: true, force: true });
  });
  const bin = join(dir, "bin"),
    root = layout === "npm" ? join(dir, "g/node_modules/@olimorris/orbit") : join(dir, "orbit");
  const modules = layout === "npm" ? join(dir, "g/node_modules") : join(root, "node_modules");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { [SRT]: VERSION } }));
  // Not Orbit's own copy. Running it would leave a mark.
  script(join(bin, "srt"), `touch '${join(dir, "wrong-srt-ran")}'`);
  if (node)
    script(
      join(bin, "node"),
      `[ "$1" = -p ] && { echo '["${node}","${join(bin, "node")}"]'; exit; }\nexec '${process.execPath}' "$@"`,
    );
  if (srt) fakeSrt(modules);
  writeFileSync(
    join(dir, "reported"),
    ["Filtering the log data", ...reported.map((eventMessage) => JSON.stringify({ eventMessage }))]
      .map((l) => l + "\n")
      .join(""),
  );
  const log = join(dir, "log");
  const said = join(dir, "reported"),
    lines = reported.length + 1;
  const parts = every
    ? Array.from(
        { length: Math.ceil(lines / every) },
        (_, n) => `sed -n '${n * every + 1},${(n + 1) * every}p' '${said}'\nsleep 0.06`,
      )
    : [`cat '${said}'`];
  script(log, `${parts.join("\n")}\nexec sleep 60`);
  Object.assign(machine, { platform, path: bin, root, log });
  return { dir, bin, root, modules };
}

/**
 * Takes the waits out of a test that isn't about them. srt is really tried once for each machine, set of sites and FAKE_SRT,
 * not before each session and check, and nothing waits for macOS's log to catch up. Don't use it in a test that changes the
 * fake srt's files after a session or check. refuses: onMachine's log reports something, so a note waits only for that.
 */
export function skipSandboxWaits(refuses = false) {
  const { checkSandbox } = systems,
    { watchRefusals } = refusals;
  const tried = new Map<string, { env: Env; health: ReturnType<typeof checkSandbox> }>();
  const probe = spyOn(systems, "checkSandbox").mockImplementation(async (env = process.env, off, sites) => {
    if (off || machine.platform === "none") return checkSandbox(env, off, sites);
    const key = JSON.stringify([machine.root, machine.path, machine.platform, sites, env.FAKE_SRT]);
    const first = tried.get(key) ?? { env, health: checkSandbox(env, off, sites) };
    tried.set(key, first);
    const health = await first.health;
    const runtime = checkedRuntimes.get(first.env);
    if (runtime) checkedRuntimes.set(env, runtime);
    return health;
  });
  const watch = spyOn(refusals, "watchRefusals").mockImplementation((box, watched) => {
    const real = watchRefusals(box, watched);
    return {
      ...real,
      settled: async (agent) => {
        for (const end = Date.now() + 10_000; refuses && !real.note(agent) && Date.now() < end; ) await Bun.sleep(5);
        return real.note(agent);
      },
    };
  });
  onTestFinished(() => {
    probe.mockRestore();
    watch.mockRestore();
  });
}
