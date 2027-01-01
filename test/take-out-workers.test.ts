// Adding a repo to reposWithoutWorkerSandbox after a yes: nothing else in the personal config changes.
import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { takeOutWorkers } from "../src/config/change.ts";
import { listedNow } from "../src/config/sandbox-settings.ts";
import { tempDir } from "./temp.ts";

const setUp = (text?: string) => {
  const home = tempDir("orbit-home-"),
    repo = realpathSync(tempDir("orbit-repo-"));
  const file = join(home, ".config/orbit/config.json");
  mkdirSync(join(file, ".."), { recursive: true });
  if (text !== undefined) writeFileSync(file, text);
  return {
    home,
    repo,
    file,
    read: () => readFileSync(file, "utf8"),
    listed: () => listedNow(repo, "reposWithoutWorkerSandbox", home),
  };
};

test.each([
  ["no file", undefined, '{\n  "reposWithoutWorkerSandbox": ["REPO"]\n}\n'],
  ["an empty object", "{}\n", '{\n  "reposWithoutWorkerSandbox": ["REPO"]\n}\n'],
  [
    "other settings",
    '{\n    "autonomy":  "balanced",\n    "tui": { "keys": {"a": "}"} }\n}\n',
    '{\n    "autonomy":  "balanced",\n    "tui": { "keys": {"a": "}"} },\n    "reposWithoutWorkerSandbox": ["REPO"]\n}\n',
  ],
  ["one line", '{"autonomy":"balanced"}', '{"autonomy":"balanced", "reposWithoutWorkerSandbox": ["REPO"]}'],
  [
    "an empty list",
    '{ "reposWithoutWorkerSandbox": [], "keepAwake": true }',
    '{ "reposWithoutWorkerSandbox": ["REPO"], "keepAwake": true }',
  ],
  [
    "a list on one line",
    '{\n\t"reposWithoutWorkerSandbox" : ["/a", "~/b"],\n\t"keepAwake": true\n}',
    '{\n\t"reposWithoutWorkerSandbox" : ["/a", "~/b", "REPO"],\n\t"keepAwake": true\n}',
  ],
  [
    "a list over several lines",
    '{\r\n  "x": "\\"[",\r\n  "reposWithoutWorkerSandbox": [\r\n    "/a]"\r\n  ]\r\n}\r\n',
    '{\r\n  "x": "\\"[",\r\n  "reposWithoutWorkerSandbox": [\r\n    "/a]",\r\n    "REPO"\r\n  ]\r\n}\r\n',
  ],
  [
    "the name inside another setting",
    '{ "a": { "reposWithoutWorkerSandbox": ["/a"] } }',
    '{ "a": { "reposWithoutWorkerSandbox": ["/a"] }, "reposWithoutWorkerSandbox": ["REPO"] }',
  ],
])("with %s, only the repo is added", (_, before, after) => {
  const s = setUp(before);
  takeOutWorkers(s.repo, s.home);
  expect(s.read()).toBe(after.replace("REPO", s.repo));
  expect(s.listed()).toBe(true);
  // A second yes adds nothing.
  takeOutWorkers(s.repo, s.home);
  expect(s.read()).toBe(after.replace("REPO", s.repo));
});

test("an entry that isn't a full path doesn't count as the repo, so the repo is still added", () => {
  const cwd = process.cwd(),
    s = setUp('{ "reposWithoutWorkerSandbox": ["."] }');
  try {
    process.chdir(s.repo);
    takeOutWorkers(s.repo, s.home);
  } finally {
    process.chdir(cwd);
  }
  expect(s.read()).toBe(`{ "reposWithoutWorkerSandbox": [".", "${s.repo}"] }`);
  expect(s.listed()).toBe(true);
});

test("a symlinked config stays a link, and its file keeps its permissions", () => {
  const s = setUp(),
    real = join(s.home, "dotfiles.json");
  writeFileSync(real, '{ "keepAwake": true }\n');
  chmodSync(real, 0o600);
  symlinkSync(real, s.file);
  takeOutWorkers(s.repo, s.home);
  expect(lstatSync(s.file).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toBe(`{ "keepAwake": true, "reposWithoutWorkerSandbox": ["${s.repo}"] }\n`);
  expect(statSync(real).mode & 0o777).toBe(0o600);
});

test("a file it can't add to is left alone, and it says why", () => {
  for (const [text, why] of [
    ["{ nope", /JSON/i],
    ["[]", "isn't a JSON object"],
    ['{ "reposWithoutWorkerSandbox": "~/a" }', "isn't a list"],
  ] as const) {
    const s = setUp(text);
    expect(() => takeOutWorkers(s.repo, s.home)).toThrow(why);
    expect(s.read()).toBe(text);
  }
  const s = setUp();
  symlinkSync(join(s.home, "gone.json"), s.file);
  expect(() => takeOutWorkers(s.repo, s.home)).toThrow("ENOENT");
  expect(lstatSync(s.file).isSymbolicLink()).toBe(true);
});
