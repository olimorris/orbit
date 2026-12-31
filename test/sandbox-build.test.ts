// The sandbox around a worker and the checks on its code (ADR 0075), with a fake srt: nothing here needs macOS or a real one.
import { afterAll, afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../src/acp/agents.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import { killAgents, startAgent, type SessionOptions } from "../src/acp/session.ts";
import * as off from "../src/config/without-sandbox.ts";
import { TAKE_OUT } from "../src/guard/refusals.ts";
import { checkLeavesOut, REGISTRIES } from "../src/guard/sandbox.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { runCheck, stopChecks, type CheckBuild } from "../src/tasks/git.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

afterEach(killAgents);

// Orbit makes the folder a Claude session is saved in, and that mustn't be in the real one.
const claudeHome = realpathSync(tempDir("orbit-claude-")),
  realHome = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = claudeHome;
afterAll(() => {
  if (realHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = realHome;
  rmSync(claudeHome, { recursive: true, force: true });
});

const temp = (name: string) => {
  const dir = realpathSync(tempDir(name));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** Sets variables for one test. Undefined takes one out. */
function setEnv(vars: Record<string, string | undefined>) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (all: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(all))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  };
  set(vars);
  onTestFinished(() => set(before));
}

/** A task's worktree in a new repo, its temp folder, and what the fake srt was last given. */
function setUp() {
  const repo = temp("orbit-repo-"),
    cwd = join(repo, ".orbit/state/worktrees/T1"),
    tmp = temp("orbit-tasktmp-"),
    kept = join(temp("orbit-kept-"), "policy.json");
  mkdirSync(join(cwd, "src"), { recursive: true });
  const logs = temp("orbit-log-"),
    file = join(logs, "log.jsonl");
  initLog(logs, {}, file);
  onTestFinished(stopLog);
  const logged = async (name: string) => {
    const lines = () => {
      flushLog();
      return (existsSync(file) ? readFileSync(file, "utf8") : "")
        .split("\n")
        .filter((l) => l.includes(`"${name}"`))
        .map((l) => JSON.parse(l));
    };
    await pollUntil(() => lines().length > 0);
    return lines().at(-1);
  };
  const policy = () => (existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")) : undefined),
    run = () => JSON.parse(readFileSync(kept + ".run", "utf8"));
  return { repo, cwd, tmp, kept, logged, policy, run };
}
const fake = ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname];
const worker = (s: ReturnType<typeof setUp>, opts: Partial<SessionOptions> = {}) =>
  startAgent({
    agent: "claude",
    role: "implement",
    access: "workspace-write",
    cwd: s.cwd,
    owned: ["src/**", "lib/**/*.ts"],
    mcp: [{ name: "orbit", url: "http://127.0.0.1:4567/stage/abc" }],
    command: fake,
    onEvent: () => {},
    ...opts,
    env: { TMPDIR: s.tmp, FAKE_SRT_KEEP: s.kept, ...opts.env },
  });
const build = (s: ReturnType<typeof setUp>, more: Partial<CheckBuild> = {}): CheckBuild => ({
  owned: ["src/**"],
  tmp: s.tmp,
  off: false,
  ...more,
});
const check = (s: ReturnType<typeof setUp>, command: string, b = build(s)) =>
  runCheck(s.cwd, command, "T1", undefined, undefined, undefined, b);
const boxes = () => readdirSync(realpathSync(tmpdir())).filter((f) => f.startsWith("orbit-sandbox-"));

/** What a build may write, for both a worker and a check. */
const buildWrites = (s: ReturnType<typeof setUp>, owned: unknown[]) => [
  { path: s.tmp, literal: true },
  ...owned,
  { path: join(s.cwd, "node_modules"), literal: true },
  `${s.cwd}/**/sh-thd-*`,
];

for (const resume of [undefined, "s7"]) {
  test(`a Claude worker ${resume ? "resumes" : "starts"} inside the sandbox, with its hook on and only its own paths open`, async () => {
    onMachine("darwin", "installed");
    setEnv({ GH_TOKEN: "gh", SSH_AUTH_SOCK: "/agent.sock", ANTHROPIC_API_KEY: "key" });
    const saved = (cwd: string) => join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const s = setUp();
    let said = "";
    const session = await worker(s, {
      resume,
      env: { FAKE_RESUME: "1" },
      onEvent: (e) => {
        if (e.kind === "text") said += e.text;
      },
    });
    expect(session.resumed).toBe(!!resume);
    expect(await s.logged("session_start")).toMatchObject({
      role: "implement",
      resumed: !!resume,
      sandbox: { on: true },
    });
    await session.prompt("params");
    session.close();
    const { settings } = JSON.parse(said).session._meta.claudeCode.options;
    expect(settings.sandbox).toEqual({ enabled: false });
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    const { filesystem, network } = s.policy();
    expect(filesystem.allowWrite).toEqual([
      ...buildWrites(s, [`${s.cwd}/src/**/*`, `${s.cwd}/lib/**/*.ts`]),
      join(saved(s.cwd), resume ? "s7.jsonl" : "????????-????-????-????-????????????.jsonl"),
      // Its session's own folder, for a command's long output alone.
      ...["", "/tool-results", "/tool-results/*"].map(
        (f) => join(saved(s.cwd), resume ?? "????????-????-????-????-????????????") + f,
      ),
    ]);
    // The worktree's `.git` says where its repo is, so not even an owned `**` opens it.
    expect(filesystem.denyWrite).toContainEqual({ path: join(s.cwd, ".git"), literal: true });
    expect(filesystem).toMatchObject({ denyRead: [join(s.repo, ".orbit")], allowRead: [s.cwd] });
    expect(network).toEqual({
      allowedDomains: ["api.anthropic.com", ...REGISTRIES],
      deniedDomains: [],
      allowLocalPorts: [4567],
      allowLocalBinding: true,
      allowUnixSockets: [s.tmp],
    });
    // It keeps its own login, and gets none of Orbit's.
    const { env, preloads } = s.run();
    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: "key",
      CLAUDE_CODE_TMPDIR: s.tmp,
      TMPPREFIX: join(s.tmp, "zsh"),
      BUN_INSTALL_CACHE_DIR: join(s.tmp, "cache/bun"),
      npm_config_cache: join(s.tmp, "cache/npm"),
    });
    expect([env.GH_TOKEN, env.SSH_AUTH_SOCK]).toEqual([undefined, undefined]);
    expect(JSON.stringify(preloads)).toContain("new-folders.mjs");
    expect(REGISTRIES.some((r) => r.includes("github"))).toBe(false);
  });
}

