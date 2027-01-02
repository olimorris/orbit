// The sandbox around every agent that only reads (ADRs 0069, 0070 and 0074), with a fake srt. The orchestrator's is in orchestrator-sandbox.test.ts: nothing here needs macOS or a real one.
import { afterAll, afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { AGENTS, agentNames, spec, type AgentKind } from "../src/agents/registry.ts";
import { GuardError, killAgents, startAgent, type SessionOptions } from "../src/acp/session.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import type { SandboxNeeds } from "../src/agents/guard.ts";
import * as off from "../src/config/sandbox-settings.ts";
import { removeSandboxes, sandboxed, sandboxedCheck } from "../src/sandbox/sandbox.ts";
import { checkedRuntimes } from "../src/sandbox/srt.ts";
import { checkSandbox } from "../src/sandbox/systems.ts";
import { checkedEnv } from "./fixtures/checked-env.ts";
import { policyFor } from "./fixtures/policy.ts";
import { globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { addLinuxPrograms, fakeSrt, onMachine, realSrt } from "./fixtures/srt.ts";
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

const temp = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const reviewers = (...agents: AgentKind[]) => agents.map((agent) => ({ role: "reviewer" as const, agent }));
/** A task's worktree in a new repo. */
const worktree = () => {
  const repo = temp("orbit-repo-");
  const cwd = join(repo, ".orbit/state/worktrees/T1");
  mkdirSync(cwd, { recursive: true });
  return { repo, cwd };
};
const fakes = {
  claude: ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname],
  antigravity: ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname],
};
const orbit = [{ name: "orbit", url: "http://127.0.0.1:4567/stage/abc" }];
const boxesLeft = () => readdirSync(realpathSync(tmpdir())).filter((f) => f.startsWith("orbit-sandbox-"));

/** Starts a reviewer, or another role, on a fake agent, and reads its policy and its line in the log. */
async function review(agent: "claude" | "antigravity" | "codex", opts: Partial<SessionOptions> = {}) {
  const { repo, cwd } = worktree();
  const dir = temp("orbit-log-"),
    file = join(dir, "log.jsonl"),
    kept = join(dir, "policy.json");
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const start = () =>
    startAgent({
      agent,
      role: "review",
      access: "read-only",
      cwd,
      mcp: orbit,
      command: fakes[agent === "antigravity" ? "antigravity" : "claude"],
      onEvent: () => {},
      ...opts,
      env: { FAKE_SRT_KEEP: kept, FAKE_MODES: "read-only,workspace-write", ...opts.env },
    });
  const started = () => {
    flushLog();
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes('"session_start"'))
      .map((l) => JSON.parse(l))
      .at(-1);
  };
  return {
    repo,
    cwd,
    start,
    started,
    policy: () => (existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")) : undefined),
  };
}

test("the policy hides .orbit but the task's worktree, and allows only the temp folder, the lock's files and the agent's own paths", () => {
  const needs: SandboxNeeds = {
    sites: ["model.example"],
    writes: ({ resume }) => ({ allow: [`/home/me/.agent/${resume ?? "*"}.db`], deny: ["/home/me/.agent/other.db"] }),
  };
  const cwd = "/code/app/.orbit/state/worktrees/T1";
  const policy = policyFor({
    needs,
    cwd,
    lock: { sandbox: { writes: ["/t/hook/evidence.jsonl"], hides: ["/t/hook*"], reads: ["/t/hook"] } },
    port: 4567,
  });
  expect(policy.filesystem.denyRead).toEqual(["/code/app/.orbit", "/t/hook*"]);
  expect(policy.filesystem.allowRead).toEqual([cwd, "/t/hook"]);
  expect(policy.filesystem.allowWrite).toEqual(["/t/tmp", "/t/hook/evidence.jsonl", "/home/me/.agent/*.db"]);
  // srt opens these to every command. The policy closes them.
  expect(policy.filesystem.denyWrite).toEqual([
    "/tmp/claude",
    "/private/tmp/claude",
    join(homedir(), ".npm/_logs"),
    join(homedir(), ".claude/debug"),
    "/home/me/.agent/other.db",
  ]);
  expect(policyFor({ needs, cwd, resume: "s7" }).filesystem.allowWrite).toEqual(["/t/tmp", "/home/me/.agent/s7.db"]);
  // The switches are off unless the agent's data asks for them.
  expect(policy.network).toEqual({ allowedDomains: ["model.example"], deniedDomains: [], allowLocalPorts: [4567] });
  expect(Object.keys(policy).sort()).toEqual(["filesystem", "network"]);
  const loose = policyFor({
    needs: { sites: [], weakerNetwork: true, localBinding: true, pty: true },
    cwd,
  });
  expect(loose).toMatchObject({
    enableWeakerNetworkIsolation: true,
    allowPty: true,
    network: { allowLocalBinding: true, allowLocalPorts: [] },
  });
  // `orbit run` reviews in the repo itself, and never resumes.
  const run = policyFor({ needs, cwd: "/code/app" });
  expect(run.filesystem).toMatchObject({ denyRead: ["/code/app/.orbit"], allowRead: [], allowWrite: ["/t/tmp"] });
});

