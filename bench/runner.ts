import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { runClaudeArm } from "./claude-arm.ts";
import { BENCH, type Arm } from "./config.ts";
import { prepareRepo } from "./repo.ts";
import type { RunResult } from "./result.ts";
import { runRatchetArm } from "./ratchet-arm.ts";
import { scoreTree } from "./score.ts";
import type { Task } from "./tasks.ts";

export const RESULTS = join(import.meta.dir, "results");
export const newRunId = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

/** One run: a fresh repo, one arm, then the hidden tests. Writes the result JSON and returns it. */
export async function runOne(task: Task, arm: Arm, repeat: number, runId: string, opts: { keep?: boolean } = {}): Promise<RunResult> {
  const startedAt = new Date().toISOString();
  const name = `rb-${Math.random().toString(36).slice(2, 7)}`;
  const t0 = Date.now();
  const repo = await prepareRepo(task, name);
  let result: RunResult;
  try {
    const out = arm === "claude" ? await runClaudeArm(task.prompt, repo.repo) : await runRatchetArm(task.prompt, repo.repo, repo.dir);
    const wallClockSec = Math.round((Date.now() - t0) / 1000);
    const scored = await scoreTree(task, out.tree);
    result = {
      runId, task: task.id, arm, repeat, resolved: scored.resolved, tokens: out.tokens, dollars: out.dollars, wallClockSec,
      interventions: out.interventions, exit: out.exit, note: out.note,
      hiddenTests: { pass: scored.pass, fail: scored.fail, code: scored.code, output: scored.output.slice(-4000) },
      model: BENCH.model, effort: BENCH.effort, startedAt,
    };
  } finally {
    if (!opts.keep) await rm(repo.dir, { recursive: true, force: true });
  }
  const dir = join(RESULTS, runId);
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${task.id}-${arm}-${repeat}.json`), JSON.stringify(result, null, 2) + "\n");
  return result;
}
