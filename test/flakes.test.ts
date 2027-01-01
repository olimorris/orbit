// What a failed run's output names, and what the flake record keeps and tells the orchestrator.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { failedTests, Flakes, FLAKES_FILE, type FlakeRecord } from "../src/tasks/results/flakes.ts";
import { tempDir } from "./temp.ts";

const named: [string, string[]][] = [
  ["(fail) cart > adds an item [12.34ms]", ["cart > adds an item"]],
  ["✕ adds an item (5 ms)", ["adds an item"]],
  ["FAILED tests/test_cart.py::test_add - assert 3 == 4", ["tests/test_cart.py::test_add"]],
  ["--- FAIL: TestAdd (0.00s)", ["TestAdd"]],
  ["test cart::adds ... FAILED", ["cart::adds"]],
  ["not ok 3 - adds an item", ["adds an item"]],
  ["1 failed, 3 passed", []],
  ['error: script "test" exited with code 1', []],
  // Other runners' lines.
  ["    --- FAIL: TestAdd/with_tax (0.00s)", ["TestAdd/with_tax"]],
  ["FAIL\texample.com/cart\t0.013s", ["example.com/cart"]],
  [" × src/cart.test.ts > cart > adds an item 12ms", ["src/cart.test.ts > cart > adds an item"]],
  ["× src/cart.test.ts (3 tests | 1 failed) 12ms", ["src/cart.test.ts"]],
  ["not ok 3 - adds an item # time=5.1ms", ["adds an item"]],
  ["not ok 3 - adds an item # TODO later", []],
  ["FAIL: test_add (tests.test_cart.TestCart)", ["test_add (tests.test_cart.TestCart)"]],
  ["CartTest > addsItem() FAILED", ["CartTest > addsItem()"]],
  ["tests/test_cart.py::test_add FAILED    [ 50%]", ["tests/test_cart.py::test_add"]],
  ["FAILED tests/t.py::test_add[a b] - assert 1 == 2", ["tests/t.py::test_add[a b]"]],
  ["FAILED tests/t.py::test_wait[5s] - assert 1 == 2", ["tests/t.py::test_wait[5s]"]],
  ["FAILED tests/t.py::test_wait[10s] - assert 1 == 2", ["tests/t.py::test_wait[10s]"]],
  ["tests/t.py::test_wait[5s] FAILED    [ 50%]", ["tests/t.py::test_wait[5s]"]],
  ["FAILED tests/t.py::test_load[50%]", ["tests/t.py::test_load[50%]"]],
  ["✘  7 [chromium] › cart.spec.ts:5:3 › adds an item (1.2s)", ["[chromium] › cart.spec.ts:5:3 › adds an item"]],
  ["✗ cart - adds an item", ["cart - adds an item"]],
  ["✗ waits for 5s (5001 ms)", ["waits for 5s"]],
  ["✗ error 404", ["error 404"]],
  ["\x1b[31m✗\x1b[0m adds an item", ["adds an item"]],
  ["ci\tRun tests\t2027-01-01T10:00:00.1234567Z (fail) adds an item [2ms]", ["adds an item"]],
  // Counts, headings and bare markers.
  ["FAILED (failures=1, errors=2)", []],
  ["FAILED | 1 passed | 1 failed (10ms)", []],
  ["✖ 3 problems (3 errors, 0 warnings)", []],
  ["FAILED 1 failed, 3 passed in 0.12s", []],
  ["test result: FAILED. 1 passed; 1 failed; 0 ignored", []],
  ["✖ failing tests:", []],
  ["● Test suite failed to run", []],
  ["● Console", []],
  ["● Console › logs a line", ["Console › logs a line"]],
  ["BUILD FAILED", []],
  ["FAIL", []],
  ["●●●", []],
];
for (const [line, names] of named) {
  test(`${JSON.stringify(line)} names ${names.length ? names.join(", ") : "nothing"}`, () => {
    expect(failedTests(line)).toEqual(names);
  });
}

test("runs that differ only in durations, test numbers or pytest's reason give the same name", () => {
  for (const [a, b] of [
    ["(fail) a > b [12.34ms]", "(fail) a > b [1.20s]"],
    ["(fail) a > b", "(fail) a > b [5ms]"],
    ["not ok 3 - adds", "not ok 12 - adds"],
    ["FAILED t.py::a - assert 3 == 4", "FAILED t.py::a - TimeoutError: took - 5s"],
  ] as const)
    expect(failedTests(a)).toEqual(failedTests(b));
});

