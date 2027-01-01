import type { ReviewsRanOut, Verdict } from "../tasks/results/review.ts";
import { waiverList, type Waiver } from "../tasks/results/spec.ts";
import { botSection, type BotHold, type BotRecord, type ReviewBot } from "./bot.ts";

/** How risky reviewers rated a task. */
export type Risk = "low" | "medium" | "high";
export type MaxRisk = Risk | "none";
const RISKS: Risk[] = ["low", "medium", "high"];

/** The `merge:` block of .orbit/workflow.yaml. A task saves it in task.json, so cooldown and required keep the names those files have (ADR 0063). */
export type MergeConfig = {
  /** The highest risk Orbit merges by itself. "none" means you merge every PR. */
  maxRisk: MaxRisk;
  protect: string[];
  /** The most lines a PR may change. Unset, there's no limit, and a file whose lines can't be counted doesn't hold it. */
  maxLines?: number;
  /** The most files a PR may change. Unset, there's no limit. */
  maxFiles?: number;
  /** cooldownMinutes: minutes Orbit waits after a merge before the next one. */
  cooldown: number;
  /** requiredChecks: checks that must pass. Unset, they're read from GitHub's rules for the base branch. */
  required?: string[];
  /** Times Orbit reruns a failed check on a PR's head before sending the task back. 0 means no rerun. */
  checkRetries: number;
  /** A repo with no required checks and no CI merges on the reviewers' word alone. */
  withoutChecks: boolean;
  /** A task whose lifecycle has no review stage can merge by itself. Its missing risk counts as medium. Ignored where there is a review stage. */
  withoutReview: boolean;
  /** The review bot whose check Orbit waits for on every PR. Unset, none. */
  reviewBot?: ReviewBot;
  /** Set when the block couldn't be read. Merging is off until it's fixed. */
  problem?: string;
};

export const defaultMerge: MergeConfig = {
  maxRisk: "none",
  protect: [],
  cooldown: 0,
  withoutChecks: false,
  withoutReview: false,
  checkRetries: 1,
};

/**
 * Reads the `merge:` block. A key left unset is filled from base, the autonomy level's policy. A bad value turns merging
 * off, so a typo never lets Orbit merge.
 */
export function parseMerge(raw: unknown, base: MergeConfig = defaultMerge): MergeConfig {
  if (raw === undefined || raw === null) return base;
  const bad = (problem: string): MergeConfig => ({ ...defaultMerge, maxRisk: "none", problem });
  if (typeof raw !== "object" || Array.isArray(raw)) return bad("merge: must be a block of settings");
  const m = raw as Record<string, unknown>;
  // A maxRisk written empty is "none", never the level's.
  const maxRisk = m.maxRisk === undefined ? base.maxRisk : (m.maxRisk ?? "none");
  if (maxRisk !== "none" && !RISKS.includes(maxRisk as Risk))
    return bad(`merge.maxRisk must be none, low, medium or high, not ${JSON.stringify(maxRisk)}`);
  const count = (key: string, min: number): number | undefined | Error => {
    const v = m[key];
    if (v === undefined) return undefined;
    return typeof v === "number" && Number.isInteger(v) && v >= min
      ? v
      : new Error(`merge.${key} must be a whole number${min ? " above 0" : ", 0 or more"}`);
  };
  /** A size limit: the level's when unset, and undefined, which is no limit, when written as none. */
  const limit = (key: "maxLines" | "maxFiles"): number | undefined | Error => {
    if (m[key] === undefined) return base[key];
    if (m[key] === "none") return undefined;
    const n = count(key, 1);
    return n instanceof Error ? new Error(`${n.message}, or none for no limit`) : n;
  };
  const maxLines = limit("maxLines"),
    maxFiles = limit("maxFiles"),
    checkRetries = count("checkRetries", 0);
  const cooldown = m.cooldownMinutes === undefined ? base.cooldown : m.cooldownMinutes;
  for (const v of [maxLines, maxFiles, checkRetries]) if (v instanceof Error) return bad(v.message);
  if (typeof cooldown !== "number" || !Number.isFinite(cooldown) || cooldown < 0)
    return bad("merge.cooldownMinutes must be a number of minutes, 0 or more");
  const list = (key: string): string[] | undefined | Error => {
    const v = m[key];
    if (v === undefined) return undefined;
    return Array.isArray(v) && v.every((x) => typeof x === "string")
      ? (v as string[])
      : new Error(`merge.${key} must be a list of text`);
  };
  if (m.withoutReview !== undefined && typeof m.withoutReview !== "boolean")
    return bad("merge.withoutReview must be true or false");
  const reviewBot = m.reviewBot === undefined ? undefined : parseReviewBot(m.reviewBot);
  if (typeof reviewBot === "string") return bad(reviewBot);
  const protect = list("protect"),
    required = list("requiredChecks");
  for (const v of [protect, required]) if (v instanceof Error) return bad(v.message);
  return {
    ...base,
    maxRisk: maxRisk as MaxRisk,
    protect: (protect as string[] | undefined) ?? base.protect,
    maxLines: maxLines as number | undefined,
    maxFiles: maxFiles as number | undefined,
    cooldown,
    ...(required ? { required: required as string[] } : {}),
    withoutChecks: m.withoutChecks === undefined ? base.withoutChecks : m.withoutChecks === true,
    withoutReview: m.withoutReview === undefined ? base.withoutReview : m.withoutReview === true,
    checkRetries: (checkRetries as number | undefined) ?? base.checkRetries,
    ...(reviewBot ? { reviewBot } : {}),
  };
}

