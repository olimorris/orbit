import { existsSync } from "node:fs";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attemptMerge, type AttemptInput } from "../src/merge/deliver.ts";
import type { Forge, PrState, PrView } from "../src/merge/forge.ts";
import { checksOf, ghForge } from "../src/merge/forge.ts";
import { changedSource, syncBase } from "../src/merge/sync.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import { halt } from "../src/halt/state.ts";
import { mergesFile, recordMerge, runMerges } from "../src/merge/record.ts";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import * as git from "../src/tasks/git.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { callTool, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = tempDir("orbit-merge-");
  dirs.push(d);
  return d;
};

/** A forge that records what Orbit asks of it. */
function fakeForge(view: Partial<PrView> = {}, o: { mergeError?: string; views?: PrView[] } = {}) {
  const calls: string[] = [];
  const base: PrView = { state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "pass" }], ...view };
  let n = 0;
  const forge: Forge = {
    async open(_c, branch, title) {
      calls.push("open " + branch + " " + title);
      return "https://example.test/pr/1";
    },
    async view() {
      calls.push("view");
      return o.views ? o.views[Math.min(n++, o.views.length - 1)] : base;
    },
    async required() {
      calls.push("required");
      return ["ci"];
    },
    async merge(_c, pr, sha) {
      calls.push(`merge ${pr} ${sha}`);
      return o.mergeError;
    },
    async close(_c, pr) {
      calls.push("close " + pr);
      return undefined;
    },
  };
  return { forge, calls };
}

const input = (repo: string, forge: Forge, over: Partial<AttemptInput> = {}): AttemptInput => ({
  repo,
  task: "T1",
  pr: "https://example.test/pr/1",
  merge: { ...defaultMerge, maxRisk: "medium" },
  forge,
  risk: "low",
  reviewed: true,
  changes: async () => [{ file: "a.ts", lines: 5 }],
  runStart: 0,
  wait: { total: 0, every: 1 },
  ...over,
});

