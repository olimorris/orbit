// The sandbox around a reviewer (ADRs 0069 and 0070), with a fake srt: nothing here needs macOS or a real one.
import { afterAll, afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, agentNames, spec } from "../src/acp/agents.ts";
import { GuardError, killAgents, startAgent, type SessionOptions } from "../src/acp/session.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import type { SandboxNeeds } from "../src/guard/guard.ts";
import * as off from "../src/config/without-sandbox.ts";
import { checkSandbox, policyFor, removeSandboxes, sandboxed } from "../src/guard/sandbox.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { fakeSrt, onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";

afterEach(killAgents);

// Orbit makes the folder a Claude session is saved in, and that mustn't be in the real one.
const claudeHome = realpathSync(mkdtempSync(join(tmpdir(), "orbit-claude-"))), realHome = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = claudeHome;
afterAll(() => { if (realHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = realHome; rmSync(claudeHome, { recursive: true, force: true }); });

const temp = (name: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), name))); onTestFinished(() => rmSync(dir, { recursive: true, force: true })); return dir; };
/** A task's worktree in a new repo. */
const worktree = () => { const repo = temp("orbit-repo-"); const cwd = join(repo, ".orbit/state/worktrees/T1"); mkdirSync(cwd, { recursive: true }); return { repo, cwd }; };
const fakes = { claude: ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname], antigravity: ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname] };
const orbit = [{ name: "orbit", url: "http://127.0.0.1:4567/stage/abc" }];
const boxesLeft = () => readdirSync(realpathSync(tmpdir())).filter((f) => f.startsWith("orbit-sandbox-"));

