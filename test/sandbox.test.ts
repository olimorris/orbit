// The sandbox around a reviewer (ADR 0069), with a fake srt: nothing here needs macOS or a real one.
import { afterAll, afterEach, expect, onTestFinished, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, agentNames, spec } from "../src/acp/agents.ts";
import { GuardError, killAgents, startAgent, type SessionOptions } from "../src/acp/session.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import type { SandboxNeeds } from "../src/guard/guard.ts";
import { checkSandbox, policyFor, removeSandboxes, sandboxed } from "../src/guard/sandbox.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { onMachine } from "./fixtures/srt.ts";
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
  onMachine("darwin", "installed");
  const env = (FAKE_SRT?: string) => ({ ...process.env, FAKE_SRT });
  expect(await checkSandbox(env())).toEqual({ works: true, srt: expect.stringMatching(/\/srt$/) });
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
  const box = sandboxed("srt", ["x"], { needs: { sites: [] }, cwd: r.cwd, lock: {} });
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
  expect(await why("claude")).toEqual({ on: false, why: "the sandbox is macOS only for now" });
  onMachine("darwin");
  expect(await why("antigravity")).toEqual({ on: false, why: "srt isn't on PATH" });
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

test("doctor's line comes from the same check, for the reviewers that can be sandboxed", async () => {
  const before = process.env.FAKE_SRT;
  onTestFinished(() => { if (before === undefined) delete process.env.FAKE_SRT; else process.env.FAKE_SRT = before; });
  onMachine("darwin", "installed");
  expect(await sandboxLine(["codex"])).toBeUndefined();
  expect(await sandboxLine(["claude", "codex", "antigravity"])).toEqual({ ok: true, label: "Sandbox", detail: "on · Claude and Antigravity reviewers run inside it" });
  process.env.FAKE_SRT = "leaky";
  expect(await sandboxLine(["claude"])).toMatchObject({ ok: "warn", detail: "off · srt let through a write it should refuse, so Claude reviewers run with their own guard alone", fix: expect.stringContaining("Reviews still run.") });
  onMachine("darwin");
  expect(await sandboxLine(["claude"])).toMatchObject({ ok: "warn", detail: "off · srt isn't on PATH, so Claude reviewers run with their own guard alone", fix: expect.stringContaining("npm install -g @anthropic-ai/sandbox-runtime") });
  onMachine("linux", "installed");
  expect(await sandboxLine(["antigravity"])).toEqual({ ok: true, label: "Sandbox", detail: "off · the sandbox is macOS only for now, so Antigravity reviewers run with their own guard alone" });
});
