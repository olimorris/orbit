import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Lock, SandboxNeeds } from "./guard.ts";

/**
 * Anthropic's sandbox runtime (`srt`) around a reviewer (ADR 0069). It's optional and macOS only. The operating system then
 * stops the reviewer's writes and requests, whatever its own lock does. What an agent needs inside it is data on its guard.
 */

/** Where Orbit looks for srt, and on what. Tests change it, so none depends on the machine it runs on. */
export const machine: { platform: string; /** Default: the session's own PATH. */ path?: string } = { platform: process.platform };

/** How long one run of the check may take. */
const CHECK_TIMEOUT_MS = 20_000;

/** srt lets every command write to these, whatever the policy allows. Orbit's policy takes them back. */
const srtOwnWrites = () => ["/tmp/claude", "/private/tmp/claude", join(homedir(), ".npm/_logs"), join(homedir(), ".claude/debug")];

export type Policy = {
  network: { allowedDomains: string[]; deniedDomains: string[]; allowLocalPorts: number[]; allowLocalBinding?: true };
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] };
  enableWeakerNetworkIsolation?: true;
  allowPty?: true;
};

const WORKTREES = "/.orbit/state/worktrees/";

/** What one session may read, write and reach. It makes the folder the agent saves to, when that needs one. The folder a session works in is a task's worktree, or a repo itself. */
export function policyFor({ needs, cwd, resume, tmp, lock = {}, port }: {
  needs: SandboxNeeds; cwd: string; resume?: string;
  /** The temp folder made for the session. */
  tmp: string;
  lock?: Lock["sandbox"];
  /** Orbit's port, for the hand-in. */
  port?: number;
}): Policy {
  const at = cwd.lastIndexOf(WORKTREES);
  const repo = at < 0 ? cwd : cwd.slice(0, at);
  // Only a task's session is resumed. `orbit run` works in the repo itself, and its session needn't be saved.
  const own = at < 0 ? undefined : needs.writes?.({ cwd, resume });
  if (own?.make) mkdirSync(own.make, { recursive: true });
  return {
    network: { allowedDomains: [...needs.sites], deniedDomains: [], allowLocalPorts: port ? [port] : [], ...(needs.localBinding ? { allowLocalBinding: true } : {}) },
    filesystem: {
      denyRead: [join(repo, ".orbit"), ...(lock.hides ?? [])],
      allowRead: [...(at < 0 ? [] : [cwd]), ...(lock.reads ?? [])],
      allowWrite: [tmp, ...(lock.writes ?? []), ...(own?.allow ?? [])],
      denyWrite: [...srtOwnWrites(), ...(own?.deny ?? [])],
    },
    ...(needs.weakerNetwork ? { enableWeakerNetworkIsolation: true } : {}),
    ...(needs.pty ? { allowPty: true } : {}),
  };
}

/** Whether srt holds a command on this machine. why goes in the session's log and in doctor. */
export type SandboxCheck = { works: true; srt: string } | { works: false; reason: "platform" | "missing" | "failed"; why: string };

/** A folder for one process: its policy, and a temp folder beside it that it can write. It can't write the policy. */
function makeBox() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "orbit-sandbox-"));
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  return { dir, tmp, policy: join(dir, "policy.json") };
}

/** srt gives the agent its TMPDIR from the first. It keeps its own sockets in the second, and leaves them when it's stopped. */
const boxEnv = (box: { dir: string; tmp: string }) => ({ CLAUDE_CODE_TMPDIR: box.tmp, TMPDIR: box.dir });

const wrap = (srt: string, policy: string, command: string[]) => [srt, "--settings", policy, "--", ...command];

/**
 * Checks that srt really holds a command here: a write to a worktree is refused, and one to the temp folder lands. Each
 * session and doctor runs it, so doctor never says the sandbox is on when a session would start without it.
 */
export async function checkSandbox(env: Record<string, string | undefined> = process.env): Promise<SandboxCheck> {
  if (machine.platform !== "darwin") return { works: false, reason: "platform", why: "the sandbox is macOS only for now" };
  const srt = Bun.which("srt", { PATH: machine.path ?? env.PATH ?? "" });
  if (!srt) return { works: false, reason: "missing", why: "srt isn't on PATH" };
  const failed = (why: string): SandboxCheck => ({ works: false, reason: "failed", why });
  let box: ReturnType<typeof makeBox> | undefined;
  try {
    box = makeBox();
    const cwd = join(box.dir, `repo${WORKTREES}check`);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(box.policy, JSON.stringify(policyFor({ needs: { sites: [] }, cwd, tmp: box.tmp, port: 1 })));
    const allowed = join(box.tmp, "allowed"), forbidden = join(cwd, "forbidden");
    const touch = async (file: string) => {
      const p = Bun.spawn(wrap(srt, box!.policy, ["/usr/bin/touch", file]), { cwd, env: { ...env, ...boxEnv(box!) }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL" });
      const said = await new Response(p.stderr).text();
      await p.exited;
      return said.trim().split("\n")[0]!.slice(0, 300);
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
export function sandboxed(srt: string, command: string[], session: { needs: SandboxNeeds; cwd: string; resume?: string; lock: Lock; mcp?: { name: string; url?: string }[] }): Sandboxed {
  const box = makeBox();
  boxes.add(box.dir);
  const remove = () => { boxes.delete(box.dir); rmSync(box.dir, { recursive: true, force: true }); };
  try {
    const url = session.mcp?.find((m) => m.name === "orbit")?.url;
    const port = url ? Number(new URL(url).port) || undefined : undefined;
    const policy = policyFor({ needs: session.needs, cwd: realpathSync(session.cwd), resume: session.resume, tmp: box.tmp, lock: session.lock.sandbox, port });
    writeFileSync(box.policy, JSON.stringify(policy, null, 2));
  } catch (e) { remove(); throw e; }
  return { command: wrap(srt, box.policy, command), env: boxEnv(box), tmp: box.tmp, remove };
}
