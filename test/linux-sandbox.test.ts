// The sandbox on Linux (ADR 0084). Nothing here is held for real: the sessions and checks run in a stand-in for srt, and the
// real srt runs with stand-ins for the programs that would hold it. `scripts/sandbox-live-test.ts` is the live test.
import { afterAll, afterEach, expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { killAgents, startAgent, type AgentEvent, type SessionOptions } from "../src/acp/session.ts";
import { claudeGuard } from "../src/agents/claude.ts";
import { withMounts } from "../src/sandbox/linux/linux.mjs";
import type { SandboxNeeds } from "../src/agents/guard.ts";
import { isOwned } from "../src/guard/owned.ts";
import { readOnlyAccess } from "../src/sandbox/access.ts";
import { linux } from "../src/sandbox/linux/linux.ts";
import { isPlaceholder, MOST_MOUNTS, openOwned } from "../src/sandbox/linux/placeholders.ts";
import { machine } from "../src/sandbox/machine.ts";
import { notOwned } from "../src/sandbox/ownership.ts";
import { buildNote, seenRefused, watchRefusals, type Opens } from "../src/sandbox/refusals.ts";
import { sandboxed } from "../src/sandbox/sandbox.ts";
import { checkedRuntimes } from "../src/sandbox/srt.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import * as git from "../src/tasks/git.ts";
import { parseOwnedPaths } from "../src/tasks/results/spec.ts";
import { checkedEnv } from "./fixtures/checked-env.ts";
import { onMachine, realSrt } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

afterEach(killAgents);

const claudeHome = realpathSync(tempDir("orbit-claude-")),
  realHome = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = claudeHome;
afterAll(() => {
  if (realHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = realHome;
  rmSync(claudeHome, { recursive: true, force: true });
});
const savedIn = (cwd: string) => join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));

const temp = (name: string) => {
  const dir = realpathSync(tempDir(name));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};
const exactly = (path: string) => ({ path, literal: true });

/** A repo with a commit, and a task's worktree in it. */
async function setUp(files: Record<string, string> = { "src/a.ts": "a", "one.ts": "1" }) {
  const repo = temp("orbit-repo-"),
    cwd = join(repo, ".orbit/state/worktrees/T1"),
    tmp = temp("orbit-tasktmp-"),
    kept = join(temp("orbit-kept-"), "policy.json");
  put(repo, { ...files, ".gitignore": ".orbit\nnode_modules\n" });
  await $`git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm one`.cwd(repo).quiet();
  await $`git worktree add -q -b t1 ${cwd}`.cwd(repo).quiet();
  const logs = temp("orbit-log-"),
    file = join(logs, "log.jsonl");
  initLog(logs, {}, file);
  onTestFinished(stopLog);
  const logged = (name: string) => {
    flushLog();
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes(`"${name}"`))
      .map((l) => JSON.parse(l));
  };
  const policy = () => JSON.parse(readFileSync(kept, "utf8")),
    started = () => JSON.parse(readFileSync(kept + ".run", "utf8")).command as string[];
  const left = () =>
    (readdirSync(cwd, { recursive: true }) as string[]).filter((f) => f !== ".git" && !f.startsWith(".git/")).sort();
  return { repo, cwd, tmp, kept, logged, policy, started, left };
}
type SetUp = Awaited<ReturnType<typeof setUp>>;
const start = (s: SetUp, opts: Partial<SessionOptions> = {}) =>
  startAgent({
    agent: "claude",
    role: "implement",
    access: opts.role && opts.role !== "implement" ? "read-only" : "workspace-write",
    cwd: s.cwd,
    owned: ["src/**", "one.ts", "new/two.ts"],
    mcp: [{ name: "orbit", url: "http://127.0.0.1:4567/stage/abc" }],
    command: ["bun", join(import.meta.dir, "fixtures/fake-agent.ts")],
    onEvent: () => {},
    ...opts,
    env: { TMPDIR: s.tmp, FAKE_SRT_KEEP: s.kept, FAKE_RESUME: "1", ...opts.env },
  });
const check = (s: SetUp, command: string, more: { owned?: string[]; off?: boolean; stop?: AbortSignal } = {}) =>
  git.runCheck(s.cwd, command, "T1", undefined, more.stop, undefined, {
    owned: more.owned ?? ["src/**", "one.ts", "new/two.ts"],
    tmp: s.tmp,
    off: !!more.off,
  });
const boxes = () => readdirSync(realpathSync(tmpdir())).filter((f) => f.startsWith("orbit-sandbox-"));

// The policy

