import { expect, test } from "bun:test";
import { defaultSpecTemplate } from "../src/config/workflow.ts";
import {
  addAddedPaths,
  addWaiver,
  checkSpec,
  parseAddedPaths,
  parseOwnedPaths,
  parseWaivers,
} from "../src/tasks/spec.ts";

test("owned paths come from the backticked bullets under the heading", () => {
  const spec =
    "# T\n\n## Owned paths\n- `src/a.ts` - the module\n- `./docs/`\n* `src/ui/**`\n1. `test/a.test.ts`\n- no backticks here\n\n## Out of scope\n- `src/other.ts`\n";
  expect(parseOwnedPaths(spec)).toEqual(["src/a.ts", "docs", "src/ui", "test/a.test.ts"]);
});

test("a missing or empty section gives undefined", () => {
  expect(parseOwnedPaths("# T\n\n## What to build\nx")).toBeUndefined();
  expect(parseOwnedPaths("## Owned paths\n- nothing yet\n")).toBeUndefined();
  expect(parseOwnedPaths(defaultSpecTemplate)).toBeUndefined();
});

test("waivers are added under one section, and the rest of the spec still reads", () => {
  const spec = "## Acceptance criteria\n1. a\n\n## Owned paths\n- `src/a.ts`\n";
  expect(parseWaivers(spec)).toEqual([]);
  const one = addWaiver(spec, { criterion: "1. a - the first", reason: "r1" });
  // A section after it stays after it.
  const two = addWaiver(one + "\n## Notes\n- n\n", { criterion: "2. b", reason: "r2" });
  expect(parseWaivers(two)).toEqual([
    { criterion: "1. a - the first", reason: "r1" },
    { criterion: "2. b", reason: "r2" },
  ]);
  expect(two.indexOf("2. b")).toBeLessThan(two.indexOf("## Notes"));
  expect(parseOwnedPaths(two)).toEqual(["src/a.ts"]);
  expect(checkSpec(two, "## Acceptance criteria\n## Owned paths\n")).toEqual([]);
});

test("added paths are kept in their own section, which isn't read as the spec's owned paths", () => {
  const spec = "## Owned paths\n- `src/a.ts`\n";
  expect(addAddedPaths(spec, [], "r")).toBe(spec);
  const one = addAddedPaths(spec, ["a.ts"], "R\nover two lines");
  const two = addAddedPaths(addWaiver(one, { criterion: "1. x", reason: "w" }), ["b.ts", "c"], "S");
  expect(parseAddedPaths(two)).toEqual([
    { path: "a.ts", reason: "R over two lines" },
    { path: "b.ts", reason: "S" },
    { path: "c", reason: "S" },
  ]);
  expect(two.match(/## Added owned paths/g)).toHaveLength(1);
  expect(parseWaivers(two)).toEqual([{ criterion: "1. x", reason: "w" }]);
  expect(parseOwnedPaths(two)).toEqual(["src/a.ts"]);
});
