import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkConfig, loadWorkflow } from "../src/config/load.ts";
import { proofOf, proofProblems } from "../src/config/workflow.ts";
import * as git from "../src/tasks/git.ts";
import { classifyRun, judgeFile, parseProof, proofLine, prove, type ProofResult } from "../src/tasks/results/proof.ts";
import { tempDir } from "./temp.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const temp = async () => {
  const d = tempDir("orbit-proof-");
  dirs.push(d);
  return d;
};

const config = { command: "bun test {file}", testFiles: ["test/**/*.test.ts"], exemptCommitTypes: [] as string[] };

/** A scratch repo: the base commit holds `base`, the head commit adds `head` on top. The checkout stays at head. */
async function scratch(base: Record<string, string>, head: Record<string, string>) {
  const repo = await temp();
  const put = async (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, f)), { recursive: true });
      await Bun.write(join(repo, f), text);
    }
  };
  await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(repo);
  await put({ "README.md": "hi", ...base });
  await $`git add -A && git commit -qm base`.cwd(repo);
  const baseSha = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
  await put(head);
  await $`git add -A && git commit -qm head`.cwd(repo);
  return { repo, baseSha };
}

const headOf = async (repo: string) => (await $`git rev-parse HEAD`.cwd(repo).text()).trim();

async function proveIn(
  s: { repo: string; baseSha: string },
  o: { type?: string; exempt?: string[]; minutes?: number } = {},
) {
  const dir = await temp();
  return prove({
    config: { ...config, exemptCommitTypes: o.exempt ?? [] },
    commits: git.conventional,
    task: { id: "T1", title: "Add sub", type: o.type ?? "feat" },
    worktree: s.repo,
    head: await headOf(s.repo),
    base: s.baseSha,
    onBase: (f) => git.withCheckout(s.repo, join(dir, "base"), s.baseSha, () => f(join(dir, "base"))),
    run: (cwd, cmd) => git.runCheck(cwd, cmd, undefined, o.minutes),
  });
}

const lib = "export const add = (a: number, b: number) => a + b;\n";
const libSub = lib + "export const sub = (a: number, b: number) => a - b;\n";
const subTest = `import { test, expect } from "bun:test";\nimport { sub } from "../src/lib.ts";\ntest("sub", () => expect(sub(3, 1)).toBe(2));\n`;

test("a test that fails for real on the base and passes on the branch passes the proof, 3 runs each side", async () => {
  const s = await scratch({ "src/lib.ts": lib }, { "src/lib.ts": libSub, "test/sub.test.ts": subTest });
  const r = await proveIn(s);
  expect(r.status).toBe("pass");
  expect(r.head).toBe((await $`git rev-parse HEAD`.cwd(s.repo).text()).trim());
  expect(r.files).toHaveLength(1);
  expect(r.files[0]!.base.map((x) => x.kind)).toEqual(["red", "red", "red"]);
  expect(r.files[0]!.branch.map((x) => x.kind)).toEqual(["green", "green", "green"]);
  expect(proofLine(r)).toBe("Red-green proof passed: 1 test proven (red on the base, green on the branch).");
});

test("a failed assertion on the base is a real red", async () => {
  const t = `import { test, expect } from "bun:test";\nimport { add } from "../src/lib.ts";\ntest("add", () => expect(add(1, 1)).toBe(2));\n`;
  const s = await scratch(
    { "src/lib.ts": "export const add = (a: number, b: number) => a;\n" },
    { "src/lib.ts": lib, "test/add.test.ts": t },
  );
  const r = await proveIn(s);
  expect(r.status).toBe("pass");
  expect(r.files[0]!.base[0]!.kind).toBe("red");
});

test("a new test that passes on the base fails the proof, naming the file", async () => {
  const t = `import { test, expect } from "bun:test";\nimport { add } from "../src/lib.ts";\ntest("add", () => expect(add(1, 1)).toBe(2));\n`;
  const s = await scratch({ "src/lib.ts": lib }, { "test/add.test.ts": t });
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toContain("test/add.test.ts");
  expect(r.reason).toContain("passes on the base commit");
  expect(r.files[0]!.base.map((x) => x.kind)).toEqual(["green", "green", "green"]);
});

const brokenCases: [string, string, string][] = [
  ["syntax", "import { test } from 'bun:test';\ntest('x', () => { expect(\n", "didn't run cleanly"],
  ["empty", "export {};\n", "no test was collected or run"],
  ["slow", "await Bun.sleep(60000);\n", "timed out"],
];
for (const [name, text, said] of brokenCases) {
  test(`a base failure that is a ${name} case is broken, not red`, async () => {
    const s = await scratch({ "src/lib.ts": lib }, { [`test/${name}.test.ts`]: text });
    const r = await proveIn(s, name === "slow" ? { minutes: 0.02 } : {});
    expect(r.status).toBe("fail");
    expect(r.reason).toContain(`test/${name}.test.ts`);
    expect(r.reason).toContain("broken on the base commit");
    expect(r.reason).toContain(said);
    expect(r.files[0]!.base.every((x) => x.kind === "broken")).toBe(true);
  });
}

