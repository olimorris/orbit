import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffold } from "../scripts/scaffold.ts";

const sh = (cwd: string, cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();

test("resets a used test repo and never touches the remote", async () => {
  const base = mkdtempSync(join(tmpdir(), "ratchet-scaffold-"));
  const remote = join(base, "remote.git");
  const repo = join(base, "repo");
  sh(base, `git init -q --bare -b main remote.git && git clone -q remote.git repo`);
  sh(repo, 'git config user.email a@b.c && git config user.name t && git checkout -q -b main 2>/dev/null; echo hi > a.txt && git add . && git commit -qm init && git push -q -u origin main');
  // A used repo: a task worktree and branch (also pushed), state files, and an old config.
  sh(repo, 'git worktree add -q -b ratchet/t1-a .ratchet/state/worktrees/T1 && git push -q origin ratchet/t1-a && git branch other');
  writeFileSync(join(repo, ".ratchet/state/run.json"), "{}");
  writeFileSync(join(repo, ".ratchet/workflow.yaml"), "old");
  const remoteBefore = sh(remote, "git for-each-ref");

  const lines = await scaffold(repo, "full");

  expect(existsSync(join(repo, ".ratchet/state"))).toBe(false);
  expect(sh(repo, "git worktree list")).not.toContain("worktrees");
  expect(sh(repo, "git branch --format='%(refname:short)'").split("\n").sort()).toEqual(["main", "other"]);
  expect(sh(repo, "git branch --show-current")).toBe("main");
  expect(await Bun.file(join(repo, ".ratchet/workflow.yaml")).text()).toContain("agent: codex");
  expect(JSON.parse(await Bun.file(join(repo, ".ratchet/config.json")).text())).toMatchObject({ budget: { task: 500000, run: 2000000 }, workers: { max: 3 } });
  expect(sh(remote, "git for-each-ref")).toBe(remoteBefore);
  expect(lines.join("\n")).toContain("deleted branch ratchet/t1-a");
});

test("refuses a missing fixture and a folder that isn't a repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-scaffold-"));
  mkdirSync(dir, { recursive: true });
  expect(scaffold(dir, "nope")).rejects.toThrow("No fixture");
  expect(scaffold(dir, "full")).rejects.toThrow("isn't a git repo");
});
