import { addTokens, dollars, emptyTokens, type Tokens } from "./pricing.ts";
import type { Arm } from "./config.ts";

/** One run's record, written as bench/results/<run-id>/<task>-<arm>-<n>.json. */
export type RunResult = {
  runId: string;
  task: string;
  arm: Arm;
  repeat: number;
  resolved: boolean;
  tokens: Tokens;
  /** Dollars from the pinned price table. */
  dollars: number;
  wallClockSec: number;
  /** Messages that needed the user and got a fixed answer. The claude arm has none. */
  interventions: number;
  /** Why the run ended: "done" (the arm finished), "pr" (Ratchet reached the PR step), "budget", "timeout", "stopped", "error". */
  exit: string;
  /** What the arm said or failed with, for reading afterwards. */
  note?: string;
  /** The hidden tests' bun test output. */
  hiddenTests: { pass: number; fail: number; code: number; output: string };
  model: string;
  effort?: string;
  startedAt: string;
};

/** The usage of one Claude Code JSON result (`claude -p --output-format json`), per model. */
export type ClaudeJson = {
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }>;
  total_cost_usd?: number;
  is_error?: boolean;
  subtype?: string;
  result?: string;
  num_turns?: number;
};

/**
 * Tokens and dollars from Claude's JSON. Each model in `modelUsage` (the main model, plus any small helper model Claude
 * Code used) is priced from the pinned table on its own row. Without `modelUsage`, `usage` is priced as `fallbackModel`.
 */
export function claudeUsage(j: ClaudeJson, fallbackModel: string): { tokens: Tokens; dollars: number } {
  const per = Object.entries(j.modelUsage ?? {});
  if (!per.length) {
    const u = j.usage ?? {};
    const tokens = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
    return { tokens, dollars: dollars(tokens, fallbackModel) };
  }
  let tokens = emptyTokens();
  let usd = 0;
  for (const [model, u] of per) {
    const t = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadInputTokens ?? 0, cacheWrite: u.cacheCreationInputTokens ?? 0 };
    tokens = addTokens(tokens, t);
    usd += dollars(t, model);
  }
  return { tokens, dollars: usd };
}

/** One tokens line from log.jsonl: { src: "acp", event: "tokens", input, output, cacheRead, cacheWrite, agent }. */
export type LogLine = { src?: string; event?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; agent?: string; role?: string; sessionId?: string; raw?: unknown };

/**
 * Tokens and dollars from Ratchet's log. Every role counts: orchestrator, spec agent, worker and reviewers. The model
 * is the bench model, since every role is set to it. A line that isn't JSON is skipped.
 */
export function ratchetUsage(logText: string, model: string): { tokens: Tokens; dollars: number } {
  let tokens = emptyTokens();
  for (const line of logText.split("\n")) {
    if (!line.includes('"tokens"')) continue;
    let l: LogLine;
    try { l = JSON.parse(line); } catch { continue; }
    if (l.src !== "acp" || l.event !== "tokens") continue;
    tokens = addTokens(tokens, { input: l.input ?? 0, output: l.output ?? 0, cacheRead: l.cacheRead ?? 0, cacheWrite: l.cacheWrite ?? 0 });
  }
  return { tokens, dollars: dollars(tokens, model) };
}