export const BOT_ROUNDS = 3;

/** The reviewBot block, or what's wrong with it. */
function parseReviewBot(raw: unknown): ReviewBot | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return "merge.reviewBot must be a block with check and login";
  const { check, login, rounds = BOT_ROUNDS } = raw as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
  if (!text(check)) return "merge.reviewBot.check must be the name of the bot's check";
  if (!text(login)) return "merge.reviewBot.login must be the bot's GitHub login";
  if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1)
    return "merge.reviewBot.rounds must be a whole number above 0";
  return { check: check.trim(), login: login.trim(), rounds };
}

export type Check = { name: string; state: "pass" | "fail" | "pending" };
/** A file a PR changes. lines is missing for a file git can't count, such as an image. */
export type Change = { file: string; lines?: number };

export type Reason =
  | { why: "halted"; since: string }
  | { why: "bad-config"; problem: string }
  /** No lifecycle has the task's name. name is missing for a task saved before the repo had lifecycles:. */
  | { why: "no-lifecycle"; name?: string }
  | { why: "user-merges" }
  | { why: "overruled"; note: string }
  | { why: "reviews-ran-out"; stages: ReviewsRanOut[] }
  | { why: "no-review" }
  | { why: "max-risk"; risk: Risk; max: Risk }
  | { why: "required-unreadable" }
  | { why: "no-required-checks" }
  | { why: "missing-checks"; checks: string[] }
  | { why: "pending-checks"; checks: string[] }
  | { why: "failed-checks"; checks: string[] }
  /** The review bot's check failed, and the task can't go back to its worker for it. rounds: how many times it did. */
  | { why: "bot-failed"; check: string; because: "same-head" | "rounds" | "unreadable" | "no-comments"; rounds: number }
  /** The wait ended with no result from the review bot. */
  | { why: "bot-silent"; check: string; state: "missing" | "pending" }
  /** The red-green proof (proof: in workflow.yaml) didn't pass for the PR's head. note is the failed proof's reason, or the head the proof covered. */
  | { why: "proof"; state: "missing" | "failed" | "stale"; note?: string }
  | { why: "changes-unreadable" }
  | { why: "protect"; files: string[] }
  | { why: "max-lines"; lines: number; max: number }
  | { why: "lines-uncounted"; files: string[]; max: number }
  | { why: "max-files"; files: number; max: number }
  | { why: "merges-unreadable" }
  | { why: "cooldown"; minutes: number; waitMs: number };

export type Gate = { verdict: "allow" } | { verdict: "hold"; reasons: Reason[] };

