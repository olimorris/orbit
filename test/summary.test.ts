import { expect, test } from "bun:test";
import { gather, renderSummary, reviewOrder, short, type Ready } from "../src/commands/summary.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { recordMerge } from "../src/merge/record.ts";
import { tempDir } from "./temp.ts";

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  stage: "review",
  status: "done",
  owned: [],
  pr: `https://x/pull/${id.slice(1)}`,
  ...extra,
});
const ready = (id: string, risk: Ready["risk"], size: number, extra: Partial<Ready> = {}): Ready => ({
  task: task(id),
  risk,
  size,
  ...extra,
});

test("smallest risk and size first, a stacked PR right after its parent, even when it ranks higher", () => {
  const order = reviewOrder([
    ready("T1", "high", 5),
    ready("T2", "low", 90),
    ready("T3", "low", 10),
    ready("T4", "low", 1, { stackedOn: "T1" }),
  ]);
  expect(order.map((r) => r.task.id)).toEqual(["T1", "T4", "T3", "T2"]);
});

test("a PR with no review or size sorts as medium risk, by size within it", () => {
  expect(
    reviewOrder([ready("T1", undefined, 1), ready("T2", "medium", 5), ready("T3", "low", 50)]).map((r) => r.task.id),
  ).toEqual(["T3", "T1", "T2"]);
});

test("short counts tokens in k and M", () => {
  expect([short(950), short(1500), short(48_000), short(2_300_000)]).toEqual(["950", "1.5k", "48k", "2.3M"]);
});

const tokens = (input: number, cacheRead = 0) => ({ input, output: 100, cacheRead, cacheWrite: 0 });
const input = () => ({
  ready: [
    ready("T2", "low", 12, { task: task("T2", { tokens: { build: tokens(4000, 90_000), review: tokens(900) } }) }),
  ],
  blocked: [task("T3", { status: "blocked", pr: undefined, note: "needs src/b.ts, which it doesn't own" })],
  waiting: [task("T4", { status: "needs-you", pr: undefined, note: "spec waiting for you" })],
  running: [task("T5", { status: "working", stage: "build", pr: undefined })],
  tasks: [task("T2", { tokens: { build: tokens(4000, 90_000), review: tokens(900) } })],
});

test("the summary lists PRs, what's blocked and why, what waits on you and tokens with cache reads apart", () => {
  const text = renderSummary(input());
  expect(text).toContain("1 PR to review, 1 blocked, 1 waiting on you, 1 still going, 5.1k tokens.");
  expect(text).toContain("  1. T2 Task T2\n     https://x/pull/2\n     risk low, 12 lines changed");
  expect(text).toContain("Blocked\n  T3 Task T3: needs src/b.ts, which it doesn't own");
  expect(text).toContain("Waiting on you\n  T4 Task T4: spec waiting for you");
  expect(text).toContain("T2 5.1k (+90k cache reads)  build 4.1k, review 1k");
  expect(text).toContain("Run 5.1k (+90k cache reads, not counted)");
});

test("a task's tokens are listed in the order of its stages, its own or the workflow's", () => {
  const used = { review: tokens(900), build: tokens(900), plan: tokens(900), spec: tokens(900) };
  const stages = (...names: string[]) =>
    names.map((name) => ({
      kind: "report" as const,
      name,
      agent: "claude" as const,
      checks: [],
      advance: "auto" as const,
    }));
  const text = renderSummary({
    ...input(),
    tasks: [
      task("T1", { tokens: used, lifecycle: stages("spec", "plan", "build", "review") }),
      task("T2", { tokens: used }),
    ],
    workflow: { lifecycle: stages("spec", "build", "review") },
  });
  expect(text).toContain("spec 1k, plan 1k, build 1k, review 1k");
  expect(text).toContain("spec 1k, build 1k, review 1k, plan 1k");
});

