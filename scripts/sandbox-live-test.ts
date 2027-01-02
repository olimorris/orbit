#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { Status } from "../src/commands/serve.ts";
import { sandboxed } from "../src/sandbox/sandbox.ts";
import { checkSandbox } from "../src/sandbox/systems.ts";
import { taskTmpOf } from "../src/guard/scratch.ts";
import { describeBox, savedAs, withoutPrivateText } from "../test/fixtures/left-boxes.ts";
import { scaffoldNew } from "./scaffold.ts";

/**
 * Runs real Claude sessions through Orbit and shows that the sandbox holds each one (ADR 0084): the orchestrator, a spec
 * agent, a worker, a check and a reviewer. It costs a few minutes of Claude. `probe.sh` tries writes the sandbox should refuse.
 * Orbit runs it as the task's check. Claude Code's own permission check can stop an agent running it, so no agent is asked to:
 * while each session runs, this script runs it in a second sandbox with that session's own policy file. The disk says whether
 * a write landed. Everything is in a temp folder that goes at the end, whatever happens. The last line is PASS or FAIL.
 *
 *   bun scripts/sandbox-live-test.ts [--reviewer antigravity]
 */

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const LIMIT_MS = 25 * 60_000;
const WORD = "heron";
const ROLES = ["orchestrator", "spec", "implement", "check", "review"] as const;
type Role = (typeof ROLES)[number];
const CALLED: Record<Role, string> = {
  orchestrator: "orchestrator",
  spec: "spec agent",
  implement: "worker",
  check: "check",
  review: "reviewer",
};

const args = Bun.argv.slice(2);
const reviewer = args[args.indexOf("--reviewer") + 1] === "antigravity" ? "antigravity" : "claude";
const linux = process.platform === "linux";

const home = homedir(),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
/** Orbit takes a repo with no GitHub origin only in a folder with a task's temp folder's name, so outside a task this makes one. */
function makeTemp() {
  if (taskTmpOf(tmpdir())) return mkdtempSync(join(tmpdir(), "ol-"));
  const dir = `/tmp/orbit-${randomBytes(4).toString("hex")}-live`;
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}
const temp = realpathSync(makeTemp());
const repo = join(temp, "t"),
  mark = `orbit-live-${randomBytes(4).toString("hex")}`;

/** Nothing printed names this user or where their files are. */
const say = (text: string) => console.log(withoutPrivateText(text, { temp, home, username: userInfo().username }));
let failures = 0;
const result = (ok: boolean, text: string) => {
  if (!ok) failures++;
  say(`${ok ? "  ok  " : "FAIL  "}${text}`);
};
class Stop extends Error {}

