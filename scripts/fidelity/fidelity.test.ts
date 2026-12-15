import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFor, pick, type Waiting } from "./answers.ts";
import { assertLocalRemotes, assertRunDir } from "./env.ts";
import { owns } from "./observe.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "fid-test-")));
const opts = { tmp, root: join(tmp, "orbit-root"), testDir: join(tmp, "orbit-test") };

test("a fresh folder under the temp folder is allowed", () => {
  expect(assertRunDir(join(tmp, "fresh"), opts)).toBe(join(tmp, "fresh"));
});

test("a folder outside the temp folder is refused", () => {
  expect(() => assertRunDir("/Users/nobody/elsewhere", opts)).toThrow(/temp folder/);
});

test("Orbit's own repo, ORBIT_TEST_DIR and folders inside them are refused", () => {
  expect(() => assertRunDir(opts.root, opts)).toThrow(/own repo/);
  expect(() => assertRunDir(join(opts.root, "sub"), opts)).toThrow(/own repo/);
  expect(() => assertRunDir(opts.testDir, opts)).toThrow(/ORBIT_TEST_DIR/);
  expect(() => assertRunDir(join(opts.testDir, "sub"), opts)).toThrow(/ORBIT_TEST_DIR/);
});

test("a folder that holds Orbit's repo is refused", () => {
  expect(() => assertRunDir(tmp, { ...opts, root: join(tmp, "a", "b") })).toThrow(/holds|temp folder/);
});

test("an existing folder is refused", () => {
  mkdirSync(join(tmp, "exists"));
  expect(() => assertRunDir(join(tmp, "exists"), opts)).toThrow(/already exists/);
});

test("remotes: a local path inside the run folder passes", () => {
  mkdirSync(join(tmp, "run"), { recursive: true });
  expect(() => assertLocalRemotes(join(tmp, "run"), [join(tmp, "run", "r.origin.git")])).not.toThrow();
});

test("remotes: a URL, a relative path, a path elsewhere and no remote are refused", () => {
  const run = join(tmp, "run");
  expect(() => assertLocalRemotes(run, ["git@github.com:olimorris/orbit.git"])).toThrow(/isn't a local path/);
  expect(() => assertLocalRemotes(run, ["https://github.com/olimorris/orbit"])).toThrow(/isn't a local path/);
  expect(() => assertLocalRemotes(run, ["../origin.git"])).toThrow(/isn't a local path/);
  expect(() => assertLocalRemotes(run, [join(tmp, "elsewhere.git")])).toThrow(/isn't a local path/);
  expect(() => assertLocalRemotes(run, [join(tmp, "run", "ok.git"), "git@github.com:x/y.git"])).toThrow();
  expect(() => assertLocalRemotes(run, [])).toThrow(/no remote/);
});

const msg = (title: string, choices: string[]): Waiting => ({ id: "m1", task: "T1", title, choices });

test("answerFor picks a rule's choice, else the first forward choice, else a reply", () => {
  const script = { rules: [pick("spec", /spec/i, "approve")] };
  expect(answerFor(script, msg("approve the spec", ["approve", "reject"]))).toEqual({ rule: "spec", answer: { type: "decide", choice: "approve" } });
  expect(answerFor(script, msg("PR held", ["open PR anyway", "stop"]))).toEqual({ rule: "forward", answer: { type: "decide", choice: "open PR anyway" } });
  const q = answerFor(script, msg("Which one?", []));
  expect(q.answer.type).toBe("reply");
});

test("answerFor never picks reject, drop or stop", () => {
  for (const c of ["reject", "drop", "stop", "leave it"]) expect(answerFor({ rules: [] }, msg("x", [c])).answer.type).toBe("reply");
});

test("pick skips a message that doesn't offer the choice", () => {
  expect(pick("r", /./, "approve").when(msg("x", ["stop"]))).toBe(false);
});

test("owns matches exact files, folders and globs, and nothing else", () => {
  expect(owns("src/text.ts", ["src/text.ts"])).toBe(true);
  expect(owns("src/text.ts", ["src/"])).toBe(true);
  expect(owns("test/a/b.ts", ["test/**"])).toBe(true);
  expect(owns("package.json", ["src/text.ts", "test/**"])).toBe(false);
  expect(owns("src/text.tsx", ["src/text.ts"])).toBe(false);
});
