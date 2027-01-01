import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { expect, onTestFinished, test } from "bun:test";
import {
  commentText,
  lineNumber,
  proseSections,
  quoted,
  regrown,
  specRows,
  walkRows,
  type Row,
} from "../src/tui/thread/comment.ts";
import { diffSpec, parseSpec } from "../src/tui/thread/spec.ts";
import type { SpecItem } from "../src/tui/thread/thread.tsx";
import { pickLines, type WalkthroughStep } from "../src/tasks/results/walkthrough.ts";

const before = parseSpec("## Acceptance criteria\n1. Old one.\n\n## Owned paths\n- `src/old.ts`\n");
const spec = parseSpec(
  [
    "# Queue",
    "",
    "## What to build",
    "A long line of prose.",
    "- a bullet",
    "  - nested",
    "",
    "```",
    "bun test",
    "```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "## Acceptance criteria",
    "1. The first.",
    "2. The second, which",
    "   runs over.",
    "",
    "## Owned paths",
    "- `src/new.ts`",
    "",
    "## Out of scope",
    "- Nothing.",
  ].join("\n"),
);
const item: SpecItem = {
  kind: "spec",
  version: 2,
  latest: true,
  label: "Spec v2 · 2 added, 1 removed",
  spec,
  checks: ["bun test"],
  diff: diffSpec(before, spec),
};

const picks = (rows: Row[]) => rows.flatMap((r) => (r.pick ? [r.pick] : []));

test("every heading, line of prose, criterion and owned path of a spec can be picked, with its section", () => {
  const got = picks(specRows(item));
  expect(got.map((p) => p.n)).toEqual(got.map((_, i) => i));
  expect(got.map((p) => [p.source.replace("Spec v2", ""), p.quote])).toEqual([
    [", Queue", "# Queue"],
    [", What to build", "## What to build"],
    [", What to build", "A long line of prose."],
    [", What to build", "- a bullet"],
    [", What to build", "  - nested"],
    [", What to build", "bun test"],
    [", What to build", "| a | b |"],
    [", What to build", "| 1 | 2 |"],
    [", Acceptance criteria", "## Acceptance criteria"],
    [", Acceptance criteria", "1. The first."],
    [", Acceptance criteria", "2. The second, which\nruns over."],
    [", Out of scope", "## Out of scope"],
    [", Out of scope", "- Nothing."],
    [", Owned paths", "## Owned paths"],
    [", Owned paths", "src/new.ts"],
  ]);
});

/** Each pickable line of a spec with this Markdown, with its section. */
const sourced = (lines: string[]) =>
  picks(
    specRows({
      kind: "spec",
      version: 1,
      latest: true,
      label: "Spec v1",
      spec: parseSpec(lines.join("\n")),
      checks: [],
    }),
  ).map((p) => [p.source.replace(/^Spec v1(, )?/, ""), p.quote]);

for (const fence of ["```", "~~~"])
  test(`a # line inside a ${fence} fence starts no section`, () => {
    expect(
      sourced([
        "## Setup",
        "Run this:",
        fence + "sh",
        "# install",
        "bun install",
        fence,
        "Then wait.",
        "## Next",
        "Go.",
      ]),
    ).toEqual([
      ["Setup", "## Setup"],
      ["Setup", "Run this:"],
      ["Setup", "# install"],
      ["Setup", "bun install"],
      ["Setup", "Then wait."],
      ["Next", "## Next"],
      ["Next", "Go."],
    ]);
  });

test("a spec with \\r\\n line endings names the same sections and quotes the same lines", () => {
  const lines = [
    "Intro.",
    "# Queue",
    "",
    "## What to build",
    "A thing.",
    "",
    "```sh",
    "# install",
    "```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "## Out of scope",
    "- Nothing.",
  ];
  const crlf = sourced([lines.join("\r\n")]);
  expect(crlf).toContainEqual(["What to build", "A thing."]);
  expect(crlf).toEqual(sourced(lines));
});

test("a fence ends only at a matching one, and what only looks like a fence hides no heading", () => {
  const heads = (...lines: string[]) => proseSections(lines.join("\n")).map((s) => s.head);
  expect(heads("# A", "````md", "```", "# no", "```", "# no", "````", "# B")).toEqual(["A", "B"]);
  expect(heads("# A", "~~~", "```", "# no", "~~~", "# B")).toEqual(["A", "B"]);
  // Fences in a list item, on its first line or under it.
  expect(heads("# A", "- ```sh", "  # no", "  ```", "# B")).toEqual(["A", "B"]);
  expect(heads("# A", "1. Run:", "    ```sh", "# no", "    ```", "# B")).toEqual(["A", "B"]);
  // Code on one line isn't a fence.
  expect(heads("# A", "```npm test```", "# B")).toEqual(["A", "B"]);
  expect(heads("before", "# A", "", "###### B")).toEqual(["", "A", "B"]);
});