test("only a reviewer's policy opens the folder of its task's screenshots, to read, by its real path", async () => {
  onMachine("darwin", "installed");
  // A link stands for a repo reached through one. The folder itself isn't there yet.
  const dir = temp("orbit-shots-"),
    link = join(temp("orbit-link-"), "tasks");
  symlinkSync(dir, link);
  const shotsFolder = join(link, "T1/shots"),
    opened = { path: join(dir, "T1/shots"), literal: true };
  for (const agent of ["claude", "antigravity"] as const) {
    const r = await review(agent, { shotsFolder });
    (await r.start()).close();
    const { filesystem } = r.policy();
    expect(filesystem.allowRead.slice(0, 2)).toEqual([r.cwd, opened]);
    expect(JSON.stringify([filesystem.allowWrite, filesystem.denyRead])).not.toContain(dir);
  }
  for (const role of ["orchestrator", "spec", "research", "design", "report", "helper", "implement"]) {
    const r = await review("claude", { role, shotsFolder });
    (await r.start()).close();
    expect([role, JSON.stringify(r.policy()).includes(dir)]).toEqual([role, false]);
  }
  // `orbit run` reviews no task, so it names no folder.
  const run = await review("claude");
  (await run.start()).close();
  expect(run.policy().filesystem.allowRead).toEqual([run.cwd]);
});

test("no agent's data opens a folder that holds config or code, and only Claude and Antigravity have any", () => {
  expect(agentNames.filter((k) => spec(k).guard.sandbox)).toEqual(["claude", "antigravity"]);
  const claude = AGENTS.claude.guard.sandbox!,
    agy = AGENTS.antigravity.guard.sandbox!;
  const { cwd } = worktree();
  const saved = join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(join(saved, "memory"), { recursive: true });
  const [worker, mine] = ["1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "9f8e7d6c-1a2b-4c3d-8e9f-0a1b2c3d4e5f"];
  for (const f of [`${worker}.jsonl`, `${mine}.jsonl`, "memory/MEMORY.md"]) writeFileSync(join(saved, f), "");
  // A new session may write a new transcript, but not the worker's. A resumed one may write only its own.
  const fresh = claude.writes!({ cwd });
  expect(fresh).toEqual({
    make: saved,
    allow: [join(saved, "????????-????-????-????-????????????.jsonl")],
    deny: [expect.any(String)],
  });
  const may = (id: string) =>
    [fresh.allow, fresh.deny!].map((all) =>
      all.some((p) => new RegExp(globToRegex(p)).test(join(saved, `${id}.jsonl`))),
    );
  for (const id of [worker, mine]) expect([id, ...may(id!)]).toEqual([id, true, true]);
  expect(may("c0ffee00-1111-4222-8333-444455556666")).toEqual([true, false]);
  expect(claude.writes!({ cwd, resume: mine })).toEqual({ make: saved, allow: [join(saved, `${mine}.jsonl`)] });
  // A link to the folder is followed, because srt doesn't follow one in a pattern.
  const link = join(temp("orbit-link-"), "claude");
  symlinkSync(claudeHome, link);
  process.env.CLAUDE_CONFIG_DIR = link;
  try {
    expect(claude.writes!({ cwd })).toEqual(fresh);
  } finally {
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
  }
  // Claude Code shortens a longer name its own way, so nothing is opened for it.
  expect(claude.writes!({ cwd: "/" + "a".repeat(220) })).toEqual({ allow: [] });
  const conversations = join(homedir(), ".gemini/antigravity-cli/conversations");
  expect(agy.writes!({ cwd })).toEqual({ allow: [join(conversations, "*.db*")] });
  expect(agy.writes!({ cwd, resume: "s7" })).toEqual({ allow: [join(conversations, "s7.db*")] });
});

/** What to do about a failed check, which other tests read. */
const advice = { fix: expect.any(String), recheck: expect.any(String) };

test("srt counts as working only when a forbidden write is refused and an allowed one lands", async () => {
  const { bin, modules } = onMachine("darwin", "installed");
  const env = (FAKE_SRT?: string) => ({ ...process.env, FAKE_SRT });
  const working = env();
  expect(await checkSandbox(working)).toEqual({ works: true });
  expect(checkedRuntimes.get(working)).toEqual({
    node: join(bin, "node"),
    cli: join(modules, "@anthropic-ai/sandbox-runtime/dist/cli.js"),
    folders: [modules],
  });
  expect(await checkSandbox(env("leaky"))).toEqual({
    works: false,
    reason: "failed",
    ...advice,
    why: "srt let through a write it should refuse",
  });
  expect(await checkSandbox(env("broken"))).toEqual({
    works: false,
    reason: "failed",
    ...advice,
    why: "srt didn't run a write it should allow: Error: sandbox-exec didn't start",
  });
});

for (const agent of ["claude", "antigravity"] as const)
  for (const resume of [undefined, "s7"]) {
    test(`a reviewer on ${agent} ${resume ? "resumes" : "starts"} inside the sandbox, with its own lock as well`, async () => {
      onMachine("darwin", "installed");
      const r = await review(agent, { resume, env: { FAKE_RESUME: "1" } });
      // Antigravity's start is its proof: with no evidence from its hook, this throws.
      const session = await r.start();
      expect(session.resumed).toBe(!!resume);
      expect(r.started()).toMatchObject({ agent, role: "review", sandbox: { on: true } });
      const policy = r.policy();
      expect(policy.filesystem.denyRead[0]).toBe(join(r.repo, ".orbit"));
      expect(policy.filesystem.allowRead[0]).toBe(r.cwd);
      expect(policy.network).toMatchObject({
        allowedDomains: AGENTS[agent].guard.sandbox!.sites,
        allowLocalPorts: [4567],
      });
      expect(policy.filesystem.allowWrite.some((p: string) => r.cwd.startsWith(p))).toBe(false);
      // Only the hook's record is open to write, not the hook itself. A resumed session would also load the hook of the process
      // before it, which can't write its record in here and so would refuse every call. Its folder is hidden.
      if (agent === "antigravity") {
        const [hook] = policy.filesystem.allowRead.slice(1);
        expect(hook).toMatch(/\/orbit-hook-\w+$/);
        expect(policy.filesystem.allowWrite[1]).toBe(join(hook, "evidence.jsonl"));
        expect(policy.filesystem.denyRead[1]).toBe(join(hook, "../orbit-hook-*"));
      }
      session.close();
    });
  }

test("Claude keeps its hook and has its own sandbox turned off, only inside the sandbox", async () => {
  const settings = async () => {
    let said = "";
    const r = await review("claude", {
      onEvent: (e) => {
        if (e.kind === "text") said += e.text;
      },
    });
    const session = await r.start();
    await session.prompt("params");
    session.close();
    return JSON.parse(said).session._meta.claudeCode.options.settings;
  };
  onMachine("darwin", "installed");
  const inside = await settings();
  expect(inside.sandbox).toEqual({ enabled: false });
  expect(inside.hooks.PreToolUse).toHaveLength(1);
  onMachine("darwin");
  expect((await settings()).sandbox).toBeUndefined();
});

test("the policy and the temp folder go once the process has exited, and closing leaves no process", async () => {
  onMachine("darwin", "installed");
  const before = new Set(boxesLeft());
  const mine = () => boxesLeft().filter((f) => !before.has(f));
  const pidFile = join(temp("orbit-pid-"), "pid");
  const r = await review("claude", {
    command: ["sh", "-c", 'echo "$$ $TMPDIR" > "$0"; exec bun "$1"', pidFile, fakes.claude[1]!],
  });
  const session = await r.start();
  // First, so that a check that failed says why. Without the sandbox there's no policy to look at.
  expect(r.started().sandbox).toEqual({ on: true });
  const [pid, tmp] = readFileSync(pidFile, "utf8").trim().split(" ");
  // The agent's TMPDIR is the session's own, and the policy is beside it, where the agent can't write.
  expect(r.policy().filesystem.allowWrite[0]).toBe(tmp);
  expect(existsSync(join(tmp!, "../policy.json"))).toBe(true);
  session.close();
  const alive = () => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch {
      return false;
    }
  };
  await pollUntil(() => !alive() && !existsSync(join(tmp!, "..")));
  expect(alive()).toBe(false);
  expect(existsSync(join(tmp!, ".."))).toBe(false);
  // Orbit can quit before an agent has stopped. It clears up as it goes.
  const box = sandboxed(["x"], checkedEnv(), { needs: { sites: [] }, cwd: r.cwd, lock: {} });
  expect(existsSync(box.tmp)).toBe(true);
  removeSandboxes();
  expect(existsSync(join(box.tmp, ".."))).toBe(false);
  expect(mine().every((f) => !tmp!.includes(f))).toBe(true);
});

