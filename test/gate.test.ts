import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  heldText,
  tryText,
  mergeGate,
  parseMerge,
  parseNumstat,
  reasonText,
  defaultMerge,
  type GateInput,
  type Reason,
} from "../src/merge/gate.ts";
import { prChanges } from "../src/tasks/git.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

const ok = (over: Partial<GateInput> = {}, merge: Partial<GateInput["merge"]> = {}): GateInput => ({
  merge: { ...defaultMerge, maxRisk: "medium", ...merge },
  risk: "low",
  reviewed: true,
  required: ["ci"],
  checks: [{ name: "ci", state: "pass" }],
  changes: [{ file: "src/a.ts", lines: 10 }],
  merges: [],
  now: 1_000_000,
  ...over,
});
const why = (i: GateInput): Reason["why"][] => {
  const g = mergeGate(i);
  return g.verdict === "hold" ? g.reasons.map((r) => r.why) : [];
};

const held = (reasons: Reason[]) => heldText({ reasons, checks: [], verdicts: [], waivers: [] });

test("a clean low-risk PR under maxRisk medium is allowed", () => {
  expect(mergeGate(ok())).toEqual({ verdict: "allow" });
  expect(mergeGate(ok({ risk: "medium" }))).toEqual({ verdict: "allow" });
});

test("maxRisk none means you merge every PR, and says only that", () => {
  expect(why(ok({}, { maxRisk: "none" }))).toEqual(["user-merges"]);
  expect(why(ok({ checks: [], required: undefined }, { maxRisk: "none" }))).toEqual(["user-merges"]);
});

test("a risk above maxRisk holds it, and a missing risk counts as medium", () => {
  expect(why(ok({ risk: "high" }))).toEqual(["max-risk"]);
  expect(why(ok({ risk: undefined }, { maxRisk: "low" }))).toEqual(["max-risk"]);
  expect(why(ok({ risk: undefined }))).toEqual([]);
});

test("an overruled reviewer holds the PR for you whatever the risk", () => {
  expect(why(ok({ overruled: "the finding was wrong" }, { maxRisk: "high" }))).toEqual(["overruled"]);
});

test("a PR no reviewer gave a verdict on is held, even when every other rule passes", () => {
  expect(mergeGate(ok({ reviewed: false }, { maxRisk: "high" }))).toEqual({
    verdict: "hold",
    reasons: [{ why: "no-review" }],
  });
  expect(why(ok({ reviewed: false }, { maxRisk: "none" }))).toEqual(["user-merges", "no-review"]);
  expect(why(ok({ reviewed: false }, { problem: "merge: is wrong" }))).toEqual(["bad-config", "no-review"]);
  expect(held([{ why: "no-review" }])).toStartWith("### Held because\n- no reviewer gave a verdict on it\n\n");
});

test("a hold past the reviewers is told in its own words, so only an overrule says overruled", () => {
  const opened = "you opened the PR though the reviewers wanted changes or checks failed";
  expect(reasonText({ why: "overruled", note: opened })).toBe(opened);
  expect(held([{ why: "overruled", note: "claude overruled: wrong about tabs" }])).toStartWith(
    "### Held because\n- claude overruled: wrong about tabs\n\n",
  );
});

const AFTER: [lastPassed: boolean, changedAfter: boolean | undefined, says: string][] = [
  [true, true, "The last review passed. The worker then changed the code, and nobody has reviewed those changes"],
  [true, false, "The last review passed, and the worker didn't change the code after it"],
  [true, undefined, "The last review passed. Orbit has no record of what the worker did after it"],
  [
    false,
    true,
    "The reviewers still wanted changes on the last review. The worker then changed the code, and nobody has reviewed those changes",
  ],
  [
    false,
    false,
    "The reviewers still wanted changes on the last review, and the worker didn't change the code after it",
  ],
  [
    false,
    undefined,
    "The reviewers still wanted changes on the last review. Orbit has no record of what the worker did after it",
  ],
];
for (const [lastPassed, changedAfter, says] of AFTER)
  test(`reviews that ran out hold the PR and say: ${says}`, () => {
    const reviewsRanOut = [{ reviews: 3, lastPassed, changedAfter }];
    const gate = mergeGate(ok({ reviewsRanOut }, { maxRisk: "high" }));
    expect(gate).toEqual({ verdict: "hold", reasons: [{ why: "reviews-ran-out", stages: reviewsRanOut }] });
    expect(reasonText({ why: "reviews-ran-out", stages: reviewsRanOut })).toBe(
      `the task has had 3 reviews, the most it can have. ${says}. You can allow one more review. To raise the limit for new tasks, change stages.review.maxReviews`,
    );
  });