test("a command block, drawn whole before and after n, moves nothing, and a folded block of the same length does", () => {
  const rows = (lang: string) =>
    walkRows([
      {
        title: "T",
        why: ["```" + lang, ...Array.from({ length: 12 }, (_, i) => "line " + i), "```", "", "After."].join("\n"),
        blocks: [],
      },
    ]);
  // Scrolled past the block, with the height it was drawn at before.
  const at = (i: number) => ({ top: i, height: 1 });
  expect(regrown(rows("command"), at, 13, [12])).toBe(0);
  expect(regrown(rows("sh"), at, 13, [7])).toBe(5);
});

test("a spec's removed lines and checks are drawn but can't be picked", () => {
  const unpicked = specRows(item)
    .filter((r) => !r.pick)
    .map((r) => ("text" in r ? r.text : ""));
  expect(unpicked).toEqual(["|---|---|", "Old one.", "src/old.ts", "Checks", "bun test"]);
});

const block = { path: "src/a.ts", lines: [" const a = 1;", "-const b = 2;", "+const b = 3;", " const c = 4;"] };
const steps: WalkthroughStep[] = [
  { title: "First", why: "Because.", blocks: [] },
  { title: "Second", why: "One.\n\nTwo.", blocks: [block] },
];

test("every line of a walkthrough's text and diff can be picked, with its step", () => {
  expect(picks(walkRows(steps)).map((p) => [p.source.replace("the walkthrough, ", ""), p.quote])).toEqual([
    ["step 1", "1. First"],
    ["step 1", "Because."],
    ["step 2", "2. Second"],
    ["step 2", "One."],
    ["step 2", "Two."],
    ["step 2", "src/a.ts"],
    ...block.lines.map((l) => ["step 2", l]),
  ]);
});

test("a comment's text is the source, the whole line quoted, and the note", () => {
  expect(
    commentText({ source: "Spec v2, Acceptance criteria", quote: "2. The second, which\nruns over." }, "Say how."),
  ).toBe("On Spec v2, Acceptance criteria:\n> 2. The second, which\n> runs over.\n\nSay how.");
});

const diff = (lines: string[], header = "") =>
  `diff --git a/x b/x\n${header}--- a/x\n+++ b/x\n@@ -1 +1 @@\n${lines.join("\n")}\n`;

test("a diff line's number is found in the file's diff, and a removed line takes the number now in its place", () => {
  const whole = diff([" one", " const a = 1;", "-const b = 2;", "+const b = 3;", " const c = 4;", " five"]);
  expect(block.lines.map((_, i) => lineNumber(block.lines, i, whole))).toEqual([2, 3, 3, 4]);
  // A block that ends on a removal, one of removals only, and a deleted file's lines, which have their old numbers.
  expect(lineNumber([" a", "-b"], 1, diff([" a", "-b", " c"]))).toBe(2);
  expect(lineNumber(["-b", "-c"], 1, diff([" a", "-b", "-c", " d"]))).toBe(2);
  expect(lineNumber(["-b", "-c"], 1, diff(["-a", "-b", "-c"], "deleted file mode 100644\n"))).toBe(3);
  // A line that reads as context in the block and as added in the diff, as after a rebase.
  expect(lineNumber([" b"], 0, diff([" a", "+b"]))).toBe(2);
});

test("a ref that starts partway through a rewrite still places its lines", () => {
  const whole = diff([" one", "-a", "+x", "+y", " two"]);
  // What a walkthrough saves for a ref to y's line alone: every removed line, then only the added lines in range.
  const part = pickLines(whole, 3, 3)!.lines;
  expect(part).toEqual(["-a", "+y"]);
  expect(part.map((_, i) => lineNumber(part, i, whole))).toEqual([2, 3]);
});

test("a diff line that's in the file twice, or not at all, has no number", () => {
  const twice = diff(["+}", " a", "+}"]);
  expect(lineNumber(["+}"], 0, twice)).toBeUndefined();
  expect(lineNumber(["+gone"], 0, twice)).toBeUndefined();
  // The removed line beside it says which.
  expect(lineNumber(["-x", "+}"], 1, diff(["+}", " a", "-x", "+}"]))).toBe(3);
});

test("a diff line's source names its file and line, from the task's worktree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    $`git -c user.name=t -c user.email=t@t -c commit.gpgsign=false ${args}`.cwd(dir).quiet().text();
  await git("init", "-q");
  await Bun.write(join(dir, "a.ts"), "one\ntwo\n");
  await git("add", "a.ts");
  await git("commit", "-qm", "base");
  const base = (await git("rev-parse", "HEAD")).trim();
  await Bun.write(join(dir, "a.ts"), "one\nnew\ntwo\n");
  await git("commit", "-qam", "change");
  const pick = {
    n: 0,
    source: "the walkthrough, step 2",
    quote: "+new",
    diff: { block: { path: "a.ts", lines: ["+new"] }, index: 0 },
  };
  expect(quoted(pick, { worktree: dir, base })).toEqual({ source: "the walkthrough, step 2, a.ts:2", quote: "+new" });
  // With nowhere to look, the file alone.
  expect(quoted(pick, {}).source).toBe("the walkthrough, step 2, a.ts");
  expect(quoted(pick, { worktree: join(dir, "gone"), base }).source).toBe("the walkthrough, step 2, a.ts");
});
