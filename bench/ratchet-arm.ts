import { existsSync } from "node:fs";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { answerFor, type Waiting } from "./answers.ts";
import type { ArmOutcome } from "./claude-arm.ts";
import { BENCH } from "./config.ts";
import { git, run } from "./git.ts";
import { ratchetUsage } from "./result.ts";
import { ROOT } from "./run-env.ts";

/** The most answers one run gets before the harness stops it, so a loop of "retry" can't run forever. */
export const MAX_INTERVENTIONS = 12;

type WaitJson = { reason: string; waiting: Waiting[]; tasks: { id: string; stage: string; status: string; note?: string; pr?: string }[] };

/**
 * A HOME for the serve process with Claude's login and settings linked in, and no ~/.config/ratchet. Ratchet reads
 * the personal config from HOME, so this is how the user's own settings stay out of a run.
 */
export async function fakeHome(dir: string): Promise<string> {
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const real = homedir();
  for (const p of [".claude", ".claude.json", ".gitconfig", ".config/claude", ".local", "Library/Keychains"]) {
    if (!existsSync(join(real, p))) continue;
    await mkdir(join(home, p, ".."), { recursive: true });
    await symlink(join(real, p), join(home, p));
  }
  return home;
}

const cli = (repo: string, home: string, ...args: string[]) => run(["bun", join(ROOT, "src/cli.ts"), ...args], repo, { env: { HOME: home, RATCHET_RESTARTS: "" } });

/** Runs Ratchet's default lifecycle on `repo` with one prompt, answering every waiting message from a fixed policy. */
export async function runRatchetArm(prompt: string, repo: string, dir: string): Promise<ArmOutcome> {
  const home = await fakeHome(dir);
  const env = { ...process.env, HOME: home } as Record<string, string>;
  const serve = Bun.spawn(["bun", join(ROOT, "src/cli.ts"), "serve"], { cwd: repo, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const started = Date.now();
  const deadline = started + BENCH.timeoutMin * 60_000;
  let interventions = 0;
  let exit = "error";
  let note: string | undefined;
  const asked = new Map<string, number>();
  try {
    // Wait for serve to open its socket.
    for (let i = 0; i < 120 && !existsSync(join(repo, ".ratchet/state/serve.json")); i++) await Bun.sleep(500);
    if (!existsSync(join(repo, ".ratchet/state/serve.json"))) throw new Error("ratchet serve didn't start: " + (await new Response(serve.stderr).text()).slice(-400));
    const said = await cli(repo, home, "say", prompt, "--timeout", String(Math.max(60, Math.floor((deadline - Date.now()) / 1000))));
    if (said.code !== 0) { note = `ratchet say exited ${said.code}: ${said.out.slice(-300)}`; exit = said.code === 2 ? "timeout" : "error"; }
    else {
      for (;;) {
        const left = Math.floor((deadline - Date.now()) / 1000);
        if (left <= 0) { exit = "timeout"; break; }
        const w = await cli(repo, home, "wait", "--json", "--timeout", String(Math.min(120, left)));
        let s: WaitJson;
        try { s = JSON.parse(w.out); } catch { note = "ratchet wait gave no JSON: " + (w.out || w.err).slice(-300); exit = "error"; break; }
        if (s.reason === "settled") { exit = reachedPr(s) ? "pr" : "stopped"; note = s.tasks.map((t) => `${t.id} ${t.stage}/${t.status}${t.note ? ": " + t.note : ""}`).join("; "); break; }
        if (s.reason === "timeout") continue;
        // The PR step with no GitHub: the branch is pushed and `gh pr create` can't open it. That is where the run ends.
        if (atPrStep(s.tasks)) { exit = "pr"; note = s.tasks.map((t) => `${t.id} ${t.stage}/${t.status}${t.note ? ": " + t.note : ""}`).join("; "); break; }
        // Needs the user: answer each waiting message from the fixed policy.
        for (const m of s.waiting) {
          const n = (asked.get(m.title) ?? 0) + 1;
          asked.set(m.title, n);
          if (interventions >= MAX_INTERVENTIONS || n > 3) { exit = "stuck"; note = `Still waiting after ${interventions} answers: ${m.title}`; break; }
          const a = answerFor(m);
          interventions++;
          const r = a.type === "decide" ? await cli(repo, home, "decide", m.id, a.choice) : await cli(repo, home, "reply", m.task, a.text);
          if (r.code !== 0) note = `${a.type} on ${m.id} failed: ${r.out.slice(-200)}`;
        }
        if (exit === "stuck") break;
      }
    }
  } catch (e) {
    note = String(e).slice(0, 500);
  } finally {
    await cli(repo, home, "stop");
    await Promise.race([serve.exited, Bun.sleep(5000)]);
    serve.kill();
  }
  const log = await readFile(join(repo, ".ratchet/state/log.jsonl"), "utf8").catch(() => "");
  const { tokens, dollars } = ratchetUsage(log, BENCH.model);
  return { tokens, dollars, interventions, exit, note, tree: await branchTree(repo, dir) };
}

/** True when a task is blocked at merge only because the PR couldn't open, which a live test without GitHub always hits. */
export function atPrStep(tasks: { stage: string; status: string; note?: string }[]): boolean {
  return tasks.some((t) => t.stage === "merge" && t.status === "blocked" && /Couldn't open a PR/.test(t.note ?? ""));
}

/** Whether a task got as far as the PR step: its stage is merge, or it has a PR. */
function reachedPr(s: WaitJson): boolean {
  return s.tasks.some((t) => t.stage === "merge" || t.status === "done" || !!t.pr);
}

/**
 * Where to score: the newest ratchet/* branch on the local origin (where the PR would open), checked out in its own
 * folder. With no branch pushed, the repo itself, so the hidden tests score the untouched start.
 */
export async function branchTree(repo: string, dir: string): Promise<string> {
  const origin = join(dir, "r.origin.git");
  const refs = (await run(["git", "for-each-ref", "--sort=-committerdate", "--format=%(objectname)", "refs/heads/ratchet/"], origin)).out.trim().split("\n").filter(Boolean);
  if (!refs.length) return repo;
  const score = join(dir, "score");
  await git(dir, "clone", "-q", "--no-checkout", origin, score);
  await git(score, "checkout", "-q", "--detach", refs[0]!);
  await symlink(join(repo, "node_modules"), join(score, "node_modules")).catch(() => {});
  return score;
}