test("with several review stages, the reason names each that ran out and its setting", () => {
  const code = { stage: "code", reviews: 1, lastPassed: true, changedAfter: true };
  const security = { stage: "security", reviews: 2, lastPassed: false, changedAfter: false };
  const one = reasonText({ why: "reviews-ran-out", stages: [code] });
  expect(one).toStartWith("the task has had 1 review at the code stage, the most it can have. ");
  // Another stage may have reviewed them.
  expect(one).toContain("that stage hasn't reviewed those changes");
  expect(one).toEndWith("change maxReviews on the code stage");
  const both = reasonText({ why: "reviews-ran-out", stages: [security, code] });
  expect(both).toContain("2 reviews at the security stage");
  expect(both).toContain("1 review at the code stage");
  expect(both).toEndWith("change maxReviews on the security and code stages");
});

test("a protected path, too many lines and too many files each hold it", () => {
  const m = { protect: [".github/**", "**/package.json"], maxLines: 20, maxFiles: 2 };
  expect(why(ok({ changes: [{ file: ".github/workflows/ci.yml", lines: 1 }] }, m))).toEqual(["protect"]);
  expect(why(ok({ changes: [{ file: "web/package.json", lines: 1 }] }, m))).toEqual(["protect"]);
  expect(
    why(
      ok(
        {
          changes: [
            { file: "a", lines: 15 },
            { file: "b", lines: 6 },
          ],
        },
        m,
      ),
    ),
  ).toEqual(["max-lines"]);
  expect(
    why(
      ok(
        {
          changes: [
            { file: "a", lines: 1 },
            { file: "b", lines: 1 },
            { file: "c", lines: 1 },
          ],
        },
        m,
      ),
    ),
  ).toEqual(["max-files"]);
  expect(why(ok({ changes: [{ file: "logo.png" }] }, m))).toEqual(["lines-uncounted"]);
  expect(why(ok({ changes: undefined }, m))).toEqual(["changes-unreadable"]);
  expect(why(ok({ changes: undefined }))).toEqual(["changes-unreadable"]);
});

test("a protected folder holds every file under it", () => {
  expect(why(ok({ changes: [{ file: "migrations/001.sql", lines: 3 }] }, { protect: ["migrations/"] }))).toEqual([
    "protect",
  ]);
});

test("a change under src/acp/ merges like any other unless merge.protect lists it", () => {
  const changes = [{ file: "src/acp/session.ts", lines: 1 }];
  expect(mergeGate(ok({ changes }))).toEqual({ verdict: "allow" });
  expect(mergeGate(ok({ changes }, { protect: ["src/acp/**"] }))).toEqual({
    verdict: "hold",
    reasons: [{ why: "protect", files: ["src/acp/session.ts"] }],
  });
});

test("required checks must have run and passed", () => {
  expect(why(ok({ checks: [] }))).toEqual(["missing-checks"]);
  expect(why(ok({ checks: [{ name: "ci", state: "pending" }] }))).toEqual(["pending-checks"]);
  expect(why(ok({ checks: [{ name: "ci", state: "fail" }] }))).toEqual(["failed-checks"]);
  expect(why(ok({ required: undefined }))).toEqual(["required-unreadable"]);
  expect(why(ok({ required: [] }))).toEqual(["no-required-checks"]);
});

test("merge.requiredChecks wins over what GitHub says", () => {
  expect(mergeGate(ok({ required: [], checks: [{ name: "lint", state: "pass" }] }, { required: ["lint"] }))).toEqual({
    verdict: "allow",
  });
});

