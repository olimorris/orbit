import { existsSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BENCH } from "./config.ts";
import { git, run } from "./git.ts";
import { tokenCap } from "./pricing.ts";
import { assertLocalRemotes, assertRunDir, ROOT } from "./run-env.ts";
import type { Task } from "./tasks.ts";

export type RunRepo = { dir: string; repo: string; origin: string };

/**
 * Makes a fresh test repo for one run: the parent commit as the only commit on main (no later history, so no arm can
 * read the PR's tests out of git), a bare origin beside it, and the setup commit that fixes Ratchet's config. Never
 * touches RATCHET_TEST_DIR or Ratchet's own repo.
 */
export async function prepareRepo(task: Pick<Task, "id" | "parent" | "tests">, name: string, source = ROOT): Promise<RunRepo> {
  const dir = assertRunDir(join(tmpdir(), name));
  const repo = join(dir, "r");
  const origin = join(dir, "r.origin.git");
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await mkdir(repo);
  await git(repo, "init", "-q", "-b", "main");
  // One commit deep: the parent and nothing after it.
  await git(repo, "fetch", "-q", "--depth", "1", source, task.parent);
  // Rewrite it as a root commit with the same tree, so the clone isn't shallow and can push to its origin.
  const root = await git(repo, "commit-tree", "FETCH_HEAD^{tree}", "-m", `Snapshot of ${task.parent}`);
  await git(repo, "checkout", "-q", "-B", "main", root);
  await rm(join(repo, ".git/FETCH_HEAD"), { force: true });
  await rm(join(repo, ".git/shallow"), { force: true });
  await git(repo, "gc", "-q", "--prune=now");
  await git(repo, "config", "user.email", "bench@example.com");
  await git(repo, "config", "user.name", "Bench");
  await git(repo, "remote", "add", "origin", origin);
  assertLocalRemotes(dir, (await git(repo, "remote", "-v")).split("\n").filter(Boolean).map((l) => l.split(/\s+/)[1]!));
  await writeRatchetConfig(repo);
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "--allow-empty", "-m", "bench: fix Ratchet's config");
  await git(repo, "push", "-q", "-u", "origin", "main");
  const install = await run(["bun", "install", "--frozen-lockfile"], repo);
  if (install.code !== 0) throw new Error(`bun install failed in ${repo}: ${install.err.slice(-500)}`);
  return { dir, repo, origin };
}

/**
 * Ratchet's config for a run. It replaces the repo's own .ratchet/ files, and the run's HOME has no personal config,
 * so neither can change the lifecycle. No `lifecycle:` or `lifecycles:`, so it's the default lifecycle. Every role
 * runs the same agent, model and effort, hands-off, with the dollar cap as a token budget.
 */
export function ratchetFiles(): { workflow: string; config: string } {
  const who = (pad: string) => [`${pad}agent: claude`, `${pad}model: ${BENCH.model}`, ...(BENCH.effort ? [`${pad}effort: ${BENCH.effort}`] : [])].join("\n");
  const workflow = `# Written by bench/. The default lifecycle: spec, build, review, merge. Nothing here comes from the repo.
done:
  checks:
    - bun run test
    - bun run typecheck
stages:
  spec:
${who("    ")}
    advance: approve
  build:
    implement:
${who("      ")}
  review:
    maxReviews: 3
    reviewers:
      - agent: claude
        model: ${BENCH.model}${BENCH.effort ? `\n        effort: ${BENCH.effort}` : ""}
merge:
  maxRisk: low
  withoutChecks: true
`;
  const config = JSON.stringify({
    autonomy: "hands-off",
    orchestrator: { agent: "claude", model: BENCH.model, ...(BENCH.effort ? { effort: BENCH.effort } : {}) },
    budget: { task: tokenCap(BENCH.budgetUsd), run: tokenCap(BENCH.budgetUsd) * 2 },
    workers: { max: 1 },
  }, null, 2) + "\n";
  return { workflow, config };
}

async function writeRatchetConfig(repo: string) {
  await rm(join(repo, ".ratchet"), { recursive: true, force: true });
  await mkdir(join(repo, ".ratchet"), { recursive: true });
  const { workflow, config } = ratchetFiles();
  await writeFile(join(repo, ".ratchet/workflow.yaml"), workflow);
  await writeFile(join(repo, ".ratchet/config.json"), config);
  const ignore = (await Bun.file(join(repo, ".gitignore")).exists()) ? await Bun.file(join(repo, ".gitignore")).text() : "";
  if (!ignore.includes(".ratchet/state")) await writeFile(join(repo, ".gitignore"), ignore + (ignore.endsWith("\n") || !ignore ? "" : "\n") + ".ratchet/state/\n");
}

/** Copies the PR's test files, as the merge commit has them, into `dir`. This is the hidden check, applied only at scoring. */
export async function applyHiddenTests(task: Pick<Task, "merge" | "tests">, dir: string, source = ROOT) {
  for (const p of task.tests) {
    const r = await run(["git", "show", `${task.merge}:${p}`], source);
    if (r.code !== 0) throw new Error(`${p} isn't in ${task.merge}: ${r.err.trim()}`);
    await mkdir(dirname(join(dir, p)), { recursive: true });
    await writeFile(join(dir, p), r.out);
  }
}

/** Points a scoring tree at the run's installed dependencies without installing again. */
export async function linkModules(from: string, to: string) {
  if (!existsSync(join(to, "node_modules"))) await symlink(join(from, "node_modules"), join(to, "node_modules"));
}
