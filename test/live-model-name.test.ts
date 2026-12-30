import { expect, test } from "bun:test";
import { liveModelName, type OfferedOption } from "../src/acp/session.ts";

const model = (current: string, choices: { value: string; name?: string; description?: string }[]): OfferedOption[] => [
  { id: "model", category: "model", current, values: choices.map((c) => c.value), choices },
];

test("a Claude choice name gives a short lower-case model", () => {
  expect(
    liveModelName("claude", model("opus", [{ value: "opus", name: "Opus 5.5", description: "For complex work" }])),
  ).toBe("opus-5.5");
});

test("Claude's default choice reads its description", () => {
  expect(
    liveModelName(
      "claude",
      model("default", [{ value: "default", name: "Default (recommended)", description: "Opus 5.5" }]),
    ),
  ).toBe("opus-5.5");
});

test("a full ID with no usable name is shortened", () => {
  expect(liveModelName("claude", model("claude-opus-4-8", [{ value: "claude-opus-4-8" }]))).toBe("opus-4.8");
  expect(liveModelName("claude", model("claude-haiku-4-5-20251001", [{ value: "claude-haiku-4-5-20251001" }]))).toBe(
    "haiku-4.5",
  );
  expect(liveModelName("claude", model("claude-opus-5", [{ value: "claude-opus-5" }]))).toBe("opus-5");
});

test("no usable name gives undefined", () => {
  expect(
    liveModelName("claude", model("default", [{ value: "default", name: "Default (recommended)" }])),
  ).toBeUndefined();
  expect(liveModelName("claude", model("mystery", [{ value: "mystery", name: "Mystery" }]))).toBeUndefined();
  expect(liveModelName("claude", [])).toBeUndefined();
  expect(liveModelName("claude", undefined)).toBeUndefined();
  expect(liveModelName("codex", model("gpt-6.2-sol", [{ value: "gpt-6.2-sol", name: "GPT 6.2" }]))).toBeUndefined();
});
