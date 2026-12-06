import { expect, test } from "bun:test";
import { usageLimit } from "../src/acp/limits.ts";

test("spots Claude's usage limit message", () => {
  expect(usageLimit("You've hit your 5-hour limit · resets 12:40pm (Europe/London)")).toBe("You've hit your 5-hour limit · resets 12:40pm (Europe/London)");
  expect(usageLimit("Done. I added src/hello.ts.")).toBeUndefined();
  expect(usageLimit("I raised the rate limit in config.ts")).toBeUndefined();
});
