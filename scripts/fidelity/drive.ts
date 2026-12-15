import { existsSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldNew } from "../scaffold.ts";
import { answerFor, type Answer, type Waiting } from "./answers.ts";
import { CAPS, ROOT, assertLocalRemotes, assertRunDir, fakeHome, git, run } from "./env.ts";
import { PROFILES, loadAnswers, type Profile } from "./profiles.ts";
import { TASK_PROMPT } from "./prompt.ts";

export type TaskView = { id: string; title: string; stage: string; status: string; step?: string; note?: string; pr?: string; lifecycleName?: string; waiting: boolean };
export type WaitJson = { reason: string; waiting: Waiting[]; tasks: TaskView[]; needsYou: boolean; settled: boolean };

/** One answer the harness gave. */
export type Given = { at: string; message: Waiting; rule: string; answer: Answer; ok: boolean; output: string };

export type Driven = {
  profile: string;
  dir: string;
  repo: string;
  home: string;
  startedAt: string;
  endedAt: string;
  seconds: number;
  /** How the run ended. */
  end: { state: "pr-step" | "settled" | "timeout" | "stuck" | "error"; note?: string; tasks: TaskView[] };
  given: Given[];
  /** `orbit lifecycle` calls, for a profile that switches. */
  switches: { at: string; task: string; to: string; code: number; output: string }[];
  say: { code: number; output: string };
  mainSha: string;
  commands: string[];
};

/** Most answers one run gets, so a loop of "retry" can't run forever. */
const MAX_ANSWERS = 30;

/** The profile's files written into a fresh repo, with the caps applied. Returns the config.json as written. */
export async function writeProfile(profile: Profile, repo: string, dir: string) {
  const from = join(import.meta.dir, "profiles", profile.name);
  const yaml = (await readFile(join(from, "workflow.yaml"), "utf8")).replaceAll("{{HOOK_LOG}}", join(dir, "hooks.log"));
  const cfg = JSON.parse(await readFile(join(from, "config.json"), "utf8"));
  const written = { ...cfg, budget: { ...cfg.budget, task: cfg.budget?.task ?? CAPS.taskTokens, run: Math.min(cfg.budget?.run ?? Infinity, CAPS.runTokens) } };
  await writeFile(join(repo, ".orbit/workflow.yaml"), yaml);
  await writeFile(join(repo, ".orbit/config.json"), JSON.stringify(written, null, 2) + "\n");
  await cp(join(import.meta.dir, "seed"), repo, { recursive: true });
  return { workflow: yaml, config: written, profileConfig: cfg };
}