test("a test red on the base in some runs and green in others is flaky and fails", async () => {
  const counter = join(await temp(), "count");
  const t = `import { test, expect } from "bun:test";\nimport { appendFileSync, readFileSync } from "node:fs";\ntest("odd", () => { appendFileSync(${JSON.stringify(counter)}, "x"); expect(readFileSync(${JSON.stringify(counter)}, "utf8").length % 2).toBe(0); });\n`;
  const s = await scratch({ "src/lib.ts": lib }, { "test/odd.test.ts": t });
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toContain("test/odd.test.ts: it's flaky on the base commit");
  expect(r.files[0]!.base.map((x) => x.kind)).toEqual(["red", "green", "red"]);
});

test("a test that fails in any branch run fails the proof as flaky", async () => {
  const counter = join(await temp(), "count");
  const t = `import { test, expect } from "bun:test";\nimport { sub } from "../src/lib.ts";\nimport { appendFileSync, readFileSync } from "node:fs";\ntest("second fails", () => { appendFileSync(${JSON.stringify(counter)}, "x"); expect(readFileSync(${JSON.stringify(counter)}, "utf8").length).not.toBe(2); expect(sub(3, 1)).toBe(2); });\n`;
  const s = await scratch({ "src/lib.ts": lib }, { "src/lib.ts": libSub, "test/flaky.test.ts": t });
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toContain("test/flaky.test.ts: it's flaky on the branch: it failed in 1 of 3 runs");
  expect(r.files[0]!.base.map((x) => x.kind)).toEqual(["red", "red", "red"]);
});

test("a test that fails on the branch every run fails the proof", async () => {
  const t = `import { test, expect } from "bun:test";\nimport { sub } from "../src/lib.ts";\ntest("sub", () => expect(sub(3, 1)).toBe(99));\n`;
  const s = await scratch({ "src/lib.ts": lib }, { "src/lib.ts": libSub, "test/wrong.test.ts": t });
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toContain("test/wrong.test.ts: it fails on the branch");
});

test("a changed test counts, and a test file the branch deleted doesn't", async () => {
  const old = `import { test, expect } from "bun:test";\ntest("old", () => expect(1).toBe(1));\n`;
  const s = await scratch(
    { "src/lib.ts": lib, "test/old.test.ts": old, "test/gone.test.ts": old },
    { "src/lib.ts": libSub, "test/old.test.ts": subTest },
  );
  await $`git rm -q test/gone.test.ts && git commit -qm rm`.cwd(s.repo);
  const r = await proveIn(s);
  expect(r.status).toBe("pass");
  expect(r.files.map((f) => f.file)).toEqual(["test/old.test.ts"]);
});

test("a task with no new or changed tests fails unless its commit type is exempt", async () => {
  const s = await scratch({ "src/lib.ts": lib }, { "src/lib.ts": libSub });
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toBe("No new or changed tests, and commit type `feat` isn't exempt from red-green proof.");
  expect(proofLine(r)).toBe(`Red-green proof failed: ${r.reason}`);
  // A type that isn't listed isn't exempt: docs has no built-in exemption.
  expect((await proveIn(s, { type: "docs" })).status).toBe("fail");
  const e = await proveIn(s, { type: "docs", exempt: ["docs"] });
  expect(e.status).toBe("exempt");
  expect(e.files).toEqual([]);
  expect(proofLine(e)).toBe("Red-green proof skipped: commit type `docs` is exempt.");
});

test("an exempt task's tests aren't run", async () => {
  const s = await scratch({ "src/lib.ts": lib }, { "test/x.test.ts": "throw new Error('never')" });
  let ran = 0;
  const r = await prove({
    config: { ...config, exemptCommitTypes: ["docs"] },
    commits: git.conventional,
    task: { id: "T1", title: "Add notes", type: "docs" },
    worktree: s.repo,
    head: await headOf(s.repo),
    base: s.baseSha,
    onBase: async () => {
      ran++;
      throw new Error("no checkout");
    },
    run: async () => {
      ran++;
      return { ok: true, output: "" };
    },
  });
  expect(r.status).toBe("exempt");
  expect(ran).toBe(0);
});

test("classifyRun reads bun test output, and fails closed on what it can't read", () => {
  expect(classifyRun({ ok: true, output: " 1 pass\n 0 fail\nRan 1 test across 1 file.\n" }).kind).toBe("green");
  expect(classifyRun({ ok: true, output: " 0 pass\n 0 fail\nRan 0 tests across 1 file.\n" }).kind).toBe("broken");
  expect(
    classifyRun({ ok: false, output: "error: expect(received).toBe(expected)\n(fail) x [0.1ms]\n 1 fail\n" }).kind,
  ).toBe("red");
  expect(
    classifyRun({ ok: false, output: "SyntaxError: Export named 'sub' not found in module '/x/lib.ts'.\n" }).kind,
  ).toBe("red");
  expect(
    classifyRun({ ok: false, output: "error: Cannot find module '../src/nope.ts' from '/x/a.test.ts'\n" }).kind,
  ).toBe("red");
  expect(classifyRun({ ok: false, output: "error: Unexpected end of file\n" }).kind).toBe("broken");
  expect(classifyRun({ ok: false, output: "something else entirely" }).kind).toBe("broken");
  expect(classifyRun({ ok: false, output: "(fail) x\nTimed out after 15 minutes, so Orbit stopped it.\n" }).kind).toBe(
    "broken",
  );
  expect(
    judgeFile(
      [{ kind: "red" }, { kind: "red" }, { kind: "red" }],
      [{ kind: "green" }, { kind: "green" }, { kind: "green" }],
    ),
  ).toBeUndefined();
});

