import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/migrate.ts";
import { doctor } from "../src/commands/doctor.ts";
import { runHooks } from "../src/hooks.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "orbit-migrate-"));
  dirs.push(root);
  const repo = join(root, "repo"), home = join(root, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { repo, home, root };
}
const logLines = (repo: string) => existsSync(join(repo, ".orbit/state/log.jsonl")) ? readFileSync(join(repo, ".orbit/state/log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

test("only the old repo folder: moved, and logged once", () => {
  const { repo, home } = setup();
  mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
  writeFileSync(join(repo, ".ratchet/workflow.yaml"), "x: 1\n");
  expect(migrate(repo, home)).toBeUndefined();
  expect(existsSync(join(repo, ".ratchet"))).toBe(false);
  expect(readFileSync(join(repo, ".orbit/workflow.yaml"), "utf8")).toBe("x: 1\n");
  expect(logLines(repo)).toHaveLength(1);
  expect(logLines(repo)[0]).toMatchObject({ event: "migrated", folder: "repo" });
  // A second start finds nothing to do.
  expect(migrate(repo, home)).toBeUndefined();
  expect(logLines(repo)).toHaveLength(1);
});

test("only the old config folder: moved, and logged in the repo's log", () => {
  const { repo, home } = setup();
  mkdirSync(join(home, ".config/ratchet"), { recursive: true });
  writeFileSync(join(home, ".config/ratchet/config.json"), "{}");
  expect(migrate(repo, home)).toBeUndefined();
  expect(existsSync(join(home, ".config/ratchet"))).toBe(false);
  expect(existsSync(join(home, ".config/orbit/config.json"))).toBe(true);
  expect(logLines(repo).filter((l) => l.folder === "config")).toHaveLength(1);
});

test("both repo folders: stops with an error naming both, and moves nothing", () => {
  const { repo, home } = setup();
  mkdirSync(join(repo, ".ratchet"), { recursive: true });
  mkdirSync(join(repo, ".orbit"), { recursive: true });
  mkdirSync(join(home, ".config/ratchet"), { recursive: true });
  const error = migrate(repo, home)!;
  expect(error).toContain(join(repo, ".ratchet"));
  expect(error).toContain(join(repo, ".orbit"));
  expect(error).toContain("Merge");
  expect(existsSync(join(repo, ".ratchet"))).toBe(true);
  // The config folder waits too, so nothing half-moves.
  expect(existsSync(join(home, ".config/ratchet"))).toBe(true);
});

test("both config folders: stops with an error naming both", () => {
  const { repo, home } = setup();
  mkdirSync(join(home, ".config/ratchet"), { recursive: true });
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  const error = migrate(repo, home)!;
  expect(error).toContain(join(home, ".config/ratchet"));
  expect(error).toContain(join(home, ".config/orbit"));
});

test("only the new folders: untouched", () => {
  const { repo, home } = setup();
  mkdirSync(join(repo, ".orbit"), { recursive: true });
  writeFileSync(join(repo, ".orbit/keep"), "k");
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  expect(migrate(repo, home)).toBeUndefined();
  expect(readFileSync(join(repo, ".orbit/keep"), "utf8")).toBe("k");
  expect(logLines(repo)).toHaveLength(0);
});

test("a live pid in the old state: nothing moves and the old supervisor is never adopted", async () => {
  const { repo, home } = setup();
  mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
  mkdirSync(join(home, ".config/ratchet"), { recursive: true });
  const sleeper = Bun.spawn(["sleep", "30"]);
  try {
    writeFileSync(join(repo, ".ratchet/state/serve.json"), JSON.stringify({ pid: sleeper.pid }));
    const error = migrate(repo, home)!;
    expect(error).toContain("still running");
    expect(error).toContain("Stop that Ratchet");
    expect(existsSync(join(repo, ".ratchet/state/serve.json"))).toBe(true);
    expect(existsSync(join(repo, ".orbit"))).toBe(false);
    expect(existsSync(join(home, ".config/orbit"))).toBe(false);
    // Orbit's own serve lookup reads only the new folder.
    const { runningServe } = await import("../src/reload.ts");
    expect(runningServe(repo)).toBeUndefined();
  } finally { sleeper.kill(); }
});

test("a dead pid in the old state doesn't stop the move", () => {
  const { repo, home } = setup();
  mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
  writeFileSync(join(repo, ".ratchet/state/ratchet.pid"), "2147483000");
  expect(migrate(repo, home)).toBeUndefined();
  expect(existsSync(join(repo, ".orbit/state/ratchet.pid"))).toBe(true);
});

const check = async (repo: string, home: string, label: string) => (await doctor(repo, undefined, undefined, async () => ({ ok: false, out: "" }), home, false)).find((c) => c.label === label);

test("doctor passes with only the new folders, or neither", async () => {
  const { repo, home } = setup();
  expect(await check(repo, home, "Repo folder")).toMatchObject({ ok: true });
  expect(await check(repo, home, "Config folder")).toMatchObject({ ok: true });
  mkdirSync(join(repo, ".orbit"), { recursive: true });
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  expect(await check(repo, home, "Repo folder")).toMatchObject({ ok: true });
  expect(await check(repo, home, "Config folder")).toMatchObject({ ok: true });
});

test("doctor fails, naming the fix, when both folders exist", async () => {
  const { repo, home } = setup();
  for (const d of [join(repo, ".ratchet"), join(repo, ".orbit"), join(home, ".config/ratchet"), join(home, ".config/orbit")]) mkdirSync(d, { recursive: true });
  const r = await check(repo, home, "Repo folder");
  expect(r!.ok).toBe(false);
  expect(r!.fix).toContain("remove");
  expect(r!.detail).toContain(".ratchet");
  const c = await check(repo, home, "Config folder");
  expect(c!.ok).toBe(false);
  expect(c!.fix).toContain(join(home, ".config/ratchet"));
});

test("a hook gets the ORBIT_ names and the old RATCHET_ names, with equal values", async () => {
  const { repo } = setup();
  const out = join(repo, "env.txt");
  const names = ["EVENT", "TASK", "TITLE", "BRANCH", "PR", "BASE", "SHA", "NOTE"];
  const cmd = names.map((n) => `echo "${n}=$ORBIT_${n}|$RATCHET_${n}" >> ${out}`).join("; ");
  const failures: string[] = [];
  await runHooks(repo, "postMerge", [cmd], { task: "T1", title: "t", branch: "b", pr: "7", base: "main", sha: "abc", note: "n" }, (t) => failures.push(t));
  expect(failures).toEqual([]);
  const lines = readFileSync(out, "utf8").trim().split("\n");
  expect(lines).toHaveLength(8);
  for (const line of lines) {
    const [, pair] = line.split("=");
    const [a, b] = pair!.split("|");
    expect(a).not.toBe("");
    expect(a).toBe(b);
  }
  expect(lines[0]).toBe("EVENT=postMerge|postMerge");
});

test("orbit doctor on the CLI still runs with both folders, and fails on them", async () => {
  const { repo, home } = setup();
  for (const d of [join(repo, ".ratchet"), join(repo, ".orbit")]) mkdirSync(d, { recursive: true });
  const cli = join(import.meta.dir, "../src/cli.ts");
  const run = (args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], { cwd: repo, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
  const doc = run(["doctor"]);
  expect(doc.stdout.toString()).toContain("Repo folder");
  expect(doc.exitCode).toBe(1);
  // Any other command still stops with the migration error.
  const status = run(["status"]);
  expect(status.stderr.toString()).toContain("Merge what you need");
  expect(status.exitCode).toBe(1);
});
