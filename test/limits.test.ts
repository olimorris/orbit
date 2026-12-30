import { expect, test } from "bun:test";
import { limitError, limitOf, resetTime, usageLimit, UsageLimitError } from "../src/acp/limits.ts";

test("spots Claude's usage limit message", () => {
  expect(usageLimit("You've hit your 5-hour limit · resets 12:40pm (Europe/London)")).toBe(
    "You've hit your 5-hour limit · resets 12:40pm (Europe/London)",
  );
  expect(usageLimit("Done. I added src/hello.ts.")).toBeUndefined();
  expect(usageLimit("I raised the rate limit in config.ts")).toBeUndefined();
});

test("a reply that only mentions a limit isn't one", () => {
  expect(usageLimit("Done.\nYou've hit your 5-hour limit · resets 12:40pm")).toBeUndefined();
  expect(usageLimit("The message says: You've hit your 5-hour limit")).toBeUndefined();
  expect(usageLimit("I added a note about the usage limit and when it resets")).toBeUndefined();
});

test("spots a quota or limit stop error, and reads a limit back from an error's text", () => {
  expect(limitError("Quota exceeded. Check your plan and billing details.")).toBe(true);
  expect(limitError("model overloaded")).toBe(false);
  const e = new UsageLimitError("codex", "Quota exceeded.");
  expect(e.message).toBe("Codex usage limit: Quota exceeded.");
  expect(limitOf(e)).toBe("Quota exceeded.");
  expect(limitOf(e.message)).toBe("Quota exceeded.");
  expect(limitOf(new Error("boom"))).toBeUndefined();
});

const QUOTA =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.";

test("spots Antigravity's quota message, with or without its sign and reset time, and after other text", () => {
  const said = QUOTA.slice(2),
    short = said.replace(" Resets in 1h8m14s.", "");
  expect(usageLimit(QUOTA)).toBe(said);
  expect(usageLimit(said)).toBe(said);
  expect(usageLimit("⚠ " + short)).toBe(short);
  expect(usageLimit(short)).toBe(short);
  expect(usageLimit("⚠️ " + said)).toBe(said);
  expect(usageLimit(`I'll read the diff first.\n\n${said}\n`)).toBe(said);
  expect(usageLimit(`I'll read the diff first.${QUOTA}`)).toBe(said);
  expect(limitError(QUOTA)).toBe(true);
});

test("a reply that only mentions Antigravity's quota message isn't one", () => {
  expect(usageLimit("The gate holds the PR with quota reached.")).toBeUndefined();
  expect(usageLimit(`The new test uses "${QUOTA}"`)).toBeUndefined();
  expect(usageLimit(`The message is: ${QUOTA.slice(2)}`)).toBeUndefined();
  expect(usageLimit(`${QUOTA}\n\nThat's the message the code now matches.`)).toBeUndefined();
});

test("spots the other ways Claude and Codex say the plan is used up, as a reply and in an error", () => {
  for (const said of [
    "You've reached your weekly limit · resets Mon 9am",
    "You're out of usage credits · add funds to continue",
    "You're out of extra usage · resets 3pm",
    "Your org is out of usage · contact your admin",
    "Your seat type doesn't include usage credits",
    "Your seat type doesn't include extra usage",
    "Your usage allocation has been disabled by your admin",
    "Your group's usage limit is set to $0",
    "Fable 5 requires usage credits",
    "Quota exceeded. Check your plan and billing details.",
    "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits",
    "Your workspace is out of credits. Add credits to continue.",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
  ]) {
    expect(usageLimit(said)).toBe(said);
    expect(limitError(`Internal error: ${said}`)).toBe(true);
    expect(usageLimit(`I added a test for "${said}"`)).toBeUndefined();
  }
});

const at = (iso: string) => Date.parse(iso);
const NOW = at("2026-12-26T18:46:00Z");

test("reads a reset time given as a wait", () => {
  expect(resetTime(QUOTA, NOW)).toBe(NOW + ((60 + 8) * 60 + 14) * 1000);
  expect(resetTime("Individual quota reached. Resets in 45s", NOW)).toBe(NOW + 45_000);
  expect(resetTime("Individual quota reached. Resets in 2d 3h.", NOW)).toBe(NOW + 51 * 3_600_000);
});

test("reads a reset time given as a clock time, in the named zone", () => {
  const read = (when: string, now = NOW) => resetTime(`You've hit your 5-hour limit · resets ${when}`, now);
  expect(read("11pm (Europe/London)")).toBe(at("2026-12-26T23:00:00Z"));
  expect(read("11pm (America/New_York)")).toBe(at("2026-12-27T04:00:00Z"));
  expect(read("12:40pm (Europe/London)")).toBe(at("2026-12-27T12:40:00Z"));
  expect(read("12am (UTC)")).toBe(at("2026-12-27T00:00:00Z"));
  // Summer time starts in between: 9am there is an hour earlier in UTC than the day before.
  expect(read("9am (Europe/London)", at("2026-03-28T20:00:00Z"))).toBe(at("2026-03-29T08:00:00Z"));
});

test("reads a clock time with no zone as local time", () => {
  const now = new Date(2026, 11, 26, 9, 0).getTime();
  expect(resetTime("You've hit your 5-hour limit · resets 12:40pm", now)).toBe(
    new Date(2026, 11, 26, 12, 40).getTime(),
  );
});

test("a clock time that passed less than 5 minutes ago means now, not tomorrow", () => {
  const read = (now: string, when = "12:40pm") =>
    resetTime(`You've hit your 5-hour limit · resets ${when} (UTC)`, at(now));
  expect(read("2026-12-26T12:44:59Z")).toBe(at("2026-12-26T12:44:59Z"));
  expect(read("2026-12-26T12:45:00Z")).toBe(at("2026-12-27T12:40:00Z"));
  expect(read("2026-12-27T00:01:00Z", "11:59pm")).toBe(at("2026-12-27T00:01:00Z"));
});

test("a message with no time, or one that isn't sure, gives none", () => {
  for (const said of [
    "Quota exceeded. Check your plan and billing details.",
    "You've hit your 5-hour limit",
    "You've reached your weekly limit · resets Mon 9am",
    "You've reached your weekly limit · resets Dec 29, 9am",
    "You've reached your weekly limit · resets 9am on Dec 29",
    "You've reached your weekly limit · resets 9am, Dec 29",
    "You've hit your 5-hour limit · resets 13:40pm",
    "You've hit your 5-hour limit · resets 11pm (Mars/Olympus)",
    "Individual quota reached. Resets in 3 weeks",
    "Individual quota reached. Resets in 2d or so",
  ])
    expect([said, resetTime(said, NOW)]).toEqual([said, undefined]);
});
