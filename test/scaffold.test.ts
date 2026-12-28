import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffold, scaffoldNew } from "../scripts/scaffold.ts";

const sh = (cwd: string, cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();

test("resets a used test repo and never touches the remote", async () => {
  const base = mkdtempSync(join(tmpdir(), "orbit-scaffold-"));
  const remote = join(base, "remote.git");
  const repo = join(base, "repo");
  sh(base, `git init -q --bare -b main remote.git && git clone -q remote.git repo`);
  sh(repo, 'git config user.email a@b.c && git config user.name t && git checkout -q -b main 2>/dev/null; echo hi > a.txt && git add . && git commit -qm init && git push -q -u origin main');
  // A used repo: a task worktree and branch (also pushed), state files, and an old config.
  sh(repo, 'git worktree add -q -b orbit/t1-a .orbit/state/worktrees/T1 && git push -q origin orbit/t1-a && git branch other');
  writeFileSync(join(repo, ".orbit/state/run.json"), "{}");
  writeFileSync(join(repo, ".orbit/workflow.yaml"), "old");
  const remoteBefore = sh(remote, "git for-each-ref");

  const lines = await scaffold(repo, "full");

  expect(existsSync(join(repo, ".orbit/state"))).toBe(false);
  expect(sh(repo, "git worktree list")).not.toContain("worktrees");
  expect(sh(repo, "git branch --format='%(refname:short)'").split("\n").sort()).toEqual(["main", "other"]);
  expect(sh(repo, "git branch --show-current")).toBe("main");
  expect(await Bun.file(join(repo, ".orbit/workflow.yaml")).text()).toContain("agent: codex");
  expect(JSON.parse(await Bun.file(join(repo, ".orbit/config.json")).text())).toMatchObject({ budget: { tokensPerTask: 500000, totalTokens: 2000000 }, workers: { max: 3 } });
  expect(sh(remote, "git for-each-ref")).toBe(remoteBefore);
  expect(lines.join("\n")).toContain("deleted branch orbit/t1-a");
});

test("refuses a missing fixture and a folder that isn't a repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-scaffold-"));
  mkdirSync(dir, { recursive: true });
  await expect(scaffold(dir, "nope")).rejects.toThrow("No fixture");
  await expect(scaffold(dir, "full")).rejects.toThrow("isn't a git repo");
});

test("--new builds a repo and a bare origin beside it, and refuses an existing path", async () => {
  const base = mkdtempSync(join(tmpdir(), "orbit-scaffold-"));
  const repo = join(base, "t");
  const lines = await scaffoldNew(repo, "full");
  expect(lines.join("\n")).toContain("origin");
  expect(sh(repo, "git branch --show-current")).toBe("main");
  expect(sh(repo, "git remote get-url origin")).toBe(`${repo}.origin.git`);
  expect(sh(repo, "git rev-list --count HEAD")).toBe("1");
  expect(sh(`${repo}.origin.git`, "git rev-parse main")).toBe(sh(repo, "git rev-parse HEAD"));
  expect(sh(repo, "git status --porcelain")).toBe("");
  expect(await Bun.file(join(repo, ".orbit/workflow.yaml")).text()).toContain("agent: codex");
  expect(existsSync(join(repo, ".orbit/config.json"))).toBe(true);
  await expect(scaffoldNew(repo)).rejects.toThrow("already exists");
});

test("without ORBIT_TEST_DIR it exits non-zero with one line saying to set it", () => {
  const env = { ...process.env };
  delete env.ORBIT_TEST_DIR;
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/scaffold.ts")], { env, stdout: "pipe", stderr: "pipe" });
  expect(p.exitCode).not.toBe(0);
  expect(p.stdout.toString()).toBe("");
  expect(p.stderr.toString()).toBe("Set ORBIT_TEST_DIR to a test repo, or use `bun run scaffold --new <dir>`.\n");
});
