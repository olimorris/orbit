// The sandbox around the orchestrator (ADR 0081), with a fake srt: nothing here needs macOS or a real one.
import { afterAll, afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { denyGlobRegex, globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { AGENTS } from "../src/agents/registry.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import { killAgents, startAgent, type AgentEvent, type SandboxState, type SessionOptions } from "../src/acp/session.ts";
import type { SandboxAllows } from "../src/config/sandbox-settings.ts";
import * as systems from "../src/sandbox/systems.ts";
import type { Policy } from "../src/sandbox/srt.ts";
import { refusedForOrchestrator, refusedInChat, type Refused } from "../src/sandbox/refusals.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { policyFor } from "./fixtures/policy.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";

afterEach(killAgents);

// Orbit makes the folder a Claude session is saved in, and that mustn't be in the real one.
const claudeHome = realpathSync(mkdtempSync(join(tmpdir(), "orbit-claude-"))),
  realHome = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = claudeHome;
afterAll(() => {
  if (realHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = realHome;
  rmSync(claudeHome, { recursive: true, force: true });
});

const temp = (name = "orbit-o-") => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const newRepo = () => {
  const repo = temp("orbit-repo-");
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  return repo;
};
const savedIn = (repo: string) => join(claudeHome, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
const orbit = [{ name: "orbit", url: "http://127.0.0.1:4567/mcp/abc" }];
const NEW = "????????-????-????-????-????????????";
const FOLDERS = "orchestrator.sandboxAllows.writableFolders",
  SOCKETS = "orchestrator.sandboxAllows.unixSockets",
  PORTS = "orchestrator.sandboxAllows.localPorts";

/** Starts an orchestrator on a fake Claude, and reads its policy, its events and its line in the log. */
async function orchestrator(repo = newRepo(), opts: Partial<SessionOptions> = {}) {
  const dir = temp(),
    file = join(dir, "log.jsonl"),
    kept = join(dir, "policy.json"),
    events: AgentEvent[] = [];
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const session = await startAgent({
    agent: "claude",
    role: "orchestrator",
    guardRole: "orchestrator",
    access: "read-only",
    cwd: repo,
    mcp: orbit,
    withoutSandbox: false,
    allowedSites: "any",
    command: ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname],
    onEvent: (e) => events.push(e),
    ...opts,
    env: { FAKE_SRT_KEEP: kept, FAKE_MODES: "read-only,workspace-write", FAKE_RESUME: "1", ...opts.env },
  });
  const lines = () => {
    flushLog();
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes('"session_start"'))
      .map((l) => JSON.parse(l));
  };
  const policy = (existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")) : undefined) as
    | (Policy & { asks?: true })
    | undefined;
  const refusedLines = () => {
    flushLog();
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes('"sandbox_refused"'))
      .map((l) => JSON.parse(l) as { by?: string; paths?: string[]; news?: Refused[] });
  };
  return {
    repo,
    session,
    events,
    refusedLines,
    started: lines().at(-1),
    policy: policy!,
    news: () => events.flatMap((e) => (e.kind === "refused" ? (e.news ?? []) : [])),
  };
}

/** Whether a policy lets a path be written, by srt's own rules: a deny wins, and it covers all that's under it. */
function writes({ filesystem: { allowWrite, denyWrite } }: Policy, path: string) {
  const under = (p: string) => path === p || path.startsWith(p.replace(/\/$/, "") + "/");
  const matches = (all: (string | { path: string })[], regex: (p: string) => string) =>
    all.some((p) =>
      typeof p !== "string" ? under(p.path) : /[*?[]/.test(p) ? new RegExp(regex(p)).test(path) : under(p),
    );
  return matches(allowWrite, globToRegex) && !matches(denyWrite, denyGlobRegex);
}
const policyOf = (repo: string, allows: SandboxAllows, resume?: string) =>
  policyFor({
    needs: AGENTS.claude.guard.sandbox!,
    cwd: repo,
    resume,
    orchestrator: allows,
    port: 4567,
    sites: "any",
    hideKeys: true,
  });

test.each([
  ["new", undefined],
  ["resumed", randomUUID()],
])(
  "a %s session starts inside the sandbox with its hook on, and can write only its temp folder and its own session",
  async (_, resume) => {
    onMachine("darwin", "installed");
    const r = await orchestrator(undefined, { resume }),
      own = join(savedIn(r.repo), resume ?? NEW);
    expect(r.session.resumed).toBe(!!resume);
    expect(r.started).toMatchObject({ role: "orchestrator", resumed: !!resume, sandbox: { on: true } });
    if (!resume) {
      await r.session.prompt("params");
      const { settings } = JSON.parse(r.events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join("")).session
        ._meta.claudeCode.options;
      expect([settings.hooks.PreToolUse.length, settings.sandbox]).toEqual([1, { enabled: false }]);
    }
    r.session.close();
    const { filesystem, network } = r.policy,
      [tmp, ...rest] = filesystem.allowWrite;
    expect(tmp).toContain("/orbit-sandbox-");
    // Its transcript, and all of its own folder: that's where a result too big for its context goes.
    expect(rest).toEqual([`${own}.jsonl`, own, `${own}/**/*`]);
    // It reads all of .orbit/, but writes nothing there or in the repo.
    expect(filesystem.denyRead).toContainEqual({ path: join(homedir(), ".ssh"), literal: true });
    expect(filesystem.allowRead).toEqual([join(r.repo, ".orbit")]);
    for (const path of ["README.md", ".git/hooks/x", ".orbit/config.json", ".orbit/state/log.jsonl"])
      expect([path, writes(r.policy, join(r.repo, path))]).toEqual([path, false]);
    // Any site, with GitHub's writes refused, and nothing on this Mac but Orbit's own port and sockets in its own temp folder.
    expect(r.policy.asks).toBe(true);
    expect(network).toMatchObject({
      allowedDomains: AGENTS.claude.guard.sandbox!.sites,
      allowLocalPorts: [4567],
      allowUnixSockets: [tmp],
      refuseOpaqueTunnels: true,
    });
    expect(network.denyWrite).toHaveLength(1);
  },
);

test("a list of sites limits it to those and its agent's own", async () => {
  onMachine("darwin", "installed");
  const { policy, session } = await orchestrator(undefined, { allowedSites: ["docs.example.com"] });
  session.close();
  expect(policy.asks).toBeUndefined();
  expect(policy.network.allowedDomains).toEqual([...AGENTS.claude.guard.sandbox!.sites, "docs.example.com"]);
});

test("it starts with its hook alone where the sandbox can't run or the user took the repo out, and doctor's line names it", async () => {
  const line = (off = false) =>
    sandboxLine(
      [
        { role: "spec", agent: "claude" },
        { role: "orchestrator", agent: "claude" },
      ],
      off,
    );
  const outside = async (opts: Partial<SessionOptions> = {}) => {
    const r = await orchestrator(undefined, opts);
    r.session.close();
    expect(r.policy).toBeUndefined();
    return r.started.sandbox;
  };
  onMachine("darwin", "installed");
  expect((await line())?.detail).toBe("on · Claude's orchestrator and spec sessions run inside it");
  const listed = "this repo is in reposWithoutSandbox in ~/.config/orbit/config.json";
  expect(await outside({ withoutSandbox: true })).toEqual({ on: false, why: listed });
  expect((await line(true))?.detail).toBe(
    `off · ${listed}, so Claude's orchestrator and spec sessions are held only by their own locks`,
  );
  onMachine("darwin");
  expect(await outside()).toEqual({ on: false, why: "srt's files are missing" });
  expect(await line()).toMatchObject({
    ok: "warn",
    detail: expect.stringContaining("Claude's orchestrator and spec sessions still run"),
  });
  onMachine("none", "installed");
  expect(await outside()).toEqual({ on: false, why: "it hasn't been tested on this system yet" });
  onMachine("linux");
  expect(await outside()).toEqual({ on: false, why: "srt's files are missing" });
});

type Starts = {
  runs: SandboxState;
  when: string;
  opts?: Partial<SessionOptions>;
  machine?: Parameters<typeof onMachine>;
  checks?: number;
};
test.each<Starts>([
  { runs: "inside", when: "new" },
  { runs: "inside", when: "resumed", opts: { resume: randomUUID() } },
  { runs: "outside", when: "new, in a repo the user took out", opts: { withoutSandbox: true } },
  { runs: "outside", when: "resumed there", opts: { withoutSandbox: true, resume: randomUUID() } },
  { runs: "outside", when: "new, with srt's files missing", machine: ["darwin"] },
  { runs: "none", when: "new, on a system with no sandbox", machine: ["none", "installed"] },
  { runs: "inside", when: "new, on Linux", machine: ["linux", "installed"] },
  { runs: "outside", when: "new, on Linux with srt's files missing", machine: ["linux"] },
  // It has no sandbox settings, so there's nothing to check.
  { runs: "none", when: "new, on Codex", opts: { agent: "codex" }, checks: 0 },
])("one check picks the instructions of a session that runs $runs: $when", async (row) => {
  const { runs, opts, machine = ["darwin", "installed"], checks = 1 } = row;
  onMachine(...machine);
  const check = spyOn(systems, "checkSandbox");
  onTestFinished(() => check.mockRestore());
  const r = await orchestrator(undefined, {
    ...opts,
    instructions: "FALLBACK",
    instructionsBySandbox: { inside: "IN", outside: "OUT", none: "NOTHING" },
  });
  expect(check).toHaveBeenCalledTimes(checks);
  expect(r.session.sandbox).toBe(runs);
  await r.session.prompt("params");
  r.session.close();
  const said = r.events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join("");
  const told = ["IN", "OUT", "NOTHING", "FALLBACK"].filter((t) => said.includes(`"${t}"`));
  expect(told).toEqual([{ inside: "IN", outside: "OUT", none: "NOTHING" }[runs]]);
});

test("a resume that fails starts a fresh session in a sandbox of its own, so that one is saved", async () => {
  onMachine("darwin", "installed");
  const r = await orchestrator(undefined, { resume: randomUUID(), env: { FAKE_RESUME_FAIL: "gone" } });
  r.session.close();
  expect(r.session.resumed).toBe(false);
  expect(r.session.resumeFailed).toBeString();
  expect(r.session.sandbox).toBe("inside");
  expect(r.policy.filesystem.allowWrite).toContain(join(savedIn(r.repo), `${NEW}.jsonl`));
});

// Chats that were already there

test("the transcripts and folders of chats that were already there can't be changed, new or resumed, whatever the user opened", () => {
  const repo = newRepo(),
    saved = savedIn(repo),
    others = Array.from({ length: 60 }, () => randomUUID()),
    mine = randomUUID(),
    later = randomUUID();
  mkdirSync(join(saved, "memory"), { recursive: true });
  // One has only a folder.
  for (const [n, id] of [...others, mine].entries()) {
    if (n) writeFileSync(join(saved, `${id}.jsonl`), "");
    mkdirSync(join(saved, id, "tool-results"), { recursive: true });
  }
  const files = (id: string) => [`${id}.jsonl`, `${id}/tool-results/a.txt`, id].map((f) => join(saved, f));
  for (const allows of [
    {},
    { writableFolders: ["/"] },
    { writableFolders: [saved] },
    { writableFolders: [join(saved, others[1]!)] },
  ])
    for (const resume of [undefined, mine]) {
      const policy = policyOf(repo, allows, resume);
      for (const id of resume ? others : [...others, mine])
        for (const f of files(id)) expect([allows, resume, f, writes(policy, f)]).toEqual([allows, resume, f, false]);
      expect(writes(policy, join(saved, "memory/MEMORY.md"))).toBe(false);
      if (resume) for (const f of files(mine)) expect([allows, f, writes(policy, f)]).toEqual([allows, f, true]);
    }
  // A new session can't be told from any other new one.
  expect(files("ffffffff-ffff-4fff-8fff-ffffffffffff").map((f) => writes(policyOf(repo, {}), f))).toEqual([
    true,
    true,
    true,
  ]);
  expect(files(later).map((f) => writes(policyOf(repo, {}, mine), f))).toEqual([false, false, false]);
  // With too many to hold the session isn't saved, and an opened folder still doesn't reach them.
  for (let n = 0; n < 1500; n++) writeFileSync(join(saved, `${randomUUID()}.jsonl`), "");
  for (const resume of [undefined, mine])
    expect(files(others[1]!).map((f) => writes(policyOf(repo, { writableFolders: ["/"] }, resume), f))).toEqual([
      false,
      false,
      false,
    ]);
});

// What the user opens

/** What a user might list: a folder, one that isn't there yet, a socket that something listens on, as an app's is, and ports. */
function listing() {
  const at = temp(),
    notes = join(at, "notes"),
    sock = join(at, "app.sock");
  mkdirSync(notes);
  // Bun can't resolve a live socket's path as it does a file's.
  const app = Bun.listen({ unix: sock, socket: { data() {} } });
  onTestFinished(() => app.stop(true));
  return {
    notes,
    sock,
    sandboxAllows: {
      writableFolders: [notes, "~/orbit-no-such-folder"],
      unixSockets: [sock],
      localPorts: [5432, 4567],
    },
  };
}

test("a folder, socket and port the user lists open for the orchestrator", async () => {
  onMachine("darwin", "installed");
  const { notes, sock, sandboxAllows } = listing(),
    r = await orchestrator(undefined, { sandboxAllows });
  r.session.close();
  expect(writes(r.policy, join(notes, "a/b.md"))).toBe(true);
  expect(writes(r.policy, join(homedir(), "orbit-no-such-folder/a"))).toBe(true);
  expect(r.policy.network).toMatchObject({
    allowUnixSockets: [r.policy.filesystem.allowWrite[0], sock],
    allowLocalPorts: [4567, 5432],
  });
});

test.each(["spec", "research", "design", "helper", "report", "review", "implement"])(
  "none of it opens for %s, which can't read .orbit/ either",
  async (role) => {
    onMachine("darwin", "installed");
    const { notes, sock, sandboxAllows } = listing(),
      r = await orchestrator(undefined, { role, sandboxAllows });
    r.session.close();
    const text = JSON.stringify(r.policy);
    for (const open of [notes, sock, "5432", "orbit-no-such-folder"])
      expect([open, text.includes(open)]).toEqual([open, false]);
    expect(r.policy.filesystem.allowRead).not.toContain(join(r.repo, ".orbit"));
  },
);

test("no folder the user lists opens the repo, .orbit/ or Orbit's own config: not by name, from above, or through a link", () => {
  const top = temp(),
    repo = join(top, "code/app"),
    links = temp();
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", repo]);
  const config = join(homedir(), ".config/orbit"),
    shut = [
      repo,
      join(repo, ".orbit"),
      join(repo, ".git"),
      realpathSync(existsSync(config) ? config : homedir()) + (existsSync(config) ? "" : "/.config/orbit"),
    ];
  const link = (to: string, name: string) => {
    symlinkSync(to, join(links, name));
    return join(links, name);
  };
  const listed = [
    repo,
    join(repo, ".orbit"),
    join(repo, ".git"),
    join(repo, "src"),
    join(top, "code"),
    top,
    "/",
    "~/",
    "~/.config",
    "~/.config/orbit",
    link(repo, "repo"),
    link(join(repo, ".orbit"), "state"),
    link(join(top, "code"), "above"),
    link(homedir(), "home"),
  ];
  for (const folder of listed) {
    const policy = policyOf(repo, { writableFolders: [folder] });
    for (const dir of shut)
      for (const f of ["a.ts", "sub/a.ts"])
        expect([folder, dir, writes(policy, join(dir, f))]).toEqual([folder, dir, false]);
  }
  // What's beside the repo does open.
  expect(writes(policyOf(repo, { writableFolders: [join(top, "code")] }), join(top, "code/other/a.ts"))).toBe(true);
});

test("no socket the user lists opens Orbit's own: not by name, from above, or through a link", () => {
  const repo = newRepo(),
    state = join(repo, ".orbit/state"),
    own = join(state, "orbit.sock"),
    links = temp(),
    other = join(links, "app.sock");
  const [listener] = [own, other].map((unix) => {
    const l = Bun.listen({ unix, socket: { data() {} } });
    onTestFinished(() => l.stop(true));
    return l;
  }) as [ReturnType<typeof Bun.listen>, ReturnType<typeof Bun.listen>];
  const link = (to: string, name: string) => {
    symlinkSync(to, join(links, name));
    return join(links, name);
  };
  linkSync(own, join(links, "hard"));
  symlinkSync(join(links, "loop"), join(links, "loop"));
  const listed = [
    own,
    state,
    join(repo, ".orbit"),
    repo,
    realpathSync(tmpdir()),
    "/",
    "~/",
    "~/.config/orbit/x.sock",
    join(state, "../state/orbit.sock"),
    link(own, "sock"),
    link(state, "state"),
    link(repo, "repo"),
    join(links, "hard"),
    join(links, "loop"),
    // Another repo's, one that isn't there yet, and the supervisor's.
    "/nowhere/app/.orbit/state/orbit.sock",
    "/tmp/orbit-AbC123/s",
    "/private/tmp/orbit-AbC123/s",
  ];
  for (const path of listed)
    expect([path, policyOf(repo, { unixSockets: [path] }).network.allowUnixSockets]).toEqual([path, ["/t/tmp"]]);
  const { network } = policyOf(repo, { unixSockets: [...listed, other] });
  expect(network.allowUnixSockets).toEqual(["/t/tmp", other]);
  // A link to the app's own opens the one it leads to, since that's the path macOS checks.
  expect(policyOf(repo, { unixSockets: [link(other, "to-app")] }).network.allowUnixSockets).toEqual(["/t/tmp", other]);
  expect(JSON.stringify(network)).not.toContain("allowAllUnixSockets");
  // The same before `orbit serve` has made it.
  listener.stop(true);
  rmSync(own, { force: true });
  expect(policyOf(repo, { unixSockets: [own, join(links, "sock")] }).network.allowUnixSockets).toEqual(["/t/tmp"]);
});

// What the chat is told

test("what macOS and srt refused is told once each, with the setting that opens it, and what Claude tries by itself isn't", async () => {
  const at = temp(),
    repo = newRepo();
  mkdirSync(join(at, "notes"));
  const denied = (what: string) => `Sandbox: tool(1) deny(1) ${what}`;
  onMachine("darwin", "installed", {
    reported: [
      `file-write-create ${at}/notes/a.md`,
      `file-write-create ${at}/notes/b.md`,
      `network-outbound ${at}/app.sock`,
      `network-bind ${at}/own.sock`,
      "network-outbound remote:*:5432",
      "network-outbound remote:*:5432",
      "network-bind local:*:3000",
      `file-write-create ${repo}/planted`,
      `network-outbound ${repo}/.orbit/state/orbit.sock`,
      "network-outbound /private/tmp/orbit-AbC123/s",
      "network-outbound /tmp/orbit-AbC123/s",
      "network-outbound /nowhere/app/.orbit/state/orbit.sock",
      // Claude's own (it looks for plugins on GitHub as it starts), git's, npm's, Python's and the system's.
      `file-write-create ${AGENTS.claude.guard.sandbox!.worksWithout!.paths[0]}.json.lock`,
      `file-write-create ${homedir()}/Library/Caches/claude-cli-nodejs/a`,
      `file-write-create ${repo}/.git/index.lock`,
      `network-outbound ${repo}/.git/fsmonitor--daemon.ipc`,
      `file-write-create ${homedir()}/.npm/_logs/a.log`,
      `file-write-create ${at}/__pycache__/notes.cpython-314.pyc.1`,
      "network-outbound /private/var/run/mDNSResponder",
      "network-outbound /private/var/run/syslog",
      "network-outbound",
      "network-bind local:*:0",
      `file-write-create ${homedir()}/Library/Caches/com.apple.python/a.pyc`,
      "file-write-create /dev/tty",
      "mach-lookup com.apple.trustd.agent",
    ].map(denied),
  });
  const site = (host: string) => `[SandboxDebug] Connection blocked to ${host}`;
  const says = [
    site("localhost:8080"),
    site("10.0.0.9:443"),
    site("downloads.claude.ai:443"),
    "SandboxDebug",
    '[SandboxDebug] SOCKS CONNECT to "db.example.com":5432 refused (refuseOpaqueTunnels)',
    site("github.com:443"),
  ].join("\n");
  const r = await orchestrator(repo, { env: { FAKE_SRT_SAYS: says } });
  await pollUntil(() => r.news().length >= 13);
  await Bun.sleep(150);
  const only = "if it's on this computer";
  const expected: Refused[] = [
    { what: `a write to \`${at}/notes\``, setting: FOLDERS },
    { what: `the socket \`${at}/app.sock\``, setting: SOCKETS },
    { what: `the socket \`${at}/own.sock\``, setting: SOCKETS },
    { what: "a connection to port `5432`", setting: PORTS, only },
    { what: "a connection to port `8080`", setting: PORTS, only },
    // Nothing opens these.
    { what: "a server on port `3000`" },
    { what: `a write to \`${repo}/planted\`` },
    { what: `the socket \`${repo}/.orbit/state/orbit.sock\`` },
    { what: "the socket `/private/tmp/orbit-AbC123/s`" },
    { what: "the socket `/tmp/orbit-AbC123/s`" },
    { what: "the socket `/nowhere/app/.orbit/state/orbit.sock`" },
    { what: "the site `10.0.0.9`" },
    { what: "the site `db.example.com:5432`" },
  ];
  const byWhat = (all: Refused[]) => [...all].sort((a, b) => a.what.localeCompare(b.what));
  expect(byWhat(r.news())).toEqual(byWhat(expected));
  // The chat has said it, so an error doesn't.
  const failed = await r.session.prompt("crash").then(
    () => "",
    (e: Error) => e.message,
  );
  expect(failed).toContain("(This session ran inside the sandbox.)");
  expect(failed).not.toContain("refused");
});

/** What macOS says of one git refused this many files in a repo's .git/objects, and their paths. */
function objectsRefused(repo: string, count: number, operation: string, by = "git(7)") {
  const paths = Array.from(
    { length: count },
    (_, n) => `${repo}/.git/objects/${(n % 256).toString(16).padStart(2, "0")}/${n.toString(16).padStart(38, "0")}`,
  );
  return { paths, lines: paths.map((p) => `Sandbox: ${by} deny(1) ${operation} ${p}`) };
}

test("a burst of refused writes in one repo's .git/objects is one line, each path is in the log, and what comes after it is still told", async () => {
  const repo = newRepo(),
    other = newRepo(),
    at = temp();
  const burst = objectsRefused(repo, 620, "file-write-create"),
    second = objectsRefused(other, 3, "file-write-unlink", "git(8)");
  // Spread over more than one of the 50 ms batches, with the rest after the 500 that are kept.
  onMachine("darwin", "installed", {
    every: 100,
    reported: [
      ...burst.lines,
      ...second.lines,
      `Sandbox: git(9) deny(1) file-write-create ${repo}/.git/config`,
      `Sandbox: tool(1) deny(1) file-write-create ${at}/a.md`,
    ],
  });
  const r = await orchestrator(repo);
  await pollUntil(() => r.news().length >= 4);
  await Bun.sleep(150);
  r.session.close();
  expect(r.news()).toEqual([
    { what: `a write to \`${repo}/.git/objects\`` },
    { what: `a write to \`${other}/.git/objects\``, setting: FOLDERS },
    { what: `a write to \`${repo}/.git/config\`` },
    { what: `a write to \`${at}\``, setting: FOLDERS },
  ]);
  const lines = r.refusedLines().filter((l) => l.paths);
  expect(r.events.filter((e) => e.kind === "refused").length).toBeGreaterThan(1);
  expect(lines.filter((l) => l.by === "git(7) create").flatMap((l) => l.paths!)).toEqual(burst.paths);
  expect(lines.filter((l) => l.by === "git(8) delete").flatMap((l) => l.paths!)).toEqual(second.paths);
});

test("git refused a new time on objects it already has isn't told, and each path is in the log", async () => {
  const repo = newRepo(),
    burst = objectsRefused(repo, 150, "file-write-times");
  onMachine("darwin", "installed", {
    every: 40,
    reported: [...burst.lines, `Sandbox: git(9) deny(1) file-write-times ${repo}/.git/config`],
  });
  const r = await orchestrator(repo);
  await pollUntil(() => r.news().length > 0);
  await Bun.sleep(150);
  r.session.close();
  expect(r.news()).toEqual([{ what: `a write to \`${repo}/.git/config\`` }]);
  expect(r.refusedLines().flatMap((l) => l.paths ?? [])).toEqual(burst.paths);
});

test("a refused site names the sites setting only when a list of sites is what refused it", async () => {
  onMachine("darwin", "installed");
  const r = await orchestrator(undefined, {
    allowedSites: ["docs.example.com"],
    env: { FAKE_SRT_SAYS: "[SandboxDebug] Connection blocked to other.example.com:443" },
  });
  await pollUntil(() => r.news().length > 0);
  r.session.close();
  expect(r.news()).toEqual([
    { what: "the site `other.example.com`", setting: "allowedSitesForAllButWorkersAndReviewers" },
  ]);
});

test("the chat's line groups what one setting opens, and names none for what nothing opens", () => {
  const write = (path: string) => ({ what: `a write to \`${path}\``, setting: FOLDERS });
  expect(
    refusedInChat([
      write("~/a"),
      { what: "a connection to port `5432`", setting: PORTS, only: "if it's on this computer" },
      write("~/b"),
      { what: "a write to `~/app/x`" },
    ]),
  ).toBe(
    `The sandbox refused the orchestrator a write to \`~/a\` and a write to \`~/b\` (\`${FOLDERS}\`), and a connection to port \`5432\` (\`${PORTS}\`, if it's on this computer). If it needs that, add it to the setting in brackets in ~/.config/orbit/config.json, then /restart. The sandbox refused the orchestrator a write to \`~/app/x\`. No setting opens that.`,
  );
  expect(refusedInChat([{ what: "a write to `~/app/x`" }])).toBe(
    "The sandbox refused the orchestrator a write to `~/app/x`. No setting opens that.",
  );
});

test("a refused write in one of gh's folders is told once for each, with no setting, and its parent's other folders keep theirs", async () => {
  const gh = (path: string) => `Sandbox: gh(1) deny(1) file-write-create ${homedir()}/${path}`;
  onMachine("darwin", "installed", {
    reported: [
      // The folder itself is refused when it isn't there yet.
      gh(".local/state/gh"),
      gh(".local/state/gh/refresh.lock"),
      gh(".config/gh/hosts.yml"),
      gh(".config/gh/config.yml"),
      gh(".config/gh-orbit-no-such-folder/a/b"),
    ],
  });
  const r = await orchestrator();
  await pollUntil(() => r.news().length >= 3);
  await Bun.sleep(150);
  r.session.close();
  expect(r.news()).toEqual([
    { what: "a write to `~/.local/state/gh`", inGhFolder: true },
    { what: "a write to `~/.config/gh`", inGhFolder: true },
    { what: "a write to `~/.config/gh-orbit-no-such-folder/a/b`", setting: FOLDERS },
  ]);
});

test("gh's folders are known by the real path macOS reports, when they're links and when they aren't there", async () => {
  const home = temp("orbit-home-"),
    dotfiles = temp("orbit-dotfiles-"),
    log = join(home, "log");
  symlinkSync(dotfiles, join(home, ".config"));
  const reported = [`${dotfiles}/gh/hosts.yml`, `${home}/.local/state/gh`].map((path) =>
    JSON.stringify({ eventMessage: `Sandbox: gh(1) deny(1) file-write-create ${path}` }),
  );
  writeFileSync(log, `#!/bin/sh\ncat <<'END'\n${reported.join("\n")}\nEND\n`, { mode: 0o755 });
  const source = (file: string) => JSON.stringify(new URL(`../src/sandbox/${file}`, import.meta.url).pathname);
  // The home folder is read once for each process, so this needs one of its own.
  const code = `
    import { readOnlyAccess } from ${source("access.ts")};
    import { mac } from ${source("mac.ts")};
    import { machine } from ${source("machine.ts")};
    import { watchRefusals } from ${source("refusals.ts")};
    import { checkedEnv } from ${JSON.stringify(new URL("./fixtures/checked-env.ts", import.meta.url).pathname)};
    machine.log = ${JSON.stringify(log)};
    const news = [];
    const access = { ...readOnlyAccess(process.cwd()), reportsRefusals: true };
    const refusals = watchRefusals(mac.start(["true"], access, checkedEnv()), {
      opens: { folders: "folders", sockets: "", ports: "" },
      onNew: () => {
        news.push(...refusals.news());
        if (news.length < 2) return;
        console.log(JSON.stringify(news));
        process.exit();
      },
    });
    setTimeout(() => process.exit(1), 4000);
  `;
  const child = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, HOME: home, TMPDIR: temp() },
    stderr: "inherit",
  });
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual([
    { what: "a write to `~/.config/gh`", inGhFolder: true },
    { what: "a write to `~/.local/state/gh`", inGhFolder: true },
  ]);
});

test("the chat and the orchestrator are told how to renew gh's login, and what's refused beside it reads as before", () => {
  const renew =
    "If gh's login has run out, run `gh auth status` in a terminal outside Orbit to renew it. If that doesn't work, run `gh auth login` there.";
  const gh = (folder: string): Refused => ({ what: `a write to \`${folder}\``, inGhFolder: true });
  const both = "The sandbox refused the orchestrator a write to `~/.local/state/gh` and a write to `~/.config/gh`.";
  const ghOnly = [gh("~/.local/state/gh"), gh("~/.config/gh")];
  expect(refusedInChat(ghOnly)).toBe(`${both} ${renew}`);
  expect(refusedForOrchestrator(ghOnly)).toStartWith(`${both} ${renew} The refused names in backticks`);

  const notes: Refused = { what: "a write to `~/notes`", setting: FOLDERS },
    shut: Refused = { what: "a write to `~/app/x`" };
  expect(refusedInChat([shut, ...ghOnly, notes])).toBe(
    [refusedInChat([notes]), refusedInChat(ghOnly), refusedInChat([shut])].join(" "),
  );
});