/** Starts a reviewer on a fake agent, and reads its policy and its line in the log. */
async function review(agent: "claude" | "antigravity" | "codex", opts: Partial<SessionOptions> = {}) {
  const { repo, cwd } = worktree();
  const dir = temp("orbit-log-"), file = join(dir, "log.jsonl"), kept = join(dir, "policy.json");
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const start = () => startAgent({ agent, role: "review", access: "read-only", cwd, mcp: orbit, command: fakes[agent === "antigravity" ? "antigravity" : "claude"], onEvent: () => {}, ...opts, env: { FAKE_SRT_KEEP: kept, FAKE_MODES: "read-only,workspace-write", ...opts.env } });
  const started = async () => {
    flushLog();
    const line = () => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter((l) => l.includes('"session_start"')).map((l) => JSON.parse(l)).at(-1);
    await pollUntil(() => !!line());
    return line();
  };
  return { repo, cwd, start, started, policy: () => (existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")) : undefined) };
}

test("the policy hides .orbit but the task's worktree, and allows only the temp folder, the lock's files and the agent's own paths", () => {
  const needs: SandboxNeeds = { sites: ["model.example"], writes: ({ resume }) => ({ allow: [`/home/me/.agent/${resume ?? "*"}.db`], deny: ["/home/me/.agent/other.db"] }) };
  const cwd = "/code/app/.orbit/state/worktrees/T1";
  const policy = policyFor({ needs, cwd, tmp: "/t/tmp", lock: { writes: ["/t/hook/evidence.jsonl"], hides: ["/t/hook*"], reads: ["/t/hook"] }, port: 4567 });
  expect(policy.filesystem.denyRead).toEqual(["/code/app/.orbit", "/t/hook*"]);
  expect(policy.filesystem.allowRead).toEqual([cwd, "/t/hook"]);
  expect(policy.filesystem.allowWrite).toEqual(["/t/tmp", "/t/hook/evidence.jsonl", "/home/me/.agent/*.db"]);
  // srt opens these to every command. The policy closes them.
  expect(policy.filesystem.denyWrite).toEqual(["/tmp/claude", "/private/tmp/claude", join(homedir(), ".npm/_logs"), join(homedir(), ".claude/debug"), "/home/me/.agent/other.db"]);
  expect(policyFor({ needs, cwd, resume: "s7", tmp: "/t/tmp" }).filesystem.allowWrite).toEqual(["/t/tmp", "/home/me/.agent/s7.db"]);
  // The switches are off unless the agent's data asks for them.
  expect(policy.network).toEqual({ allowedDomains: ["model.example"], deniedDomains: [], allowLocalPorts: [4567] });
  expect(Object.keys(policy).sort()).toEqual(["filesystem", "network"]);
  const loose = policyFor({ needs: { sites: [], weakerNetwork: true, localBinding: true, pty: true }, cwd, tmp: "/t/tmp" });
  expect(loose).toMatchObject({ enableWeakerNetworkIsolation: true, allowPty: true, network: { allowLocalBinding: true, allowLocalPorts: [] } });
  // `orbit run` reviews in the repo itself, and never resumes.
  const run = policyFor({ needs, cwd: "/code/app", tmp: "/t/tmp" });
  expect(run.filesystem).toMatchObject({ denyRead: ["/code/app/.orbit"], allowRead: [], allowWrite: ["/t/tmp"] });
});

test("no agent's data opens a folder that holds config or code, and only Claude and Antigravity have any", () => {
  expect(agentNames.filter((k) => spec(k).guard.sandbox)).toEqual(["claude", "antigravity"]);
  const claude = AGENTS.claude.guard.sandbox!, agy = AGENTS.antigravity.guard.sandbox!;
  const { cwd } = worktree();
  const saved = join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(join(saved, "memory"), { recursive: true });
  for (const f of ["worker.jsonl", "mine.jsonl", "memory/MEMORY.md"]) writeFileSync(join(saved, f), "");
  // A new session may write a new transcript, but not the worker's. A resumed one may write only its own.
  expect(claude.writes!({ cwd })).toEqual({ make: saved, allow: [join(saved, "*.jsonl")], deny: expect.arrayContaining([join(saved, "worker.jsonl"), join(saved, "mine.jsonl")]) });
  expect(claude.writes!({ cwd, resume: "mine" })).toEqual({ make: saved, allow: [join(saved, "mine.jsonl")] });
  // Claude Code shortens a longer name its own way, so nothing is opened for it.
  expect(claude.writes!({ cwd: "/" + "a".repeat(220) })).toEqual({ allow: [] });
  const conversations = join(homedir(), ".gemini/antigravity-cli/conversations");
  expect(agy.writes!({ cwd })).toEqual({ allow: [join(conversations, "*.db*")] });
  expect(agy.writes!({ cwd, resume: "s7" })).toEqual({ allow: [join(conversations, "s7.db*")] });
});

test("srt counts as working only when a forbidden write is refused and an allowed one lands", async () => {
  const { bin, modules } = onMachine("darwin", "installed");
  const env = (FAKE_SRT?: string) => ({ ...process.env, FAKE_SRT });
  expect(await checkSandbox(env())).toEqual({ works: true, srt: { command: [join(bin, "node"), join(modules, "@anthropic-ai/sandbox-runtime/dist/cli.js")], folders: [modules] } });
  expect(await checkSandbox(env("leaky"))).toEqual({ works: false, reason: "failed", why: "srt let through a write it should refuse" });
  expect(await checkSandbox(env("broken"))).toEqual({ works: false, reason: "failed", why: "srt didn't run a write it should allow: Error: sandbox-exec didn't start" });
});

test("a Claude and an Antigravity reviewer start inside the sandbox, new or resumed, with their own lock as well", async () => {
  onMachine("darwin", "installed");
  for (const agent of ["claude", "antigravity"] as const) for (const resume of [undefined, "s7"]) {
    const r = await review(agent, { resume, env: { FAKE_RESUME: "1" } });
    // Antigravity's start is its proof: with no evidence from its hook, this throws.
    const session = await r.start();
    expect(session.resumed).toBe(!!resume);
    expect(await r.started()).toMatchObject({ agent, role: "review", sandbox: { on: true } });
    const policy = r.policy();
    expect(policy.filesystem.denyRead[0]).toBe(join(r.repo, ".orbit"));
    expect(policy.filesystem.allowRead[0]).toBe(r.cwd);
    expect(policy.network).toMatchObject({ allowedDomains: AGENTS[agent].guard.sandbox!.sites, allowLocalPorts: [4567] });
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
  }
}, 60_000);

test("Claude keeps its hook and has its own sandbox turned off, only inside the sandbox", async () => {
  const settings = async () => {
    let said = "";
    const r = await review("claude", { onEvent: (e) => { if (e.kind === "text") said += e.text; } });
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
  const r = await review("claude", { command: ["sh", "-c", 'echo "$$ $TMPDIR" > "$0"; exec bun "$1"', pidFile, fakes.claude[1]!] });
  const session = await r.start();
  // First, so that a check that failed says why. Without the sandbox there's no policy to look at.
  expect((await r.started()).sandbox).toEqual({ on: true });
  const [pid, tmp] = readFileSync(pidFile, "utf8").trim().split(" ");
  // The agent's TMPDIR is the session's own, and the policy is beside it, where the agent can't write.
  expect(r.policy().filesystem.allowWrite[0]).toBe(tmp);
  expect(existsSync(join(tmp!, "../policy.json"))).toBe(true);
  session.close();
  const alive = () => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
  await pollUntil(() => !alive() && !existsSync(join(tmp!, "..")));
  expect(alive()).toBe(false);
  expect(existsSync(join(tmp!, ".."))).toBe(false);
  // Orbit can quit before an agent has stopped. It clears up as it goes.
  const box = sandboxed({ command: ["srt"], folders: [] }, ["x"], { needs: { sites: [] }, cwd: r.cwd, lock: {} });
  expect(existsSync(box.tmp)).toBe(true);
  removeSandboxes();
  expect(existsSync(join(box.tmp, ".."))).toBe(false);
  expect(mine().every((f) => !tmp!.includes(f))).toBe(true);
});

test("without a working srt a reviewer still starts with its own lock, and the log says why it isn't sandboxed", async () => {
  const why = async (agent: "claude" | "antigravity" | "codex", env: Record<string, string> = {}) => {
    const r = await review(agent, { env });
    (await r.start()).close();
    expect(r.policy()).toBeUndefined();
    return (await r.started()).sandbox;
  };
  onMachine("linux", "installed");
  expect(await why("claude")).toEqual({ on: false, why: "it hasn't been tested on Linux yet" });
  onMachine("darwin");
  expect(await why("antigravity")).toEqual({ on: false, why: "srt's files are missing" });
  onMachine("darwin", "installed");
  expect(await why("antigravity", { FAKE_SRT: "leaky" })).toEqual({ on: false, why: "srt let through a write it should refuse" });
  expect(await why("codex")).toEqual({ on: false, why: "Orbit has no sandbox settings for Codex" });
}, 60_000);

test("no role but a reviewer is sandboxed, and its log line says nothing about it", async () => {
  onMachine("darwin", "installed");
  const r = await review("claude", { role: "implement", access: "workspace-write" });
  (await r.start()).close();
  expect(r.policy()).toBeUndefined();
  expect(await r.started()).not.toHaveProperty("sandbox");
});

test("a reviewer that fails inside the sandbox isn't started outside it, and the error says where it was", async () => {
  onMachine("darwin", "installed");
  const note = "(This session ran inside the sandbox.)";
  const dead = await review("claude", { env: { FAKE_DIE_INIT: "no luck" } });
  const failed = await dead.start().then(() => undefined, (e: Error) => e);
  expect(failed?.message).toContain(note);
  expect(failed?.message).toContain("no luck");
  // A failed proof stays a GuardError, so the review still goes to its fallback at once.
  const unproven = await (await review("antigravity", { env: { FAKE_HOOK: "skip" } })).start().then(() => undefined, (e: Error) => e);
  expect(unproven).toBeInstanceOf(GuardError);
  expect(unproven?.message).toContain(note);
  const session = await (await review("claude")).start();
  const turn = await session.prompt("fail").then(() => undefined, (e: Error) => e);
  expect(turn?.message).toContain("boom");
  expect(turn?.message).toContain(note);
  session.close();
}, 60_000);

test("only the srt that Orbit ships runs, in a clone and in an npm install", async () => {
  for (const layout of ["clone", "npm"] as const) {
    const { dir, bin, root, modules } = onMachine("darwin", "installed", { layout });
    const cli = (at: string) => join(at, "@anthropic-ai/sandbox-runtime/dist/cli.js");
    expect(await checkSandbox()).toMatchObject({ works: true, srt: { command: [join(bin, "node"), cli(modules)] } });
    if (layout === "npm") {
      // Another package's version took the shared place, so the installer put Orbit's inside its own folder.
      fakeSrt(modules, "0.0.99");
      expect(await checkSandbox()).toEqual({ works: false, reason: "missing", why: "srt 0.0.99 is installed, and this Orbit runs only 0.0.84" });
      fakeSrt(join(root, "node_modules"));
      expect(await checkSandbox()).toMatchObject({ works: true, srt: { command: [join(bin, "node"), cli(join(root, "node_modules"))] } });
      rmSync(join(root, "node_modules"), { recursive: true });
    }
    // The one on PATH is never a stand-in.
    rmSync(join(modules, "@anthropic-ai"), { recursive: true });
    expect(await checkSandbox()).toEqual({ works: false, reason: "missing", why: "srt's files are missing" });
    expect(existsSync(join(dir, "wrong-srt-ran"))).toBe(false);
  }
});

test("a node that's missing, too old or broken is named, and doctor says how to fix it", async () => {
  onMachine("darwin", "installed", { node: null });
  expect(await checkSandbox()).toEqual({ works: false, reason: "node", why: "Node.js isn't on PATH, and srt runs on it" });
  expect(await sandboxLine(["claude"])).toEqual({ ok: "warn", label: "Sandbox", detail: "off · Node.js isn't on PATH, and srt runs on it. Claude reviewers still run, held only by their own locks, so macOS isn't stopping their writes", fix: expect.stringContaining("https://nodejs.org") });
  onMachine("darwin", "installed", { node: "22.11.0" });
  expect(await checkSandbox()).toEqual({ works: false, reason: "node", why: "Node.js 22.11.0 is too old, and srt needs 22.12.0 or newer" });
  onMachine("darwin", "installed", { node: "22.12.0" });
  expect((await checkSandbox()).works).toBe(true);
  const { bin } = onMachine("darwin", "installed");
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho no version is set >&2\nexit 1\n");
  expect(await checkSandbox()).toEqual({ works: false, reason: "node", why: `the Node.js on PATH (${join(bin, "node")}) doesn't run, and srt needs it` });
});

test("no session can write where srt is installed or its own policy, even inside a path its agent may write", async () => {
  for (const layout of ["clone", "npm"] as const) {
    const { dir, modules } = onMachine("darwin", "installed", { layout });
    const check = await checkSandbox();
    if (!check.works) throw new Error(check.why);
    const { cwd } = worktree();
    // Its write paths cover both: the folder Orbit is in, and the temp folder the policy is in.
    const box = sandboxed(check.srt, ["x"], { needs: { sites: [], writes: () => ({ allow: [dir, realpathSync(tmpdir())] }) }, cwd, lock: {} });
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
  expect(await checkSandbox()).toMatchObject({ works: true, srt: { folders: [modules, store] } });
});

test("in a repo the user listed, a reviewer starts with its own lock alone, and the log names the setting", async () => {
  onMachine("darwin", "installed");
  const why = { on: false, why: "this repo is in reposWithoutSandbox in ~/.config/orbit/config.json" };
  for (const agent of ["claude", "antigravity"] as const) {
    const r = await review(agent, { withoutSandbox: true });
    (await r.start()).close();
    expect(r.policy()).toBeUndefined();
    expect((await r.started()).sandbox).toEqual(why);
  }
  // `orbit run` passes nothing, so the session looks in the personal config itself.
  const home = temp("orbit-home-"), { listedNow } = off;
  const looks = spyOn(off, "listedNow").mockImplementation((repo) => listedNow(repo, home));
  onTestFinished(() => { looks.mockRestore(); });
  const r = await review("claude");
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  const list = (repos: unknown) => writeFileSync(join(home, ".config/orbit/config.json"), JSON.stringify({ reposWithoutSandbox: repos }));
  list([r.repo]);
  (await r.start()).close();
  expect((await r.started()).sandbox).toEqual(why);
  // What the runtime read when it started wins over the file as it is now.
  const told = await review("claude", { withoutSandbox: false });
  list([told.repo]);
  (await told.start()).close();
  expect((await told.started()).sandbox).toEqual({ on: true });
  for (const bad of ["everything", [3, "relative"]]) {
    list(bad);
    const still = await review("claude");
    (await still.start()).close();
    expect((await still.started()).sandbox).toEqual({ on: true });
  }
}, 60_000);

test("a listed folder is matched by real path, and never by one above or below it", () => {
  const home = temp("orbit-home-"), repo = join(home, "Code/app");
  mkdirSync(join(repo, "sub"), { recursive: true });
  symlinkSync(repo, join(home, "link"));
  for (const entry of [repo, `${repo}/`, "~/Code/app", "~/link", `${home}/Code/../link`]) expect([entry, off.isListed(repo, [entry], home)]).toEqual([entry, true]);
  expect(off.isListed(join(home, "link"), ["~/Code/app"], home)).toBe(true);
  for (const entry of ["~/Code", "~/Code/app/sub", "~/gone", "/"]) expect([entry, off.isListed(repo, [entry], home)]).toEqual([entry, false]);
});

test("doctor's line comes from the same check, for the reviewers that can be sandboxed", async () => {
  const before = process.env.FAKE_SRT;
  onTestFinished(() => { if (before === undefined) delete process.env.FAKE_SRT; else process.env.FAKE_SRT = before; });
  onMachine("darwin", "installed");
  expect(await sandboxLine(["codex"])).toBeUndefined();
  expect(await sandboxLine(["claude", "codex", "antigravity"])).toEqual({ ok: true, label: "Sandbox", detail: "on · Claude and Antigravity reviewers run inside it" });
  process.env.FAKE_SRT = "leaky";
  expect(await sandboxLine(["claude"])).toMatchObject({ ok: "warn", detail: "off · srt let through a write it should refuse. Claude reviewers still run, held only by their own locks, so macOS isn't stopping their writes", fix: expect.stringContaining("#the-sandbox-is-off") });
  onMachine("darwin");
  expect(await sandboxLine(["claude"])).toMatchObject({ ok: "warn", detail: "off · srt's files are missing. Claude reviewers still run, held only by their own locks, so macOS isn't stopping their writes", fix: "Run `bun install` in Orbit's folder. Run `orbit sandbox setup` to check again." });
  onMachine("darwin", undefined, { layout: "npm" });
  expect((await sandboxLine(["claude"]))?.fix).toBe("Reinstall Orbit: `bun install -g --force @olimorris/orbit`. Run `orbit sandbox setup` to check again.");
  onMachine("linux", "installed");
  expect(await sandboxLine(["antigravity"])).toEqual({ ok: true, label: "Sandbox", detail: "off · it hasn't been tested on Linux yet, so Antigravity reviewers are held only by their own locks" });
  // Not a warning, and nothing to install.
  expect(await sandboxLine(["antigravity"], true)).not.toHaveProperty("fix");
});