/** The cache folder an orchestrator's session gets, with this home folder and XDG_CACHE_HOME. */
async function orchestratorCache(home: string, xdgCacheHome?: string) {
  const script = new URL("./fixtures/print-cache-folder.ts", import.meta.url).pathname;
  const { XDG_CACHE_HOME: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, script], {
    cwd: temp("orbit-repo-"),
    env: {
      ...env,
      HOME: home,
      // The process running the script would put its own cache in the folder.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...(xdgCacheHome === undefined ? {} : { XDG_CACHE_HOME: xdgCacheHome }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [printed, said] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(await p.exited, said).toBe(0);
  return JSON.parse(printed) as { cache: string; tmp: string; links: Record<string, string>; tmpLeft: boolean };
}
/** A cache folder with a tool's folder, a file and gh's own folder in it. */
const fillCache = (folder: string) => {
  for (const tool of ["foo", "gh"]) {
    mkdirSync(join(folder, tool), { recursive: true });
    writeFileSync(join(folder, tool, "kept"), tool);
  }
  writeFileSync(join(folder, "bar.json"), "{}");
};

test("the orchestrator gets its own cache folder, with a link to each entry of the user's but gh's", async () => {
  const home = temp("orbit-home-"),
    xdg = temp("orbit-xdg-");
  fillCache(join(home, ".cache"));
  fillCache(xdg);
  for (const [setting, real] of [
    [undefined, join(home, ".cache")],
    ["", join(home, ".cache")],
    [xdg, xdg],
  ] as const) {
    const { cache, tmp, links } = await orchestratorCache(home, setting);
    expect(cache.startsWith(tmp + "/")).toBe(true);
    expect(links).toEqual({ foo: join(real, "foo"), "bar.json": join(real, "bar.json") });
  }
});

test("the orchestrator's cache folder is empty when the user has none", async () => {
  const home = temp("orbit-home-");
  expect((await orchestratorCache(home)).links).toEqual({});
  expect((await orchestratorCache(home, join(home, "missing"))).links).toEqual({});
  expect(readdirSync(home)).toEqual([]);
});

test("the temp folder goes with the orchestrator's session, and what its cache links to stays", async () => {
  const home = temp("orbit-home-"),
    real = join(home, ".cache");
  fillCache(real);
  const { links, tmpLeft } = await orchestratorCache(home);
  expect(Object.keys(links)).toContain("foo");
  expect(tmpLeft).toBe(false);
  expect(readFileSync(join(real, "foo/kept"), "utf8")).toBe("foo");
  expect(readFileSync(join(real, "bar.json"), "utf8")).toBe("{}");
  expect(readFileSync(join(real, "gh/kept"), "utf8")).toBe("gh");
});

test("no other role and no check gets a cache folder, and the orchestrator's policy opens none of the user's", () => {
  const { repo, cwd } = worktree();
  const env = checkedEnv(),
    session = { needs: { sites: [] }, cwd, lock: {} },
    build = { owned: ["src/"], tmp: temp("orbit-build-") };
  onMachine("darwin");
  const boxes = [
    sandboxed(["x"], env, session),
    sandboxed(["x"], env, { ...session, shots: join(repo, "shots") }),
    sandboxed(["x"], env, { ...session, build }),
    sandboxedCheck("true", cwd, build, env),
  ];
  const boss = sandboxed(["x"], env, { ...session, cwd: repo, orchestrator: {} });
  onTestFinished(() => [...boxes, boss].forEach((box) => box.remove()));
  for (const box of boxes) expect(box.env).not.toHaveProperty("XDG_CACHE_HOME");
  const policy = JSON.parse(readFileSync(join(boss.tmp, "../policy.json"), "utf8"));
  expect(policy.filesystem.allowWrite).toEqual([boss.tmp]);
});

test("without a working srt a reviewer still starts with its own lock, and the log says why it isn't sandboxed", async () => {
  const why = async (agent: "claude" | "antigravity" | "codex", env: Record<string, string> = {}) => {
    const r = await review(agent, { env });
    (await r.start()).close();
    expect(r.policy()).toBeUndefined();
    return r.started().sandbox;
  };
  onMachine("none", "installed");
  expect(await why("claude")).toEqual({ on: false, why: "it hasn't been tested on this system yet" });
  onMachine("linux");
  expect(await why("claude")).toEqual({ on: false, why: "srt's files are missing" });
  addLinuxPrograms(onMachine("linux", "installed").bin);
  expect(await why("claude", { FAKE_SRT: "leaky" })).toEqual({
    on: false,
    why: "srt let through a write it should refuse",
  });
  onMachine("darwin");
  expect(await why("antigravity")).toEqual({ on: false, why: "srt's files are missing" });
  onMachine("darwin", "installed");
  expect(await why("antigravity", { FAKE_SRT: "leaky" })).toEqual({
    on: false,
    why: "srt let through a write it should refuse",
  });
  expect(await why("codex")).toEqual({ on: false, why: "Orbit has no sandbox settings for Codex" });
});

/** The roles besides a reviewer that run inside the sandbox. Research and design work in the task's worktree, the rest in the repo itself. */
const LOOKING = [
  ["spec", false],
  ["research", true],
  ["design", true],
  ["report", false],
  ["helper", false],
] as const;

for (const [role, inTask] of LOOKING)
  for (const resume of inTask || role === "spec" ? [undefined, "s7"] : [undefined]) {
    test(`a Claude ${role} session ${resume ? "resumes" : "starts"} inside the sandbox with its hook on, and can write only its temp folder and its own session`, async () => {
      onMachine("darwin", "installed");
      let said = "";
      const at = worktree(),
        cwd = inTask ? at.cwd : at.repo;
      const r = await review("claude", {
        role,
        cwd,
        resume,
        allowedSites: "any",
        env: { FAKE_RESUME: "1" },
        onEvent: (e) => {
          if (e.kind === "text") said += e.text;
        },
      });
      const session = await r.start();
      expect(session.resumed).toBe(!!resume);
      expect(r.started()).toMatchObject({ role, resumed: !!resume, sandbox: { on: true } });
      if (!resume) {
        await session.prompt("params");
        const { settings } = JSON.parse(said).session._meta.claudeCode.options;
        expect([role, settings.hooks.PreToolUse.length, settings.sandbox]).toEqual([role, 1, { enabled: false }]);
      }
      session.close();
      const policy = r.policy();
      const [tmp, ...rest] = policy.filesystem.allowWrite as string[];
      const saved = join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      // Helpers and `orbit run` are never resumed, so theirs isn't saved.
      expect([role, rest]).toEqual([
        role,
        inTask || role === "spec"
          ? [join(saved, resume ? "s7.jsonl" : "????????-????-????-????-????????????.jsonl")]
          : [],
      ]);
      expect(tmp).toContain("/orbit-sandbox-");
      for (const open of [tmp!, ...rest])
        for (const shut of [at.repo, at.cwd])
          expect([open, shut, shut.startsWith(open) || open.startsWith(shut)]).toEqual([open, shut, false]);
      expect(policy.filesystem.denyRead[0]).toBe(join(at.repo, ".orbit"));
      // ssh's keys, by name and wherever they really are.
      const hidden = policy.filesystem.denyRead.slice(1),
        keys = join(homedir(), ".ssh");
      expect(hidden).toContainEqual({ path: keys, literal: true });
      if (existsSync(keys)) expect(hidden).toContainEqual({ path: realpathSync(keys), literal: true });
      expect(policy.filesystem.allowRead).toEqual(inTask ? [at.cwd] : []);
    });
  }

const own = AGENTS.claude.guard.sandbox!.sites;
/** What a Claude session with these options can reach. */
async function given(opts: Partial<SessionOptions>) {
  const r = await review("claude", opts);
  (await r.start()).close();
  const { network, asks, enableWeakerNetworkIsolation } = r.policy();
  return { sites: network.allowedDomains, asks: !!asks, certificates: !!enableWeakerNetworkIsolation };
}

for (const role of ["spec", "research", "design", "helper"]) {
  test(`a ${role} session reaches any site until a list limits it`, async () => {
    onMachine("darwin", "installed");
    expect([role, await given({ role, allowedSites: "any" })]).toEqual([
      role,
      { sites: own, asks: true, certificates: true },
    ]);
    expect([role, await given({ role, allowedSites: ["docs.example.com"] })]).toEqual([
      role,
      { sites: [...own, "docs.example.com"], asks: false, certificates: false },
    ]);
  });
}

test("a reviewer never reaches any site", async () => {
  onMachine("darwin", "installed");
  expect(await given({ role: "review", allowedSites: "any" })).toEqual({
    sites: own,
    asks: false,
    certificates: false,
  });
});

test("a session that's told no sites looks in the personal config itself", async () => {
  onMachine("darwin", "installed");
  // `orbit run` passes nothing, so the session looks in the personal config itself.
  const home = temp("orbit-home-"),
    { allowedSitesNow } = off;
  const looks = spyOn(off, "allowedSitesNow").mockImplementation(() => allowedSitesNow(home));
  onTestFinished(() => {
    looks.mockRestore();
  });
  expect((await given({ role: "report" })).asks).toBe(true);
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  // One that can't be read opens nothing.
  for (const [text, sites] of [
    ['{"allowedSitesForAllButWorkersAndReviewers":["docs.example.com","*"]}', [...own, "docs.example.com"]],
    ["{", own],
  ] as const) {
    writeFileSync(join(home, ".config/orbit/config.json"), text);
    expect(await given({ role: "report" })).toEqual({ sites: [...sites], asks: false, certificates: false });
  }
});

const siteFile = (name: string) => join(import.meta.dir, `../src/sandbox/${name}.mjs`);
/** How a session that may reach any site starts: srt's command up to its settings, and what the session can never write. */
function startedForAnySite() {
  const box = sandboxed(["x"], process.env, { needs: { sites: [] }, sites: "any", cwd: temp("orbit-any-"), lock: {} });
  onTestFinished(box.remove);
  const at = box.command.indexOf("--settings");
  const { filesystem } = JSON.parse(readFileSync(box.command[at + 1]!, "utf8"));
  return { runner: box.command.slice(0, at), denyWrite: filesystem.denyWrite };
}

test("a session that may reach any site still can't reach this machine through srt's proxy", async () => {
  const { modules } = onMachine("darwin", "installed");
  const check = await checkSandbox(process.env, undefined, "any");
  if (!check.works) throw new Error(check.why);
  const { runner, denyWrite } = startedForAnySite();
  expect(runner[1]).toBe("--import");
  // It can't be changed from inside, wherever the session may write.
  for (const file of [modules, ...["any-site", "github-writes", "github-query"].map(siteFile)])
    expect(denyWrite).toContainEqual({ path: file, literal: true });
  const policy = join(temp("orbit-policy-"), "policy.json");
  writeFileSync(policy, "{}");
  const mine = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && !i.internal && i.family === "IPv4")
    .map((i) => i!.address);
  const shut = [
    "localhost",
    "LOCALHOST.",
    "a.localhost",
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0x7f.1",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    "0.0.0.0",
    "169.254.169.254",
    ...mine,
  ];
  const open = ["example.com", "api.github.com", "93.184.216.34"];
  const p = Bun.spawnSync([...runner, "--settings", policy, "--", "x"], {
    env: { ...process.env, FAKE_ASK_SITES: [...shut, ...open].join(" ") },
  });
  expect(JSON.parse(p.stdout.toString())).toEqual([...shut.map((h) => [h, false]), ...open.map((h) => [h, true])]);
});

test("a page arrives whole through srt's proxy when the site closes the connection after it", async () => {
  const { modules } = onMachine("darwin", "installed");
  const check = await checkSandbox(process.env, undefined, "any");
  if (!check.works) throw new Error(check.why);
  // srt's real proxy, on a unix socket as srt has it, and clients that start reading late. These sizes leave the end of the page waiting in the proxy.
  const proxy = realSrt("dist/sandbox/http-proxy.js");
  writeFileSync(
    join(modules, "@anthropic-ai/sandbox-runtime/dist/cli.js"),
    `
    import { connect, createServer } from "node:net";
    import { createHttpProxyServer } from ${JSON.stringify(proxy)};
    const listen = (server) => new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server.address().port)));
    const hop = ${JSON.stringify(temp("hop-"))} + "/" + process.pid;
    await new Promise((ok) => createHttpProxyServer({ filter: () => true }).listen(hop, ok));
    const lost = async (size) => {
      const site = await listen(createServer((s) => { s.on("error", () => {}); s.end(Buffer.alloc(size)); }));
      const client = connect(hop, () => client.write("CONNECT 127.0.0.1:" + site + " HTTP/1.1\\r\\n\\r\\n"));
      let got = -"HTTP/1.1 200 Connection Established\\r\\n\\r\\n".length;
      client.on("error", () => {});
      setTimeout(() => client.on("data", (d) => { got += d.length; }), 300);
      await new Promise((done) => { client.on("close", done); setTimeout(done, 5000); });
      return size - got;
    };
    const all = await Promise.all(Array.from({ length: 20 }, (_, n) => lost((n + 1) * 30_000)));
    console.log(all.filter((bytes) => bytes !== 0).length);
    process.exit(0);
  `,
  );
  const { runner } = startedForAnySite();
  const cut = (command: string[]) => Bun.spawnSync(command, { env: process.env }).stdout.toString().trim();
  expect(cut(runner)).toBe("0");
  // When srt stops cutting pages itself, this fails, and Orbit's fix can go.
  expect(Number(cut([runner[0]!, runner.at(-1)!]))).toBeGreaterThan(0);
});

test("when only opening every site is broken, the session stays in the sandbox with its listed sites, and doctor warns", async () => {
  const { modules } = onMachine("darwin", "installed");
  rmSync(join(modules, "@anthropic-ai/sandbox-runtime/dist/sandbox/address.js"));
  const r = await review("claude", { role: "research", allowedSites: "any" });
  (await r.start()).close();
  expect(r.started().sandbox).toEqual({
    on: true,
    onlyListedSites: expect.stringContaining("srt didn't run a write it should allow"),
  });
  expect(r.policy()).toMatchObject({ network: { allowedDomains: AGENTS.claude.guard.sandbox!.sites } });
  expect(r.policy()).not.toHaveProperty("asks");
  expect(r.policy()).not.toHaveProperty("enableWeakerNetworkIsolation");
  expect(await sandboxLine([{ role: "report", agent: "claude" }])).toMatchObject({
    ok: "warn",
    detail: expect.stringContaining(
      "on · Claude's research and design sessions run inside it, but none can open other sites or GitHub: ",
    ),
  });
  // Reviewers never use it.
  expect(await sandboxLine(reviewers("claude"))).toMatchObject({ ok: true });
});

test("a new spec session starts in a repo with hundreds of saved sessions, and holds every one", async () => {
  onMachine("darwin", "installed");
  const { repo } = worktree(),
    saved = join(claudeHome, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(saved, { recursive: true });
  const ids = Array.from({ length: 600 }, () => randomUUID());
  for (const id of ids) writeFileSync(join(saved, `${id}.jsonl`), "");
  const r = await review("claude", { role: "spec", cwd: repo });
  (await r.start()).close();
  const held = (r.policy().filesystem.denyWrite as unknown[])
    .filter((p): p is string => typeof p === "string" && p.startsWith(saved))
    .map((p) => new RegExp(globToRegex(p)));
  expect(ids.filter((id) => !held.some((p) => p.test(join(saved, `${id}.jsonl`))))).toEqual([]);
  // srt writes each twice, and macOS refuses a policy over 65,535 bytes.
  expect(held.reduce((sum, p) => sum + 2 * p.source.length, 0)).toBeLessThan(55_000);
  // With more than it can hold, none is open, so the session isn't saved.
  for (let n = 0; n < 1500; n++) writeFileSync(join(saved, `${randomUUID()}.jsonl`), "");
  expect(AGENTS.claude.guard.sandbox!.writes!({ cwd: repo })).toEqual({ allow: [] });
});

test("without a working srt the other roles start with their own lock too, and Codex keeps its own sandbox mode", async () => {
  const why = async (role: string, agent: "claude" | "codex", opts: Partial<SessionOptions> = {}) => {
    const r = await review(agent, { role, ...opts });
    (await r.start()).close();
    expect(r.policy()).toBeUndefined();
    return r.started().sandbox;
  };
  for (const [role] of LOOKING.slice(0, 3)) {
    onMachine("darwin");
    expect([role, await why(role, "claude")]).toEqual([role, { on: false, why: "srt's files are missing" }]);
    onMachine("darwin", "installed");
    expect([role, await why(role, "claude", { withoutSandbox: true })]).toEqual([
      role,
      { on: false, why: "this repo is in reposWithoutSandbox in ~/.config/orbit/config.json" },
    ]);
    expect([role, await why(role, "codex")]).toEqual([
      role,
      { on: false, why: "Orbit has no sandbox settings for Codex" },
    ]);
  }
  const dead = await review("claude", { role: "helper", env: { FAKE_DIE_INIT: "no luck" } });
  expect(
    (
      await dead.start().then(
        () => undefined,
        (e: Error) => e,
      )
    )?.message,
  ).toContain("(This session ran inside the sandbox.)");
});

test("a reviewer that fails inside the sandbox isn't started outside it, and the error says where it was", async () => {
  onMachine("darwin", "installed");
  const note = "(This session ran inside the sandbox.)";
  const dead = await review("claude", { env: { FAKE_DIE_INIT: "no luck" } });
  const failed = await dead.start().then(
    () => undefined,
    (e: Error) => e,
  );
  expect(failed?.message).toContain(note);
  expect(failed?.message).toContain("no luck");
  // A failed proof stays a GuardError, so the review still goes to its fallback at once.
  const unproven = await (await review("antigravity", { env: { FAKE_HOOK: "skip" } })).start().then(
    () => undefined,
    (e: Error) => e,
  );
  expect(unproven).toBeInstanceOf(GuardError);
  expect(unproven?.message).toContain(note);
  const session = await (await review("claude")).start();
  const turn = await session.prompt("fail").then(
    () => undefined,
    (e: Error) => e,
  );
  expect(turn?.message).toContain("boom");
  expect(turn?.message).toContain(note);
  session.close();
});

test("only the srt that Orbit ships runs, in a clone and in an npm install", async () => {
  for (const layout of ["clone", "npm"] as const) {
    const { dir, bin, root, modules } = onMachine("darwin", "installed", { layout });
    const cli = (at: string) => join(at, "@anthropic-ai/sandbox-runtime/dist/cli.js");
    /** The programs a start would run, once the check has passed. */
    const programs = async () => {
      const env = { ...process.env };
      expect(await checkSandbox(env)).toEqual({ works: true });
      return checkedRuntimes.get(env);
    };
    expect(await programs()).toMatchObject({ node: join(bin, "node"), cli: cli(modules) });
    if (layout === "npm") {
      // Another package's version took the shared place, so the installer put Orbit's inside its own folder.
      fakeSrt(modules, "0.0.99");
      expect(await checkSandbox()).toEqual({
        works: false,
        reason: "missing",
        ...advice,
        why: "srt 0.0.99 is installed, and this Orbit runs only 0.0.84",
      });
      fakeSrt(join(root, "node_modules"));
      expect(await programs()).toMatchObject({ node: join(bin, "node"), cli: cli(join(root, "node_modules")) });
      rmSync(join(root, "node_modules"), { recursive: true });
    }
    // The one on PATH is never a stand-in.
    rmSync(join(modules, "@anthropic-ai"), { recursive: true });
    expect(await checkSandbox()).toEqual({
      works: false,
      reason: "missing",
      why: "srt's files are missing",
      ...advice,
    });
    expect(existsSync(join(dir, "wrong-srt-ran"))).toBe(false);
  }
});

test("a node that's missing, too old or broken is named, and doctor says how to fix it", async () => {
  onMachine("darwin", "installed", { node: null });
  expect(await checkSandbox()).toEqual({
    works: false,
    reason: "node",
    ...advice,
    why: "Node.js isn't on PATH, and srt runs on it",
  });
  expect(await sandboxLine(reviewers("claude"))).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail:
      "off · Node.js isn't on PATH, and srt runs on it. Claude's reviewer sessions still run, held only by their own locks, so the system isn't stopping their writes",
    fix: expect.stringContaining("https://nodejs.org"),
  });
  onMachine("darwin", "installed", { node: "22.11.0" });
  expect(await checkSandbox()).toEqual({
    works: false,
    reason: "node",
    ...advice,
    why: "Node.js 22.11.0 is too old, and srt needs 22.12.0 or newer",
  });
  onMachine("darwin", "installed", { node: "22.12.0" });
  expect((await checkSandbox()).works).toBe(true);
  const { bin } = onMachine("darwin", "installed");
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho no version is set >&2\nexit 1\n");
  expect(await checkSandbox()).toEqual({
    works: false,
    reason: "node",
    ...advice,
    why: `the Node.js on PATH (${join(bin, "node")}) doesn't run, and srt needs it`,
  });
});

