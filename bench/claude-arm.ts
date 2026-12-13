import { BENCH } from "./config.ts";
import { run } from "./git.ts";
import { claudeUsage, type ClaudeJson } from "./result.ts";
import type { Tokens } from "./pricing.ts";

export type ArmOutcome = { tokens: Tokens; dollars: number; interventions: number; exit: string; note?: string; tree: string };

/** The `claude` command line for a run. Pure, so a test can read it. */
export function claudeArgs(prompt: string): string[] {
  return [
    "claude", "-p", prompt,
    "--model", BENCH.model,
    ...(BENCH.effort ? ["--effort", BENCH.effort] : []),
    "--max-budget-usd", String(BENCH.budgetUsd),
    "--output-format", "json",
    // Non-interactive: nobody is there to approve an edit. Ratchet's own workers run unattended too.
    "--permission-mode", "bypassPermissions",
  ];
}

/** Runs plain Claude Code once in `repo`, and reads its JSON result. */
export async function runClaudeArm(prompt: string, repo: string): Promise<ArmOutcome> {
  const r = await run(claudeArgs(prompt), repo, { timeoutMs: BENCH.timeoutMin * 60_000 });
  let json: ClaudeJson | undefined;
  try { json = JSON.parse(r.out); } catch { /* not JSON: the arm failed before its result */ }
  if (!json) return { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, dollars: 0, interventions: 0, exit: r.code === 0 ? "error" : "timeout-or-error", note: `claude printed no JSON (exit ${r.code}). ${r.err.slice(-300)}`, tree: repo };
  const { tokens, dollars } = claudeUsage(json, BENCH.model);
  const exit = json.subtype === "error_max_budget_usd" ? "budget" : json.is_error ? "error" : "done";
  // Claude stopped to ask something: nobody answers a -p run, so it counts as one intervention it needed.
  return { tokens, dollars, interventions: 0, exit, note: json.result?.slice(0, 500), tree: repo };
}