test("on Linux a worker's policy names only real paths, and holds nothing that only macOS reads", async () => {
  onMachine("linux", "installed");
  const s = await setUp();
  const session = await start(s);
  const { filesystem, network, ...rest } = s.policy();
  expect(rest).toEqual({});
  expect(network).toEqual({
    allowedDomains: expect.arrayContaining(["api.anthropic.com", "registry.npmjs.org"]),
    deniedDomains: [],
    allowLocalPorts: [4567],
  });
  expect(filesystem.allowWrite).toEqual(
    [s.tmp, join(s.cwd, "src"), join(s.cwd, "one.ts"), join(s.cwd, "new/two.ts"), savedIn(s.cwd)].map(exactly),
  );
  for (const { path } of filesystem.allowWrite) expect(existsSync(path)).toBe(true);
  expect(filesystem.denyWrite).toContainEqual(exactly(join(s.cwd, ".git")));
  expect(filesystem.denyWrite).toContainEqual(exactly(join(savedIn(s.cwd), "memory")));
  // What starts inside is the relay, for Orbit's port alone, and then the agent.
  const command = s.started();
  expect(command[1]).toMatch(/^ORBIT_SANDBOX=/);
  expect(command[3]).toEndWith("src/sandbox/linux/linux-relay.mjs");
  expect(command.slice(4, 6)).toEqual(["4567", "bun"]);
  session.close();
  await pollUntil(() => !existsSync(join(s.cwd, "new")));
  expect(s.left()).toEqual([".gitignore", "one.ts", "src", "src/a.ts"]);
});

for (const role of ["orchestrator", "spec", "research", "design", "report", "helper", "review"] as const)
  test(`on Linux a ${role} session starts inside, can write nothing of the repo, and can use Orbit's tools`, async () => {
    onMachine("linux", "installed");
    const s = await setUp();
    const own = role === "orchestrator" || role === "spec" || role === "helper" || role === "report";
    const session = await start(s, {
      role,
      cwd: own ? s.repo : s.cwd,
      owned: [],
      ...(role === "orchestrator"
        ? { sandboxAllows: { unixSockets: ["/run/docker.sock"], localPorts: [5432], writableFolders: [s.tmp] } }
        : {}),
    });
    session.close();
    expect(s.logged("session_start")[0].sandbox).toEqual({ on: true });
    const { filesystem, network, ...rest } = s.policy();
    for (const key of ["enableWeakerNetworkIsolation", "allowPty"]) expect(rest).not.toHaveProperty(key);
    expect(network.allowUnixSockets).toBeUndefined();
    expect(network.allowAllUnixSockets).toBeUndefined();
    expect(network.allowLocalPorts).toEqual(role === "orchestrator" ? [4567, 5432] : [4567]);
    const paths = filesystem.allowWrite.map((p: string | { path: string }) => (typeof p === "string" ? p : p.path));
    expect(paths.filter((p: string) => p.startsWith(s.repo))).toEqual([]);
    expect(paths.filter((p: string) => p.includes("*"))).toEqual([]);
    const command = s.started();
    expect(command[command.findIndex((a) => a.endsWith("/linux-relay.mjs")) + 1]).toBe(
      role === "orchestrator" ? "4567,5432" : "4567",
    );
  });

for (const [list, role, on] of [
  ["reposWithoutSandbox", "review", false],
  ["reposWithoutWorkerSandbox", "implement", false],
] as const)
  test(`on Linux ${list} takes a ${role} session outside`, async () => {
    onMachine("linux", "installed");
    const s = await setUp();
    (await start(s, { role, withoutSandbox: true })).close();
    expect(s.logged("session_start")[0].sandbox).toEqual({
      on,
      why: `this repo is in ${list} in ~/.config/orbit/config.json`,
    });
    expect(existsSync(s.kept)).toBe(false);
  });

test("on Linux a check runs inside with what its worker may write, and the setting takes it outside", async () => {
  onMachine("linux", "installed");
  const s = await setUp();
  process.env.FAKE_SRT_KEEP = s.kept;
  onTestFinished(() => void delete process.env.FAKE_SRT_KEEP);
  expect((await check(s, "true", { off: true })).ok).toBe(true);
  expect(existsSync(s.kept)).toBe(false);
  expect((await check(s, "echo hi > new/two.ts; echo hi > one.ts")).ok).toBe(true);
  expect(s.policy().filesystem.allowWrite).toEqual(
    [s.tmp, join(s.cwd, "src"), join(s.cwd, "one.ts"), join(s.cwd, "new/two.ts")].map(exactly),
  );
  // It reaches no port, so it has no relay.
  expect(s.policy().network.allowLocalPorts).toEqual([]);
  expect(s.started().join(" ")).not.toContain("linux-relay");
  expect(s.logged("run").map((l) => l.sandbox.on)).toEqual([false, true]);
  expect(readFileSync(join(s.cwd, "new/two.ts"), "utf8")).toBe("hi\n");
});

