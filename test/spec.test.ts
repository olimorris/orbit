import { expect, test } from "bun:test";
import { defaultSpecTemplate } from "../src/config/workflow.ts";
import { parseOwnedPaths } from "../src/tasks/spec.ts";

test("owned paths come from the backticked bullets under the heading", () => {
  const spec = "# T\n\n## Owned paths\n- `src/a.ts` - the module\n- `./docs/`\n* `src/ui/**`\n1. `test/a.test.ts`\n- no backticks here\n\n## Out of scope\n- `src/other.ts`\n";
  expect(parseOwnedPaths(spec)).toEqual(["src/a.ts", "docs", "src/ui", "test/a.test.ts"]);
});

test("a missing or empty section gives undefined", () => {
  expect(parseOwnedPaths("# T\n\n## What to build\nx")).toBeUndefined();
  expect(parseOwnedPaths("## Owned paths\n- nothing yet\n")).toBeUndefined();
  expect(parseOwnedPaths(defaultSpecTemplate)).toBeUndefined();
});
