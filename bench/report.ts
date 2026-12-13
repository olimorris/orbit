import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ARMS, type Arm } from "./config.ts";
import { totalTokens } from "./pricing.ts";
import type { RunResult } from "./result.ts";

export type ArmSummary = {
  arm: Arm;
  runs: number;
  resolved: number;
  /** resolved / runs, 0 to 1. */
  rate: number;
  tokensTotal: number;
  tokensMean: number;
  dollarsTotal: number;
  dollarsMean: number;
  wallTotalSec: number;
  wallMeanSec: number;
  interventionsTotal: number;
  interventionsMean: number;
  /** The headline: all dollars spent on this arm, divided by the tasks it resolved. Null when it resolved none. */
  dollarsPerResolved: number | null;
};

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** One arm's sums and means over its runs. Every run counts, resolved or not: a failed run still cost money. */
export function summarize(results: RunResult[], arm: Arm): ArmSummary {
  const rs = results.filter((r) => r.arm === arm);
  const n = rs.length;
  const resolved = rs.filter((r) => r.resolved).length;
  const tokens = sum(rs.map((r) => totalTokens(r.tokens)));
  const usd = sum(rs.map((r) => r.dollars));
  const wall = sum(rs.map((r) => r.wallClockSec));
  const touches = sum(rs.map((r) => r.interventions));
  const mean = (x: number) => (n ? x / n : 0);
  return { arm, runs: n, resolved, rate: mean(resolved), tokensTotal: tokens, tokensMean: mean(tokens), dollarsTotal: usd, dollarsMean: mean(usd), wallTotalSec: wall, wallMeanSec: mean(wall), interventionsTotal: touches, interventionsMean: mean(touches), dollarsPerResolved: resolved ? usd / resolved : null };
}

const money = (x: number) => "$" + x.toFixed(2);
const count = (x: number) => (x >= 1e6 ? (x / 1e6).toFixed(2) + "M" : x >= 1e3 ? (x / 1e3).toFixed(0) + "k" : String(Math.round(x)));
const mins = (sec: number) => (sec / 60).toFixed(1) + "m";

/** The report as plain text: one column per arm. */
export function formatReport(results: RunResult[], arms: readonly Arm[] = ARMS): string {
  if (!results.length) return "No results.";
  const s = arms.map((a) => summarize(results, a));
  const rows: [string, (x: ArmSummary) => string][] = [
    ["runs", (x) => String(x.runs)],
    ["resolved", (x) => `${x.resolved}/${x.runs} (${Math.round(x.rate * 100)}%)`],
    ["tokens, total", (x) => count(x.tokensTotal)],
    ["tokens, mean per run", (x) => count(x.tokensMean)],
    ["dollars, total", (x) => money(x.dollarsTotal)],
    ["dollars, mean per run", (x) => money(x.dollarsMean)],
    ["wall clock, total", (x) => mins(x.wallTotalSec)],
    ["wall clock, mean per run", (x) => mins(x.wallMeanSec)],
    ["human interventions, total", (x) => String(x.interventionsTotal)],
    ["human interventions, mean", (x) => x.interventionsMean.toFixed(2)],
    ["DOLLARS PER RESOLVED TASK", (x) => (x.dollarsPerResolved === null ? "n/a (none resolved)" : money(x.dollarsPerResolved))],
  ];
  const w0 = Math.max(...rows.map(([l]) => l.length));
  const w = s.map((x, i) => Math.max(arms[i]!.length, ...rows.map(([, f]) => f(x).length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(w0) : c.padStart(w[i - 1]!))).join("  ");
  return [line(["", ...arms]), ...rows.map(([l, f]) => line([l, ...s.map(f)]))].join("\n");
}

/** Per-task resolved counts, so arms can be compared task by task. */
export function byTask(results: RunResult[], arms: readonly Arm[] = ARMS): string {
  const tasks = [...new Set(results.map((r) => r.task))].sort();
  const cell = (t: string, a: Arm) => { const rs = results.filter((r) => r.task === t && r.arm === a); return rs.length ? `${rs.filter((r) => r.resolved).length}/${rs.length}` : "-"; };
  const w = Math.max(4, ...tasks.map((t) => t.length));
  return [["task".padEnd(w), ...arms.map((a) => a.padStart(8))].join("  "), ...tasks.map((t) => [t.padEnd(w), ...arms.map((a) => cell(t, a).padStart(8))].join("  "))].join("\n");
}

/** Reads every run's JSON from a results folder. */
export async function loadResults(dir: string): Promise<RunResult[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => (await Bun.file(join(dir, f)).json()) as RunResult));
}

/** The newest run folder under bench/results, by name (run ids sort by time). */
export async function latestRun(root: string): Promise<string | undefined> {
  const names = (await readdir(root).catch(() => [] as string[])).filter((n) => !n.startsWith(".")).sort();
  return names.length ? join(root, names[names.length - 1]!) : undefined;
}
