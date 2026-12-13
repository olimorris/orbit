import { BENCH } from "./config.ts";
import { run } from "./git.ts";
import type { Task } from "./tasks.ts";
import { applyHiddenTests } from "./repo.ts";

export type Scored = { resolved: boolean; pass: number; fail: number; code: number; output: string };

/** Reads bun test's summary lines. Missing lines count as zero. */
export function parseBunTest(output: string): { pass: number; fail: number } {
  const n = (word: string) => Number(new RegExp(`^\\s*(\\d+) ${word}\\s*$`, "m").exec(output)?.[1] ?? 0);
  return { pass: n("pass"), fail: n("fail") };
}

/**
 * Whether a run resolved its task. Only the hidden tests count: they must exit 0, fail nothing, and pass at least one
 * test (a run that deleted the tests, or a test file that didn't load, never resolves).
 */
export function isResolved(code: number, pass: number, fail: number): boolean {
  return code === 0 && fail === 0 && pass > 0;
}

export function scoreOutput(code: number, output: string): Scored {
  const { pass, fail } = parseBunTest(output);
  return { resolved: isResolved(code, pass, fail), pass, fail, code, output };
}

/** The hidden paths bun test can run. Helpers like test/preload.ts are copied in but aren't test files. */
export const testFiles = (task: Pick<Task, "tests">) => task.tests.filter((p) => p.includes(".test."));

/** Copies the hidden tests into `dir` and runs them with bun test. Both arms are scored this way. */
export async function scoreTree(task: Task, dir: string): Promise<Scored> {
  await applyHiddenTests(task, dir);
  const r = await run(["bun", "test", ...testFiles(task)], dir, { timeoutMs: BENCH.scoreTimeoutSec * 1000 });
  return scoreOutput(r.code, `${r.out}\n${r.err}`.trim());
}