test("a saved proof reads back, and anything else doesn't", () => {
  const r: ProofResult = { status: "pass", head: "abc", base: "def", type: "feat", files: [], at: "now" };
  expect(parseProof(JSON.stringify(r))).toEqual(r);
  expect(parseProof("not json")).toBeUndefined();
  expect(parseProof(JSON.stringify({ status: "maybe", head: "a" }))).toBeUndefined();
  expect(parseProof(undefined)).toBeUndefined();
});

// proof: in workflow.yaml

async function repoWith(workflow?: string) {
  const dir = await temp();
  if (workflow !== undefined) await Bun.write(join(dir, ".orbit/workflow.yaml"), workflow);
  return dir;
}

test("proof: reads command, testFiles and exemptCommitTypes", async () => {
  const dir = await repoWith(
    `proof:\n  command: bun test {file}\n  testFiles: ["test/**/*.test.ts"]\n  exemptCommitTypes: [docs]\n`,
  );
  expect((await loadWorkflow(dir, dir)).proof).toEqual({
    command: "bun test {file}",
    testFiles: ["test/**/*.test.ts"],
    exemptCommitTypes: ["docs"],
  });
  expect((await checkConfig(dir, dir)).lifecycle).toEqual([]);
  // exemptCommitTypes defaults to none: there's no built-in docs exemption.
  const bare = await repoWith(`proof:\n  command: bun test {file}\n  testFiles: ["test/**"]\n`);
  expect((await loadWorkflow(bare, bare)).proof?.exemptCommitTypes).toEqual([]);
});

test("leaving proof: out turns the proof off and changes nothing else", async () => {
  const none = await repoWith();
  expect((await loadWorkflow(none, none)).proof).toBeUndefined();
  const dir = await repoWith("done:\n  checks: [echo hi]\n");
  expect((await loadWorkflow(dir, dir)).proof).toBeUndefined();
  expect((await checkConfig(dir, dir)).lifecycle).toEqual([]);
});

test("a malformed proof: block is a config error, never a silent off", async () => {
  const bad: [string, string][] = [
    ["proof: yes\n", "proof is"],
    ["proof:\n  testFiles: [a]\n", "proof.command must be the command"],
    ["proof:\n  command: bun test\n  testFiles: [a]\n", "must hold {file}"],
    ["proof:\n  command: bun test {file}\n", "proof.testFiles must be a list"],
    ["proof:\n  command: bun test {file}\n  testFiles: []\n", "proof.testFiles must be a list"],
    [
      "proof:\n  command: bun test {file}\n  testFiles: [a]\n  exemptCommitTypes: docs\n",
      "proof.exemptCommitTypes must be a list",
    ],
    ["proof:\n  command: bun test {file}\n  testFiles: [a]\n  extra: 1\n", "unknown key extra"],
  ];
  for (const [yaml, said] of bad) {
    const dir = await repoWith(yaml);
    const { lifecycle } = await checkConfig(dir, dir);
    expect(lifecycle.map((p) => p.message).join("\n")).toContain(said);
    expect(lifecycle[0]!.file).toBe(".orbit/workflow.yaml");
    expect((await loadWorkflow(dir, dir)).proof).toBeUndefined();
  }
  expect(proofProblems({ command: "t {file}", testFiles: ["a"] })).toEqual([]);
  expect(proofOf({ command: "t {file}", testFiles: [] })).toBeUndefined();
});

test("with two test files, the reason names the bad one and not the proven one", async () => {
  const passing = `import { test, expect } from "bun:test";\nimport { add } from "../src/lib.ts";\ntest("add", () => expect(add(1, 1)).toBe(2));\n`;
  const s = await scratch(
    { "src/lib.ts": lib },
    { "src/lib.ts": libSub, "test/sub.test.ts": subTest, "test/add.test.ts": passing },
  );
  const r = await proveIn(s);
  expect(r.status).toBe("fail");
  expect(r.reason).toContain("test/add.test.ts");
  expect(r.reason).not.toContain("test/sub.test.ts");
});

test("base results red, broken, red are broken, not flaky", () => {
  const run = (kind: "red" | "broken" | "green") =>
    ({ kind, detail: kind === "broken" ? "didn't run cleanly" : "" }) as any;
  const reason = judgeFile([run("red"), run("broken"), run("red")], [run("green"), run("green"), run("green")]);
  expect(reason).toContain("broken on the base commit");
  expect(reason).not.toContain("flaky");
});