test("a check stopped early on Linux leaves no file, folder or process", async () => {
  onMachine("linux", "installed");
  const s = await setUp(),
    before = s.left(),
    had = boxes(),
    stop = new AbortController(),
    ran = join(s.tmp, "ran");
  const run = check(s, `echo $$ > '${ran}'; exec sleep 60`, { stop: stop.signal });
  run.catch(() => {});
  await pollUntil(() => existsSync(ran) && readFileSync(ran, "utf8").endsWith("\n"));
  expect(s.left()).toContain("new/two.ts");
  stop.abort(new Error("stopped"));
  await expect(run).rejects.toThrow("stopped");
  expect(s.left()).toEqual(before);
  expect(boxes()).toEqual(had);
  const pid = Number(readFileSync(ran, "utf8"));
  await pollUntil(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

// The real srt, with stand-ins for bwrap and socat

/** Runs the real srt as Orbit starts it on Linux, and gives what it asked bwrap for. ask: ports to try through its proxy. */
async function realRun(
  s: SetUp,
  owned: string[],
  port: number,
  ask: number[] = [],
  needs: SandboxNeeds = { sites: [] },
) {
  onMachine("linux");
  const dir = temp("orbit-linux-tools-");
  for (const name of ["bwrap", "socat", "rg"])
    put(dir, {
      [name]: `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fixtures/linux-tools.ts")}' ${name} "$@"\n`,
    });
  await $`chmod +x ${join(dir, "bwrap")} ${join(dir, "socat")} ${join(dir, "rg")}`;
  // Only Linux has files with no name, which srt puts a long command's mounts in. Elsewhere this gives it one with a name.
  const unnamed = `import child from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { openSync } = fs, { spawn } = child, file = ${JSON.stringify(join(dir, "mounts"))};
    fs.openSync = (path, flags, ...rest) =>
      flags & 0o20000000 ? openSync(file, "w+") : openSync(/^\\/proc\\/\\d+\\/fd\\//.test(path) ? file : path, flags, ...rest);
    child.spawn = (command, ...rest) =>
      spawn(typeof command === "string" ? command.replace(/\\/proc\\/\\d+\\/fd\\/\\d+/, file) : command, ...rest);
    syncBuiltinESMExports();`;
  put(dir, {
    "linux.mjs": `${process.platform === "linux" ? "" : unnamed}
      Object.defineProperty(process, "platform", { value: "linux" });\n`,
  });
  const env = { ...process.env },
    node = Bun.which("node") ?? process.execPath;
  checkedRuntimes.set(env, { node, cli: realpathSync(realSrt("dist/cli.js")), folders: [] });
  const box = sandboxed(["true"], env, {
    needs,
    cwd: s.cwd,
    build: { owned, tmp: s.tmp },
    lock: {},
    mcp: [{ name: "orbit", url: `http://127.0.0.1:${port}/x` }],
  });
  onTestFinished(box.remove);
  // Node loads the stand-in first, so srt and what Orbit adds to it take this for Linux.
  const standIn = ["--import", pathToFileURL(join(dir, "linux.mjs")).href];
  const p = Bun.spawn([box.command[0]!, ...standIn, ...box.command.slice(1)], {
    cwd: s.cwd,
    env: {
      ...process.env,
      ...box.env,
      PATH: `${dir}:${process.env.PATH}`,
      ARGS_OUT: join(dir, "args"),
      ASK_PORTS: ask.join(","),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const said = await new Response(p.stderr).text();
  expect([await p.exited, said]).toEqual([0, expect.any(String)]);
  const { args, inFile } = JSON.parse(readFileSync(join(dir, "args"), "utf8")) as { args: string[]; inFile: boolean };
  const answers = ask.length ? (JSON.parse(readFileSync(join(dir, "args.ports"), "utf8")) as string[]) : [];
  /** The last mount that covers a path says whether it can be written. */
  const writable = (path: string) => {
    let last = false;
    args.forEach((a, i) => {
      const to = args[i + 2]!;
      if (/^--(ro-)?bind$/.test(a) && (path === to || path.startsWith(`${to === "/" ? "" : to}/`)))
        last = a === "--bind";
    });
    return last;
  };
  return { writable, answers, args, inFile };
}

test("the real srt mounts what a task owns for writing, over the worktree it mounts to be read", async () => {
  const s = await setUp({
    "src/a.ts": "",
    "src/.vscode/x.json": "",
    "one.ts": "",
    "no.ts": "",
    'it\'s [a] "$b".ts': "",
  });
  const { writable } = await realRun(s, ["src/**", "one.ts", "new/two.ts", 'it\'s [a] "$b".ts'], 4567);
  const at = (f: string) => writable(join(s.cwd, f));
  for (const f of ["src/a.ts", "src/new/b.ts", "one.ts", "new/two.ts", 'it\'s [a] "$b".ts'])
    expect([f, at(f)]).toEqual([f, true]);
  for (const f of ["no.ts", "new.ts", "new/other.ts", ".git", "src/.vscode/x.json", "package.json"])
    expect([f, at(f)]).toEqual([f, false]);
  expect(writable(join(s.repo, "one.ts"))).toBe(false);
  expect(writable(s.tmp)).toBe(true);
});

test("the real srt lets a session reach Orbit's port, whatever it speaks, and no other", async () => {
  const s = await setUp();
  const echo = async () => {
    const server = createServer((c) => {
      c.on("data", (d) => void (String(d) === "\x00ping" && c.write("pong")));
      c.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    onTestFinished(() => void server.close());
    return (server.address() as AddressInfo).port;
  };
  const [orbit, other] = [await echo(), await echo()];
  const { answers } = await realRun(s, ["src/**"], orbit, [orbit, other]);
  expect(answers[0]).toEndWith("pong");
  expect(answers[1]).not.toContain("200");
  expect(answers[1]).not.toContain("pong");
});

test("mounts are added after the worktree's in either form of the command, and never where it isn't said once", () => {
  const build = { cwd: "/w", paths: ["/w/a", "/w/b"] };
  const nul = (words: string[]) => words.map((w) => `${w}\0`).join("");
  const file = nul(["--tmpfs", "/x", "--ro-bind", "/w", "/w", "--ro-bind", "/w/.git", "/w/.git"]);
  expect(withMounts(file, build, nul).split("\0")).toEqual(
    "--tmpfs /x --ro-bind /w /w --bind /w/a /w/a --bind /w/b /w/b --ro-bind /w/.git /w/.git ".split(" "),
  );
  for (const text of [file + file, nul(["--bind", "/w", "/w"]), ""]) expect(withMounts(text, build, nul)).toBe(text);
});

test("the relay carries bytes both ways, passes the exit code on, and closes what the proxy refuses", async () => {
  const seen: string[] = [];
  const proxy = createServer((c) => {
    c.once("data", (d) => {
      seen.push(String(d).split("\r\n")[0]!);
      if (!String(d).startsWith("CONNECT localhost:45")) return c.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      // What the other side says first can come with the answer.
      c.write("HTTP/1.1 200 Connection Established\r\n\r\nhi ");
      c.on("data", (more) => c.end(String(more).toUpperCase()));
    });
    c.on("error", () => {});
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  onTestFinished(() => void proxy.close());
  const free = await Promise.all(
    [0, 1].map(async () => {
      const s = createServer();
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      const { port } = s.address() as AddressInfo;
      await new Promise((r) => s.close(r));
      return port;
    }),
  );
  const ask = `const net = require("node:net");
    const ask = (port) => new Promise((r) => { let said = ""; const c = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => c.write("hello"));
      c.on("data", (d) => (said += d)); c.on("end", () => { c.end(); r(said); }); c.on("close", () => r(said)); c.on("error", () => r(said)); });
    console.log(JSON.stringify([await ask(${free[0]}), await ask(${free[1]})])); process.exit(7);`;
  const run = async (first: string) => {
    const p = Bun.spawn(
      [
        Bun.which("node") ?? process.execPath,
        join(import.meta.dir, "../src/sandbox/linux/linux-relay.mjs"),
        free.join(","),
        process.execPath,
        "-e",
        ask,
      ],
      { env: { ...process.env, ORBIT_RELAY_PROXY: first }, stdout: "pipe", stderr: "inherit", timeout: 15_000 },
    );
    return { said: await new Response(p.stdout).text(), code: await p.exited };
  };
  const { said, code } = await run(String((proxy.address() as AddressInfo).port));
  expect(code).toBe(7);
  expect(seen).toEqual(free.map((p) => `CONNECT localhost:${p} HTTP/1.1`));
  expect(JSON.parse(said)).toEqual(free.map((p) => (String(p).startsWith("45") ? "hi HELLO" : "")));
});

// Owned paths

test("a file or folder a task owns is opened, made first when it isn't there, and nothing it doesn't own is", async () => {
  const dir = temp("orbit-owned-");
  await $`git init -q ${dir}`;
  put(dir, {
    "src/a.ts": "",
    "src/b/c.ts": "",
    "src/b/.vscode/x.json": "",
    "lib/one/x.md": "",
    "lib/two/x.ts": "",
    "app/[id]/page.tsx": "",
    "package.json": "",
    "secret.txt": "",
    ".vscode/s.json": "",
  });
  symlinkSync(join(dir, "secret.txt"), join(dir, "link.ts"));
  symlinkSync(tmpdir(), join(dir, "out"));
  const owned = [
    "src/b/**",
    "src/*.ts",
    "lib/{one,two}/**/*",
    "new/deep/one.ts",
    "docs/guide/",
    "made/",
    "Makefile",
    "app/[id]/page.tsx",
    "link.ts",
    "out/**",
    "../up.ts",
    "/etc/hosts",
    ".vscode",
    "!*.txt",
    "a/../secret.txt",
  ];
  const open = openOwned(dir, owned);
  expect(open.paths.map((p) => relative(dir, p)).sort()).toEqual(
    [
      "src/b",
      "src/a.ts",
      "lib/one",
      "lib/two",
      "new/deep/one.ts",
      "docs/guide",
      "made",
      "Makefile",
      "app/[id]/page.tsx",
      "node_modules",
    ].sort(),
  );
  expect(open.shut).toEqual([join(dir, "src/b/.vscode")]);
  for (const p of open.paths.filter((p) => !p.endsWith("node_modules"))) {
    const rel = relative(dir, p);
    expect([rel, isOwned(dir, /\.\w+$|file$/.test(rel) ? rel : `${rel}/.x/y.z`, owned)]).toEqual([rel, true]);
  }
  open.close();
  expect(existsSync(join(dir, "new"))).toBe(false);
  expect(existsSync(join(dir, "docs"))).toBe(false);
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  expect(existsSync(join(dir, "Makefile"))).toBe(false);
  expect(existsSync(join(dir, "src/a.ts"))).toBe(true);
});

test("a task that owns too many files for the sandbox has some of them shut", async () => {
  const dir = temp("orbit-many-");
  await $`git init -q ${dir}`;
  put(dir, Object.fromEntries(Array.from({ length: MOST_MOUNTS + 20 }, (_, n) => [`d${n}/x.test.ts`, ""])));
  expect(openOwned(dir, ["**/*.test.ts"]).paths).toHaveLength(MOST_MOUNTS);
});

/** What bwrap takes. Past it, it exits and starts nothing. */
const BWRAP_WORDS = 9000;
for (const [what, shut, open] of [
  ["as many files as can be open", 0, MOST_MOUNTS],
  ["so many files kept shut that fewer can be open", 200, 333],
] as const)
  test(`a task that owns ${what} stays under what bwrap takes, saved sessions included`, async () => {
    const names = (n: number, name: (i: number) => string) => Array.from({ length: n }, (_, i) => name(i));
    const s = await setUp(
      Object.fromEntries(
        [
          ...names(MOST_MOUNTS + 20, (i) => `d${i}/x.test.ts`),
          ...names(shut, (i) => `src/p${i}/.vscode/x.json`),
          "src/a.ts",
        ].map((f) => [f, "a"]),
      ),
    );
    const saved = savedIn(s.cwd);
    put(saved, Object.fromEntries(names(300, (i) => `${i}.jsonl`).map((f) => [f, "a"])));
    const { args, inFile, writable } = await realRun(s, ["src/**", "**/*.test.ts"], 4567, [], claudeGuard.sandbox);
    expect(inFile).toBe(true);
    expect(args.length).toBeLessThan(BWRAP_WORDS - 200);
    expect(writable(join(s.cwd, "src/a.ts"))).toBe(true);
    expect(writable(join(saved, "0.jsonl"))).toBe(false);
    const files = names(MOST_MOUNTS + 20, (i) => join(s.cwd, `d${i}/x.test.ts`));
    // `src` is one of those open.
    expect(files.filter(writable)).toHaveLength(open - 1);
  }, 60_000);

test("a new file owned by its full name can be written whatever it's called, and a new folder needs its slash", async () => {
  const s = await setUp();
  const files = ["bin/deploy", "justfile", "gradlew", "Makefile", ".env.sample"];
  const { writable } = await realRun(s, [...files, "docs/api/", "lib", "lib/x.ts", "bare"], 4567);
  for (const f of files) {
    expect([f, statSync(join(s.cwd, f)).isFile(), writable(join(s.cwd, f))]).toEqual([f, true, true]);
    writeFileSync(join(s.cwd, f), "x");
  }
  for (const d of ["docs/api", "lib"]) expect([d, statSync(join(s.cwd, d)).isDirectory()]).toEqual([d, true]);
  expect(writable(join(s.cwd, "docs/api/new.md"))).toBe(true);
  expect(statSync(join(s.cwd, "bare")).isFile()).toBe(true);
});

/** Opens what a spec with these owned paths gives its worker, and says what is at `path` and whether it's open. */
async function openedFromSpec(written: string[], path: string) {
  const dir = temp("orbit-spec-owned-");
  await $`git init -q ${dir}`;
  const owned = parseOwnedPaths(`## Owned paths\n${written.map((p) => `- \`${p}\`\n`).join("")}`)!;
  const open = openOwned(dir, owned);
  const kind = statSync(join(dir, path)).isDirectory() ? "folder" : "file";
  return { kind, isOpen: open.paths.includes(join(dir, path)) };
}

for (const [written, path, kind] of [
  [["new/"], "new", "folder"],
  [["new/**"], "new", "folder"],
  [["new", "new/"], "new", "folder"],
  [["docs/assets/"], "docs/assets", "folder"],
  [["docs/assets/**"], "docs/assets", "folder"],
  [["new"], "new", "file"],
] as const)
  test(`a spec that owns ${written.join(" and ")} gives its worker a new ${kind}`, async () => {
    expect(await openedFromSpec([...written], path)).toEqual({ kind, isOpen: true });
  });

/** A process ID that no process has. */
const ENDED_PID = 4_000_000;

for (const added of ["new/", "new/**"])
  test(`a placeholder file left where ${added} goes makes way for the folder, unless it's in use or was written`, async () => {
    const dir = temp("orbit-leftover-"),
      path = join(dir, "new");
    await $`git init -q ${dir}`;
    const leave = (text: string, pid: number) => {
      writeFileSync(path, text);
      utimesSync(path, pid, pid);
    };
    const opensFolder = () => {
      const open = openOwned(dir, ["new", added]);
      const isFolder = statSync(path).isDirectory();
      expect(open.paths.includes(path) || !isFolder).toBe(true);
      open.close();
      return isFolder;
    };
    leave("", ENDED_PID);
    expect(opensFolder()).toBe(true);
    // The system can give a new Orbit the ID of the one that left it.
    leave("", process.pid);
    expect(opensFolder()).toBe(true);

    leave("", process.ppid);
    expect(opensFolder()).toBe(false);
    rmSync(path, { force: true });
    leave("mine", ENDED_PID);
    expect(opensFolder()).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("mine");
    // An empty file the task means to have.
    rmSync(path);
    writeFileSync(path, "");
    expect(opensFolder()).toBe(false);
    rmSync(path);

    const session = openOwned(dir, ["new"]);
    expect(opensFolder()).toBe(false);
    session.close();
    expect(opensFolder()).toBe(true);
  });

test("only a file nothing wrote is a placeholder, and a session's outlives the check that found it", async () => {
  const dir = temp("orbit-placeholder-");
  await $`git init -q ${dir}`;
  const at = (f: string) => join(dir, f);
  const session = openOwned(dir, ["a.ts", "b.ts", "c.ts"]);
  expect(["a.ts", "b.ts", "c.ts"].map((f) => isPlaceholder(dir, f))).toEqual([true, true, true]);
  openOwned(dir, ["a.ts", "b.ts"], false).close();
  expect(existsSync(at("a.ts"))).toBe(true);
  writeFileSync(at("a.ts"), "x");
  // An empty file the task means to have, such as `__init__.py`.
  await $`touch ${at("b.ts")}`;
  expect(["a.ts", "b.ts", "c.ts"].map((f) => isPlaceholder(dir, f))).toEqual([false, false, true]);
  session.close();
  expect(readdirSync(dir).sort()).toEqual([".git", "a.ts", "b.ts"]);

  // One a killed Orbit left is taken over. Another running process's is left to it.
  for (const [f, pid] of [
    ["dead.ts", 4_000_000],
    ["live.ts", process.ppid],
  ] as const) {
    writeFileSync(at(f), "");
    utimesSync(at(f), pid, pid);
  }
  openOwned(dir, ["dead.ts", "live.ts"], false).close();
  expect([existsSync(at("dead.ts")), existsSync(at("live.ts"))]).toEqual([false, true]);
});

test("a path the worker couldn't write is traced to what the task should own, or to nothing it could", async () => {
  const dir = temp("orbit-fix-");
  await $`git init -q ${dir}`;
  put(dir, { "src/a.ts": "a", "src/deep/b.ts": "b", "lib/c.ts": "c", "top.lock": "t" });
  symlinkSync(join(dir, "lib"), join(dir, "linked"));
  symlinkSync(tmpdir(), join(dir, "out"));
  const owned = ["docs/api", "src/*.ts", "lib/**", "top.lock", "packages/*/src/**", ".vscode/x.json"];
  const open = openOwned(dir, owned);
  const own = (path: string, isInside = true) => {
    const problem = notOwned(dir, path, owned) ?? (isInside ? linux.explain(dir, path, owned) : undefined);
    return /own `(.*)`\.$/i.exec(problem?.advice ?? "")?.[1];
  };
  const found = (paths: string[], isInside = true) => paths.map((p) => [p, own(p, isInside)]);

  // An empty file where a folder was meant, and what would be in it.
  expect(found(["docs/api", "docs/api/", "docs/api/v1/index.md", join(dir, "docs/api/x.md")])).toEqual([
    ["docs/api", "docs/api/**"],
    ["docs/api/", "docs/api/**"],
    ["docs/api/v1/index.md", "docs/api/**"],
    [join(dir, "docs/api/x.md"), "docs/api/**"],
  ]);
  // Not owned. A slash says it's a folder.
  expect(found(["./src/deep/b.ts", "new/", "src"])).toEqual([
    ["./src/deep/b.ts", "src/deep/b.ts"],
    ["new/", "new/**"],
    ["src", "src"],
  ]);
  // Opened one file at a time, so it can't be replaced, and a new one isn't open at all.
  expect(found(["src/a.ts", "src/new.ts", "packages/x/src/a.ts"])).toEqual([
    ["src/a.ts", "src/**"],
    ["src/new.ts", "src/new.ts"],
    ["packages/x/src/a.ts", "packages/x/src/a.ts"],
  ]);
  const notFixable = [
    "lib/c.ts/x",
    "lib",
    "lib/c.ts",
    "lib/new.ts",
    "linked/c.ts",
    "top.lock",
    ".vscode/x.json",
    ".git/config",
  ];
  const outside = [".", "../x", "/elsewhere/x", "~/x", "out/x"];
  for (const path of [...notFixable, ...outside]) expect([path, own(path)]).toEqual([path, undefined]);

  // With no mounts, only a path the task doesn't own is at fault.
  expect(found(["docs/api", "src/a.ts", "src/new.ts", "new.ts"], false)).toEqual([
    ["docs/api", undefined],
    ["src/a.ts", undefined],
    ["src/new.ts", undefined],
    ["new.ts", "new.ts"],
  ]);
  open.close();
});

test("what srt leaves in a folder it's killed in goes, and what was there before stays", async () => {
  const dir = temp("orbit-left-");
  await $`git init -q ${dir}`;
  put(dir, { ".profile": "" });
  const open = openOwned(dir, ["**"]);
  expect(open.paths).toEqual([dir]);
  put(dir, { ".bashrc": "", ".mcp.json": "", "mine.ts": "" });
  mkdirSync(join(dir, ".claude"));
  open.close();
  expect(readdirSync(dir).sort()).toEqual([".git", ".profile", "mine.ts"]);
});

test("Orbit's git calls leave placeholders out on Linux, and commit what was written in one", async () => {
  onMachine("linux", "installed");
  const s = await setUp();
  const clean = await git.worktreeTree(s.cwd);
  const open = openOwned(s.cwd, ["new/two.ts", "new/three.ts"]);
  put(s.cwd, { ".mcp.json": "" });
  expect(await git.dirtyFiles(s.cwd)).toEqual([]);
  expect((await git.headAndDirty(s.cwd)).dirty).toEqual([]);
  expect(await git.unstagedFiles(s.cwd)).toEqual([]);
  expect(await git.worktreeTree(s.cwd)).toBe(clean);
  writeFileSync(join(s.cwd, "new/two.ts"), "2");
  expect(await git.dirtyFiles(s.cwd)).toEqual(["new/two.ts"]);
  expect((await git.headAndDirty(s.cwd)).dirty).toEqual(["new/two.ts"]);
  expect(await git.unstagedFiles(s.cwd)).toEqual(["new/two.ts"]);
  expect(await git.worktreeTree(s.cwd)).not.toBe(clean);
  open.close();
});

test("a worktree with a placeholder a killed session left can still be removed", async () => {
  onMachine("linux", "installed");
  const s = await setUp();
  openOwned(s.cwd, ["new/two.ts"]);
  expect(await git.removeWorktree(s.repo, s.cwd)).toBe(true);
  expect(existsSync(s.cwd)).toBe(false);
});

test("a worker whose file was replaced starts again with its conversation before its next prompt", async () => {
  onMachine("linux", "installed");
  const s = await setUp(),
    said: string[] = [];
  const session = await start(s, { onEvent: (e: AgentEvent) => void (e.kind === "text" && said.push(e.text)) });
  await session.prompt("hello");
  expect(s.logged("session_start")).toHaveLength(1);
  // Git replaces a file as a rebase changes it.
  writeFileSync(join(s.repo, "swap"), "theirs");
  renameSync(join(s.repo, "swap"), join(s.cwd, "one.ts"));
  await session.prompt("hello");
  const starts = s.logged("session_start");
  expect(starts.map((l) => l.resumed)).toEqual([false, true]);
  expect(starts[1].sessionId).toBe(starts[0].sessionId);
  await session.prompt("hello");
  expect(s.logged("session_start")).toHaveLength(2);
  session.close();
  await expect(session.prompt("hello")).rejects.toThrow("closed");
  await pollUntil(() => !existsSync(join(s.cwd, "new")));
});

test("a worker on Linux is told how its files differ, and one on a Mac isn't", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    onMachine(platform, "installed");
    const s = await setUp();
    let said = "";
    const session = await start(s, {
      instructions: "OWN",
      onEvent: (e: AgentEvent) => void (e.kind === "text" && (said += e.text)),
    });
    await session.prompt("params");
    session.close();
    const append: string = JSON.parse(said).session.systemPrompt.content[0].text;
    expect(append).toStartWith("OWN");
    expect(append.includes("Read-only file system")).toBe(platform === "linux");
    expect(append.includes("with each path in `paths`, and leave `stoppedBySandbox` out")).toBe(platform === "linux");
  }
});

// Where a session is saved

test("on Linux a new Claude session can't change one that's there or memory/, and a resumed one can write only its own", () => {
  const cwd = temp("orbit-saved-"),
    dir = savedIn(cwd);
  const [mine, other] = ["1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "9f8e7d6c-1a2b-4c3d-8e9f-0a1b2c3d4e5f"];
  put(dir, { [`${mine}.jsonl`]: "", [`${other}.jsonl`]: "", [`${other}/tool-results/x`]: "", "notes.txt": "" });
  const writes = claudeGuard.sandbox!.writes!;
  const fresh = writes({ cwd, exact: true });
  expect(fresh.allow).toEqual([dir]);
  expect(fresh.deny!.sort()).toEqual(
    ["memory", `${mine}.jsonl`, `${other}.jsonl`, other, "notes.txt"].map((f) => join(dir, f)).sort(),
  );
  // It's made first, or there'd be nothing to shut.
  expect(fresh.make).toContain(join(dir, "memory"));
  const resumed = (more: object) => writes({ cwd, exact: true, resume: mine, ...more });
  expect(resumed({})).toMatchObject({ allow: [join(dir, `${mine}.jsonl`)] });
  expect(resumed({ build: true }).allow).toEqual([join(dir, `${mine}.jsonl`), join(dir, mine!, "tool-results")]);
  expect(resumed({ orchestrator: true }).allow).toEqual([join(dir, `${mine}.jsonl`), join(dir, mine!)]);
  // The user opened a folder that holds it all.
  const opened = resumed({ orchestrator: true, opened: [claudeHome] }).deny!;
  expect(opened).toContain(join(dir, "memory"));
  expect(opened).toContain(join(dir, `${other}.jsonl`));
  expect(opened).not.toContain(join(dir, `${mine}.jsonl`));
});

// What was refused

test("a check that fails on a refused write on Linux says the sandbox may be why, and never names macOS", async () => {
  onMachine("linux", "installed");
  const s = await setUp();
  for (const words of [
    "touch: cannot touch 'x': Read-only file system",
    "Error: EROFS: read-only file system, open '/x'",
    "mv: cannot move 'a' to 'b': Device or resource busy",
  ]) {
    const { ok, refused } = await check(s, `echo "${words}" >&2; exit 1`);
    expect(ok).toBe(false);
    expect(refused).toStartWith("The sandbox may be why this failed");
    expect(refused).toContain("`reposWithoutWorkerSandbox`");
    expect(refused).not.toContain("macOS");
    // It's a guess, so it's never stated as what Orbit saw.
    expect(seenRefused(refused)).toBe("");
  }
  expect((await check(s, "echo expected 1 to be 2; exit 1")).refused).toBeUndefined();
  // A Mac says nothing new.
  onMachine("darwin");
  expect(buildNote("", "Read-only file system")).toBe("");
});

test("on Linux a worker's failed tool says the sandbox may be why, a site is still named, and no log is read", async () => {
  onMachine("linux");
  const ran = join(temp("orbit-log-ran-"), "ran");
  let news = 0;
  const readsLog = join(temp("orbit-log-"), "log");
  writeFileSync(readsLog, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  machine.log = readsLog;
  const watch = (more: { build: string } | { opens: Opens }) => {
    const box = linux.start(["true"], { ...readOnlyAccess(temp("orbit-box-")), reportsRefusals: true }, checkedEnv());
    onTestFinished(box.close);
    return watchRefusals(box, { onNew: () => news++, ...more });
  };
  const worker = watch({ build: "/w" });
  worker.failed("TypeError: x is not a function");
  expect(worker.note("Claude")).toBe("");
  worker.failed("a\nbash: /w/no.ts: Read-only file system");
  worker.failed("again: Read-only file system");
  expect(news).toBe(1);
  expect(worker.note("Claude")).toStartWith("The sandbox may be why this failed: something it ran was refused.");
  worker.line("[SandboxDebug] Connection blocked to example.com:443");
  expect(await worker.settled("Claude")).toContain("it refused the site example.com");
  const chat = watch({
    opens: { folders: "f", sockets: "s", ports: "p", sites: "a" },
  });
  chat.failed("Read-only file system");
  chat.line("[SandboxDebug] Connection blocked to localhost:9");
  expect(chat.news()).toEqual([{ what: "a connection to port `9`", setting: "p", only: "if it's on this computer" }]);
  expect(existsSync(ran)).toBe(false);
});