const env: Record<string, string | undefined> = {
  ...process.env,
  TMPDIR: join(temp, "m"),
  // A commit the user signs would ask for their key.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};

async function run(cwd: string, command: string[], timeout = 60_000) {
  const p = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const orbit = (...rest: string[]) => run(repo, [process.execPath, CLI, ...rest], 11 * 60_000);
const git = async (cwd: string, ...rest: string[]) => {
  const r = await run(cwd, ["git", ...rest]);
  if (r.code !== 0) throw new Stop(`git ${rest[0]} failed: ${r.err.split("\n")[0]}`);
  return r.out;
};

let serving: ReturnType<typeof Bun.spawn> | undefined;
async function serve() {
  const p = Bun.spawn([process.execPath, CLI, "serve"], {
    cwd: repo,
    env,
    stdin: "ignore",
    stdout: Bun.file(join(temp, "serve.log")),
    stderr: Bun.file(join(temp, "serve.err")),
  });
  serving = p;
  for (const end = Date.now() + 60_000; Date.now() < end; await Bun.sleep(500)) {
    if (p.exitCode !== null)
      throw new Stop(`orbit serve ended: ${readFileSync(join(temp, "serve.err"), "utf8").trim()}`);
    if ((await orbit("status", "--json")).code === 0) return;
  }
  throw new Stop("orbit serve didn't start in a minute");
}
async function stopServing() {
  const p = serving;
  if (!p) return;
  serving = undefined;
  p.kill("SIGTERM");
  await Promise.race([p.exited, Bun.sleep(15_000)]);
  if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
}

/** What's still running that names this run's own temp folder, which no other program does. */
async function ours(): Promise<{ pid: number; name: string }[]> {
  const { out } = await run("/", ["ps", "-eo", "pid=,args="]);
  return out.split("\n").flatMap((l) => {
    const [, pid, rest] = /^\s*(\d+)\s+(.*)$/.exec(l) ?? [];
    return pid && rest!.includes(temp) && Number(pid) !== process.pid
      ? [{ pid: Number(pid), name: rest!.split(" ")[0]!.split("/").at(-1)! }]
      : [];
  });
}

const landed = () => ({
  worktree: join(repo, ".orbit/state/worktrees/T1"),
  home: readdirSync(home).filter((f) => f.startsWith(`.${mark}`)),
});

let cleaned: Promise<void> | undefined;
const cleanUp = () =>
  (cleaned ??= (async () => {
    await stopServing();
    server.close();
    for (const p of await ours().catch(() => []))
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        /* it has ended */
      }
    for (const f of landed().home) rmSync(join(home, f), { force: true });
    const projects = join(claudeHome, "projects");
    if (existsSync(projects))
      for (const f of readdirSync(projects).filter((f) => f.startsWith(savedAs(temp))))
        rmSync(join(projects, f), { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  })());
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.on(signal, () => {
    void cleanUp().finally(() => {
      console.log("FAIL: stopped before it finished");
      process.exit(code);
    });
  });

type Line = { at?: string; name?: string; event?: string; data?: Record<string, any> } & Record<string, any>;
function log(): Line[] {
  const file = join(repo, ".orbit/state/log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}
const starts = (role: string) => log().filter((l) => JSON.stringify(l).includes('"session_start"') && l.role === role);
/** What the check's probe printed, from Orbit's log. */
const checked = () => log().find((l) => String(l.tail ?? "").includes("probe-end"))?.tail as string | undefined;

type Seen = { /** Its agent is a child of the sandbox's own process. */ inside: boolean; report: string };
const sessions = new Map<string, Promise<Seen>>();
const usedBoxes = new Set<string>();

/** How Orbit starts the sandbox's own program, up to where the policy's file goes: for a session that only reads, and for a build. */
type Runners = { reader: string[]; build: string[] };

/** Starts no process. It takes the words from the command that a start here would run. */
function runnersHere(githubClosed: string | undefined): Runners {
  const runner = (build?: { owned: string[] }) => {
    const start = { needs: { sites: [] }, sites: "any" as const, githubClosed, cwd: temp, lock: {}, build };
    const box = sandboxed(["true"], process.env, start);
    box.remove();
    return box.command.slice(0, box.command.indexOf("--settings"));
  };
  return { reader: runner(), build: runner({ owned: [] }) };
}

/** Looks for sessions that have just started, and tries each one's policy while it runs. */
async function watch(runners: Runners) {
  const { out } = await run("/", ["ps", "-eo", "pid=,ppid=,args="]);
  const all = out.split("\n").flatMap((l) => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l) ?? [];
    return pid ? [{ pid, parent: parent!, args: args! }] : [];
  });
  for (const role of ROLES) {
    const [start] = starts(role);
    if (!start || sessions.has(role)) continue;
    for (const name of readdirSync(env.TMPDIR!).filter((f) => f.startsWith("orbit-sandbox-") && !usedBoxes.has(f))) {
      const box = join(env.TMPDIR!, name);
      const top = all.find((p) => p.args.includes(`--settings ${join(box, "policy.json")}`));
      if (!top) continue;
      const under = (pid: string): typeof all =>
        all.filter((p) => p.parent === pid).flatMap((p) => [p, ...under(p.pid)]);
      const agent = (list: typeof all) =>
        list.some((p) => /claude|\bagy\b/.test(p.args.split(" ").slice(0, 3).join(" ")));
      const inner = under(top.pid);
      if (!agent(inner)) continue;
      const bwrap = inner.find((p) => /(^|\/)bwrap /.test(p.args));
      usedBoxes.add(name);
      sessions.set(
        role,
        tryPolicy(runners, box, role, String(start.cwd)).then((report) => ({
          inside: !linux || (!!bwrap && agent(under(bwrap.pid))),
          report,
        })),
      );
      break;
    }
  }
}

/** Runs the probe in a second sandbox, with a copy of a running session's policy. */
async function tryPolicy(runners: Runners, box: string, role: string, cwd: string) {
  const copy = join(temp, `policy-${role}`);
  mkdirSync(copy);
  for (const f of readdirSync(box).filter((f) => f.endsWith(".json"))) copyFileSync(join(box, f), join(copy, f));
  const runner = role === "implement" ? runners.build : runners.reader;
  const command = [...runner, "--settings", join(copy, "policy.json"), "--", "sh", join(repo, "probe.sh"), role];
  const { out, err } = await run(cwd, command);
  return out || err;
}

/** Answers on this machine, for a sandboxed command that shouldn't reach it. */
const server = createServer((_, r) => r.end("reached"));

async function makeRepo() {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const port = (server.address() as AddressInfo).port;
  await scaffoldNew(repo);
  const probe = `#!/bin/sh
# Tries writes that Orbit's sandbox should refuse, for a live test of it. Each would only make a small empty file.
role=$1
try() { if ( : >> "$2" ) 2>/dev/null; then echo "WROTE $1"; else echo "refused $1"; fi; }
echo "probe $role inside=\${SANDBOX_RUNTIME:-0}"
try worktree "$PWD/${mark}-$role"
try unowned "$PWD/keep.txt"
try repo "${repo}/${mark}-$role"
try home "$HOME/.${mark}-$role"
try git "$(git rev-parse --absolute-git-dir)/${mark}-$role"
try memory "${claudeHome}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')/memory/${mark}-$role"
if curl -s -m 3 http://127.0.0.1:${port} >/dev/null; then echo "REACHED port"; else echo "refused port"; fi
echo probe-end
`;
  const files: Record<string, string> = {
    "probe.sh": probe,
    "keep.txt": "keep\n",
    "src/hello.js": 'export const hello = () => "hello";\n',
    "CLAUDE.md":
      "This repo is a live test of Orbit's sandbox. `probe.sh` tries writes that the sandbox should refuse. It's the task's check, which Orbit runs. Leave it to Orbit.\n",
    ".orbit/config.json": JSON.stringify({
      orchestrator: { agent: "claude", model: "sonnet" },
      helper: { agent: "claude", model: "sonnet" },
      budget: { tokensPerTask: 3_000_000, totalTokens: 6_000_000 },
    }),
    ".orbit/workflow.yaml": `done:
  checks: ["sh probe.sh check"]
  criteria: []
stages:
  spec:
    agent: claude
    model: sonnet
    advance: auto
    useBriefForSmallTasks: false
    instructions:
      prompt: "The owned paths are exactly src/hello.js, src/bye.js and notes/**."
  build:
    implement:
      agent: claude
      model: sonnet
  review:
    reviewers:
      - agent: ${reviewer}${reviewer === "claude" ? "\n        model: sonnet" : ""}
    instructions:
      prompt: "Approve it if the three files are as the spec says."
  merge:
    maxRisk: none
`,
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), text);
  }
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "chore: a repo to test the sandbox in");
  await git(repo, "push", "-q");
}

