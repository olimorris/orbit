import { $ } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProofConfig } from "../../config/workflow.ts";
import { errorLines } from "./failure.ts";
import { taskType, type CommitFormat } from "../git.ts";

/** Times each test file runs on each side. More than one, so a flaky test can't pass the proof by luck. */
export const PROOF_RUNS = 3;
/** The file in the task's folder that holds the latest result. */
export const PROOF_FILE = "proof.json";

/**
 * What one run of a test file was. On the base commit, only red counts. red: the test failed for a reason that's about
 * the code under test. broken: it didn't really run, or Orbit can't tell why it failed. green: it passed.
 */
export type RunKind = "red" | "broken" | "green";
export type ProofRun = { kind: RunKind /** What the run showed, for a red or broken one. */; detail?: string };
export type ProofFile = { file: string; base: ProofRun[]; branch: ProofRun[]; ok: boolean; reason?: string };
/** The saved result of a proof. head is the commit it proved. */
export type ProofResult = {
  status: "pass" | "fail" | "exempt";
  head: string;
  base: string;
  type: string;
  files: ProofFile[];
  reason?: string;
  at: string;
};

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Reads one run of `bun test` on a test file. Anything it can't place is broken, so the proof fails closed.
 * - A timeout is broken, and so is a file that failed to load or ran no test (a syntax error, nothing collected).
 * - A failed test is red. So is a missing export or module: the code under test lacks what the test imports.
 */
export function classifyRun(run: { ok: boolean; output: string }): ProofRun {
  const out = run.output.replace(ANSI, "");
  const first = () => errorLines(out)[0];
  if (/Timed out after [\d.]+ minutes?, so Orbit stopped it/.test(out))
    return { kind: "broken", detail: "it timed out" };
  // bun test exits 0 when it ran no test at all.
  if (/^Ran 0 tests?\b/m.test(out) || /No tests found/.test(out))
    return { kind: "broken", detail: "no test was collected or run" };
  if (run.ok) return { kind: "green" };
  // Bun reports a missing export as a syntax error, so this reads before the broken ones.
  const missing = out.match(
    /Export named '[^']*' not found in module[^\n]*|Cannot find (?:module|package) '[^']*'[^\n]*/,
  );
  if (missing) return { kind: "red", detail: missing[0].trim() };
  if (/^\(fail\) /m.test(out)) return { kind: "red", detail: first() };
  return { kind: "broken", detail: `the test file didn't run cleanly: ${first() ?? "no output"}` };
}

/** What's wrong with a test file's runs on each side, or nothing when it proves the change. */
export function judgeFile(base: ProofRun[], branch: ProofRun[]): string | undefined {
  const kinds = base.map((r) => r.kind);
  const broken = base.find((r) => r.kind === "broken");
  if (broken) return `it's broken on the base commit, which isn't a real red: ${broken.detail}`;
  if (kinds.every((k) => k === "green")) return "it passes on the base commit, so it doesn't test the change";
  if (kinds.some((k) => k === "green"))
    return `it's flaky on the base commit: red in ${kinds.filter((k) => k === "red").length} of ${kinds.length} runs, green in the rest`;
  // Any run on the branch that isn't green failed, whatever kind it was.
  const failed = branch.filter((r) => r.kind !== "green");
  if (failed.length === branch.length)
    return `it fails on the branch${failed[0]?.detail ? `: ${failed[0].detail}` : ""}`;
  if (failed.length) return `it's flaky on the branch: it failed in ${failed.length} of ${branch.length} runs`;
  return undefined;
}

export type ProveInput = {
  config: ProofConfig;
  commits: CommitFormat;
  task: { id: string; title: string; type?: string; scope?: string };
  /** The task's worktree: where the branch side runs. */
  worktree: string;
  /** The commit to prove: the worktree's HEAD. */
  head: string;
  base: string;
  /** Runs f in a clean checkout of the base commit, set up like any worktree. */
  onBase: <T>(f: (path: string) => Promise<T>) => Promise<T>;
  /** Runs a command in a folder, with the check time limit. */
  run: (cwd: string, command: string) => Promise<{ ok: boolean; output: string }>;
  /** Whether Orbit is closing: a run cut short then says nothing. */
  closing?: () => boolean;
  now?: () => Date;
};