test("no session can write where srt is installed or its own policy, even inside a path its agent may write", async () => {
  for (const layout of ["clone", "npm"] as const) {
    const { dir, modules } = onMachine("darwin", "installed", { layout });
    const check = await checkSandbox();
    if (!check.works) throw new Error(check.why);
    const { cwd } = worktree();
    // Its write paths cover both: the folder Orbit is in, and the temp folder the policy is in.
    const box = sandboxed(["x"], process.env, {
      needs: { sites: [], writes: () => ({ allow: [dir, realpathSync(tmpdir())] }) },
      cwd,
      lock: {},
    });
    onTestFinished(box.remove);
    const file = box.command[box.command.indexOf("--settings") + 1]!;
    const { filesystem } = JSON.parse(readFileSync(file, "utf8"));
    expect(filesystem.allowWrite).toEqual([box.tmp, dir, realpathSync(tmpdir())]);
    // denyWrite wins over allowWrite in srt.
    for (const path of [modules, file]) expect(filesystem.denyWrite).toContainEqual({ path, literal: true });
    // With only its temp folder to write in, the policy is outside it anyway.
    expect(file.startsWith(box.tmp)).toBe(false);
  }
});

test("a linked srt has the store it's really in held as well", async () => {
  const { dir, modules } = onMachine("darwin");
  const store = join(dir, "store/node_modules");
  const real = fakeSrt(join(store, ".pnpm/srt@0.0.84/node_modules"));
  mkdirSync(join(modules, "@anthropic-ai"), { recursive: true });
  symlinkSync(real, join(modules, "@anthropic-ai/sandbox-runtime"));
  expect(await checkSandbox()).toEqual({ works: true });
  expect(checkedRuntimes.get(process.env)?.folders).toEqual([modules, store]);
});