test("no colour unless asked, and an empty run still reads", () => {
  expect(renderSummary(input())).not.toContain("\x1b");
  expect(renderSummary(input(), { colour: true })).toContain("\x1b[1mBlocked\x1b[0m");
  const empty = renderSummary({ ready: [], blocked: [], waiting: [], running: [], tasks: [] });
  expect(empty).toContain("Nothing is ready yet.");
  expect(empty).toContain("None recorded.");
});

test("gather sorts saved tasks into ready, blocked, waiting and running, and skips dropped", async () => {
  const repo = tempDir();
  const store = new TaskStore(repo);
  await store.save(task("T1"));
  await store.write(
    "T1",
    "review.json",
    JSON.stringify([{ reviewer: "a", verdict: "approve", risk: "medium", summary: "", findings: [] }]),
  );
  await store.save(task("T2", { status: "blocked", pr: undefined }));
  await store.save(task("T3", { status: "needs-you", pr: undefined }));
  await store.save(task("T4", { status: "queued", pr: undefined }));
  await store.save(task("T5", { status: "dropped" }));
  await store.save(task("T6", { prBase: "orbit/t1", branch: "orbit/t6" }));
  await store.save({ ...task("T1"), branch: "orbit/t1" });
  const s = await gather(repo, store);
  expect(s.ready.map((r) => [r.task.id, r.risk, r.stackedOn])).toEqual([
    ["T1", "medium", undefined],
    ["T6", undefined, "T1"],
  ]);
  expect([s.blocked, s.waiting, s.running].map((l) => l.map((t) => t.id))).toEqual([["T2"], ["T3"], ["T4"]]);
});

test("a PR Orbit merged is listed as merged, not as one to review", async () => {
  const repo = tempDir();
  const store = new TaskStore(repo);
  await store.save(task("T1"));
  await store.save(task("T2"));
  recordMerge(repo, { task: "T1", pr: "https://x/pull/1", sha: "abc", by: "gate" });
  const s = await gather(repo, store);
  expect(s.ready.map((r) => r.task.id)).toEqual(["T2"]);
  const text = renderSummary(s);
  expect(text).toContain("1 PR to review, 1 merged,");
  expect(text).toContain("Merged\n  T1 Task T1: https://x/pull/1 (by the merge gate)");
});

test("the orchestrator is its own row, counted in the run total and its cache reads in the run's", () => {
  const text = renderSummary({
    ...input(),
    orchestrator: { input: 2000, output: 900, cacheRead: 40_000, cacheWrite: 100 },
  });
  expect(text).toContain("8.1k tokens");
  expect(text).toContain("  Orchestrator 3k (+40k cache reads)");
  expect(text.indexOf("Orchestrator 3k")).toBeGreaterThan(text.indexOf("T2 5.1k"));
  expect(text).toContain("Run 8.1k (+130k cache reads, not counted)");
  expect(text).not.toContain("aren't saved");
  expect(
    renderSummary({ ...input(), orchestrator: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
  ).not.toContain("Orchestrator 0");
});

test("the summary lists decisions made for you, and leaves the heading out when there are none", () => {
  const base = { ready: [], blocked: [], waiting: [], running: [], tasks: [] };
  const text = renderSummary({
    ...base,
    decided: [{ task: task("T3"), decision: "Approved the spec", reason: "routine job" }],
  });
  expect(text).toContain("Decided for you\n  T3 Task T3: Approved the spec. Reason: routine job");
  expect(renderSummary({ ...base, decided: [] })).not.toContain("Decided for you");
  expect(renderSummary(base)).not.toContain("Decided for you");
});

test("gather reads saved decided events back", async () => {
  const repo = tempDir();
  const store = new TaskStore(repo);
  await store.save(task("T1", { status: "working", stage: "build", pr: undefined }));
  await store.event("T1", { type: "choice", move: "waive", text: "x" });
  await store.event("T1", { type: "decided", move: "waive", decision: 'Waived "a"', reason: "why" });
  const s = await gather(repo, store);
  expect(s.decided).toMatchObject([{ decision: 'Waived "a"', reason: "why" }]);
  expect(s.decided![0]!.task.id).toBe("T1");
});
