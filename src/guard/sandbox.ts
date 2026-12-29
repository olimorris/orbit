import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isNewer, minimumOf, modulesDir, ORBIT_ROOT } from "../acp/agents.ts";
import type { Lock, SandboxNeeds } from "./guard.ts";

/**
 * Anthropic's sandbox runtime (`srt`) around a reviewer (ADRs 0069 and 0070). It ships with Orbit, and runs on macOS only. The
 * operating system then stops the reviewer's writes and requests, whatever its own lock does. What an agent needs inside it is
 * data on its guard.
 */

/** What the sandbox runs on. Tests change it, so none depends on the machine it runs on. */
export const machine: { platform: string; /** Where node is looked for. Default: the session's own PATH. */ path?: string; /** Orbit's own folder, which srt is found from. Default: the running one. */ root?: string } = { platform: process.platform };

const SRT = "@anthropic-ai/sandbox-runtime";

/** How long one run of the check may take. */
const CHECK_TIMEOUT_MS = 20_000;

/** srt lets every command write to these, whatever the policy allows. Orbit's policy takes them back. */
const srtOwnWrites = () => ["/tmp/claude", "/private/tmp/claude", join(homedir(), ".npm/_logs"), join(homedir(), ".claude/debug")];

/** One path, whatever it's called. srt reads a plain string with a `*` or a `[` in it as a pattern. */
type Exactly = { path: string; literal: true };

export type Policy = {
  network: { allowedDomains: string[]; deniedDomains: string[]; allowLocalPorts: number[]; allowLocalBinding?: true };
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: (string | Exactly)[] };
  enableWeakerNetworkIsolation?: true;
  allowPty?: true;
};

const WORKTREES = "/.orbit/state/worktrees/";

/** The repo a session's folder belongs to. */
export function repoOf(cwd: string): string {
  const at = cwd.lastIndexOf(WORKTREES);
  return at < 0 ? cwd : cwd.slice(0, at);
}

/** What one session may read, write and reach. It makes the folder the agent saves to, when that needs one. The folder a session works in is a task's worktree, or a repo itself. */
export function policyFor({ needs, cwd, resume, tmp, lock = {}, port, held = [] }: {
  needs: SandboxNeeds; cwd: string; resume?: string;
  /** The temp folder made for the session. */
  tmp: string;
  lock?: Lock["sandbox"];
  /** Orbit's port, for the hand-in. */
  port?: number;
  /** What it may never write, even inside a path it's allowed: srt's own files and this policy's. */
  held?: string[];
}): Policy {
  const at = cwd.lastIndexOf(WORKTREES);
  const repo = repoOf(cwd);
  // Only a task's session is resumed. `orbit run` works in the repo itself, and its session needn't be saved.
  const own = at < 0 ? undefined : needs.writes?.({ cwd, resume });
  if (own?.make) mkdirSync(own.make, { recursive: true });
  return {
    network: { allowedDomains: [...needs.sites], deniedDomains: [], allowLocalPorts: port ? [port] : [], ...(needs.localBinding ? { allowLocalBinding: true } : {}) },
    filesystem: {
      denyRead: [join(repo, ".orbit"), ...(lock.hides ?? [])],
      allowRead: [...(at < 0 ? [] : [cwd]), ...(lock.reads ?? [])],
      allowWrite: [tmp, ...(lock.writes ?? []), ...(own?.allow ?? [])],
      denyWrite: [...srtOwnWrites(), ...held.map((path): Exactly => ({ path, literal: true })), ...(own?.deny ?? [])],
    },
    ...(needs.weakerNetwork ? { enableWeakerNetworkIsolation: true } : {}),
    ...(needs.pty ? { allowPty: true } : {}),
  };
}

/** How to run srt, and the folders its code is in. */
export type Srt = { command: string[]; folders: string[] };
/** Whether srt holds a command on this machine. why goes in the session's log, in the chat and in doctor. */
export type SandboxCheck = { works: true; srt: Srt } | { works: false; reason: "platform" | "missing" | "node" | "failed"; why: string };

