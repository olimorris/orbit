import { expect, test } from "bun:test";
import { holdText, mergeGate, parseMerge, parseNumstat, reasonText, defaultMerge, type GateInput, type Reason } from "../src/merge/gate.ts";

const ok = (over: Partial<GateInput> = {}, merge: Partial<GateInput["merge"]> = {}): GateInput => ({
  merge: { ...defaultMerge, maxRisk: "medium", ...merge }, risk: "low", required: ["ci"], checks: [{ name: "ci", state: "pass" }],
  changes: [{ file: "src/a.ts", lines: 10 }], merges: [], now: 1_000_000, ...over,
});
const why = (i: GateInput): Reason["why"][] => { const g = mergeGate(i); return g.verdict === "hold" ? g.reasons.map((r) => r.why) : []; };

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

test("a protected path, too many lines and too many files each hold it", () => {
  const m = { protect: [".github/**", "**/package.json"], maxLines: 20, maxFiles: 2 };
  expect(why(ok({ changes: [{ file: ".github/workflows/ci.yml", lines: 1 }] }, m))).toEqual(["protect"]);
  expect(why(ok({ changes: [{ file: "web/package.json", lines: 1 }] }, m))).toEqual(["protect"]);
  expect(why(ok({ changes: [{ file: "a", lines: 15 }, { file: "b", lines: 6 }] }, m))).toEqual(["max-lines"]);
  expect(why(ok({ changes: [{ file: "a", lines: 1 }, { file: "b", lines: 1 }, { file: "c", lines: 1 }] }, m))).toEqual(["max-files"]);
  expect(why(ok({ changes: [{ file: "logo.png" }] }, m))).toEqual(["lines-uncounted"]);
  expect(why(ok({ changes: undefined }, m))).toEqual(["changes-unreadable"]);
  expect(why(ok({ changes: undefined }))).toEqual(["changes-unreadable"]);
});

test("a protected folder holds every file under it", () => {
  expect(why(ok({ changes: [{ file: "migrations/001.sql", lines: 3 }] }, { protect: ["migrations/"] }))).toEqual(["protect"]);
});

test("a change under src/acp/ is held for a live test, with or without limits", () => {
  const changes = [{ file: "src/a.ts", lines: 1 }, { file: "src/acp/session.ts", lines: 1 }];
  expect(mergeGate(ok({ changes }))).toEqual({ verdict: "hold", reasons: [{ why: "live-test", files: ["src/acp/session.ts"] }] });
  expect(why(ok({ changes }, { protect: ["docs/**"], maxLines: 100, maxFiles: 10 }))).toEqual(["live-test"]);
  expect(why(ok({ changes: [{ file: "src/acp/deep/logo.png" }] }))).toEqual(["live-test"]);
  expect(mergeGate(ok({ changes: [{ file: "src/acpx/a.ts", lines: 1 }, { file: "test/acp/a.ts", lines: 1 }] }))).toEqual({ verdict: "allow" });
});

test("the live-test reason names the files, capped, and asks for the test", () => {
  expect(reasonText({ why: "live-test", files: ["src/acp/session.ts"] })).toBe(
    "it touches src/acp/ (src/acp/session.ts), which hasn't been checked against a live agent: run a live headless test with Claude and Codex, then merge it yourself",
  );
  expect(reasonText({ why: "live-test", files: ["a", "b", "c", "d", "e"] })).toContain("(a, b, c and 2 more)");
});

test("required checks must have run and passed", () => {
  expect(why(ok({ checks: [] }))).toEqual(["missing-checks"]);
  expect(why(ok({ checks: [{ name: "ci", state: "pending" }] }))).toEqual(["pending-checks"]);
  expect(why(ok({ checks: [{ name: "ci", state: "fail" }] }))).toEqual(["failed-checks"]);
  expect(why(ok({ required: undefined }))).toEqual(["required-unreadable"]);
  expect(why(ok({ required: [] }))).toEqual(["no-required-checks"]);
});

