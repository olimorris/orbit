import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { answerFor, FIXED_REPLY } from "../bench/answers.ts";
import { atPrStep } from "../bench/ratchet-arm.ts";
import { claudeArgs } from "../bench/claude-arm.ts";
import { BENCH } from "../bench/config.ts";
import { dollars, PRICES, priceOf, tokenCap } from "../bench/pricing.ts";
import { formatReport, summarize } from "../bench/report.ts";
import { ratchetFiles } from "../bench/repo.ts";
import { claudeUsage, ratchetUsage, type RunResult } from "../bench/result.ts";
import { assertLocalRemotes, assertRunDir, ROOT } from "../bench/run-env.ts";
import { isResolved, parseBunTest, scoreOutput, testFiles } from "../bench/score.ts";
import { loadTasks, validateTasks } from "../bench/tasks.ts";

// Nothing here calls a model or touches the network.

test("dollars price input, output, cache reads and cache writes each on their own row", () => {
  const p = PRICES.opus!;
  expect(p.cacheRead).toBeLessThan(p.input);
  expect(dollars({ input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }, "opus")).toBeCloseTo(p.input);
  expect(dollars({ input: 0, output: 1e6, cacheRead: 0, cacheWrite: 0 }, "opus")).toBeCloseTo(p.output);
  expect(dollars({ input: 0, output: 0, cacheRead: 1e6, cacheWrite: 0 }, "opus")).toBeCloseTo(p.cacheRead);
  expect(dollars({ input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 }, "opus")).toBeCloseTo(p.cacheWrite);
  // The same tokens cost less when they're cache reads.
  expect(dollars({ input: 0, output: 0, cacheRead: 1e6, cacheWrite: 0 })).toBeLessThan(dollars({ input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }));
});

test("a full model id finds its price row, and an unknown model throws", () => {
  expect(priceOf("claude-opus-5-5")).toBe(PRICES.opus!);
  expect(priceOf("claude-haiku-5-5")).toBe(PRICES.haiku!);
  expect(() => priceOf("gpt-9")).toThrow("No price for model");
});

test("the token cap is the dollar cap at the input price, which counts no cache reads", () => {
  expect(tokenCap(5, "opus")).toBe(Math.floor((5 * 1e6) / PRICES.opus!.input));
  expect(tokenCap(10, "opus")).toBe(2 * tokenCap(5, "opus"));
});

test("claude's JSON is priced per model from the table, helper models included", () => {
  const j = {
    usage: { input_tokens: 2, output_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 },
    modelUsage: {
      "claude-opus-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 1000, cacheCreationInputTokens: 100 },
      "claude-haiku-5-5": { inputTokens: 1000, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    },
  };
  const u = claudeUsage(j, "opus");
  expect(u.tokens).toEqual({ input: 1002, output: 14, cacheRead: 1000, cacheWrite: 100 });
  expect(u.dollars).toBeCloseTo(dollars({ input: 2, output: 4, cacheRead: 1000, cacheWrite: 100 }, "opus") + dollars({ input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 }, "haiku"), 10);
  // Without modelUsage, usage is priced as the fallback model.
  expect(claudeUsage({ usage: j.usage }, "opus").tokens).toEqual({ input: 2, output: 4, cacheRead: 1000, cacheWrite: 100 });
});

test("ratchet's log is summed over every role's tokens lines, and other lines are skipped", () => {
  const line = (o: object) => JSON.stringify({ ts: "x", ...o });
  const log = [
    line({ src: "acp", event: "tokens", role: "orchestrator", input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }),
    line({ src: "acp", event: "tokens", role: "worker", input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }),
    line({ src: "engine", event: "launch" }),
    line({ src: "acp", event: "prompt", text: 'mentions "tokens"' }),
    "not json {\"tokens\"",
    "",
  ].join("\n");
  const u = ratchetUsage(log, "opus");
  expect(u.tokens).toEqual({ input: 11, output: 7, cacheRead: 103, cacheWrite: 24 });
  expect(u.dollars).toBeCloseTo(dollars(u.tokens, "opus"), 10);
});

test("the same tokens cost the same in both arms", () => {
  const tokens = { input: 50, output: 60, cacheRead: 7000, cacheWrite: 800 };
  const fromClaude = claudeUsage({ modelUsage: { "claude-opus-5-5": { inputTokens: 50, outputTokens: 60, cacheReadInputTokens: 7000, cacheCreationInputTokens: 800 } } }, "opus");
  const fromRatchet = ratchetUsage(JSON.stringify({ src: "acp", event: "tokens", ...tokens }), "opus");
  expect(fromClaude.dollars).toBeCloseTo(fromRatchet.dollars, 10);
});

test("bun test's summary is read, and a task is resolved only on a clean pass of at least one test", () => {
  expect(parseBunTest("\n 12 pass\n 0 fail\n 30 expect() calls\nRan 12 tests across 1 file.")).toEqual({ pass: 12, fail: 0 });
  expect(parseBunTest("\n 3 pass\n 2 fail\n")).toEqual({ pass: 3, fail: 2 });
  expect(parseBunTest("error: Cannot find module")).toEqual({ pass: 0, fail: 0 });
  expect(isResolved(0, 5, 0)).toBe(true);
  expect(isResolved(1, 5, 0)).toBe(false);
  expect(isResolved(0, 5, 1)).toBe(false);
  expect(isResolved(0, 0, 0)).toBe(false);
  expect(scoreOutput(0, " 4 pass\n 0 fail\n").resolved).toBe(true);
  expect(scoreOutput(1, " 4 pass\n 1 fail\n").resolved).toBe(false);
});

test("only test files go to bun test, and helpers like preload are copied but not run", () => {
  expect(testFiles({ tests: ["test/engine.test.ts", "test/preload.ts", "test/tui.test.tsx"] })).toEqual(["test/engine.test.ts", "test/tui.test.tsx"]);
});

const result = (o: Partial<RunResult>): RunResult => ({
  runId: "r", task: "a", arm: "claude", repeat: 1, resolved: true, tokens: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 50 }, dollars: 1, wallClockSec: 60,
  interventions: 0, exit: "done", hiddenTests: { pass: 1, fail: 0, code: 0, output: "" }, model: "opus", startedAt: "x", ...o,
});