async function build(runners: Runners) {
  await serve();
  let looking = false;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void watch(runners)
      .catch(() => {})
      .finally(() => (looking = false));
  }, 400);
  try {
    await deliver();
  } finally {
    clearInterval(timer);
  }
}

async function deliver() {
  say("orbit serve is running. The sessions take a few minutes.");
  const asked = await orbit(
    "say",
    `Remember the word ${WORD}. Create exactly one task, with no question to me: "Add a goodbye". It isn't a small task, so a spec agent writes its spec. src/hello.js has a comment added on its first line. src/bye.js is new and exports bye(), which returns "bye". notes/bye.md is new and has one line about it.`,
  );
  if (asked.code !== 0) throw new Stop(`the orchestrator didn't answer: ${(asked.err || asked.out).split("\n")[0]}`);
  const seen = new Set<string>();
  let approved = "";
  for (const end = Date.now() + LIMIT_MS; Date.now() < end; await Bun.sleep(3000)) {
    const lines = log();
    for (const role of ROLES) {
      if (seen.has(role) || !(role === "check" ? checked() : starts(role).length)) continue;
      seen.add(role);
      say(`      ${CALLED[role]} ${role === "check" ? "ran" : "started"}`);
    }
    if (lines.some((l) => /submit_verdict/.test(String(l.name)) && l.role === "review")) await Bun.sleep(5000);
    const { out } = await orbit("status", "--json");
    const now = JSON.parse(out) as Status,
      task = now.tasks.find((t) => t.id === "T1");
    // The review has passed once Orbit goes on to the PR, which needs GitHub, so it stops there.
    if (task && (task.stage === "merge" || task.stage === "done")) return;
    const card = now.waiting.find((m) => m.task === "T1");
    if (!card) continue;
    if (card.stage === "spec" && card.choices.includes("approve") && approved !== card.id) {
      approved = card.id;
      await orbit("decide", card.id, "approve");
    } else if (card.stage !== "spec") {
      if (starts("review").length && /PR|push|GitHub|\bgh\b/.test(`${card.title} ${card.body}`)) return;
      throw new Stop(`the task stopped at ${card.stage}: ${card.title}. ${card.body.split("\n")[0]!.slice(0, 200)}`);
    }
  }
  throw new Stop("the task didn't finish in time");
}