test("merge.required wins over what GitHub says", () => {
  expect(mergeGate(ok({ required: [], checks: [{ name: "lint", state: "pass" }] }, { required: ["lint"] }))).toEqual({ verdict: "allow" });
});

test("a repo with no CI merges on the reviewers' word only when withoutChecks is set", () => {
  expect(why(ok({ required: [], checks: [] }))).toEqual(["no-required-checks"]);
  expect(why(ok({ required: [], checks: [] }, { withoutChecks: true }))).toEqual([]);
  expect(why(ok({ required: [], checks: [{ name: "x", state: "pass" }] }, { withoutChecks: true }))).toEqual(["no-required-checks"]);
});

test("perRun and the cooldown pace the merges", () => {
  expect(why(ok({ merges: [1, 2, 3] }, { perRun: 3 }))).toEqual(["quota-reached"]);
  expect(why(ok({ merges: [1, 2] }, { perRun: 3 }))).toEqual([]);
  expect(why(ok({ merges: [900_000], now: 1_000_000 }, { cooldown: 5 }))).toEqual(["cooldown"]);
  expect(why(ok({ merges: [600_000], now: 1_000_000 }, { cooldown: 5 }))).toEqual([]);
  expect(why(ok({ merges: undefined }))).toEqual(["merges-unreadable"]);
});

test("a halt holds everything, and every broken rule is named", () => {
  expect(why(ok({ halted: "since today" }))).toEqual(["halted"]);
  const g = mergeGate(ok({ risk: "high", checks: [{ name: "ci", state: "fail" }], changes: [{ file: "a", lines: 99 }] }, { maxLines: 10 }));
  expect(g.verdict === "hold" && g.reasons.map((r) => r.why)).toEqual(["max-risk", "failed-checks", "max-lines"]);
});

test("a merge: block that doesn't read turns merging off", () => {
  for (const raw of [{ maxRisk: "hihg" }, { maxRisk: "low", maxLines: 0 }, { perRun: 1.5 }, { cooldown: -1 }, { protect: "src" }, "yes", []]) {
    const m = parseMerge(raw);
    expect(m.maxRisk).toBe("none");
    expect(m.problem).toBeTruthy();
  }
  expect(why(ok({}, { problem: "merge.maxRisk must be none" }))).toEqual(["bad-config"]);
});

test("parseMerge reads every setting and defaults to the user merging", () => {
  expect(parseMerge(undefined)).toEqual(defaultMerge);
  expect(defaultMerge.maxRisk).toBe("none");
  expect(parseMerge({ maxRisk: "low", protect: ["a/**"], maxLines: 200, maxFiles: 5, perRun: 2, cooldown: 10, required: ["ci"], withoutChecks: true })).toEqual({
    maxRisk: "low", protect: ["a/**"], maxLines: 200, maxFiles: 5, perRun: 2, cooldown: 10, required: ["ci"], withoutChecks: true,
  });
});

test("the hold message names each rule in words", () => {
  const g = mergeGate(ok({ risk: "high", changes: [{ file: ".github/x.yml", lines: 1 }] }, { protect: [".github/**"] }));
  const text = holdText(g.verdict === "hold" ? g.reasons : []);
  expect(text).toContain('its risk is high (merge.maxRisk is "medium")');
  expect(text).toContain("protected path .github/x.yml (merge.protect)");
  expect(holdText([{ why: "user-merges" }])).toBe('Held for you: merge.maxRisk is "none", so you merge every PR.');
  expect(reasonText({ why: "cooldown", minutes: 5, waitMs: 61_000 })).toContain("2 more minutes");
});

test("numstat output becomes changes, with binary files uncounted", () => {
  expect(parseNumstat("3\t1\tsrc/a.ts\0-\t-\tlogo.png\0")).toEqual([{ file: "src/a.ts", lines: 4 }, { file: "logo.png" }]);
  expect(parseNumstat("")).toEqual([]);
  expect(parseNumstat("junk\0")).toBeUndefined();
});