/** True when a task is blocked at merge only because the PR couldn't open, which a run without GitHub always hits. */
export const atPrStep = (tasks: TaskView[]) => tasks.some((t) => t.stage === "merge" && t.status === "blocked" && /Couldn't open a PR/.test(t.note ?? ""));

/** Runs one profile on live Claude, as far as the PR. */
export async function drive(profile: Profile, opts: { dir?: string } = {}): Promise<Driven & { config: unknown; workflow: string; profileConfig: unknown }> {
  const dir = assertRunDir(opts.dir ?? join(tmpdir(), `f-${profile.name}`));
  const repo = join(dir, "r");
  const commands: string[] = [];
  await scaffoldNew(repo);
  const files = await writeProfile(profile, repo, dir);
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", `Seed the ${profile.name} profile`);
  await git(repo, "push", "-q", "origin", "main");
  const remotes = (await git(repo, "remote", "-v")).out.split("\n").filter(Boolean).map((l) => l.split(/\s+/)[1]!);
  assertLocalRemotes(dir, remotes);
  const mainSha = (await git(repo, "rev-parse", "main")).out.trim();

  const home = await fakeHome(dir);
  const env = { ...process.env, HOME: home, ORBIT_RESTARTS: "" } as Record<string, string>;
  const cli = (...args: string[]) => { commands.push("orbit " + args.join(" ")); return run(["bun", join(ROOT, "src/cli.ts"), ...args], repo, env); };
  const script = await loadAnswers(profile.name);

  const serve = Bun.spawn(["bun", join(ROOT, "src/cli.ts"), "serve"], { cwd: repo, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const started = Date.now();
  const deadline = started + CAPS.timeoutMin * 60_000;
  const given: Given[] = [];
  const switches: Driven["switches"] = [];
  let say = { code: -1, output: "" };
  let end: Driven["end"] = { state: "error", tasks: [] };
  const asked = new Map<string, number>();
  let switched = !profile.switchTo;
  try {
    for (let i = 0; i < 120 && !existsSync(join(repo, ".orbit/state/serve.json")); i++) await Bun.sleep(500);
    if (!existsSync(join(repo, ".orbit/state/serve.json"))) throw new Error("orbit serve didn't start: " + (await new Response(serve.stderr).text()).slice(-400));
    const said = await cli("say", TASK_PROMPT, "--timeout", String(Math.max(60, Math.floor((deadline - Date.now()) / 1000))));
    say = { code: said.code, output: said.out.slice(-600) };
    if (said.code !== 0) end = { state: said.code === 2 ? "timeout" : "error", note: `orbit say exited ${said.code}: ${(said.out || said.err).slice(-300)}`, tasks: [] };
    else for (;;) {
      const left = Math.floor((deadline - Date.now()) / 1000);
      if (left <= 0) { end = { state: "timeout", note: `Hit the ${CAPS.timeoutMin} minute wall-clock limit.`, tasks: (await status(cli))?.tasks ?? [] }; break; }
      const w = await cli("wait", "--json", "--timeout", String(Math.min(60, left)));
      let s: WaitJson;
      try { s = JSON.parse(w.out); } catch { end = { state: "error", note: "orbit wait gave no JSON: " + (w.out || w.err).slice(-300), tasks: [] }; break; }
      // A profile with lifecycles: moves the task to its target while the spec is still being drafted.
      if (!switched && s.tasks.length) {
        switched = true;
        const t = s.tasks[0]!;
        if (t.lifecycleName !== profile.switchTo) {
          const r = await cli("lifecycle", t.id, profile.switchTo!);
          switches.push({ at: new Date().toISOString(), task: t.id, to: profile.switchTo!, code: r.code, output: (r.out || r.err).slice(-300) });
          continue;
        }
      }
      if (atPrStep(s.tasks)) { end = { state: "pr-step", note: s.tasks.map(note).join("; "), tasks: s.tasks }; break; }
      if (s.reason === "settled") { end = { state: "settled", note: s.tasks.map(note).join("; ") || "No task was made.", tasks: s.tasks }; break; }
      if (s.reason === "timeout") continue;
      let stuck = false;
      for (const m of s.waiting) {
        const n = (asked.get(m.title) ?? 0) + 1;
        asked.set(m.title, n);
        if (given.length >= MAX_ANSWERS || n > 3) { end = { state: "stuck", note: `Still waiting after ${given.length} answers: ${m.title}`, tasks: s.tasks }; stuck = true; break; }
        const { rule, answer } = answerFor(script, m);
        const r = answer.type === "decide" ? await cli("decide", m.id, answer.choice) : await cli("reply", m.task, answer.text, "--timeout", "300");
        given.push({ at: new Date().toISOString(), message: m, rule, answer, ok: r.code === 0, output: (r.out || r.err).slice(-300) });
      }
      if (stuck) break;
    }
  } catch (e) {
    end = { ...end, state: "error", note: String(e).slice(0, 500) };
  } finally {
    await cli("stop");
    await Promise.race([serve.exited, Bun.sleep(8000)]);
    serve.kill();
  }
  const endedAt = new Date();
  return { profile: profile.name, dir, repo, home, startedAt: new Date(started).toISOString(), endedAt: endedAt.toISOString(), seconds: Math.round((endedAt.getTime() - started) / 1000), end, given, switches, say, mainSha, commands, ...files };
}

const note = (t: TaskView) => `${t.id} ${t.stage}/${t.status}${t.note ? ": " + t.note : ""}`;
async function status(cli: (...a: string[]) => Promise<{ out: string }>): Promise<WaitJson | undefined> {
  try { return JSON.parse((await cli("status", "--json")).out); } catch { return undefined; }
}
export { PROFILES };
