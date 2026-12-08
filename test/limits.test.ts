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