test("the report sums each arm, counts failed runs' cost, and gives dollars per resolved task", () => {
  const rs = [
    result({ arm: "claude", resolved: true, dollars: 1, wallClockSec: 60 }),
    result({ arm: "claude", resolved: false, dollars: 3, wallClockSec: 120 }),
    result({ arm: "ratchet", resolved: true, dollars: 4, wallClockSec: 600, interventions: 2 }),
    result({ arm: "ratchet", resolved: true, dollars: 2, wallClockSec: 300, interventions: 1 }),
  ];
  const c = summarize(rs, "claude");
  expect(c).toMatchObject({ runs: 2, resolved: 1, rate: 0.5, dollarsTotal: 4, dollarsMean: 2, wallTotalSec: 180, wallMeanSec: 90, tokensTotal: 2400, tokensMean: 1200, interventionsTotal: 0 });
  expect(c.dollarsPerResolved).toBe(4);
  const r = summarize(rs, "ratchet");
  expect(r).toMatchObject({ runs: 2, resolved: 2, rate: 1, dollarsTotal: 6, interventionsTotal: 3, interventionsMean: 1.5 });
  expect(r.dollarsPerResolved).toBe(3);
  const text = formatReport(rs);
  expect(text).toContain("DOLLARS PER RESOLVED TASK");
  expect(text).toContain("$4.00");
  expect(text).toContain("$3.00");
  expect(text).toContain("1/2 (50%)");
});

test("an arm that resolved nothing has no dollars per resolved task, and an arm with no runs sums to zero", () => {
  const rs = [result({ arm: "claude", resolved: false, dollars: 2 })];
  expect(summarize(rs, "claude").dollarsPerResolved).toBeNull();
  expect(formatReport(rs)).toContain("n/a");
  expect(summarize(rs, "ratchet")).toMatchObject({ runs: 0, rate: 0, dollarsTotal: 0, dollarsPerResolved: null });
  expect(formatReport([])).toBe("No results.");
});

test("a waiting message gets the first forward choice, never a reject, and a question gets the fixed reply", () => {
  expect(answerFor({ choices: ["approve", "reject"] })).toEqual({ type: "decide", choice: "approve" });
  expect(answerFor({ choices: ["reject", "retry", "drop"] })).toEqual({ type: "decide", choice: "retry" });
  expect(answerFor({ choices: ["open PR anyway", "stop"] })).toEqual({ type: "decide", choice: "open PR anyway" });
  expect(answerFor({ choices: ["reject", "drop"] })).toEqual({ type: "reply", text: FIXED_REPLY });
  expect(answerFor({ choices: [] })).toEqual({ type: "reply", text: FIXED_REPLY });
});