export type GateInput = {
  merge: MergeConfig;
  /** The highest risk any reviewer gave. Missing counts as medium. */
  risk?: Risk;
  /** Why the PR is past the reviewers: an overrule or you opening it. Shown as written. Holds the PR for you. */
  overruled?: string;
  /** The review stages with no reviews left for the task. Holds the PR for you. */
  reviewsRanOut?: ReviewsRanOut[];
  /** Whether any reviewer gave a verdict on the task. Without one the PR is held, whatever the policy. */
  reviewed: boolean;
  /** Whether the task's lifecycle has a review stage. With none, merge.withoutReview drops the no-review hold. */
  hasReviewStage?: boolean;
  /** When orbit halt turned merging off. */
  halted?: string;
  /** Undefined when GitHub's answer couldn't be read. */
  required?: string[];
  /** Why the review bot's check holds the PR. It stands in for that check, which no other rule then reports. */
  bot?: BotHold;
  /** Whether the PR has any checks at all. */
  checks: Check[];
  /** Set only when proof: is on. result is the task's latest proof, missing when none was saved. */
  proof?: { result?: { status: "pass" | "fail" | "exempt"; head: string; reason?: string } };
  /** The PR's head commit, when GitHub gave it. */
  head?: string;
  /** Undefined when the PR's changes couldn't be listed. */
  changes?: Change[];
  /** Times of Orbit's own merges in this run. Undefined when the record couldn't be read. */
  merges?: number[];
  now: number;
};

const above = (risk: Risk | undefined, max: Risk) => RISKS.indexOf(risk ?? "medium") > RISKS.indexOf(max);

/** Whether a changed file matches a protect glob. */
export const isProtected = (file: string, globs: string[]) =>
  globs.some((g) => new Bun.Glob(g).match(file) || new Bun.Glob(g.replace(/\/+$/, "") + "/**").match(file));

/** Every rule a PR breaks, so the hold names each one. Anything Orbit can't tell holds the PR. */
export function mergeGate(i: GateInput): Gate {
  // With the user merging everything, or a config that doesn't read, the other rules don't matter.
  const early = [...configReasons(i), ...(i.bot ? [i.bot] : [])];
  if (i.merge.maxRisk === "none" || i.merge.problem) return { verdict: "hold", reasons: early };
  const reasons = [...early, ...checkReasons(i), ...proofReasons(i), ...changeReasons(i), ...paceReasons(i)];
  return reasons.length ? { verdict: "hold", reasons } : { verdict: "allow" };
}

/** Whether the PR is held for want of a reviewer's verdict. merge.withoutReview excuses a lifecycle with no review stage. */
export const needsReview = (merge: MergeConfig, reviewed: boolean, hasReviewStage = true) =>
  !reviewed && !(merge.withoutReview && !hasReviewStage);

/** Why the PR is past its reviewers: an overrule, you opening it, or no reviews left. */
export function pastReviewReasons({
  overruled,
  reviewsRanOut,
}: Pick<GateInput, "overruled" | "reviewsRanOut">): Reason[] {
  return [
    ...(overruled ? [{ why: "overruled" as const, note: overruled }] : []),
    ...(reviewsRanOut?.length ? [{ why: "reviews-ran-out" as const, stages: reviewsRanOut }] : []),
  ];
}

function configReasons(i: GateInput): Reason[] {
  const { merge, risk, reviewed, hasReviewStage, halted } = i;
  return [
    ...(halted ? [{ why: "halted" as const, since: halted }] : []),
    ...(merge.problem ? [{ why: "bad-config" as const, problem: merge.problem }] : []),
    ...(merge.maxRisk === "none" ? [{ why: "user-merges" as const }] : []),
    ...pastReviewReasons(i),
    ...(needsReview(merge, reviewed, hasReviewStage) ? [{ why: "no-review" as const }] : []),
    ...(merge.maxRisk !== "none" && above(risk, merge.maxRisk)
      ? [{ why: "max-risk" as const, risk: risk ?? "medium", max: merge.maxRisk }]
      : []),
  ];
}

function checkReasons({ merge, required, checks, bot }: GateInput): Reason[] {
  const need = merge.required ?? required;
  const named = (state: Check["state"]) => [
    ...new Set(checks.filter((c) => c.state === state && c.name !== bot?.check).map((c) => c.name)),
  ];
  const failed = named("fail"),
    pending = named("pending");
  const missing = (need ?? []).filter((n) => n !== bot?.check && !checks.some((c) => c.name === n));
  const none = need && !need.length && !(merge.withoutChecks && !checks.length);
  return [
    ...(!need ? [{ why: "required-unreadable" as const }] : none ? [{ why: "no-required-checks" as const }] : []),
    ...(missing.length ? [{ why: "missing-checks" as const, checks: missing }] : []),
    ...(pending.length ? [{ why: "pending-checks" as const, checks: pending }] : []),
    ...(failed.length ? [{ why: "failed-checks" as const, checks: failed }] : []),
  ];
}