const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };

/** The copy of srt that Orbit ships, at the version its package.json pins. No other copy is ever used. */
function shippedSrt(root = machine.root ?? ORBIT_ROOT): { cli: string; needsNode?: string; folders: string[] } | { why: string } {
  const modules = modulesDir(SRT, root), dir = join(modules, SRT);
  const pkg = readJson(join(dir, "package.json"));
  const cli = typeof pkg?.bin?.srt === "string" ? join(dir, pkg.bin.srt) : undefined;
  if (!cli || !existsSync(cli)) return { why: "srt's files are missing" };
  const pinned = readJson(join(root, "package.json"))?.dependencies?.[SRT];
  if (pkg.version !== pinned) return { why: `srt ${pkg.version} is installed, and this Orbit runs only ${pinned}` };
  // Some installers link a package to a store elsewhere, with its dependencies beside it there.
  const real = realpathSync(dir), store = real.indexOf("/node_modules/");
  return { cli, needsNode: minimumOf(pkg.engines?.node), folders: [...new Set([realpathSync(modules), store < 0 ? real : real.slice(0, store + "/node_modules".length)])] };
}

/** srt's own program that makes the second user namespace on Linux. Undefined when it isn't there. */
export function srtHelper(root = machine.root ?? ORBIT_ROOT): string | undefined {
  const path = join(modulesDir(SRT, root), SRT, "vendor/seccomp", process.arch, "apply-seccomp");
  try { return realpathSync(path); } catch { return undefined; }
}

/**
 * The node on PATH, as the program itself. A version manager's shim picks one by the folder it runs in, and a repo can
 * change that. So it's asked once, in the home folder, and what it names is what runs.
 */
async function findNode(env: Record<string, string | undefined>, oldest?: string): Promise<{ node: string } | { why: string }> {
  const found = Bun.which("node", { PATH: machine.path ?? env.PATH ?? "" });
  if (!found) return { why: "Node.js isn't on PATH, and srt runs on it" };
  const p = Bun.spawn([found, "-p", "JSON.stringify([process.versions.node, process.execPath])"], { cwd: homedir(), env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  let version: unknown, node: unknown;
  try { [version, node] = JSON.parse(out.trim().split("\n").at(-1)!); } catch {}
  if (typeof version !== "string" || typeof node !== "string" || !isAbsolute(node)) return { why: `the Node.js on PATH (${found}) doesn't run, and srt needs it` };
  return isNewer(oldest, version) ? { why: `Node.js ${version} is too old, and srt needs ${oldest} or newer` } : { node };
}

/** A folder for one process: its policy, and a temp folder beside it that it can write. It can't write the policy. */
function makeBox() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "orbit-sandbox-"));
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  return { dir, tmp, policy: join(dir, "policy.json") };
}

/** srt gives the agent its TMPDIR from the first. It keeps its own sockets in the second, and leaves them when it's stopped. */
const boxEnv = (box: { dir: string; tmp: string }) => ({ CLAUDE_CODE_TMPDIR: box.tmp, TMPDIR: box.dir });

const wrap = (srt: Srt, policy: string, command: string[]) => [...srt.command, "--settings", policy, "--", ...command];

/** bwrap and srt can answer a refused namespace with "turn this kernel setting off". Orbit never passes that on (ADR 0071). */
const KERNEL_ADVICE = /sysctl|userns|user namespace|new namespace|\/proc\/sys|\bkernel\.\w/i;
/** What says why a command failed. Node prints where it stopped first, and the error some lines after. */
const errorLine = (said: string) => {
  const lines = said.trim().split("\n"), line = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines[0]!;
  return KERNEL_ADVICE.test(line) ? "the system refused it a user namespace" : line.slice(0, 300);
};

/**
 * Whether a session's sandbox can be on. Each session and doctor runs it, so doctor never says the sandbox is on when a
 * session would start without it. Off macOS the answer is always no, even where `orbit sandbox setup` has worked (ADR 0071).
 */