test("bun's temporary lockfile is open only to a task that owns both package files", async () => {
  onMachine("darwin", "installed");
  const s = setUp();
  setEnv({ FAKE_SRT_KEEP: s.kept });
  const lock = `${s.cwd}/.lock-*.tmp`;
  for (const [owned, open] of [
    [["package.json", "bun.lock"], true],
    [["package.json"], false],
    [["bun.lock"], false],
  ] as const) {
    await check(s, "true", build(s, { owned: [...owned] }));
    expect([owned, s.policy().filesystem.allowWrite.includes(lock)]).toEqual([owned, open]);
  }
});

test("a temp folder that was swapped for a link is never opened", async () => {
  onMachine("darwin", "installed");
  const s = setUp();
  rmSync(s.tmp, { recursive: true });
  symlinkSync(homedir(), s.tmp);
  await expect(worker(s)).rejects.toThrow("isn't a folder any more");
  await expect(check(s, "true")).rejects.toThrow("isn't a folder any more");
  expect(s.policy()).toBeUndefined();
});

for (const [what, platform, opts, why] of [
  ["where the sandbox can't run", "none", {}, "it hasn't been tested on this system yet"],
  [
    "when srt lets a write through",
    "darwin",
    { env: { FAKE_SRT: "leaky" } },
    "srt let through a write it should refuse",
  ],
  [
    "when the user turned the sandbox off",
    "darwin",
    { withoutSandbox: true },
    "this repo is in reposWithoutWorkerSandbox in ~/.config/orbit/config.json",
  ],
  [
    "when Orbit has no sandbox settings for its agent",
    "darwin",
    { agent: "codex", env: { FAKE_MODES: "read-only,workspace-write" } },
    "Orbit has no sandbox settings for Codex",
  ],
] as [string, "darwin" | "none", Partial<SessionOptions>, string][]) {
  test(`a worker starts with its lock alone ${what}, and the log says why`, async () => {
    onMachine(platform, "installed");
    const s = setUp();
    (await worker(s, opts)).close();
    expect(s.policy()).toBeUndefined();
    expect((await s.logged("session_start")).sandbox).toEqual({ on: false, why });
  });
}