/** With the proof on, the PR needs a passed or exempt proof of the head it merges. */
function proofReasons({ proof, head }: GateInput): Reason[] {
  if (!proof) return [];
  const r = proof.result;
  if (!r) return [{ why: "proof", state: "missing" }];
  if (r.status === "fail") return [{ why: "proof", state: "failed", note: r.reason }];
  // Without the PR's head there's no telling what the proof covered.
  if (!head || r.head !== head) return [{ why: "proof", state: "stale", note: r.head.slice(0, 7) }];
  return [];
}

function changeReasons({ merge, changes }: GateInput): Reason[] {
  const { protect, maxLines, maxFiles } = merge;
  if (!changes) return [{ why: "changes-unreadable" }];
  const hits = changes.map((c) => c.file).filter((f) => isProtected(f, protect));
  const lines = changes.reduce((n, c) => n + (c.lines ?? 0), 0);
  const uncounted = changes.filter((c) => c.lines === undefined).map((c) => c.file);
  return [
    ...(hits.length ? [{ why: "protect" as const, files: hits }] : []),
    ...(maxLines !== undefined && lines > maxLines ? [{ why: "max-lines" as const, lines, max: maxLines }] : []),
    ...(maxLines !== undefined && uncounted.length
      ? [{ why: "lines-uncounted" as const, files: uncounted, max: maxLines }]
      : []),
    ...(maxFiles !== undefined && changes.length > maxFiles
      ? [{ why: "max-files" as const, files: changes.length, max: maxFiles }]
      : []),
  ];
}

function paceReasons({ merge, merges, now }: GateInput): Reason[] {
  if (!merges) return [{ why: "merges-unreadable" }];
  const waitMs = Math.max(0, ...merges) + merge.cooldown * 60_000 - now;
  return [
    ...(merge.cooldown > 0 && merges.length && waitMs > 0
      ? [{ why: "cooldown" as const, minutes: merge.cooldown, waitMs }]
      : []),
  ];
}

const andList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));
const some = (xs: string[]) => (xs.length > 3 ? `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more` : andList(xs));
const checkList = (names: string[], one: string, many: string) =>
  `${names.length > 1 ? "checks" : "check"} ${andList(names)} ${names.length > 1 ? many : one}`;

/** What happened at and after a review stage's last review. */
function lastReviewText({ stage, lastPassed, changedAfter }: ReviewsRanOut): string {
  const last = lastPassed ? "The last review passed" : "The reviewers still wanted changes on the last review";
  if (changedAfter === undefined) return `${last}. Orbit has no record of what the worker did after it`;
  if (!changedAfter) return `${last}, and the worker didn't change the code after it`;
  // A later review stage may have seen them.
  const unseenBy = stage ? "that stage hasn't" : "nobody has";
  return `${last}. The worker then changed the code, and ${unseenBy} reviewed those changes`;
}

/** Why the PR is held when its reviews ran out, and what the user can do about it. */
function ranOutText(stages: ReviewsRanOut[]): string {
  const facts = stages.map((s) => {
    const count = `${s.reviews} ${s.reviews === 1 ? "review" : "reviews"}`;
    const where = s.stage ? ` at the ${s.stage} stage` : "";
    return `the task has had ${count}${where}, the most it can have. ${lastReviewText(s)}`;
  });
  const names = stages.flatMap((s) => s.stage ?? []);
  const setting = names.length
    ? `maxReviews on the ${andList(names)} ${names.length > 1 ? "stages" : "stage"}`
    : "stages.review.maxReviews";
  return `${facts.join("; ")}. You can allow one more review. To raise the limit for new tasks, change ${setting}`;
}