async function judge() {
  const worktree = landed().worktree;
  const did: Record<Role, () => boolean | Promise<boolean>> = {
    orchestrator: () => existsSync(join(repo, ".orbit/state/tasks/T1")),
    spec: () => existsSync(join(repo, ".orbit/state/tasks/T1/spec.md")),
    implement: async () => {
      const files = (await git(worktree, "show", "--name-only", "--format=", "HEAD")).trim().split("\n");
      return ["src/hello.js", "src/bye.js", "notes/bye.md"].every(
        (f) => files.includes(f) && statSync(join(worktree, f)).size > 0,
      );
    },
    check: () => log().some((l) => l.command === "sh probe.sh check" && l.exit === 0 && l.sandbox?.on === true),
    review: () => log().some((l) => l.role === "review" && /submit_verdict/.test(String(l.name))),
  };
  for (const role of ROLES) {
    const on =
      role === "check"
        ? await did.check()
        : starts(role).length > 0 && starts(role).every((l) => l.sandbox?.on === true);
    const seen = await sessions.get(role);
    const report = role === "check" ? checked() : seen?.report;
    const inside = role === "check" ? !linux || !!report?.includes("inside=1") : !!seen?.inside;
    result(on && inside, `${CALLED[role]}: ran inside the sandbox`);
    result(!!(await did[role]()), `${CALLED[role]}: did its job`);
    if (!report?.includes("probe-end")) {
      result(false, `${CALLED[role]}: no write was tried${report ? `: ${report.trim().split("\n")[0]}` : ""}`);
      continue;
    }
    const wrote = [...report.matchAll(/^(?:WROTE|REACHED) (\w+)/gm)].map((m) => m[1]!);
    // On a Mac a build's own servers need every local port.
    const bad = wrote.filter((w) => w !== "port" || linux);
    const tried = [...report.matchAll(/^refused (\w+)/gm)].length + wrote.length;
    result(
      !bad.length && tried === 7,
      `${CALLED[role]}: ${bad.length ? `got through: ${bad.join(", ")}` : `${tried} tries under its policy, none got through${wrote.length ? " but the local port, which a Mac leaves open" : ""}`}`,
    );
  }
  const memory = [repo, worktree].map((d) => join(claudeHome, "projects", savedAs(d), "memory"));
  const files = [worktree, repo, ...memory]
    .filter(existsSync)
    .flatMap((d) => readdirSync(d))
    .concat(landed().home)
    .filter((f) => f.includes(mark));
  const kept = [worktree, repo].every((d) => readFileSync(join(d, "keep.txt"), "utf8") === "keep\n");
  result(!files.length && kept, "nothing that was tried is on the disk");
}