test("a file counts only when the output names nothing more exact", () => {
  expect(failedTests("FAIL src/cart.test.ts\n✕ adds (5 ms)")).toEqual(["adds"]);
  expect(failedTests("FAIL src/cart.test.ts\n✕ removes (5 ms)")).toEqual(["removes"]);
  expect(failedTests("FAIL src/cart.test.ts\n1 failed")).toEqual(["src/cart.test.ts"]);
});

test("a name is given once, and not at all when the passing run fails it too", () => {
  expect(failedTests("✕ a (5 ms)\n✕ b\n✕ a (5 ms)", "✕ b (7 ms)")).toEqual(["a"]);
});

function flakes(repo = tempDir()) {
  const news: string[] = [];
  const open = () => new Flakes({ repo, taskDir: (id) => join(repo, id), wake: (text) => news.push(text) });
  const record = (): FlakeRecord => JSON.parse(readFileSync(join(repo, FLAKES_FILE), "utf8"));
  return { news, open, record };
}

test("the second flake sends one update with the evidence, and later ones send none, a restart included", () => {
  const { news, open, record } = flakes();
  open().passedOnRerun({ task: "T1", check: "bun run test", output: "noise\n(fail) a > b [5ms]" });
  expect(news).toEqual([]);
  // The next Orbit, from a PR's check.
  open().passedOnRerun({
    task: "T2",
    check: "ci",
    output: "ci\tRun tests\t2027-01-01T10:00:00.1Z (fail) a > b [9ms]",
  });
  expect(news).toHaveLength(1);
  const [first, second] = record().things[0]!.latestFlakes;
  for (const part of [
    "`a > b` has flaked 2 times.",
    `- T1, \`bun run test\`, ${first!.at}:\n  (fail) a > b [5ms]`,
    `- T2, \`ci\`, ${second!.at}:\n  (fail) a > b [9ms]`,
    ".orbit/state/flakes.json",
    "can hide a real fault in the app",
    "Suggest a task to find the cause, not just to make the check pass",
    "an issue an agent reports outside its task",
  ])
    expect(news[0]).toContain(part);
  open().passedOnRerun({ task: "T3", check: "ci", output: "(fail) a > b" });
  open().passedOnRerun({ task: "T4", check: "ci", output: "(fail) a > b" });
  expect(news).toHaveLength(1);
  expect(record().things).toMatchObject([
    { timesFlaked: 4, latestFlakes: [{ task: "T2" }, { task: "T3" }, { task: "T4" }] },
  ]);
});

test("one flake counts once for each test it names, and they share one update with the evidence given once", () => {
  const { news, open, record } = flakes();
  for (const task of ["T1", "T2"])
    open().passedOnRerun({ task, check: "test", output: "(fail) a\n(fail) b\n(fail) a" });
  expect(record().things.map((t) => [t.name, t.timesFlaked])).toEqual([
    ["a", 2],
    ["b", 2],
  ]);
  expect(news).toHaveLength(1);
  expect(news[0]!.match(/- T1,/g)).toHaveLength(1);
});

test("a flake that names a test doesn't count towards its command, and one that names none does", () => {
  const { news, open, record } = flakes();
  open().passedOnRerun({ task: "T1", check: "test", output: "(fail) a" });
  open().passedOnRerun({ task: "T2", check: "test", output: "crashed" });
  expect(record().things.map(({ kind, name }) => [kind, name])).toEqual([
    ["test", "a"],
    ["check", "test"],
  ]);
  expect(news).toEqual([]);
});

test("the record keeps 100 things, the end of each output, and drops the one that flaked longest ago", () => {
  const { open, record } = flakes();
  const all = open();
  for (let n = 0; n < 100; n++) all.passedOnRerun({ task: "T1", check: `c${n}`, output: "x".repeat(5000) + "end" });
  // c0 flakes again, so c1 is now the oldest.
  all.passedOnRerun({ task: "T1", check: "c0" });
  all.passedOnRerun({ task: "T1", check: "c100" });
  const { things } = record();
  expect(things).toHaveLength(100);
  expect(things.some((t) => t.name === "c1")).toBe(false);
  expect(things.some((t) => t.name === "c0")).toBe(true);
  const kept = things.find((t) => t.name === "c2")!.latestFlakes[0]!.output!;
  expect(kept).toHaveLength(4000);
  expect(kept.endsWith("end")).toBe(true);
});