for (const [list, on] of [
  ["reposWithoutSandbox", true],
  ["reposWithoutWorkerSandbox", false],
] as const) {
  test(`a worker that isn't told looks itself up, and ${on ? "isn't taken out by" : "is taken out by"} ${list}`, async () => {
    onMachine("darwin", "installed");
    const home = temp("orbit-home-"),
      { listedNow } = off,
      s = setUp();
    const looks = spyOn(off, "listedNow").mockImplementation((repo, name) => listedNow(repo, name, home));
    onTestFinished(() => {
      looks.mockRestore();
    });
    mkdirSync(join(home, ".config/orbit"), { recursive: true });
    writeFileSync(join(home, ".config/orbit/config.json"), JSON.stringify({ [list]: [s.repo] }));
    (await worker(s)).close();
    expect((await s.logged("session_start")).sandbox.on).toBe(on);
  });
}

test("a worker that fails inside is told what the sandbox refused and the setting that helps, and isn't started outside", async () => {
  const s = setUp(),
    notes: string[] = [];
  onMachine("darwin", "installed", {
    reported: [
      `Sandbox: node(1) deny(1) file-write-create ${s.cwd}/other/x.ts`,
      "Sandbox: node(1) deny(1) mach-lookup com.apple.diagnosticd",
      // Claude tries all of these by itself, so they'd hide the one its work needed.
      `Sandbox: claude(1) deny(1) file-write-create ${homedir()}/.claude/session-env/a`,
      `Sandbox: claude(1) deny(1) file-write-create ${homedir()}/.claude.json.lock`,
      `Sandbox: claude(1) deny(1) file-write-create ${homedir()}/Library/Caches/claude-cli-nodejs/a`,
      "Sandbox: claude(1) deny(1) mach-lookup com.apple.trustd.agent",
      "Sandbox: claude(1) deny(1) network-outbound /private/var/run/mDNSResponder",
      "Sandbox: claude(1) deny(1) network-outbound",
    ],
  });
  const dead = await worker(s, {
    env: {
      FAKE_DIE_INIT: "no luck",
      FAKE_SRT_SAYS: ["downloads.claude.ai", "github.com"]
        .map((d) => `[SandboxDebug] Connection blocked to ${d}:443`)
        .join("\n"),
    },
    onEvent: (e) => {
      if (e.kind === "refused") notes.push(e.note);
    },
  }).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(dead?.message).toContain(
    `(This session ran inside the sandbox.) The sandbox may be why this failed: it refused a write to other/x.ts. ${TAKE_OUT}`,
  );
  expect(notes).toEqual([`The sandbox may be why this failed: it refused a write to other/x.ts. ${TAKE_OUT}`]);
});

test("a check that writes outside the owned paths runs wrapped in srt, and its failure says what was refused", async () => {
  const s = setUp();
  onMachine("darwin", "installed", {
    reported: [
      `Sandbox: sh(1) deny(1) file-write-create ${s.repo}/planted`,
      `2 duplicate reports for Sandbox: sh(1) deny(1) file-write-create ${s.repo}/planted`,
    ],
  });
  setEnv({ FAKE_SRT_KEEP: s.kept, FAKE_SRT_SAYS: "[SandboxDebug] Connection blocked to example.com:443" });
  const planted = `touch ${s.repo}/planted; echo tried; exit 1`;
  const run = await check(s, planted);
  // srt is what runs it: `sh -c` around the command, marked so that its refusals can be told from any other's.
  const { command } = s.run();
  expect(command.slice(0, 2)).toEqual(["/usr/bin/env", expect.stringMatching(/^ORBIT_SANDBOX=\w{24}$/)]);
  expect(command.slice(2)).toEqual(["sh", "-c", 'unset SRT_DEBUG; sh -c "$1"; exit $?', "sh", planted]);
  // The policy it runs under opens nothing in the main copy, and nothing of the agent's.
  const { filesystem, network } = s.policy();
  expect(filesystem.allowWrite).toEqual(buildWrites(s, [`${s.cwd}/src/**/*`]));
  expect(network).toEqual({
    allowedDomains: REGISTRIES,
    deniedDomains: [],
    allowLocalPorts: [],
    allowLocalBinding: true,
    allowUnixSockets: [s.tmp],
  });
  // srt's own lines aren't in the check's output.
  expect(run).toEqual({
    ok: false,
    output: "tried\n",
    refused: `The sandbox may be why this failed: it refused the site example.com, and a write to ${s.repo}/planted. ${TAKE_OUT}`,
  });
  expect(await s.logged("run")).toMatchObject({ sandbox: { on: true }, refused: run.refused });
});