test("the gate merges a passing PR with the head it checked, and records it", async () => {
  const repo = await tmp();
  const f = fakeForge();
  expect(await attemptMerge(input(repo, f.forge))).toEqual({ merged: true, sha: "abc123", base: "main" });
  expect(f.calls).toContain("merge https://example.test/pr/1 abc123");
  const lines = (await Bun.file(mergesFile(repo)).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(lines).toMatchObject([{ task: "T1", pr: "https://example.test/pr/1", sha: "abc123", by: "gate" }]);
});

test("withoutReview lets a PR with no review stage merge, and a review stage still holds it", async () => {
  const repo = await tmp();
  const merge = { ...defaultMerge, maxRisk: "medium" as const, withoutReview: true };
  const f = fakeForge();
  expect(
    await attemptMerge(input(repo, f.forge, { merge, reviewed: false, risk: undefined, hasReviewStage: false })),
  ).toEqual({ merged: true, sha: "abc123", base: "main" });
  expect(f.calls).toContain("merge https://example.test/pr/1 abc123");
  const g = fakeForge();
  expect(await attemptMerge(input(repo, g.forge, { merge, reviewed: false, hasReviewStage: true }))).toMatchObject({
    merged: false,
    reasons: [{ why: "no-review" }],
  });
  const h = fakeForge();
  expect(
    await attemptMerge(
      input(repo, h.forge, { merge: { ...merge, withoutReview: false }, reviewed: false, hasReviewStage: false }),
    ),
  ).toMatchObject({ merged: false, reasons: [{ why: "no-review" }] });
});

test("maxRisk none holds without asking GitHub for anything but the PR", async () => {
  const repo = await tmp();
  const f = fakeForge();
  const r = await attemptMerge(input(repo, f.forge, { merge: defaultMerge }));
  expect(r).toMatchObject({ merged: false, reasons: [{ why: "user-merges" }] });
  expect(f.calls).toEqual(["view"]);
});

test("a PR above maxRisk, or with a failing check, is held and never merged", async () => {
  const repo = await tmp();
  const high = fakeForge();
  expect(await attemptMerge(input(repo, high.forge, { risk: "high" }))).toMatchObject({
    merged: false,
    reasons: [{ why: "max-risk" }],
  });
  const red = fakeForge({ checks: [{ name: "ci", state: "fail" }] });
  expect(await attemptMerge(input(repo, red.forge))).toMatchObject({
    merged: false,
    reasons: [{ why: "failed-checks" }],
  });
  expect([...high.calls, ...red.calls].some((c) => c.startsWith("merge"))).toBe(false);
});

test("pending checks get waited for, then the PR merges", async () => {
  const repo = await tmp();
  const pending: PrView = { state: "OPEN", sha: "s1", checks: [{ name: "ci", state: "pending" }] };
  const done: PrView = { ...pending, checks: [{ name: "ci", state: "pass" }] };
  const f = fakeForge({}, { views: [pending, pending, done] });
  let slept = 0;
  expect(
    await attemptMerge(
      input(repo, f.forge, {
        base: "main",
        wait: { total: 60_000, every: 1000 },
        sleep: async () => {
          slept++;
        },
      }),
    ),
  ).toEqual({ merged: true, sha: "s1", base: "main" });
  expect(slept).toBe(2);
});

test("checks that never finish hold the PR once the wait is up", async () => {
  const repo = await tmp();
  const f = fakeForge({ checks: [{ name: "ci", state: "pending" }] });
  expect(
    await attemptMerge(input(repo, f.forge, { wait: { total: 2000, every: 1000 }, sleep: async () => {} })),
  ).toMatchObject({ merged: false, reasons: [{ why: "pending-checks" }] });
});

test("a conflicting PR isn't waited on, and the error names the conflict", async () => {
  const repo = await tmp();
  const f = fakeForge({ mergeable: "CONFLICTING", checks: [] });
  let slept = 0;
  for (const byUser of [false, true]) {
    expect(
      await attemptMerge(
        input(repo, f.forge, {
          byUser,
          wait: { total: 60_000, every: 1000 },
          sleep: async () => {
            slept++;
          },
        }),
      ),
    ).toEqual({ error: "The PR conflicts with main, so GitHub can't merge it.", conflict: { base: "main" } });
  }
  expect(slept).toBe(0);
  expect(f.calls).toEqual(["view", "view"]);
});

test("with no base from GitHub or the caller, the repo's default branch is used", async () => {
  const repo = await tmp();
  await $`git init -q && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk`.cwd(repo).quiet();
  const asked: string[] = [];
  const f = fakeForge({ base: undefined });
  const forge: Forge = {
    ...f.forge,
    required: async (_, base) => {
      asked.push(base);
      return ["ci"];
    },
  };
  for (const byUser of [false, true]) {
    expect(await attemptMerge(input(repo, forge, { byUser, head: "abc123" }))).toMatchObject({
      merged: true,
      base: "trunk",
    });
  }
  expect(asked).toEqual(["trunk", "trunk"]);
  const stuck = fakeForge({ base: undefined, mergeable: "CONFLICTING" });
  expect(await attemptMerge(input(repo, stuck.forge))).toEqual({
    error: "The PR conflicts with trunk, so GitHub can't merge it.",
    conflict: { base: "trunk" },
  });
});

test("the cooldown counts the gate's own merges, not yours, and only since the run began", async () => {
  const repo = await tmp();
  recordMerge(repo, { task: "T0", pr: "p0", sha: "s", by: "gate" }, 1000);
  recordMerge(repo, { task: "T9", pr: "p9", sha: "s", by: "user" }, 3000);
  expect(runMerges(repo, 0)).toEqual([1000]);
  expect(runMerges(repo, 2000)).toEqual([]);
  const f = fakeForge();
  const m = { ...defaultMerge, maxRisk: "high" as const, cooldown: 5 };
  expect(await attemptMerge(input(repo, f.forge, { merge: m, now: () => 2000 }))).toMatchObject({
    merged: false,
    reasons: [{ why: "cooldown" }],
  });
  expect(await attemptMerge(input(repo, f.forge, { merge: m, runStart: 5000, now: () => 6000 }))).toMatchObject({
    merged: true,
  });
});

test("a damaged merges.jsonl holds the PR", async () => {
  const repo = await tmp();
  await Bun.write(mergesFile(repo), "not json\n");
  expect(runMerges(repo, 0)).toBeUndefined();
  expect(await attemptMerge(input(repo, fakeForge().forge))).toMatchObject({
    merged: false,
    reasons: [{ why: "merges-unreadable" }],
  });
});

test("a halt stops every merge, even one you approved", async () => {
  const repo = await tmp();
  halt(repo);
  const f = fakeForge();
  expect(await attemptMerge(input(repo, f.forge))).toMatchObject({ merged: false, reasons: [{ why: "halted" }] });
  expect(await attemptMerge(input(repo, f.forge, { byUser: true }))).toMatchObject({
    merged: false,
    reasons: [{ why: "halted" }],
  });
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("approving a held PR merges it without the gate, and records who", async () => {
  const repo = await tmp();
  const f = fakeForge();
  expect(await attemptMerge(input(repo, f.forge, { merge: defaultMerge, byUser: true }))).toEqual({
    merged: true,
    sha: "abc123",
    base: "main",
  });
  expect(JSON.parse((await Bun.file(mergesFile(repo)).text()).trim()).by).toBe("user");
});

test("a merge GitHub refuses, a closed PR and an unreadable PR come back as errors", async () => {
  const repo = await tmp();
  expect(await attemptMerge(input(repo, fakeForge({}, { mergeError: "head moved" }).forge))).toEqual({
    error: "head moved",
  });
  const closed = fakeForge({ state: "CLOSED" });
  expect(await attemptMerge(input(repo, closed.forge))).toHaveProperty("error");
  expect(closed.calls.some((c) => c.startsWith("merge"))).toBe(false);
  // Merged outside Orbit: its own result, with the PR's sha and base. No merge call, no record.
  const outside = fakeForge({ state: "MERGED" });
  expect(await attemptMerge(input(repo, outside.forge))).toEqual({
    merged: true,
    outside: true,
    sha: "abc123",
    base: "main",
  });
  expect(outside.calls.some((c) => c.startsWith("merge"))).toBe(false);
  expect(existsSync(mergesFile(repo))).toBe(false);
  const unreadable = fakeForge();
  const none: Forge = {
    ...unreadable.forge,
    async view() {
      unreadable.calls.push("view");
      return undefined;
    },
  };
  expect(await attemptMerge(input(repo, none))).toHaveProperty("error");
  expect(unreadable.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("a halt that lands while checks are pending stops the merge", async () => {
  const repo = await tmp();
  const pending: PrView = { state: "OPEN", sha: "s1", base: "main", checks: [{ name: "ci", state: "pending" }] };
  const done: PrView = { ...pending, checks: [{ name: "ci", state: "pass" }] };
  const f = fakeForge({}, { views: [pending, done] });
  const forge: Forge = {
    ...f.forge,
    async view(...a) {
      const v = await f.forge.view(...a);
      if (f.calls.length > 1) halt(repo);
      return v;
    },
  };
  const r = await attemptMerge(input(repo, forge, { wait: { total: 60_000, every: 1000 }, sleep: async () => {} }));
  expect(r).toMatchObject({ merged: false, reasons: [{ why: "halted" }] });
  expect(f.calls.filter((c) => c === "view").length).toBe(2);
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("it waits for GitHub to show the new head, then merges that head", async () => {
  const repo = await tmp();
  const v = (sha: string): PrView => ({ state: "OPEN", sha, base: "main", checks: [{ name: "ci", state: "pass" }] });
  const f = fakeForge({}, { views: [v("old"), v("old"), v("new")] });
  let slept = 0;
  const r = await attemptMerge(
    input(repo, f.forge, {
      head: "new",
      wait: { total: 60_000, every: 1000 },
      sleep: async () => {
        slept++;
      },
    }),
  );
  expect(r).toEqual({ merged: true, sha: "new", base: "main" });
  expect(slept).toBe(2);
  expect(f.calls.filter((c) => c.startsWith("merge"))).toEqual(["merge https://example.test/pr/1 new"]);
});

test("approving a held PR right after a push waits for its required checks", async () => {
  const repo = await tmp();
  const pending: PrView = { state: "OPEN", sha: "h1", base: "main", checks: [{ name: "ci", state: "pending" }] };
  const done: PrView = { ...pending, checks: [{ name: "ci", state: "pass" }] };
  const f = fakeForge({}, { views: [pending, pending, done] });
  let slept = 0;
  const r = await attemptMerge(
    input(repo, f.forge, {
      byUser: true,
      head: "h1",
      wait: { total: 60_000, every: 1000 },
      sleep: async () => {
        slept++;
      },
    }),
  );
  expect(r).toEqual({ merged: true, sha: "h1", base: "main" });
  expect(slept).toBe(2);
  expect(f.calls.filter((c) => c.startsWith("merge"))).toEqual(["merge https://example.test/pr/1 h1"]);
});

/** An open PR at h1 whose checks are in the given states. */
const viewAtH1 = (...checks: PrView["checks"]): PrView => ({ state: "OPEN", sha: "h1", base: "main", checks });

test("approving a held PR waits for a required check that's still running, with no push from Orbit", async () => {
  const pending = viewAtH1({ name: "ci", state: "pending" });
  const f = fakeForge({}, { views: [pending, pending, viewAtH1({ name: "ci", state: "pass" })] });
  let slept = 0;
  const r = await attemptMerge(
    input(await tmp(), f.forge, {
      byUser: true,
      wait: { total: 60_000, every: 1000 },
      sleep: async () => {
        slept++;
      },
    }),
  );
  expect(r).toEqual({ merged: true, sha: "h1", base: "main" });
  expect(slept).toBe(2);
});

test("approving a held PR waits for a required check GitHub lists only once the jobs it needs finish", async () => {
  const views = [
    viewAtH1({ name: "unit", state: "pending" }),
    viewAtH1({ name: "unit", state: "pass" }, { name: "ci", state: "pending" }),
    viewAtH1({ name: "unit", state: "pass" }, { name: "ci", state: "pass" }),
  ];
  const f = fakeForge({}, { views });
  let slept = 0;
  const r = await attemptMerge(
    input(await tmp(), f.forge, {
      byUser: true,
      wait: { total: 60_000, every: 1000 },
      sleep: async () => {
        expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
        slept++;
      },
    }),
  );
  expect(r).toEqual({ merged: true, sha: "h1", base: "main" });
  expect(slept).toBe(2);
});

test("an approved PR stops waiting for a missing required check once nothing else is running", async () => {
  const views = [viewAtH1({ name: "unit", state: "pending" }), viewAtH1({ name: "unit", state: "pass" })];
  const f = fakeForge({}, { views });
  let slept = 0;
  await attemptMerge(
    input(await tmp(), f.forge, {
      byUser: true,
      wait: { total: 60_000, every: 1000 },
      sleep: async () => {
        slept++;
      },
    }),
  );
  expect(slept).toBe(1);
  expect(f.calls).toContain("merge https://example.test/pr/1 h1");
});

const mergedAtOnce: [string, PrView["checks"]][] = [
  ["every required check has passed", [{ name: "ci", state: "pass" }]],
  ["a required check has failed", [{ name: "ci", state: "fail" }]],
  ["a required check never ran", []],
  [
    "only a check that isn't required is running",
    [
      { name: "ci", state: "pass" },
      { name: "slow", state: "pending" },
    ],
  ],
];
for (const [what, checks] of mergedAtOnce) {
  test(`approving a held PR Orbit didn't just push tries the merge at once when ${what}`, async () => {
    const f = fakeForge({}, { views: [viewAtH1(...checks)] });
    let slept = 0;
    await attemptMerge(
      input(await tmp(), f.forge, {
        byUser: true,
        wait: { total: 60_000, every: 1000 },
        sleep: async () => {
          slept++;
        },
      }),
    );
    expect(slept).toBe(0);
    expect(f.calls).toContain("merge https://example.test/pr/1 h1");
  });
}

test("an approved PR whose required check never finishes is tried once the wait is up", async () => {
  const mergeError = "the base branch policy prohibits the merge";
  const f = fakeForge({}, { views: [viewAtH1({ name: "ci", state: "pending" })], mergeError });
  let slept = 0;
  const r = await attemptMerge(
    input(await tmp(), f.forge, {
      byUser: true,
      wait: { total: 3000, every: 1000 },
      sleep: async () => {
        slept++;
      },
    }),
  );
  expect(r).toEqual({ error: mergeError });
  expect(slept).toBe(3);
});

test("a halt that lands while an approved PR waits for its checks stops the merge", async () => {
  const repo = await tmp();
  const views = [viewAtH1({ name: "ci", state: "pending" }), viewAtH1({ name: "ci", state: "pass" })];
  const f = fakeForge({}, { views });
  const r = await attemptMerge(
    input(repo, f.forge, {
      byUser: true,
      wait: { total: 60_000, every: 1000 },
      sleep: async () => void halt(repo),
    }),
  );
  expect(r).toMatchObject({ merged: false, reasons: [{ why: "halted" }] });
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

/** Runs `run` with a stand-in gh, which runs the given shell for a call that starts with `on`. Returns the answer and each gh call that starts with `keep`. */
async function withGh<T>(ready: string, run: (cwd: string) => Promise<T>, on = "pr ready", keep = "pr ") {
  const bin = await tmp();
  const path = process.env.PATH;
  await writeFile(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "$0.args"\ncase "$*" in "${on}"*) ${ready};; esac\n`);
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  try {
    const result = await run(bin);
    return {
      result,
      calls: (await Bun.file(join(bin, "gh.args")).text()).split("\n").filter((l) => l.startsWith(keep)),
    };
  } finally {
    process.env.PATH = path;
  }
}

test("ghForge marks a PR ready, takes one that isn't a draft as done, and says why GitHub refused", async () => {
  expect(await withGh("exit 0", (d) => ghForge.ready!(d, "7"))).toEqual({ result: undefined, calls: ["pr ready 7"] });
  expect(
    (await withGh("echo 'Pull request #7 is not a draft' >&2; exit 1", (d) => ghForge.ready!(d, "7"))).result,
  ).toBeUndefined();
  expect((await withGh("echo 'no permission' >&2; echo more >&2; exit 1", (d) => ghForge.ready!(d, "7"))).result).toBe(
    "no permission",
  );
});

/** What the stand-in gh answers, by what its arguments have in them. */
const ghAnswers = (answers: Record<string, string>) =>
  Object.entries(answers)
    .map(([args, shell]) => `case "$*" in *"${args}"*) ${shell};; esac`)
    .join("; ");

test("ghForge reads a branch's checks with the workflow run each GitHub Actions one is part of", async () => {
  const checkRuns = [
    {
      name: "ci",
      status: "completed",
      conclusion: "failure",
      details_url: "https://github.com/o/r/actions/runs/12/job/3",
    },
    { name: "app", status: "completed", conclusion: "success", details_url: "https://app.example.test/9" },
  ];
  const shell = ghAnswers({
    "/status": `echo '${JSON.stringify({ sha: "abc", statuses: [{ context: "old", state: "failure" }] })}'`,
    "/check-runs": `echo '${JSON.stringify({ check_runs: checkRuns })}'`,
  });
  const r = await withGh(shell, (d) => ghForge.branchChecks!(d, "main"), "api", "api");
  expect(r.result).toEqual({
    sha: "abc",
    checks: [
      { name: "ci", state: "fail", workflowRun: "12" },
      { name: "app", state: "pass" },
      { name: "old", state: "fail" },
    ],
  });
  expect(r.calls).toHaveLength(2);
});

const day = (n: number) => `2027-01-0${n}T00:00:00Z`;
/** A page of merged PRs: each one's number, when it merged and when it was last updated, as days of January. */
const mergedPage = (prs: [number, number, number][], next?: string, errors?: object[]) => {
  const nodes = prs.map(([number, mergedAt, updatedAt]) => ({
    number,
    mergedAt: day(mergedAt),
    updatedAt: day(updatedAt),
    headRefName: `b${number}`,
    labels: { nodes: [{ name: "bug" }] },
  }));
  const pullRequests = { pageInfo: { hasNextPage: !!next, endCursor: next ?? null }, nodes };
  return `echo '${JSON.stringify({ data: { repository: { pullRequests } }, errors })}'; exit ${errors ? 1 : 0}`;
};
const mergedSince = (first: string, second = "exit 1") =>
  withGh(
    `case "$*" in *after=next*) ${second};; *) ${first};; esac`,
    (d) => ghForge.mergedPulls!(d, "main", Date.parse(day(3))),
    "api",
    "api",
  );

test("ghForge reads every page of the PRs merged since a time, and stops at the first one last updated before it", async () => {
  // 1 merged before the time and was only updated since. 2 is on both pages, as one updated between them can be.
  const r = await mergedSince(
    mergedPage(
      [
        [1, 2, 9],
        [2, 6, 8],
      ],
      "next",
    ),
    mergedPage(
      [
        [2, 6, 8],
        [3, 4, 5],
        [4, 1, 2],
      ],
      "never read",
    ),
  );
  expect(r.result).toEqual([
    { number: 2, mergedAt: Date.parse(day(6)), head: "b2", labels: ["bug"] },
    { number: 3, mergedAt: Date.parse(day(4)), head: "b3", labels: ["bug"] },
  ]);
  expect(r.calls.filter((c) => c.includes("base=main"))).toHaveLength(2);
});

test("ghForge gives no merged PRs when it can read only some of them", async () => {
  const first = mergedPage([[2, 6, 8]], "next");
  expect((await mergedSince(first)).result).toBeUndefined();
  expect((await mergedSince(first, mergedPage([[3, 4, 5]], "next"))).result).toBeUndefined();
  expect((await mergedSince(mergedPage([[2, 6, 8]], undefined, [{ message: "timeout" }]))).result).toBeUndefined();
  expect((await mergedSince(mergedPage([[2, 6, 8]]).replace('"b2"', "null"))).result).toBeUndefined();
});

test("ghForge reads the commit a merged PR made on its base", async () => {
  const view = { state: "MERGED", headRefOid: "head1", mergeCommit: { oid: "merge1" }, statusCheckRollup: [] };
  const r = await withGh(`echo '${JSON.stringify(view)}'`, (d) => ghForge.view(d, "7"), "pr view");
  expect(r.result).toMatchObject({ state: "MERGED", sha: "head1", mergeCommit: "merge1" });
});

test("ghForge reruns the failed jobs of each workflow run once every run has ended", async () => {
  const completed = `echo '{"status":"completed"}'`;
  const rerun = (shell: string) => withGh(shell, (d) => ghForge.rerunWorkflows!(d, ["12", "13"]), "", "");
  const bothEnded = await rerun(ghAnswers({ "actions/runs/12": completed, "actions/runs/13": completed }));
  expect(bothEnded.result).toEqual({ result: "started" });
  expect(bothEnded.calls.filter((c) => c.startsWith("run"))).toEqual([
    "run rerun 12 --failed",
    "run rerun 13 --failed",
  ]);

  const oneRunning = await rerun(
    ghAnswers({ "actions/runs/12": completed, "actions/runs/13": `echo '{"status":"in_progress"}'` }),
  );
  expect(oneRunning.result).toEqual({ result: "still-running" });
  expect(oneRunning.calls.filter((c) => c.startsWith("run"))).toEqual([]);

  // A token may read checks but not Actions, so the rerun itself settles it.
  const unreadable = "echo 'not accessible' >&2; exit 1";
  const startedUnread = await rerun(ghAnswers({ "actions/runs": unreadable }));
  expect(startedUnread.result).toEqual({ result: "started" });
  const refusedUnread = await rerun(ghAnswers({ "actions/runs": unreadable, "run rerun": unreadable }));
  expect(refusedUnread.result).toEqual({ result: "refused", why: "couldn't rerun run 12: not accessible" });

  const refused = await rerun(
    ghAnswers({ "actions/runs": completed, "run rerun": "echo 'no permission' >&2; echo more >&2; exit 1" }),
  );
  expect(refused.result).toEqual({ result: "refused", why: "couldn't rerun run 12: no permission" });
});

test("ghForge takes a PR out of draft just before it merges it, and doesn't merge when that fails", async () => {
  expect(await withGh("exit 0", (d) => ghForge.merge(d, "7", "abc"))).toEqual({
    result: undefined,
    calls: ["pr ready 7", "pr merge 7 --squash --match-head-commit abc"],
  });
  expect(await withGh("echo 'no permission' >&2; exit 1", (d) => ghForge.merge(d, "7", "abc"))).toEqual({
    result: "no permission",
    calls: ["pr ready 7"],
  });
});

test("ghForge asks for every PR's state in one call to the PRs' own host, and reads each by its URL", async () => {
  const [a, b, c] = [1, 2, 3].map((n) => `https://ghe.example.test/o/r/pull/${n}`) as [string, string, string];
  const states = (shell: string) => withGh(shell, (d) => ghForge.states!(d, [a, b, c]), "api graphql", "");
  // Out of order, with one PR GitHub gave nothing for.
  const { result, calls } = await states(`echo '{"data":{"p2":null,"p1":{"state":"MERGED"},"p0":{"state":"OPEN"}}}'`);
  expect(result).toEqual(
    new Map([
      [a, { state: "OPEN" }],
      [b, { state: "MERGED" }],
    ]),
  );
  const field = (i: number) =>
    `p${i}: resource(url: $u${i}) { ... on PullRequest { state headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } } } }`;
  expect(calls.filter(Boolean)).toEqual([
    `api graphql --hostname ghe.example.test -f query=query($u0: URI!, $u1: URI!, $u2: URI!) { ${field(0)} ${field(1)} ${field(2)} } -f u0=${a} -f u1=${b} -f u2=${c}`,
  ]);
  expect((await states("echo 'no network' >&2; exit 1")).result).toBeUndefined();
  expect((await states("echo 'not json'")).result).toBeUndefined();
});

test("ghForge reads each PR's head and checks in the state call, and checks it can't read never hide a state", async () => {
  const [a, b] = [1, 2].map((n) => `https://github.com/o/r/pull/${n}`) as [string, string];
  const pr = (state: string, rollup: unknown, oid = "h1") => ({
    state,
    headRefOid: "h1",
    commits: { nodes: [{ commit: { oid, statusCheckRollup: rollup } }] },
  });
  const rollup = (nodes: unknown[], hasNextPage = false) => ({ contexts: { pageInfo: { hasNextPage }, nodes } });
  const run = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
  const states = async (answer: object, exit = 0) =>
    (
      await withGh(
        `echo '${JSON.stringify(answer)}'; exit ${exit}`,
        (d) => ghForge.states!(d, [a, b]),
        "api graphql",
        "",
      )
    ).result;
  const read = { state: "OPEN", sha: "h1" };

  expect(
    await states({
      data: {
        p0: pr("OPEN", rollup([run, { __typename: "StatusContext", context: "old", state: "PENDING" }])),
        p1: pr("OPEN", null),
      },
    }),
  ).toEqual(
    new Map([
      [
        a,
        {
          ...read,
          checks: [
            { name: "ci", state: "pass" },
            { name: "old", state: "pending" },
          ],
        },
      ],
      // No rollup and no error: the commit has no checks.
      [b, { ...read, checks: [] }],
    ]),
  );
  // gh exits 1 for a token that can't read checks, and still prints the data.
  const denied = { message: "Resource not accessible by personal access token" };
  const partial = {
    data: { p0: pr("MERGED", null), p1: pr("OPEN", rollup([run])) },
    errors: [{ ...denied, path: ["p0", "commits", "nodes", 0, "commit", "statusCheckRollup"] }],
  };
  expect(await states(partial, 1)).toEqual(
    new Map([
      [a, { ...read, state: "MERGED" }],
      [b, { ...read, checks: [{ name: "ci", state: "pass" }] }],
    ]),
  );
  // An error that names no PR, a node left out, a second page and a commit that isn't the head all leave the checks unread.
  expect(
    await states({ data: { p0: pr("OPEN", null), p1: pr("OPEN", rollup([run, null])) }, errors: [denied] }, 1),
  ).toEqual(
    new Map([
      [a, read],
      [b, read],
    ]),
  );
  expect(await states({ data: { p0: pr("OPEN", rollup([run], true)), p1: pr("OPEN", rollup([run]), "h0") } })).toEqual(
    new Map([
      [a, read],
      [b, read],
    ]),
  );
  // An error on one field of a check, or one that names no PR, would make a passing check read as failed.
  const noConclusion = {
    data: { p0: pr("OPEN", rollup([{ ...run, conclusion: null }])), p1: pr("OPEN", rollup([run])) },
  };
  const at = ["p0", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0, "conclusion"];
  expect(await states({ ...noConclusion, errors: [{ ...denied, path: at }] }, 1)).toEqual(
    new Map<string, PrState>([
      [a, read],
      [b, { ...read, checks: [{ name: "ci", state: "pass" }] }],
    ]),
  );
  expect(await states({ ...noConclusion, errors: [denied] }, 1)).toEqual(
    new Map([
      [a, read],
      [b, read],
    ]),
  );
  expect(await states({ data: null, errors: [denied] }, 1)).toBeUndefined();
});

test("each reading of the PR is reported, the first one too, with no extra call", async () => {
  const repo = await tmp();
  const at = (state: "pending" | "pass"): PrView => ({ state: "OPEN", sha: "s1", checks: [{ name: "ci", state }] });
  const f = fakeForge({}, { views: [at("pending"), at("pending"), at("pass")] });
  const seen: string[] = [];
  expect(
    await attemptMerge(
      input(repo, f.forge, {
        base: "main",
        wait: { total: 60_000, every: 1000 },
        sleep: async () => {},
        onView: (v) => seen.push(v.checks[0]!.state),
      }),
    ),
  ).toMatchObject({ merged: true });
  expect(seen).toEqual(["pending", "pending", "pass"]);
  expect(f.calls.filter((c) => c === "view")).toHaveLength(3);
});

test("gh's check rollup reads as pass, fail and pending", () => {
  expect(
    checksOf([
      { name: "a", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "b", status: "COMPLETED", conclusion: "FAILURE" },
      { name: "c", status: "IN_PROGRESS" },
      { __typename: "StatusContext", context: "d", state: "SUCCESS" },
      { __typename: "StatusContext", context: "e", state: "PENDING" },
      { name: "f", status: "COMPLETED", conclusion: "SKIPPED" },
    ]),
  ).toEqual([
    { name: "a", state: "pass" },
    { name: "b", state: "fail" },
    { name: "c", state: "pending" },
    { name: "d", state: "pass" },
    { name: "e", state: "pending" },
    { name: "f", state: "pass" },
  ]);
});

// The engine, with a remote so a PR is opened, and a fake forge so nothing reaches GitHub.
async function remoteRepo() {
  const dir = await tmp();
  const remote = await tmp();
  await initWithOrigin(dir, remote);
  return dir;
}

const agents: StartAgent = async (o) => ({
  async prompt(text: string) {
    if (o.instructions?.includes("You are a spec agent"))
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src.txt"], "SPEC DRAFT") });
    else if (o.instructions?.includes("You are a reviewer")) await callTool(o, "submit_verdict", verdictArgs());
    else {
      await $`echo x >> src.txt`.cwd(o.cwd).quiet();
      await callTool(o, "submit_build", { summary: "Done." });
    }
    o.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});

function engineWith(
  repo: string,
  merge: Partial<typeof defaultMerge>,
  forge: Forge,
  start: StartAgent = agents,
  workflow: Partial<Workflow> = {},
  checkWait = { total: 0, every: 1 },
) {
  const cards: Card[] = [],
    notices: string[] = [],
    updates: string[] = [],
    wakes: string[] = [],
    tasks = new Map<string, Task>();
  const wf = { ...defaultWorkflow, ...workflow, merge: { ...defaultMerge, ...merge } };
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages(wf),
    store,
    start,
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      brief: () => {},
      feed: () => {},
      notice: (n) => notices.push(n),
      update: (u, wake) => {
        updates.push(u);
        if (wake) wakes.push(u);
      },
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait },
    forge,
  );
  servers.push(serveMcp(engine, store));
  return { engine, store, cards, notices, tasks, updates, wakes };
}
// Generous: a whole build and review can pass 10 seconds on a busy machine.
const until = async (f: () => boolean) => {
  const end = Date.now() + 25_000;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

async function approvedTask(h: ReturnType<typeof engineWith>) {
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["src.txt"] });
  await until(() => h.cards.some((c) => c.id.includes("-spec-")));
  await h.engine.decide(h.cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
}

test("a task PR opens as a draft and Orbit's code merges it when the gate passes", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  const h = engineWith(repo, { maxRisk: "low" }, f.forge);
  await approvedTask(h);
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", pr: "https://example.test/pr/1", risk: "low" });
  expect(h.tasks.get("T1")?.note).toContain("merge gate passed");
  expect(f.calls.filter((c) => c.startsWith("open")).length).toBe(1);
  expect(f.calls).toContain("merge https://example.test/pr/1 abc123");
  expect(h.cards.some((c) => c.id.includes("-merge-"))).toBe(false);
  await until(() => h.updates.some((u) => u.includes("T1 passed review and Orbit merged its PR")));
});

test("a PR whose task has no reviewer verdict is held whatever the policy, and a still merges it", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  let store: TaskStore | undefined;
  // The verdicts are gone by the time the gate runs, with no overrule note to hold the PR in their place.
  const forge: Forge = {
    ...f.forge,
    open: async (...args) => {
      await store!.write("T1", "review.json", "[]");
      return f.forge.open(...args);
    },
  };
  const h = engineWith(repo, { maxRisk: "high" }, forge);
  store = h.store;
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  const card = h.cards.find((c) => c.id.includes("-merge-"))!;
  expect(card.summary).toContain("no reviewer gave a verdict on it");
  expect(h.tasks.get("T1")?.overruled).toBeUndefined();
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
  await h.engine.decide(card.id, "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(f.calls).toContain("merge https://example.test/pr/1 abc123");
});

test("with maxRisk none the PR waits on you with the rule in its thread, and a merges it", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  const h = engineWith(repo, {}, f.forge);
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  const card = h.cards.find((c) => c.id.includes("-merge-"))!;
  expect(card.summary).toContain('merge.maxRisk is "none"');
  expect(card.summary).toContain("https://example.test/pr/1");
  expect(card.actions).toEqual(["merge", "leave it"]);
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "needs-you" });
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
  await until(() => h.updates.some((u) => u.includes("T1 passed review and its PR is open")));
  await h.engine.decide(card.id, "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(f.calls).toContain("merge https://example.test/pr/1 abc123");
  expect(h.tasks.get("T1")?.note).toContain("as you approved");
  expect(JSON.parse((await Bun.file(mergesFile(repo)).text()).trim()).by).toBe("user");
});

// The held and merged notes say what review the task got.
for (const [name, maxReviews, opening] of [
  ["no review ran", 0, "T1 had no review"],
  ["the reviewers wanted changes", 1, "T1's reviewers wanted changes"],
] as const) {
  test(`when ${name}, the held and merged notes say so`, async () => {
    const wanting: StartAgent = async (o) => {
      if (!o.instructions?.includes("You are a reviewer")) return agents(o);
      return {
        async prompt() {
          await callTool(o, "submit_verdict", verdictArgs("changes"));
          o.onEvent({ kind: "done", stopReason: "end_turn" });
        },
        async cancel() {},
        close() {},
      };
    };
    const h = engineWith(await remoteRepo(), {}, fakeForge().forge, wanting, { maxReviews });
    await approvedTask(h);
    await until(() => h.cards.some((c) => c.id.includes("-merge-")));
    await until(() => h.updates.some((u) => u.includes(`${opening} and its PR is open`)));
    await h.engine.decide(h.cards.find((c) => c.id.includes("-merge-"))!.id, "approve");
    await until(() => h.tasks.get("T1")?.status === "done");
    await until(() => h.updates.some((u) => u.includes(`${opening} and Orbit merged its PR`)));
    expect(h.updates.join("\n")).not.toContain("passed review");
  });
}

test("a task whose reviewers want changes never merges, and opening its PR past them holds it as overruled", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  const wanting: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a reviewer")) return agents(o);
    return {
      async prompt() {
        await callTool(o, "submit_verdict", verdictArgs("changes"));
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  // maxRisk high: the risk rule alone would let a PR through.
  const h = engineWith(repo, { maxRisk: "high" }, f.forge, wanting);
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-review-")));
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
  await h.engine.decide(h.cards.find((c) => c.id.includes("-review-"))!.id, "approve");
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  expect(h.tasks.get("T1")?.gate?.reasons).toContainEqual(expect.objectContaining({ why: "overruled" }));
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("opening a PR past failing checks from the review card holds it as overruled, and nothing merges", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  // The worker's src.txt fails this check every round, so the task stops at a review card.
  const h = engineWith(repo, { maxRisk: "high" }, f.forge, agents, {
    done: { checks: ["! test -f src.txt"], criteria: [], docsToKeepCurrent: [] },
  });
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-review-")));
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
  await h.engine.decide(h.cards.find((c) => c.id.includes("-review-"))!.id, "approve");
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "needs-you", overruled: expect.any(String) });
  expect(h.tasks.get("T1")?.gate?.reasons).toContainEqual(expect.objectContaining({ why: "overruled" }));
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("changes made after a passing review are reported as unreviewed", async () => {
  const h = engineWith(await remoteRepo(), {}, fakeForge().forge, agents, { maxReviews: 1 });
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  await h.engine.sendBack("T1", "One more thing.");
  await until(() => h.updates.some((u) => u.startsWith("T1's last changes had no review and its PR is open")));
});

test("leaving a held PR open finishes the task without merging", async () => {
  const repo = await remoteRepo();
  const f = fakeForge();
  const h = engineWith(repo, {}, f.forge);
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  await h.engine.decide(h.cards.find((c) => c.id.includes("-merge-"))!.id, "reject");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(h.tasks.get("T1")?.note).toContain("PR left open");
  expect(f.calls.some((c) => c.startsWith("merge"))).toBe(false);
});

test("a PR over the line limit is held and the message says which rule", async () => {
  const repo = await remoteRepo();
  const h = engineWith(repo, { maxRisk: "high", maxLines: 0 }, fakeForge().forge);
  await approvedTask(h);
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  const gate = h.tasks.get("T1")?.gate;
  expect(gate?.reasons).toContainEqual(expect.objectContaining({ why: "max-lines", max: 0 }));
  expect(gate?.reasons.some((r) => r.why === "max-lines" && r.lines > 0)).toBe(true);
});

test("while halted no queued task starts, and it says why", async () => {
  const repo = await remoteRepo();
  const h = engineWith(repo, { maxRisk: "high" }, fakeForge().forge);
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["src.txt"] });
  await until(() => h.cards.some((c) => c.id.includes("-spec-")));
  halt(repo);
  await h.engine.decide(h.cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await Bun.sleep(300);
  expect(h.tasks.get("T1")?.status).toBe("queued");
  expect(h.tasks.get("T1")?.note).toContain("orbit halt");
});

// A task blocked at merge stays blocked until a retry or a send-back. A send-back is rebased, then goes through the worker first.

const note = "Couldn't open a PR. Rebasing orbit/t1 onto origin/main conflicts in src.txt.";

/** Counts the fetches and rebases Orbit runs. */
function gitSpies() {
  const fetch = spyOn(git, "fetchBranch"),
    rebase = spyOn(git, "rebaseOnto");
  return {
    fetch,
    rebase,
    restore: () => {
      fetch.mockRestore();
      rebase.mockRestore();
    },
  };
}

for (const parked of [undefined, true]) {
  test(`a restart leaves a task blocked at merge alone${parked ? ", even one with a stale parked flag" : ""}`, async () => {
    const repo = await remoteRepo();
    await new TaskStore(repo).save({
      id: "T1",
      title: "Add a",
      stage: "merge",
      status: "blocked",
      note,
      owned: ["src.txt"],
      branch: "orbit/t1",
      ...(parked ? { parked } : {}),
    });
    const f = fakeForge();
    const h = engineWith(repo, {}, f.forge);
    const g = gitSpies();
    try {
      await h.engine.resume();
      await Bun.sleep(200);
      expect(g.fetch).not.toHaveBeenCalled();
      expect(g.rebase).not.toHaveBeenCalled();
    } finally {
      g.restore();
    }
    expect(f.calls).toEqual([]);
    const saved = (await h.store.load("T1"))!;
    expect(saved).toMatchObject({ stage: "merge", status: "blocked", note });
    expect(saved.parked).toBeUndefined();
    expect(h.cards).toMatchObject([{ taskId: "T1", actions: ["retry", "drop"] }]);
    expect(h.wakes).toEqual([]);
    await until(() => h.updates.some((u) => u.includes("Picked up from the last run: T1 is blocked at merge")));
  });
}

for (const how of ["reload", "restart"] as const) {
  test(`a PR you approved, pushed just before a ${how}, waits for its required checks and then merges`, async () => {
    const repo = await remoteRepo();
    await $`git checkout -qb orbit/t1 && echo x > src.txt && git add src.txt && git commit -qm x && git push -q origin main orbit/t1`
      .cwd(repo)
      .quiet();
    const pushed = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
    await new TaskStore(repo).save({
      id: "T1",
      title: "Add a",
      stage: "merge",
      status: "working",
      approved: true,
      owned: ["src.txt"],
      branch: "orbit/t1",
      base: "main",
      worktree: repo,
      pr: "https://example.test/pr/1",
      prBase: "main",
      ...(how === "reload" ? { parked: true } : {}),
    });
    const viewAt = (sha: string, ...checks: PrView["checks"]): PrView => ({ state: "OPEN", sha, base: "main", checks });
    const beforePush = viewAt("old", { name: "ci", state: "pass" });
    // GitHub still shows the old head for a while, then the new one before its checks have started.
    const views = [
      beforePush,
      beforePush,
      beforePush,
      viewAt(pushed),
      viewAt(pushed, { name: "ci", state: "pending" }),
      viewAt(pushed, { name: "ci", state: "pass" }),
    ];
    let shown = beforePush;
    const merges: string[] = [];
    const forge: Forge = {
      ...fakeForge().forge,
      view: async () => (shown = views.shift() ?? shown),
      merge: async (_cwd, _pr, sha) => {
        merges.push(sha);
        const checksPassed = shown.sha === pushed && shown.checks.some((c) => c.state === "pass");
        return checksPassed ? undefined : "the base branch policy prohibits the merge";
      },
    };
    const h = engineWith(repo, {}, forge, agents, {}, { total: 1000, every: 1 });
    await h.engine.resume();
    await until(() => ["done", "blocked"].includes(h.tasks.get("T1")?.status ?? ""));
    expect(h.tasks.get("T1")).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
    expect(merges).toEqual([pushed]);
  });
}

/** A task whose rebase conflicts: main moves while the worker builds, and the worker never resolves the markers. */
async function conflicting() {
  const repo = await remoteRepo();
  await $`git push -q origin main`.cwd(repo).quiet();
  let moved = false;
  const start: StartAgent = async (s) => {
    const inner = await agents(s);
    return {
      ...inner,
      async prompt(text: string) {
        if (text.includes("conflict markers")) {
          await callTool(s, "submit_build", { summary: "Left them." });
          return void s.onEvent({ kind: "done", stopReason: "end_turn" });
        }
        if (!moved && s.instructions?.includes("You are a worker")) {
          moved = true;
          await $`echo main > src.txt && git add src.txt && git commit -qm main && git push -q origin main`
            .cwd(repo)
            .quiet();
        }
        await inner.prompt(text);
      },
    };
  };
  const f = fakeForge();
  return { repo, start, f, h: engineWith(repo, {}, f.forge, start) };
}

for (const [move, stage] of [
  ["retry", "merge"],
  // Its rebase comes before the worker's turn, so a conflict nobody resolves stops it at build.
  ["send_back", "build"],
] as const) {
  test(`after a restart, ${move} rebases once at ${stage}, and a fresh conflict wakes the orchestrator`, async () => {
    const c = await conflicting();
    await approvedTask(c.h);
    await until(() => c.h.wakes.some((w) => w.includes("T1 is blocked at merge")));
    c.h.engine.closeAll();

    const next = engineWith(c.repo, {}, c.f.forge, c.start);
    const g = gitSpies();
    try {
      await next.engine.resume();
      expect(g.rebase).not.toHaveBeenCalled();
      expect(next.wakes).toEqual([]);
      if (move === "retry") await next.engine.decide(next.cards[0]!.id, "approve");
      else await next.engine.sendBack("T1", "Try again.");
      await until(() => next.wakes.some((w) => w.includes(`T1 is blocked at ${stage}`)));
      expect(g.rebase).toHaveBeenCalledTimes(1);
    } finally {
      g.restore();
    }
    expect(await next.store.load("T1")).toMatchObject({ stage, status: "blocked" });
    expect((await next.store.load("T1"))!.sentBack ?? 0).toBe(move === "send_back" ? 1 : 0);
  });
}

test("a rebase that conflicts while Orbit drains for a reload is saved as blocked, and isn't carried on", async () => {
  const c = await conflicting();
  let drained: Promise<void> | undefined;
  const real = git.rebaseOnto;
  const rebase = spyOn(git, "rebaseOnto").mockImplementation(async (...args) => {
    drained = c.h.engine.drain();
    return real(...args);
  });
  try {
    await approvedTask(c.h);
    await until(() => !!drained);
    await drained;
  } finally {
    rebase.mockRestore();
  }
  await c.h.engine.park();
  c.h.engine.closeAll();
  const saved = (await c.h.store.load("T1"))!;
  expect(saved).toMatchObject({ stage: "merge", status: "blocked" });
  expect(saved.note).toContain("conflicts in src.txt");
  expect(saved.parked).toBeUndefined();

  const next = engineWith(c.repo, {}, c.f.forge, c.start);
  const g = gitSpies();
  try {
    await next.engine.resume();
    await Bun.sleep(200);
    expect(g.rebase).not.toHaveBeenCalled();
  } finally {
    g.restore();
  }
  expect(next.wakes).toEqual([]);
});

test("a rebase that conflicts while Orbit is closing is saved as blocked", async () => {
  const c = await conflicting();
  const real = git.rebaseOnto;
  const rebase = spyOn(git, "rebaseOnto").mockImplementation(async (...args) => {
    const r = await real(...args);
    c.h.engine.closeAll();
    return r;
  });
  try {
    await approvedTask(c.h);
    for (let i = 0; i < 300 && (await c.h.store.load("T1"))?.status !== "blocked"; i++) await Bun.sleep(25);
  } finally {
    rebase.mockRestore();
  }
  expect(await c.h.store.load("T1")).toMatchObject({ stage: "merge", status: "blocked" });
});

test("a merge whose first save fails doesn't keep a reload waiting", async () => {
  const repo = await remoteRepo();
  const h = engineWith(repo, {}, fakeForge().forge);
  const task: Task = { id: "T1", title: "Add a", stage: "review", status: "working", owned: ["src.txt"] };
  await h.store.save(task);
  const save = spyOn(h.store, "save").mockImplementationOnce(async () => {
    throw new Error("disk full");
  });
  try {
    await h.engine["mergeStage"].run(task);
  } finally {
    save.mockRestore();
  }
  await h.engine.drain();
  expect(await h.store.load("T1")).toMatchObject({ stage: "merge", status: "blocked" });
});

/** A repo on main, one commit behind its origin, which another clone moved on. */
async function behind(extra = "") {
  const dir = await remoteRepo();
  const url = (await $`git remote get-url origin`.cwd(dir).text()).trim();
  // mine.txt is a tracked file the update leaves alone.
  await $`echo one > mine.txt && echo base > other.txt && git add mine.txt other.txt && git commit -qm mine && git push -q origin main`
    .cwd(dir)
    .quiet();
  const other = await tmp();
  await $`git clone -q ${url} ${other}`.quiet();
  await $`git config user.email t@t && git config user.name t && mkdir src && echo new > src/a.ts && echo more >> README.md && ${{ raw: extra }} git add . && git commit -qm landed && git push -q origin main`
    .cwd(other)
    .quiet();
  return { dir, tip: (await $`git rev-parse HEAD`.cwd(other).text()).trim() };
}
const stashList = (dir: string) => $`git stash list`.cwd(dir).text();
const stateOf = async (dir: string) => ({
  head: await $`git rev-parse HEAD`.cwd(dir).text(),
  branch: await $`git branch --show-current`.cwd(dir).text(),
  status: await $`git status --porcelain -uall`.cwd(dir).text(),
  index: await $`git ls-files -s`.cwd(dir).text(),
  readme: await Bun.file(join(dir, "README.md")).text(),
});

test("syncBase fast-forwards a clean base branch and leaves untracked files", async () => {
  const { dir, tip } = await behind();
  await Bun.write(join(dir, "notes.txt"), "mine\n");
  expect(await syncBase(dir, "main")).toEqual({ moved: true, files: ["README.md", "src/a.ts"], renames: [] });
  expect((await $`git rev-parse HEAD`.cwd(dir).text()).trim()).toBe(tip);
  expect(await Bun.file(join(dir, "notes.txt")).text()).toBe("mine\n");
  expect(await syncBase(dir, "main")).toEqual({ moved: false });
});

test.each([
  ["other branch", "git checkout -qb mine"],
  ["diverged", "git commit -q --allow-empty -m local"],
  // Skipped after your changes were stashed: they come back, staged ones still staged.
  ["diverged", "git commit -q --allow-empty -m local && echo a > s && git add s && echo b >> README.md"],
  ["merge failed", "mkdir src && echo mine > src/a.ts && echo edit >> README.md && echo a > s && git add s"],
  ["fetch failed", "git remote set-url origin /nowhere/at/all"],
  ["no remote", "git remote remove origin"],
  // An untracked or ignored file the update would overwrite: git refuses.
  ["merge failed", "mkdir src && echo mine > src/a.ts"],
  ["merge failed", "mkdir src && echo mine > src/a.ts && echo src/ >> .git/info/exclude"],
] as const)("syncBase skips (%s) after `%s` and changes nothing", async (reason, setup) => {
  const { dir } = await behind();
  await $`sh -c ${setup}`.cwd(dir).quiet();
  const before = await stateOf(dir);
  expect(await syncBase(dir, "main")).toEqual({ moved: false, skipped: reason });
  expect(await stateOf(dir)).toEqual(before);
  expect(await stashList(dir)).toBe("");
  if (reason === "merge failed") expect(await Bun.file(join(dir, "src/a.ts")).text()).toBe("mine\n");
});

test("syncBase sees a checkout you made while it fetched", async () => {
  const { dir, tip } = await behind();
  // Runs as part of the fetch, like you doing it in another terminal.
  await $`git config remote.origin.uploadpack ${`git -C '${dir}' checkout -qb mine && git-upload-pack`}`
    .cwd(dir)
    .quiet();
  expect(await syncBase(dir, "main")).toEqual({ moved: false, skipped: "other branch" });
  expect((await $`git rev-parse HEAD`.cwd(dir).text()).trim()).not.toBe(tip);
});

test.each([
  ["unstaged", "echo edit >> mine.txt", " M mine.txt"],
  ["staged", "echo edit >> mine.txt && git add mine.txt", "M  mine.txt"],
])("syncBase carries an %s edit across the update", async (_, setup, status) => {
  const { dir, tip } = await behind();
  await $`sh -c ${setup}`.cwd(dir).quiet();
  await Bun.write(join(dir, "notes.txt"), "untracked\n");
  expect(await syncBase(dir, "main")).toEqual({ moved: true, files: ["README.md", "src/a.ts"], renames: [] });
  expect((await $`git rev-parse HEAD`.cwd(dir).text()).trim()).toBe(tip);
  expect((await $`git status --porcelain`.cwd(dir).text()).split("\n").filter(Boolean)).toEqual([
    status,
    "?? notes.txt",
  ]);
  expect(await Bun.file(join(dir, "mine.txt")).text()).toBe("one\nedit\n");
  expect(await stashList(dir)).toBe("");
});

test.each([
  ["an edit", "echo edit >> README.md"],
  ["a staged edit", "echo edit >> README.md && git add README.md"],
  ["a deletion", "rm README.md"],
])("syncBase keeps the stash when %s conflicts with the update", async (_, setup) => {
  const { dir, tip } = await behind();
  await $`sh -c ${setup}`.cwd(dir).quiet();
  const r = await syncBase(dir, "main", "T1");
  expect(r).toMatchObject({ moved: true, kept: { ref: "stash@{0}" } });
  expect(r.kept!.message).toStartWith("orbit:");
  expect((await $`git rev-parse HEAD`.cwd(dir).text()).trim()).toBe(tip);
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe("");
  expect(await stashList(dir)).toContain(r.kept!.message);
});

test("syncBase puts back clean files and holds the clashing one in the stash", async () => {
  const { dir, tip } = await behind();
  await $`echo edit >> mine.txt && echo edit >> README.md`.cwd(dir).quiet();
  const r = await syncBase(dir, "main", "T1");
  expect(r).toMatchObject({ moved: true, kept: { ref: "stash@{0}", files: ["README.md"] } });
  expect((await $`git rev-parse HEAD`.cwd(dir).text()).trim()).toBe(tip);
  expect(await Bun.file(join(dir, "mine.txt")).text()).toBe("one\nedit\n");
  expect(await Bun.file(join(dir, "README.md")).text()).toBe("hi\nmore\n");
  expect(await stashList(dir)).toContain(r.kept!.message);
  // The command a notice gives brings back only that file.
  await $`git diff ${r.kept!.ref}^1 ${r.kept!.ref} -- README.md | git apply --3way`.cwd(dir).quiet().nothrow();
  expect(await Bun.file(join(dir, "README.md")).text()).toContain("edit");
});

test("syncBase leaves conflict markers in a roadmap that clashes and drops the stash", async () => {
  const { dir } = await behind();
  await $`echo edit >> mine.txt && echo edit >> README.md`.cwd(dir).quiet();
  const r = await syncBase(dir, "main", "T1", "README.md");
  expect(r.kept).toBeUndefined();
  expect(r).toMatchObject({ moved: true, marked: ["README.md"] });
  const text = await Bun.file(join(dir, "README.md")).text();
  expect(text).toContain("<<<<<<<");
  expect(text).toContain("more");
  expect(text).toContain("edit");
  expect(await Bun.file(join(dir, "mine.txt")).text()).toBe("one\nedit\n");
  expect(await stashList(dir)).toBe("");
});

test("syncBase marks a clashing roadmap and holds another clashing file", async () => {
  const { dir } = await behind("echo theirs > other.txt &&");
  await $`echo edit >> mine.txt && echo edit >> README.md && echo mine > other.txt`.cwd(dir).quiet();
  const r = await syncBase(dir, "main", "T1", "README.md");
  expect(r).toMatchObject({ moved: true, marked: ["README.md"], kept: { files: ["other.txt"] } });
  expect(await Bun.file(join(dir, "README.md")).text()).toContain("<<<<<<<");
  expect(await Bun.file(join(dir, "other.txt")).text()).toBe("theirs\n");
  expect(await Bun.file(join(dir, "mine.txt")).text()).toBe("one\nedit\n");
  expect(await stashList(dir)).toContain(r.kept!.message);
});

test.each([
  ["conflict", "echo edit >> README.md", 1],
  ["fit", "echo edit >> mine.txt", 0],
])("a merge posts one notice when your changes %s", async (_, setup, warnings) => {
  const { dir } = await behind();
  await $`sh -c ${setup}`.cwd(dir).quiet();
  const h = engineWith(dir, {}, fakeForge().forge);
  await h.engine["postMerge"]({ id: "T1", title: "Add a", stage: "merge", status: "done", owned: [] }, "main", "abc");
  expect(h.notices).toEqual(["Updated local main to origin."]);
  expect(h.cards).toHaveLength(warnings);
});

test("the warning's command still brings your edits back after you make another stash", async () => {
  const { dir } = await behind();
  await $`echo edit >> README.md`.cwd(dir).quiet();
  const h = engineWith(dir, {}, fakeForge().forge);
  await h.engine["postMerge"]({ id: "T1", title: "Add a", stage: "merge", status: "done", owned: [] }, "main", "abc");
  const { summary } = h.cards[0]!;
  await $`echo other >> mine.txt && git stash push -q -m later`.cwd(dir).quiet();
  const restore = summary.match(/^git diff .*$/m)![0];
  await $`sh -c ${restore}`.cwd(dir).quiet().nothrow();
  expect(await Bun.file(join(dir, "README.md")).text()).toContain("edit");
  expect(await Bun.file(join(dir, "mine.txt")).text()).toBe("one\n");
  // The name the warning gives picks out the right one of the two stashes.
  const name = summary.match(/stash named "(.*)"/)![1]!;
  expect((await stashList(dir)).split("\n").filter((l) => l.includes(name))).toEqual([
    expect.stringMatching(/^stash@\{1\}/),
  ]);
});

test("syncBase lists renames, and a deleted file isn't one", async () => {
  const dir = await remoteRepo();
  const url = (await $`git remote get-url origin`.cwd(dir).text()).trim();
  const other = await tmp();
  await $`git clone -q ${url} ${other}`.quiet();
  await $`git config user.email t@t && git config user.name t && echo gone > old.txt && git add . && git commit -qm add && git push -q origin main`
    .cwd(other)
    .quiet();
  await syncBase(dir, "main");
  await $`mkdir docs && git mv README.md docs/README.md && git rm -q old.txt && git commit -qm move && git push -q origin main`
    .cwd(other)
    .quiet();
  expect(await syncBase(dir, "main")).toMatchObject({
    moved: true,
    renames: [{ from: "README.md", to: "docs/README.md" }],
  });
});

test("only a change under the running Orbit's src/ counts as its own source", async () => {
  const repo = await remoteRepo();
  await $`mkdir src`.cwd(repo).quiet();
  const source = join(repo, "src");
  expect(await changedSource(repo, ["src/a.ts"], source)).toBe(true);
  expect(await changedSource(repo, ["README.md", "test/src/a.ts", "srcs/a.ts"], source)).toBe(false);
  // Orbit running from somewhere else.
  expect(await changedSource(repo, ["src/a.ts"])).toBe(false);
});

// Red-green proof reaches the gate from the task's folder

async function withProof(
  proof: unknown | undefined,
  workflow = 'proof:\n  command: bun test {file}\n  testFiles: ["test/**"]\n',
) {
  const repo = await tmp();
  if (workflow) await Bun.write(join(repo, ".orbit/workflow.yaml"), workflow);
  if (proof !== undefined) await Bun.write(join(repo, ".orbit/state/tasks/T1/proof.json"), JSON.stringify(proof));
  return repo;
}

test("with proof: on, the gate merges a PR whose head was proved, and holds one that wasn't", async () => {
  const proof = { status: "pass", head: "abc123", base: "b", type: "feat", files: [], at: "now" };
  const ok = fakeForge();
  expect(await attemptMerge(input(await withProof(proof), ok.forge))).toMatchObject({ merged: true });
  const moved = fakeForge({ sha: "def456" });
  expect(await attemptMerge(input(await withProof(proof), moved.forge))).toMatchObject({
    merged: false,
    reasons: [{ why: "proof", state: "stale" }],
  });
  expect(moved.calls.some((c) => c.startsWith("merge"))).toBe(false);
  const none = fakeForge();
  expect(await attemptMerge(input(await withProof(undefined), none.forge))).toMatchObject({
    merged: false,
    reasons: [{ why: "proof", state: "missing" }],
  });
  const failed = fakeForge();
  expect(
    await attemptMerge(input(await withProof({ ...proof, status: "fail", reason: "x" }), failed.forge)),
  ).toMatchObject({ merged: false, reasons: [{ why: "proof", state: "failed" }] });
  const exempt = fakeForge();
  expect(await attemptMerge(input(await withProof({ ...proof, status: "exempt" }), exempt.forge))).toMatchObject({
    merged: true,
  });
});

test("with no proof: block the gate ignores a saved proof", async () => {
  const f = fakeForge();
  const repo = await withProof({ status: "fail", head: "zzz", base: "b", type: "feat", files: [], at: "now" }, "");
  expect(await attemptMerge(input(repo, f.forge))).toMatchObject({ merged: true });
});

test("while halted, a PR already merged on GitHub is merged, and an open one is still held", async () => {
  const repo = await tmp();
  halt(repo);
  const merged = fakeForge({ state: "MERGED" });
  expect(await attemptMerge(input(repo, merged.forge))).toEqual({
    merged: true,
    outside: true,
    sha: "abc123",
    base: "main",
  });
  const open = fakeForge();
  expect(await attemptMerge(input(repo, open.forge))).toMatchObject({ merged: false, reasons: [{ why: "halted" }] });
  expect(open.calls.some((c) => c.startsWith("merge"))).toBe(false);
});