test("a repo with no CI merges on the reviewers' word only when withoutChecks is set", () => {
  expect(why(ok({ required: [], checks: [] }))).toEqual(["no-required-checks"]);
  expect(why(ok({ required: [], checks: [] }, { withoutChecks: true }))).toEqual([]);
  expect(why(ok({ required: [], checks: [{ name: "x", state: "pass" }] }, { withoutChecks: true }))).toEqual([
    "no-required-checks",
  ]);
});

test("the cooldown paces the merges, and any number of merges is fine", () => {
  expect(why(ok({ merges: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }))).toEqual([]);
  expect(why(ok({ merges: [900_000], now: 1_000_000 }, { cooldown: 5 }))).toEqual(["cooldown"]);
  expect(why(ok({ merges: [600_000], now: 1_000_000 }, { cooldown: 5 }))).toEqual([]);
  expect(why(ok({ merges: undefined }))).toEqual(["merges-unreadable"]);
});

test("a halt holds everything, and every broken rule is named", () => {
  expect(why(ok({ halted: "since today" }))).toEqual(["halted"]);
  const g = mergeGate(
    ok(
      { risk: "high", checks: [{ name: "ci", state: "fail" }], changes: [{ file: "a", lines: 99 }] },
      { maxLines: 10 },
    ),
  );
  expect(g.verdict === "hold" && g.reasons.map((r) => r.why)).toEqual(["max-risk", "failed-checks", "max-lines"]);
});

test("a merge: block that doesn't read turns merging off", () => {
  for (const raw of [
    { maxRisk: "hihg" },
    { maxRisk: "low", maxLines: 0 },
    { cooldownMinutes: -1 },
    { protect: "src" },
    "yes",
    [],
  ]) {
    const m = parseMerge(raw);
    expect(m.maxRisk).toBe("none");
    expect(m.problem).toBeTruthy();
  }
  expect(why(ok({}, { problem: "merge.maxRisk must be none" }))).toEqual(["bad-config"]);
});

test("parseMerge reads every setting and defaults to the user merging", () => {
  expect(parseMerge(undefined)).toEqual(defaultMerge);
  expect(defaultMerge.maxRisk).toBe("none");
  expect(
    parseMerge({
      maxRisk: "low",
      protect: ["a/**"],
      maxLines: 200,
      maxFiles: 5,
      cooldownMinutes: 10,
      requiredChecks: ["ci"],
      withoutChecks: true,
      checkRetries: 3,
    }),
  ).toEqual({
    maxRisk: "low",
    protect: ["a/**"],
    maxLines: 200,
    maxFiles: 5,
    cooldown: 10,
    required: ["ci"],
    withoutChecks: true,
    withoutReview: false,
    checkRetries: 3,
  });
});

test("parseMerge ignores a leftover perRun, as it ignores any unknown key", () => {
  expect(parseMerge({ maxRisk: "low", perRun: 3 })).toEqual(parseMerge({ maxRisk: "low" }));
  expect(parseMerge({ perRun: 3 })).toEqual(defaultMerge);
});

test("parseMerge reads checkRetries: missing is 1, a whole number 0 or more is kept, anything else is a problem", () => {
  expect(parseMerge({ maxRisk: "low" }).checkRetries).toBe(1);
  expect(defaultMerge.checkRetries).toBe(1);
  expect(parseMerge({ maxRisk: "low", checkRetries: 0 })).toMatchObject({ checkRetries: 0, maxRisk: "low" });
  expect(parseMerge({ maxRisk: "low", checkRetries: 4 }).checkRetries).toBe(4);
  for (const bad of [-1, 1.5, "2", null, true]) {
    expect(parseMerge({ maxRisk: "low", checkRetries: bad })).toMatchObject({
      maxRisk: "none",
      problem: expect.stringContaining("merge.checkRetries"),
    });
  }
});