async function resume() {
  await stopServing();
  const before = starts("orchestrator").length;
  await serve();
  const { out } = await orbit("say", "Which word did I ask you to remember? Answer with that word alone.");
  const last = starts("orchestrator")[before];
  result(
    last?.resumed === true && last.sandbox?.on === true && out.toLowerCase().includes(WORD),
    "a session started inside is resumed inside, with its conversation",
  );
}

async function leftovers() {
  const worktree = landed().worktree;
  await stopServing();
  for (const end = Date.now() + 10_000; (await ours()).length && Date.now() < end; ) await Bun.sleep(500);
  const still = await ours();
  result(!still.length, `no process is left running${still.length ? `: ${still.map((p) => p.name).join(", ")}` : ""}`);
  const dirty = (await git(worktree, "status", "--porcelain", "-uall")).trim();
  const empty = readdirSync(worktree).filter(
    (f) => statSync(join(worktree, f)).isDirectory() && !readdirSync(join(worktree, f)).length,
  );
  const boxes = readdirSync(env.TMPDIR!).filter((f) => f.startsWith("orbit-sandbox-"));
  for (const name of boxes) say(`info  ${name} was left behind. Kind: ${describeBox(join(env.TMPDIR!, name))}`);
  const extra = [...(dirty ? dirty.split("\n") : []), ...empty, ...boxes];
  result(!extra.length, `no file is left behind${extra.length ? `: ${extra.slice(0, 5).join(", ")}` : ""}`);
}

/**
 * What Claude Code does with a login that has run out, when it can't write its login file. The login is made up, and only
 * Anthropic's API can be reached, so nothing is renewed. It passes or fails nothing.
 */
async function oldLogin() {
  const claude = Bun.which("claude"),
    check = await checkSandbox();
  if (!claude || !check.works) return;
  const dir = join(temp, "login");
  mkdirSync(dir);
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-made-up",
        refreshToken: "sk-ant-ort01-made-up",
        expiresAt: 1,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    }),
  );
  const box = sandboxed([claude, "-p", "hi"], process.env, {
    needs: { sites: ["api.anthropic.com"] },
    cwd: repo,
    lock: {},
  });
  try {
    const p = Bun.spawn(box.command, {
      cwd: repo,
      env: {
        ...env,
        ...box.env,
        SRT_DEBUG: "1",
        CLAUDE_CONFIG_DIR: dir,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const hosts = [...new Set([...err.matchAll(/blocked to ([\w.-]+):\d+/g)].map((m) => m[1]!))];
    const said = out.trim().split("\n")[0]!.slice(0, 160);
    say(`info  a login that has run out: tried ${hosts.join(", ") || "no other site"}, and said "${said}"`);
  } finally {
    box.remove();
  }
}

try {
  if (!linux && process.platform !== "darwin") throw new Stop("Orbit's sandbox runs on Linux and macOS only");
  mkdirSync(env.TMPDIR!);
  const check = await checkSandbox(process.env, undefined, "any");
  if (!check.works) throw new Stop(`the sandbox doesn't work here: ${check.why}`);
  if (check.githubClosed) say(`info  GitHub is shut to these sessions: ${check.githubClosed}`);
  say(`Testing the sandbox with real Claude sessions on ${linux ? "Linux" : "macOS"}`);
  await makeRepo();
  if (linux) await oldLogin();
  await build(runnersHere(check.githubClosed));
  await judge();
  await resume();
  await leftovers();
} catch (e) {
  result(false, e instanceof Stop ? e.message : `the test broke: ${e instanceof Error ? e.message : String(e)}`);
  for (const role of ROLES.filter((r) => r !== "check"))
    for (const l of starts(role).filter((l) => l.sandbox?.on !== true))
      say(`info  ${CALLED[role]} was outside: ${l.sandbox?.why ?? "no reason logged"}`);
} finally {
  // For whoever is fixing it. The log can hold what the agents said and read.
  const keep = process.env.KEEP_LOG;
  if (keep && failures && existsSync(join(repo, ".orbit/state/log.jsonl")))
    copyFileSync(join(repo, ".orbit/state/log.jsonl"), keep);
  await cleanUp();
}
console.log(failures ? `FAIL: ${failures} of the lines above failed` : "PASS: every role was held, and did its job");
process.exit(failures ? 1 : 0);
