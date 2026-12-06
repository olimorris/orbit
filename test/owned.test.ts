import { expect, test } from "bun:test";
import { isOwned, preToolUse } from "../src/guard/owned.ts";

test("allows edits inside an owned path", () => {
  expect(isOwned("/repo", "src/a.ts", ["src"])).toBe(true);
  expect(isOwned("/repo", "/repo/src/deep/a.ts", ["src/"])).toBe(true);
  expect(isOwned("/repo", "README.md", ["README.md"])).toBe(true);
});

test("refuses edits outside, including lookalike prefixes and escapes", () => {
  expect(isOwned("/repo", "docs/a.md", ["src"])).toBe(false);
  expect(isOwned("/repo", "srcx/a.ts", ["src"])).toBe(false);
  expect(isOwned("/repo", "../other/src/a.ts", ["src"])).toBe(false);
  expect(isOwned("/repo", "/repo", ["src"])).toBe(false);
});

test("the hook denies with a reason that points at the orchestrator", () => {
  const out = JSON.parse(preToolUse({ cwd: "/repo", tool_input: { file_path: "docs/a.md" } }, ["src"]));
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  expect(out.hookSpecificOutput.permissionDecisionReason).toContain("orchestrator");
  expect(preToolUse({ cwd: "/repo", tool_input: { file_path: "src/a.ts" } }, ["src"])).toBe("");
  expect(preToolUse({ cwd: "/repo", tool_input: { command: "ls" } }, ["src"])).toBe("");
});

test("a glob owns the files it matches", () => {
  expect(isOwned("/repo", "src/a.ts", ["src/*.ts"])).toBe(true);
  expect(isOwned("/repo", "src/x/a.ts", ["src/**/*.ts"])).toBe(true);
  expect(isOwned("/repo", "docs/a.md", ["src/*.ts"])).toBe(false);
});