test("the hold message names each rule in words", () => {
  const g = mergeGate(
    ok({ risk: "high", changes: [{ file: ".github/x.yml", lines: 1 }] }, { protect: [".github/**"] }),
  );
  const text = held(g.verdict === "hold" ? g.reasons : []);
  expect(text).toContain('its risk is high (merge.maxRisk is "medium")');
  expect(text).toContain("protected path .github/x.yml (merge.protect)");
  expect(held([{ why: "user-merges" }])).toStartWith(
    '### Held because\n- merge.maxRisk is "none", so you merge every PR\n\n',
  );
  expect(reasonText({ why: "cooldown", minutes: 5, waitMs: 61_000 })).toContain("2 more minutes");
});

test("numstat output becomes changes, with binary files uncounted", () => {
  expect(parseNumstat("3\t1\tsrc/a.ts\0-\t-\tlogo.png\0")).toEqual([
    { file: "src/a.ts", lines: 4 },
    { file: "logo.png" },
  ]);
  expect(parseNumstat("")).toEqual([]);
  expect(parseNumstat("junk\0")).toBeUndefined();
});

test("numstat output for a moved file becomes a change for each path", () => {
  expect(parseNumstat(["2\t1\t", "old.ts", "new.ts", "3\t0\tsrc/a.ts", ""].join("\0"))).toEqual([
    { file: "old.ts", lines: 0 },
    { file: "new.ts", lines: 3 },
    { file: "src/a.ts", lines: 3 },
  ]);
  expect(parseNumstat("2\t1\t\0old.ts\0")).toBeUndefined();
});

const hundredLines = Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join("");

/** What the gate reads from a real repo where a branch moves one file. after: the file's content once moved. */
async function changesFromMove(move: { from: string; to: string; before: string; after?: string }) {
  const dir = tempDir("orbit-gate-move-");
  await initRepo(dir);
  for (const path of [move.from, move.to]) mkdirSync(dirname(join(dir, path)), { recursive: true });
  await Bun.write(join(dir, move.from), move.before);
  await $`git add . && git commit -qm before && git checkout -qb moved && git mv ${move.from} ${move.to}`
    .cwd(dir)
    .quiet();
  if (move.after !== undefined) await Bun.write(join(dir, move.to), move.after);
  await $`git add . && git commit -qm move`.cwd(dir).quiet();
  return prChanges(dir, "main", "moved");
}

test("a file moved with no edits adds no lines, and both its paths count as files", async () => {
  const changes = await changesFromMove({ from: "src/old.ts", to: "lib/new.ts", before: hundredLines });
  expect(changes).toEqual([
    { file: "src/old.ts", lines: 0 },
    { file: "lib/new.ts", lines: 0 },
  ]);
  expect(why(ok({ changes }, { maxLines: 1, maxFiles: 2 }))).toEqual([]);
  expect(why(ok({ changes }, { maxFiles: 1 }))).toEqual(["max-files"]);
});

test("a file moved and edited adds only the lines edited in it", async () => {
  const changes = await changesFromMove({
    from: "src/old.ts",
    to: "lib/new.ts",
    before: hundredLines,
    after: hundredLines.replace("line 50\n", "edited\n"),
  });
  expect(changes).toEqual([
    { file: "src/old.ts", lines: 0 },
    { file: "lib/new.ts", lines: 2 },
  ]);
  expect(why(ok({ changes }, { maxLines: 2 }))).toEqual([]);
  expect(why(ok({ changes }, { maxLines: 1 }))).toEqual(["max-lines"]);
});

test("a file moved into or out of a protected path holds the PR", async () => {
  const moves = [
    { from: "src/a.ts", to: "safe/a.ts" },
    { from: "safe/a.ts", to: "src/a.ts" },
  ];
  for (const move of moves) {
    const changes = await changesFromMove({ ...move, before: hundredLines });
    expect(mergeGate(ok({ changes }, { protect: ["safe/**"] }))).toEqual({
      verdict: "hold",
      reasons: [{ why: "protect", files: ["safe/a.ts"] }],
    });
  }
});

test("a moved binary file is uncounted at both its paths", async () => {
  const changes = await changesFromMove({ from: "old.png", to: "new.png", before: "a\0b" });
  expect(changes).toEqual([{ file: "old.png" }, { file: "new.png" }]);
  expect(why(ok({ changes }, { maxLines: 400 }))).toEqual(["lines-uncounted"]);
  expect(why(ok({ changes }))).toEqual([]);
});