test("an ordinary failing check doesn't blame the sandbox, and a refusal macOS doesn't tag is still told apart", async () => {
  onMachine("darwin", "installed", {
    reported: [
      "Sandbox: bun(1) deny(1) sysctl-read kern.iossupportversion",
      "Sandbox: bun(1) deny(1) mach-lookup com.apple.SystemConfiguration.configd",
    ],
  });
  const s = setUp();
  expect(await check(s, "echo '1 fail'; exit 1")).toEqual({ ok: false, output: "1 fail\n" });
  expect((await check(s, "echo '/bin/ps: Operation not permitted' >&2; exit 126")).refused).toBe(
    `The sandbox may be why this failed: something it ran was refused by macOS. ${TAKE_OUT}`,
  );
  // Tools write these on every run and work without them.
  onMachine("darwin", "installed", {
    reported: [
      `${homedir()}/.local/state/mise/tracked-configs/.a.tmp.1.0`,
      `${homedir()}/Library/Application Support/go/telemetry/local/x.count`,
      `${s.cwd}/pytest-cache-files-v09zbmel`,
      `${s.cwd}/.pytest_cache/v/x`,
    ].map((p) => `Sandbox: x(1) deny(1) file-write-create ${p}`),
  });
  expect(await check(s, "echo '1 fail'; exit 1")).toEqual({ ok: false, output: "1 fail\n" });
  expect(
    (
      await check(
        s,
        "echo 'mise WARN failed to ln -sf /x/.local/state/mise/tracked-configs/a: Operation not permitted'; exit 1",
      )
    ).refused,
  ).toBeUndefined();
  expect(await check(s, "echo 'EPERM, but fine'")).toEqual({ ok: true, output: "EPERM, but fine\n" });
});

test("a command of several lines runs as written, and srt's copy of it stays out of the output", async () => {
  onMachine("darwin", "installed");
  const s = setUp(),
    command = "cat <<X >&2\nhello\nX\necho }\nexit 1";
  setEnv({ FAKE_SRT_SAYS: `[SandboxDebug] Original command: sh -c '${command}'\n[SandboxDebug] {\n  "a": 1\n}` });
  expect(await check(s, command)).toEqual({ ok: false, output: "}\nhello\n" });
});

test("a check gets no login of GitHub's or an agent's, and a check outside the sandbox gets what it always has", async () => {
  onMachine("darwin", "installed");
  const s = setUp(),
    names = checkLeavesOut();
  expect(names).toEqual(
    expect.arrayContaining([
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "SSH_AUTH_SOCK",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
    ]),
  );
  expect(names).toEqual(expect.arrayContaining(Object.values(AGENTS).flatMap((a) => a.guard.logins ?? [])));
  setEnv({ ...Object.fromEntries(names.map((n) => [n, "secret"])), MY_OWN: "kept" });
  const print = `echo "$MY_OWN \${SRT_DEBUG-none} $(env | grep -c =secret) $TMPDIR"`;
  expect((await check(s, print)).output).toBe(`kept none 0 ${s.tmp}\n`);
  // Linux often has no TMPDIR, and then the check has none either.
  expect((await check(s, print, build(s, { off: true }))).output).toBe(
    `kept none ${names.length} ${process.env.TMPDIR ?? ""}\n`,
  );
  expect((await s.logged("run")).sandbox).toEqual({
    on: false,
    why: "this repo is in reposWithoutWorkerSandbox in ~/.config/orbit/config.json",
  });
  // The guide lists every one.
  const guide = readFileSync(new URL("../docs/guide/agents.md", import.meta.url), "utf8");
  for (const name of names) expect(guide).toContain(`\`${name}\``);
});

test("a check is never run again outside, and one SIGTERM ends is a failure", async () => {
  onMachine("darwin", "installed");
  const s = setUp();
  expect((await check(s, "echo x >> src/runs; exit 1")).ok).toBe(false);
  expect(readFileSync(join(s.cwd, "src/runs"), "utf8")).toBe("x\n");
  // srt itself exits 0 when its command is ended by SIGTERM.
  expect((await check(s, "kill -TERM $$")).ok).toBe(false);
});

/** A check that runs until it's stopped. started waits for it to run in its one sandbox, and gone for both to go. */
function longCheck() {
  onMachine("darwin", "installed");
  // Other test files make sandboxes at the same time, so this one's are in a folder of their own.
  setEnv({ TMPDIR: temp("orbit-boxes-") });
  const s = setUp(),
    pid = join(s.cwd, "src/pid");
  const alive = () => {
    try {
      process.kill(Number(readFileSync(pid, "utf8")), 0);
      return true;
    } catch {
      return false;
    }
  };
  const run = (minutes?: number, stop?: AbortSignal) =>
    runCheck(s.cwd, "sleep 60 & echo $! > src/pid; wait", "T1", minutes, stop, undefined, build(s));
  const started = async () => {
    await pollUntil(() => existsSync(pid) && readFileSync(pid, "utf8").trim() !== "", 30_000);
    expect([alive(), boxes().length]).toEqual([true, 1]);
  };
  const gone = async () => {
    await pollUntil(() => !alive() && !boxes().length, 30_000);
    expect([alive(), boxes()]).toEqual([false, []]);
  };
  return { run, started, gone };
}