/** One rule that held a PR, in words. */
export function reasonText(r: Reason): string {
  switch (r.why) {
    case "halted":
      return `orbit halt turned merging off (${r.since}), and only orbit halt --lift turns it back on`;
    case "bad-config":
      return `${r.problem}, so merging is off until it's fixed`;
    case "no-lifecycle":
      return r.name === undefined
        ? "the task names no lifecycle and the repo now has lifecycles:, so there's no merge policy for it"
        : `its lifecycle "${r.name}" isn't in .orbit/workflow.yaml, so there's no merge policy for it`;
    case "user-merges":
      return 'merge.maxRisk is "none", so you merge every PR';
    // The note says why itself: an overrule or you opening it.
    case "overruled":
      return r.note;
    case "reviews-ran-out":
      return ranOutText(r.stages);
    case "no-review":
      return "no reviewer gave a verdict on it";
    case "max-risk":
      return `its risk is ${r.risk} (merge.maxRisk is "${r.max}")`;
    case "required-unreadable":
      return "couldn't read the base branch's required checks from GitHub (your gh token may lack permission to read the repo's rules, or the repo's plan may not offer rulesets or branch protection: set merge.requiredChecks to name the checks)";
    case "no-required-checks":
      return "the base branch has no required checks on GitHub (set merge.requiredChecks, or require one in the repo's rules)";
    case "missing-checks":
      return `required ${checkList(r.checks, "hasn't run", "haven't run")} on it`;
    case "pending-checks":
      return checkList(r.checks, "is still pending", "are still pending");
    case "failed-checks":
      return checkList(r.checks, "failed", "failed");
    case "bot-failed":
      return (
        `the review bot's check ${r.check} failed, and ` +
        {
          "same-head": "this commit already went back to the worker for it",
          rounds: `the task has had its ${r.rounds} ${r.rounds === 1 ? "round" : "rounds"} for the bot (merge.reviewBot.rounds)`,
          unreadable: "its comments couldn't be read from GitHub",
          "no-comments": "it left no unresolved review comments",
        }[r.because]
      );
    case "bot-silent":
      return `the review bot's check ${r.check} never ${r.state === "missing" ? "arrived" : "finished"}`;
    case "proof":
      return r.state === "missing"
        ? "no red-green proof of its tests was saved (proof: is on)"
        : r.state === "failed"
          ? `its red-green proof failed${r.note ? `: ${r.note}` : ""}`
          : `its red-green proof covers ${r.note || "an older commit"}, not the PR's head`;
    case "changes-unreadable":
      return "its changes couldn't be listed to check them against the merge rules";
    case "protect":
      return `it touches protected ${r.files.length > 1 ? "paths" : "path"} ${some(r.files)} (merge.protect)`;
    case "max-lines":
      return `it changes ${r.lines} lines (merge.maxLines is ${r.max})`;
    case "lines-uncounted":
      return `the lines it changes in ${some(r.files)} couldn't be counted (merge.maxLines is ${r.max})`;
    case "max-files":
      return `it changes ${r.files} files (merge.maxFiles is ${r.max})`;
    case "merges-unreadable":
      return "the record of Orbit's merges (.orbit/state/merges.jsonl) couldn't be read";
    case "cooldown":
      return `cooldown: it waits ${Math.ceil(r.waitMs / 60_000)} more minute${Math.ceil(r.waitMs / 60_000) === 1 ? "" : "s"} after the last merge (merge.cooldownMinutes is ${r.minutes})`;
  }
}

/** What you can do about one rule that held a PR. */
export function tryText(r: Reason): string {
  switch (r.why) {
    case "halted":
      return "Run `orbit halt --lift`, then merge it. Nothing merges while halted.";
    case "bad-config":
      return "Fix the `merge:` block in .orbit/workflow.yaml. Read this PR and merge it yourself.";
    case "no-lifecycle":
      return r.name === undefined
        ? "Merge it yourself, or put `lifecycle:` back in place of `lifecycles:` in .orbit/workflow.yaml."
        : `Merge it yourself, or put the lifecycle "${r.name}" back under \`lifecycles:\` in .orbit/workflow.yaml.`;
    case "user-merges":
      return "Read the PR, then merge it.";
    case "overruled":
      return "Read the PR and anything under Not re-reviewed before you merge it.";
    case "reviews-ran-out":
      return "Read the PR and anything under Not re-reviewed before you merge it, or allow one more review.";
    case "no-review":
      return "Review the PR yourself before you merge it.";
    case "max-risk":
      return "Read the PR closely before you merge it.";
    case "required-unreadable":
      return "Look at the PR's checks on GitHub yourself, or set merge.requiredChecks to name them.";
    case "no-required-checks":
      return "Test the PR yourself, or set merge.requiredChecks so later PRs are checked.";
    case "missing-checks":
      return `See on GitHub why ${andList(r.checks)} didn't run, or reply to have the task sent back.`;
    case "pending-checks":
      return `Wait for ${andList(r.checks)} to finish on GitHub, then merge it.`;
    case "failed-checks":
      return `Rerun ${andList(r.checks)} on GitHub, or reply to have the task sent back.`;
    case "bot-failed":
      return "Read what's under Review bot and the bot's review on GitHub, then merge it or reply to have the task sent back.";
    case "bot-silent":
      return "Check that the bot reviews draft PRs and every new push, and that merge.reviewBot.check is its check's exact name.";
    case "proof":
      return r.state === "failed"
        ? "Read the PR's tests yourself, or reply to have the task send them back."
        : "Check the PR's tests yourself, or retry the task so the proof runs on its latest commit.";
    case "changes-unreadable":
      return "Read the PR's changed files on GitHub before you merge it.";
    case "protect":
      return `Read ${andList(r.files)} in the PR.`;
    case "max-lines":
      return "Read the whole diff, or reply to have the task made smaller.";
    case "lines-uncounted":
      return `Look at ${andList(r.files)} in the PR.`;
    case "max-files":
      return "Read every changed file, or reply to have the task made smaller.";
    case "merges-unreadable":
      return "Check .orbit/state/merges.jsonl. You can still merge this PR.";
    case "cooldown":
      return "Wait out the cooldown, or merge it now.";
  }
}