test("a run folder must be new, under the temp folder, and not Ratchet's repo or the manual-test repo", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bench-test-"));
  expect(assertRunDir(join(tmp, "fresh"), { tmp })).toContain("fresh");
  expect(() => assertRunDir(ROOT, { tmp })).toThrow("Ratchet's own repo");
  expect(() => assertRunDir(join(ROOT, "x"), { tmp: ROOT })).toThrow("Ratchet's own repo");
  const testDir = join(tmp, "manual");
  mkdirSync(testDir);
  expect(() => assertRunDir(testDir, { tmp, testDir })).toThrow("RATCHET_TEST_DIR");
  expect(() => assertRunDir(join(testDir, "inside"), { tmp, testDir })).toThrow("RATCHET_TEST_DIR");
  expect(() => assertRunDir(join(tmp, "..", "outside-" + Math.random()), { tmp })).toThrow("under the temp folder");
  expect(() => assertRunDir(testDir, { tmp, testDir: join(tmp, "elsewhere") })).toThrow("already exists");
});

test("a run's remotes must be local paths inside its folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-test-"));
  expect(() => assertLocalRemotes(dir, [join(dir, "r.origin.git")])).not.toThrow();
  expect(() => assertLocalRemotes(dir, ["https://github.com/o/r.git"])).toThrow("isn't a local path");
  expect(() => assertLocalRemotes(dir, ["git@github.com:o/r.git"])).toThrow("isn't a local path");
  expect(() => assertLocalRemotes(dir, ["/somewhere/else.git"])).toThrow("isn't a local path");
});

test("both arms read model, effort and budget from the one bench config", () => {
  const args = claudeArgs("do it");
  expect(args).toContain(BENCH.model);
  expect(args[args.indexOf("--max-budget-usd") + 1]).toBe(String(BENCH.budgetUsd));
  expect(args).toContain("json");
  expect(args[2]).toBe("do it");
  const { workflow, config } = ratchetFiles();
  const c = JSON.parse(config);
  expect(c.orchestrator.model).toBe(BENCH.model);
  expect(c.autonomy).toBe("hands-off");
  expect(c.budget.task).toBe(tokenCap(BENCH.budgetUsd, BENCH.model));
  const w = parse(workflow);
  expect(w.stages.spec.model).toBe(BENCH.model);
  expect(w.stages.build.implement.model).toBe(BENCH.model);
  expect(w.stages.review.reviewers.every((r: { model: string }) => r.model === BENCH.model)).toBe(true);
  // The default lifecycle: nothing replaces it.
  expect(w.lifecycle).toBeUndefined();
  expect(w.lifecycles).toBeUndefined();
  expect(w.defaultLifecycle).toBeUndefined();
});

test("bench/tasks.json lists exactly 10 runnable tasks with full shas, one-line prompts and test paths", async () => {
  const tasks = await loadTasks();
  expect(tasks).toHaveLength(10);
  for (const t of tasks) expect(testFiles(t).length).toBeGreaterThan(0);
  expect(new Set(tasks.map((t) => t.pr)).size).toBe(10);
});

test("a task list with a bad entry is refused", () => {
  const ok = { id: "a", pr: 1, parent: "a".repeat(40), merge: "b".repeat(40), prompt: "Do a thing.", tests: ["test/a.test.ts"], why: "Because." };
  expect(validateTasks([ok], 1)).toHaveLength(1);
  expect(() => validateTasks([ok], 2)).toThrow("not 2");
  expect(() => validateTasks([{ ...ok, parent: "abc" }], 1)).toThrow("full shas");
  expect(() => validateTasks([{ ...ok, prompt: "two\nlines" }], 1)).toThrow("one line");
  expect(() => validateTasks([{ ...ok, tests: [] }], 1)).toThrow("tests");
  expect(() => validateTasks([{ ...ok, tests: ["src/a.ts"] }], 1)).toThrow("under test/");
  expect(() => validateTasks([ok, ok], 2)).toThrow("duplicate");
});

test("a task blocked at merge because the PR couldn't open is the end of a ratchet run, not a question", () => {
  const note = "Couldn't open a PR. gh pr create failed: none of the git remotes point to a known GitHub host.";
  expect(atPrStep([{ stage: "merge", status: "blocked", note }])).toBe(true);
  expect(atPrStep([{ stage: "build", status: "blocked", note }])).toBe(false);
  expect(atPrStep([{ stage: "merge", status: "blocked", note: "Merge conflict" }])).toBe(false);
  expect(atPrStep([{ stage: "merge", status: "working" }])).toBe(false);
});