test("stopping a sandboxed check leaves no process, policy or temp folder", async () => {
  const { run, started, gone } = longCheck();
  const stop = new AbortController(),
    reason = new Error("reload");
  const stopped = run(undefined, stop.signal);
  stopped.catch(() => {});
  await started();
  stop.abort(reason);
  await expect(stopped).rejects.toBe(reason);
  await gone();
});

test("a sandboxed check's time limit still holds, and leaves no process, policy or temp folder", async () => {
  const { run, started, gone } = longCheck();
  // The time runs out once the check is running, however long it took to start.
  const { setTimeout: real } = globalThis;
  let runOut: (() => void) | undefined;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    f: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === 7 * 60_000) runOut = f;
    return real(f, ms, ...rest);
  }) as typeof setTimeout);
  onTestFinished(() => {
    timer.mockRestore();
  });
  const late = run(7);
  await started();
  runOut!();
  expect(await late).toMatchObject({ ok: false, output: expect.stringContaining("Timed out after 7 minutes") });
  await gone();
});

test("quitting leaves no process, policy or temp folder of a sandboxed check", async () => {
  const { run, started, gone } = longCheck();
  void run();
  await started();
  stopChecks();
  await gone();
});

test("doctor's line covers workers and checks, and says when the setting has taken them out", async () => {
  onMachine("darwin", "installed");
  const line = (
    reviewers: ["claude"] | ["codex"],
    out: { reviews?: boolean; builds?: boolean } = {},
    workers: ("claude" | "codex")[] = ["claude"],
  ) =>
    sandboxLine(
      reviewers.map((agent) => ({ role: "reviewer" as const, agent })),
      !!out.reviews,
      true,
      undefined,
      { workers, off: !!out.builds },
    );
  const config = "in ~/.config/orbit/config.json";
  expect(await line(["claude"])).toEqual({
    ok: true,
    label: "Sandbox",
    detail: "on · Claude's reviewer sessions, Claude workers and checks run inside it",
  });
  expect((await line(["codex"], {}, ["codex"]))?.detail).toBe("on · checks run inside it");
  expect((await line(["claude"], { builds: true }))?.detail).toBe(
    `on · Claude's reviewer sessions run inside it. This repo is in reposWithoutWorkerSandbox ${config}, so Claude workers and checks run outside it, the workers held only by their own locks`,
  );
  expect((await line(["claude"], { reviews: true }))?.detail).toBe(
    `on · Claude workers and checks run inside it. This repo is in reposWithoutSandbox ${config}, so Claude's reviewer sessions are held only by their own locks`,
  );
  expect(await line(["claude"], { reviews: true, builds: true })).toMatchObject({
    ok: true,
    detail: expect.stringMatching(
      /^off · this repo is in reposWithoutSandbox .* This repo|^off · this repo is in reposWithoutSandbox/,
    ),
  });
  onMachine("darwin");
  expect(await line(["claude"])).toMatchObject({
    ok: "warn",
    detail:
      "off · srt's files are missing. Claude's reviewer sessions, Claude workers and checks still run, the agents held only by their own locks, so macOS isn't stopping their writes",
  });
  onMachine("none");
  expect(await line(["claude"])).toMatchObject({
    ok: true,
    detail: expect.stringContaining(
      "it hasn't been tested on this system yet, so Claude's reviewer sessions are held only by their own locks, and Claude workers and checks run outside it",
    ),
  });
});

test("when only opening every site is broken, doctor says the builders are still inside, and never that they missed a site", async () => {
  const { modules } = onMachine("darwin", "installed");
  rmSync(join(modules, "@anthropic-ai/sandbox-runtime/dist/sandbox/address.js"));
  const line = (off: boolean) =>
    sandboxLine([{ role: "spec", agent: "claude" }], off, true, undefined, { workers: ["claude"], off: false });
  expect(await line(false)).toMatchObject({
    ok: "warn",
    detail: expect.stringMatching(
      /^on · Claude's spec sessions run inside it, but none can open other sites or GitHub: .*\. Claude workers and checks run inside it as usual$/,
    ),
  });
  // With the readers taken out by the user, nothing left needs the other sites.
  expect(await line(true)).toMatchObject({
    ok: true,
    detail: expect.stringMatching(
      /^on · Claude workers and checks run inside it\. This repo is in reposWithoutSandbox/,
    ),
  });
});