test("an unreadable ruleset is put down to permissions or the plan, with merge.requiredChecks as the fix", () => {
  const text = reasonText({ why: "required-unreadable" });
  for (const word of ["permission", "plan", "merge.requiredChecks"]) expect(text).toContain(word);
  expect(text).not.toContain("gh auth status");
});

test("a held PR comes back with the checks the gate saw, for the dock", async () => {
  const { attemptMerge } = await import("../src/merge/deliver.ts");
  const checks = [
    { name: "ci", state: "fail" as const },
    { name: "lint", state: "pass" as const },
  ];
  const forge = {
    async open() {
      return "pr";
    },
    async view() {
      return { state: "OPEN", sha: "s", base: "main", checks };
    },
    async required() {
      return ["ci"];
    },
    async merge() {
      return undefined;
    },
    async close() {
      return undefined;
    },
  };
  const repo = tempDir("orbit-gate-");
  const r = await attemptMerge({
    repo,
    task: "T1",
    pr: "pr",
    merge: { ...defaultMerge, maxRisk: "medium" },
    forge,
    risk: "low",
    reviewed: true,
    changes: async () => [],
    runStart: 0,
    wait: { total: 0, every: 1 },
  });
  expect(r).toMatchObject({ merged: false, checks, reasons: [{ why: "failed-checks", checks: ["ci"] }] });
});

test("a held PR's message has the six sections, from the facts", () => {
  const verdicts = [
    {
      reviewer: "claude",
      verdict: "changes" as const,
      risk: "high" as const,
      summary: "s",
      findings: ["Tabs break\nthe layout", "No test"],
    },
    { reviewer: "codex", verdict: "approve" as const, risk: "low" as const, summary: "s", findings: ["A nit"] },
  ];
  const facts = {
    reasons: [
      { why: "failed-checks" as const, checks: ["ci"] },
      { why: "pending-checks" as const, checks: ["e2e"] },
      { why: "protect" as const, files: ["a", "b", "c", "d"] },
      { why: "halted" as const, since: "today" },
    ],
    checks: [
      { name: "ci", state: "fail" as const },
      { name: "e2e", state: "pending" as const },
      { name: "lint", state: "pass" as const },
    ],
    verdicts,
    overruled: "claude overruled: wrong",
    waivers: [{ criterion: "2. Emoji", reason: "Nobody types them" }],
  };
  expect(heldText(facts)).toBe(
    [
      "### Held because",
      ...facts.reasons.map((r) => "- " + reasonText(r)),
      "",
      "### Not re-reviewed",
      "- claude: Tabs break",
      "  the layout",
      "- claude: No test",
      "",
      "### Messages to the worker",
      "None.",
      "",
      "### Commits since review",
      "None on record.",
      "",
      "### Checks",
      "- ci: fail",
      "- e2e: pending",
      "- lint: pass",
      "",
      "### Waivers",
      "- 2. Emoji",
      "  Reason: Nobody types them",
      "",
      "### What to try",
      "- Rerun ci on GitHub, or reply to have the task sent back.",
      "- Wait for e2e to finish on GitHub, then merge it.",
      "- Read a, b, c and d in the PR.",
      "- Run `orbit halt --lift`, then merge it. Nothing merges while halted.",
    ].join("\n"),
  );
  // With nothing overruled, the last review's findings aren't waiting on a re-review.
  expect(heldText({ ...facts, overruled: undefined })).toContain("### Not re-reviewed\nNone.\n\n");
  expect(heldText({ ...facts, overruled: undefined, reviewsRanOut: [{ reviews: 1, lastPassed: false }] })).toContain(
    "### Not re-reviewed\n- claude: Tabs break",
  );
  // Overruled with no findings, no checks and no waivers: every section is still there.
  const bare = heldText({ reasons: [{ why: "user-merges" }], checks: [], verdicts: [], overruled: "x", waivers: [] });
  expect(heldText({ ...facts, commits: ["1234abc fix: a", "5678def fix: b"] })).toContain(
    "### Commits since review\n- 1234abc fix: a\n- 5678def fix: b\n\n### Checks",
  );
  expect(heldText({ ...facts, messages: ["Use tabs", "Keep it short"] })).toContain(
    "### Messages to the worker\n- Use tabs\n- Keep it short\n\n### Commits since review",
  );
  expect(heldText({ ...facts, commits: [] })).toContain("### Commits since review\nNone.\n\n");
  expect(bare).toContain(
    "### Not re-reviewed\nNone.\n\n### Messages to the worker\nNone.\n\n### Commits since review\nNone on record.\n\n### Checks\nNone read by the gate.\n\n### Waivers\nNone.\n\n### What to try\n- " +
      tryText({ why: "user-merges" }),
  );
});