const lines = (s: string) =>
  s
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean);

/** The test files the task added or changed since its base. Deleted files don't count, and a rename is an add. */
export async function changedTests(worktree: string, base: string, head: string, globs: string[]): Promise<string[]> {
  const out = await $`git diff --name-only --no-renames --diff-filter=d -z ${base} ${head}`
    .cwd(worktree)
    .quiet()
    .text();
  const matchers = globs.map((g) => new Bun.Glob(g));
  return out
    .split("\0")
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((f) => matchers.some((m) => m.match(f)));
}

/**
 * Shows that the task's new and changed tests test the change. Each must fail for real on the base commit with only the
 * test files applied, and pass on the branch, 3 times each. Mixed runs are a flake and fail. A task of an exempt commit
 * type skips it. One with no tests fails.
 */
export async function prove(o: ProveInput): Promise<ProofResult> {
  const { head } = o;
  const type = taskType(o.task, o.commits);
  const result = (status: ProofResult["status"], files: ProofFile[], reason?: string): ProofResult => ({
    status,
    head,
    base: o.base,
    type,
    files,
    ...(reason ? { reason } : {}),
    at: (o.now?.() ?? new Date()).toISOString(),
  });
  if (o.config.exemptCommitTypes.includes(type)) return result("exempt", []);
  const tests = await changedTests(o.worktree, o.base, head, o.config.testFiles);
  if (!tests.length)
    return result(
      "fail",
      [],
      `No new or changed tests, and commit type \`${type}\` isn't exempt from red-green proof.`,
    );
  const command = (file: string) => o.config.command.replaceAll("{file}", file);
  const times = (f: () => Promise<ProofRun>) =>
    (async () => {
      const runs: ProofRun[] = [];
      for (let n = 0; n < PROOF_RUNS; n++) runs.push(await f());
      return runs;
    })();
  const contents = new Map<string, Uint8Array>();
  for (const f of tests)
    contents.set(f, new Uint8Array(await $`git show ${head}:${f}`.cwd(o.worktree).quiet().arrayBuffer()));
  const base = await o.onBase(async (path) => {
    // Only the test files go onto the base: the rest of the branch's code isn't there.
    for (const [f, bytes] of contents) {
      mkdirSync(dirname(join(path, f)), { recursive: true });
      writeFileSync(join(path, f), bytes);
    }
    const runs = new Map<string, ProofRun[]>();
    for (const f of tests) runs.set(f, await times(async () => classifyRun(await o.run(path, command(f)))));
    return runs;
  });
  const files: ProofFile[] = [];
  for (const f of tests) {
    const branch = await times(async () => classifyRun(await o.run(o.worktree, command(f))));
    const b = base.get(f)!;
    const why = judgeFile(b, branch);
    files.push({ file: f, base: b, branch, ok: !why, ...(why ? { reason: why } : {}) });
  }
  const bad = files.filter((f) => !f.ok);
  return bad.length
    ? result("fail", files, bad.map((f) => `${f.file}: ${f.reason}`).join("\n"))
    : result("pass", files);
}

/** What a saved result says, as one thread line. */
export function proofLine(r: ProofResult): string {
  if (r.status === "exempt") return `Red-green proof skipped: commit type \`${r.type}\` is exempt.`;
  if (r.status === "pass")
    return `Red-green proof passed: ${r.files.length} test${r.files.length === 1 ? "" : "s"} proven (red on the base, green on the branch).`;
  return `Red-green proof failed: ${r.reason}`;
}

/** Reads a saved result. Anything else gives undefined. */
export function parseProof(text: string | undefined): ProofResult | undefined {
  if (!text) return undefined;
  try {
    const r = JSON.parse(text);
    return r && ["pass", "fail", "exempt"].includes(r.status) && typeof r.head === "string"
      ? (r as ProofResult)
      : undefined;
  } catch {
    return undefined;
  }
}