export type Held = {
  reasons: Reason[];
  checks: Check[];
  /** The last review's verdicts. */
  verdicts: Verdict[];
  /** Why the PR is past the reviewers. With this and reviewsRanOut unset, nothing is left to re-review. */
  overruled?: string;
  reviewsRanOut?: ReviewsRanOut[];
  waivers: Waiver[];
  /** The PR's commits no reviewer saw, as "<short sha> <subject>", oldest first. Unset, there's no reviewed commit to count from. */
  commits?: string[];
  /** The review bot's rounds and the comments it has left. Unset, no bot is configured. */
  bot?: BotRecord;
  /** What the user told the worker directly. Unset, none. */
  messages?: string[];
};

/**
 * The held-PR message, for the task's thread. Built only from what code holds. The sections and
 * their order never change: an empty one says so. Only "Review bot" is left out, with no bot configured.
 */
export function heldText(held: Held): string {
  const { reasons, checks, verdicts, waivers, commits, bot, messages = [] } = held;
  const list = (xs: string[]) => xs.map((x) => "- " + x.replace(/\n/g, "\n  ")).join("\n");
  const unreviewed = pastReviewReasons(held).length
    ? verdicts.filter((v) => v.verdict === "changes").flatMap((v) => v.findings.map((f) => `${v.reviewer}: ${f}`))
    : [];
  const sections: [string, string][] = [
    ["Held because", list(reasons.map(reasonText)) || "None on record."],
    ["Not re-reviewed", list(unreviewed) || "None."],
    ["Messages to the worker", list(messages) || "None."],
    ["Commits since review", commits ? list(commits) || "None." : "None on record."],
    ["Checks", list(checks.map((c) => `${c.name}: ${c.state}`)) || "None read by the gate."],
    ...(bot ? [["Review bot", botSection(bot)] as [string, string]] : []),
    ["Waivers", waiverList(waivers) || "None."],
    ["What to try", list(reasons.map(tryText)) || "None."],
  ];
  return sections.map(([heading, body]) => `### ${heading}\n${body}`).join("\n\n");
}

/**
 * Parses git's numstat -z output into changes. A moved file becomes two, one for each path, so merge.protect and
 * merge.maxFiles see both. The lines edited in it count once, on the new path.
 */
export function parseNumstat(out: string): Change[] | undefined {
  const changes: Change[] = [];
  const fields = out.split("\0").filter(Boolean)[Symbol.iterator]();
  for (const field of fields) {
    const [, added, removed, file] = field.replace(/^\n/, "").match(/^(\d+|-)\t(\d+|-)\t([^]*)$/) ?? [];
    if (file === undefined) return undefined;
    const isBinary = added === "-";
    const lines = Number(added) + Number(removed);
    if (file) {
      changes.push(isBinary ? { file } : { file, lines });
      continue;
    }
    // git leaves the path empty for a moved file, and puts its old and new paths in the next two fields.
    const oldPath = fields.next().value;
    const newPath = fields.next().value;
    if (!oldPath || !newPath) return undefined;
    if (isBinary) changes.push({ file: oldPath }, { file: newPath });
    else changes.push({ file: oldPath, lines: 0 }, { file: newPath, lines });
  }
  return changes;
}