test("in a repo the user listed, a reviewer starts with its own lock alone, and the log names the setting", async () => {
  onMachine("darwin", "installed");
  const why = { on: false, why: "this repo is in reposWithoutSandbox in ~/.config/orbit/config.json" };
  for (const agent of ["claude", "antigravity"] as const) {
    const r = await review(agent, { withoutSandbox: true });
    (await r.start()).close();
    expect(r.policy()).toBeUndefined();
    expect(r.started().sandbox).toEqual(why);
  }
  // `orbit run` passes nothing, so the session looks in the personal config itself.
  const home = temp("orbit-home-"),
    { listedNow } = off;
  const looks = spyOn(off, "listedNow").mockImplementation((repo, name) => listedNow(repo, name, home));
  onTestFinished(() => {
    looks.mockRestore();
  });
  const r = await review("claude");
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  const list = (repos: unknown) =>
    writeFileSync(join(home, ".config/orbit/config.json"), JSON.stringify({ reposWithoutSandbox: repos }));
  list([r.repo]);
  (await r.start()).close();
  expect(r.started().sandbox).toEqual(why);
  // What the runtime read when it started wins over the file as it is now.
  const told = await review("claude", { withoutSandbox: false });
  list([told.repo]);
  (await told.start()).close();
  expect(told.started().sandbox).toEqual({ on: true });
  for (const bad of ["everything", [3, "relative"]]) {
    list(bad);
    const still = await review("claude");
    (await still.start()).close();
    expect(still.started().sandbox).toEqual({ on: true });
  }
});