// Red-green proof

const proved = (status: "pass" | "fail" | "exempt", head = "abc123", reason?: string) => ({
  proof: { result: { status, head, ...(reason ? { reason } : {}) } },
  head: "abc123",
});

test("with the proof off the gate doesn't ask for it", () => {
  expect(mergeGate(ok({ head: "abc123" }))).toEqual({ verdict: "allow" });
});

test("with the proof on, a passed or exempt proof of the PR's head allows it", () => {
  expect(mergeGate(ok(proved("pass")))).toEqual({ verdict: "allow" });
  expect(mergeGate(ok(proved("exempt")))).toEqual({ verdict: "allow" });
});

test("with the proof on, a missing, failed or stale proof holds the PR", () => {
  expect(mergeGate(ok({ proof: {}, head: "abc123" }))).toEqual({
    verdict: "hold",
    reasons: [{ why: "proof", state: "missing" }],
  });
  expect(mergeGate(ok(proved("fail", "abc123", "test/a.test.ts: it passes on the base commit")))).toEqual({
    verdict: "hold",
    reasons: [{ why: "proof", state: "failed", note: "test/a.test.ts: it passes on the base commit" }],
  });
  expect(mergeGate(ok(proved("pass", "older0000")))).toEqual({
    verdict: "hold",
    reasons: [{ why: "proof", state: "stale", note: "older00" }],
  });
  // Without the PR's head, there's no telling what the proof covered.
  expect(why(ok({ proof: { result: { status: "pass", head: "abc123" } } }))).toEqual(["proof"]);
});

test("the proof hold is told in words, with what to try", () => {
  const failed: Reason = { why: "proof", state: "failed", note: "a.test.ts: it fails on the branch" };
  expect(reasonText({ why: "proof", state: "missing" })).toContain("no red-green proof");
  expect(reasonText(failed)).toBe("its red-green proof failed: a.test.ts: it fails on the branch");
  expect(reasonText({ why: "proof", state: "stale", note: "older00" })).toBe(
    "its red-green proof covers older00, not the PR's head",
  );
  expect(tryText(failed)).toContain("Read the PR's tests");
  expect(tryText({ why: "proof", state: "stale" })).toContain("retry the task");
  expect(held([failed])).toContain("- its red-green proof failed: a.test.ts: it fails on the branch");
});

test("a failing check that isn't required still holds the PR, naming it", () => {
  const g = mergeGate(
    ok({
      required: ["ci"],
      checks: [
        { name: "ci", state: "pass" },
        { name: "lint", state: "fail" },
      ],
    }),
  );
  expect(g).toEqual({ verdict: "hold", reasons: [{ why: "failed-checks", checks: ["lint"] }] });
});

test("maxLines and maxFiles are inclusive: at the limit passes, one over holds", () => {
  const m = { maxLines: 10, maxFiles: 2 };
  expect(
    mergeGate(
      ok(
        {
          changes: [
            { file: "a", lines: 6 },
            { file: "b", lines: 4 },
          ],
        },
        m,
      ),
    ),
  ).toEqual({ verdict: "allow" });
  expect(
    why(
      ok(
        {
          changes: [
            { file: "a", lines: 6 },
            { file: "b", lines: 5 },
          ],
        },
        m,
      ),
    ),
  ).toEqual(["max-lines"]);
  expect(
    why(
      ok(
        {
          changes: [
            { file: "a", lines: 1 },
            { file: "b", lines: 1 },
            { file: "c", lines: 1 },
          ],
        },
        m,
      ),
    ),
  ).toEqual(["max-files"]);
});

