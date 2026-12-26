import { expect, test } from "bun:test";
import { limitError, limitOf, usageLimit, UsageLimitError } from "../src/acp/limits.ts";

test("spots Claude's usage limit message", () => {
  expect(usageLimit("You've hit your 5-hour limit · resets 12:40pm (Europe/London)")).toBe("You've hit your 5-hour limit · resets 12:40pm (Europe/London)");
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

const QUOTA = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.";

test("spots Antigravity's quota message, with or without its sign and reset time, and after other text", () => {
  const said = QUOTA.slice(2), short = said.replace(" Resets in 1h8m14s.", "");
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