export async function checkSandbox(env: Record<string, string | undefined> = process.env): Promise<SandboxCheck> {
  if (machine.platform !== "darwin") return { works: false, reason: "platform", why: `it hasn't been tested on ${machine.platform === "linux" ? "Linux" : "this system"} yet` };
  return tryShippedSrt(env);
}

/**
 * Checks that srt really holds a command on this machine: a write to a worktree is refused, and one to the temp folder
 * lands. It says nothing about whether a session may use it, so a session asks checkSandbox.
 */
export async function tryShippedSrt(env: Record<string, string | undefined> = process.env): Promise<SandboxCheck> {
  const failed = (why: string): SandboxCheck => ({ works: false, reason: "failed", why });
  let box: ReturnType<typeof makeBox> | undefined;
  try {
    const shipped = shippedSrt();
    if ("why" in shipped) return { works: false, reason: "missing", why: shipped.why };
    const found = await findNode(env, shipped.needsNode);
    if ("why" in found) return { works: false, reason: "node", why: found.why };
    const srt: Srt = { command: [found.node, shipped.cli], folders: shipped.folders };
    box = makeBox();
    const cwd = join(box.dir, `repo${WORKTREES}check`);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(box.policy, JSON.stringify(policyFor({ needs: { sites: [] }, cwd, tmp: box.tmp, port: 1, held: [...srt.folders, box.policy] })));
    const allowed = join(box.tmp, "allowed"), forbidden = join(cwd, "forbidden");
    const touch = async (file: string) => {
      const p = Bun.spawn(wrap(srt, box!.policy, ["/usr/bin/touch", file]), { cwd, env: { ...env, ...boxEnv(box!) }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL" });
      const said = await new Response(p.stderr).text();
      await p.exited;
      return errorLine(said);
    };
    const [said] = await Promise.all([touch(allowed), touch(forbidden)]);
    if (existsSync(forbidden)) return failed("srt let through a write it should refuse");
    if (!existsSync(allowed)) return failed(`srt didn't run a write it should allow${said ? `: ${said}` : ""}`);
    return { works: true, srt };
  } catch (e) {
    return failed(`srt couldn't be checked: ${e instanceof Error ? e.message : String(e)}`);
  } finally { if (box) rmSync(box.dir, { recursive: true, force: true }); }
}

/** Every session's folder still on disk, so quitting Orbit removes them too. */
const boxes = new Set<string>();
/** Deletes what's left once Orbit has stopped every agent. A policy is read as srt starts, so its file isn't needed after. */
export function removeSandboxes() { for (const dir of boxes) rmSync(dir, { recursive: true, force: true }); boxes.clear(); }

export type Sandboxed = {
  command: string[];
  env: Record<string, string>;
  /** The TMPDIR the agent gets. */
  tmp: string;
  /** Cleans up. Runs once the process has exited. */
  remove(): void;
};

/** Puts a session's command inside srt, with a policy of its own. */
export function sandboxed(srt: Srt, command: string[], session: { needs: SandboxNeeds; cwd: string; resume?: string; lock: Lock; mcp?: { name: string; url?: string }[] }): Sandboxed {
  const box = makeBox();
  boxes.add(box.dir);
  const remove = () => { boxes.delete(box.dir); rmSync(box.dir, { recursive: true, force: true }); };
  try {
    const url = session.mcp?.find((m) => m.name === "orbit")?.url;
    const port = url ? Number(new URL(url).port) || undefined : undefined;
    const policy = policyFor({ needs: session.needs, cwd: realpathSync(session.cwd), resume: session.resume, tmp: box.tmp, lock: session.lock.sandbox, port, held: [...srt.folders, box.policy] });
    writeFileSync(box.policy, JSON.stringify(policy, null, 2));
  } catch (e) { remove(); throw e; }
  return { command: wrap(srt, box.policy, command), env: boxEnv(box), tmp: box.tmp, remove };
}