test("maxLines: none and maxFiles: none each remove only their own limit", () => {
  const level = { ...defaultMerge, maxRisk: "low" as const, protect: [".github/**"], maxLines: 400, maxFiles: 15 };
  const many = Array.from({ length: 16 }, (_, i) => ({ file: `f${i}`, lines: 100 }));
  const holds = (raw: object) => why(ok({ changes: many }, parseMerge(raw, level)));
  expect(holds({})).toEqual(["max-lines", "max-files"]);
  expect(holds({ maxLines: "none" })).toEqual(["max-files"]);
  expect(holds({ maxFiles: "none" })).toEqual(["max-lines"]);
  expect(holds({ maxLines: "none", maxFiles: "none" })).toEqual([]);
  expect(parseMerge({ maxLines: "none" }, level)).toEqual({ ...level, maxLines: undefined });
  expect(parseMerge({ maxFiles: "none" }, level)).toEqual({ ...level, maxFiles: undefined });
});

test("a file whose lines can't be counted holds a PR only when there's a line limit", () => {
  const level = { ...defaultMerge, maxRisk: "low" as const, maxLines: 400, maxFiles: 15 };
  const holds = (raw: object) =>
    why(ok({ changes: [{ file: "logo.png" }, { file: "a", lines: 1 }] }, parseMerge(raw, level)));
  expect(holds({ maxLines: "none" })).toEqual([]);
  expect(holds({ maxLines: 1000 })).toEqual(["lines-uncounted"]);
  expect(holds({})).toEqual(["lines-uncounted"]);
  expect(holds({ maxFiles: "none" })).toEqual(["lines-uncounted"]);
});

test("a size limit that's neither none nor a whole number above 0 turns merging off, and says none is allowed", () => {
  for (const key of ["maxLines", "maxFiles"]) {
    for (const bad of ["non", "None", "many", "", "400", null, 0, -1, 1.5, true, []]) {
      expect(parseMerge({ maxRisk: "low", [key]: bad })).toMatchObject({
        maxRisk: "none",
        problem: `merge.${key} must be a whole number above 0, or none for no limit`,
      });
    }
  }
});

test("withoutReview drops only the no-review hold, and only with no review stage", () => {
  const free = (over: Partial<GateInput> = {}, merge: Partial<GateInput["merge"]> = {}) =>
    ok({ reviewed: false, risk: undefined, hasReviewStage: false, ...over }, { withoutReview: true, ...merge });
  expect(mergeGate(free())).toEqual({ verdict: "allow" });
  // Missing risk counts as medium, so low and none still hold.
  expect(why(free({}, { maxRisk: "low" }))).toEqual(["max-risk"]);
  expect(why(free({}, { maxRisk: "none" }))).toEqual(["user-merges"]);
  expect(why(free({ checks: [{ name: "ci", state: "fail" }] }))).toEqual(["failed-checks"]);
  expect(why(free({ changes: [{ file: "a/x", lines: 1 }] }, { protect: ["a/**"] }))).toEqual(["protect"]);
  expect(why(free({ changes: [{ file: "a", lines: 99 }] }, { maxLines: 10 }))).toEqual(["max-lines"]);
  // Off or unset: held as before.
  expect(why(free({}, { withoutReview: false }))).toEqual(["no-review"]);
  expect(why(ok({ reviewed: false, hasReviewStage: false }))).toEqual(["no-review"]);
  // A lifecycle with a review stage ignores it.
  expect(why(free({ hasReviewStage: true }))).toEqual(["no-review"]);
});

test("merge.withoutReview must be a boolean", () => {
  expect(parseMerge({ withoutReview: true }).withoutReview).toBe(true);
  expect(parseMerge({ maxRisk: "high" }).withoutReview).toBe(false);
  const m = parseMerge({ maxRisk: "high", withoutReview: "yes" });
  expect(m.maxRisk).toBe("none");
  expect(m.problem).toContain("withoutReview");
});