test("a listed folder is matched by real path, and never by one above or below it", () => {
  const home = temp("orbit-home-"),
    repo = join(home, "Code/app");
  mkdirSync(join(repo, "sub"), { recursive: true });
  symlinkSync(repo, join(home, "link"));
  for (const entry of [repo, `${repo}/`, "~/Code/app", "~/link", `${home}/Code/../link`])
    expect([entry, off.isListed(repo, [entry], home)]).toEqual([entry, true]);
  expect(off.isListed(join(home, "link"), ["~/Code/app"], home)).toBe(true);
  for (const entry of ["~/Code", "~/Code/app/sub", "~/gone", "/"])
    expect([entry, off.isListed(repo, [entry], home)]).toEqual([entry, false]);
});

test("doctor's line comes from the same check, for the reviewers that can be sandboxed", async () => {
  const before = process.env.FAKE_SRT;
  onTestFinished(() => {
    if (before === undefined) delete process.env.FAKE_SRT;
    else process.env.FAKE_SRT = before;
  });
  onMachine("darwin", "installed");
  expect(await sandboxLine(reviewers("codex"))).toBeUndefined();
  expect(await sandboxLine(reviewers("claude", "codex", "antigravity"))).toEqual({
    ok: true,
    label: "Sandbox",
    detail: "on · Claude's reviewer and Antigravity's reviewer sessions run inside it",
  });
  expect(
    await sandboxLine([
      { role: "helper", agent: "claude" },
      { role: "spec", agent: "claude" },
      { role: "report", agent: "claude" },
      { role: "reviewer", agent: "codex" },
    ]),
  ).toMatchObject({ ok: true, detail: "on · Claude's spec, research and design and helper sessions run inside it" });
  process.env.FAKE_SRT = "leaky";
  expect(await sandboxLine(reviewers("claude"))).toMatchObject({
    ok: "warn",
    detail:
      "off · srt let through a write it should refuse. Claude's reviewer sessions still run, held only by their own locks, so the system isn't stopping their writes",
    fix: expect.stringContaining("#the-sandbox-is-off"),
  });
  onMachine("darwin");
  expect(await sandboxLine(reviewers("claude"))).toMatchObject({
    ok: "warn",
    detail:
      "off · srt's files are missing. Claude's reviewer sessions still run, held only by their own locks, so the system isn't stopping their writes",
    fix: "Run `bun install` in Orbit's folder. Run `orbit sandbox setup` to check again.",
  });
  onMachine("darwin", undefined, { layout: "npm" });
  expect((await sandboxLine(reviewers("claude")))?.fix).toBe(
    "Reinstall Orbit: `bun install -g --force @olimorris/orbit`. Run `orbit sandbox setup` to check again.",
  );
  onMachine("none", "installed");
  expect(await sandboxLine(reviewers("antigravity"))).toEqual({
    ok: true,
    label: "Sandbox",
    detail:
      "off · it hasn't been tested on this system yet, so Antigravity's reviewer sessions are held only by their own locks",
  });
  // Not a warning, and nothing to install.
  expect(await sandboxLine(reviewers("antigravity"), true)).not.toHaveProperty("fix");
});
