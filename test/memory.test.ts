import { expect, test } from "bun:test";
import { lstatSync, readFileSync, symlinkSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changeMemory, memoryPath, projectMemoryPath, readMemory } from "../src/memory.ts";

const tmp = () => mkdtemp(join(tmpdir(), "orbit-memory-"));
const file = (home: string) => readFileSync(memoryPath(home), "utf8");
/** A change to the global level, in a home of its own. */
const global = (c: { add?: string; remove?: string }, home: string) => changeMemory({ ...c, level: "global" }, join(home, "repo"), home);
async function seeded(text: string) {
  const home = await tmp();
  mkdirSync(dirname(memoryPath(home)), { recursive: true });
  writeFileSync(memoryPath(home), text);
  return home;
}

test("add creates the file and folder, with one bullet per preference", async () => {
  const home = await tmp();
  expect(readMemory(join(home, "repo"), home)).toBe("");
  expect(global({ add: "Use tabs" }, home).line).toBe("Remembered for every repo: Use tabs");
  global({ add: "- Two\nlines" }, home);
  expect(file(home)).toBe("- Use tabs\n- Two lines\n");
});

const HAND = "# Mine\r\n\r\nSome notes.\r\n- Use tabs\r\n  - but not in yaml\r\n\r\n## Later\r\n- Be brief\r\n";

test("add, remove and change keep all other text as it was", async () => {
  const home = await seeded(HAND);
  global({ add: "Sign off" }, home);
  expect(file(home)).toBe(HAND + "- Sign off\r\n");
  expect(global({ remove: "Sign off" }, home).line).toBe("Forgot for every repo: Sign off");
  expect(file(home)).toBe(HAND);
  expect(global({ remove: "Use tabs", add: "Use spaces" }, home).line).toBe(`Changed what's remembered for every repo: "Use tabs" is now "Use spaces"`);
  expect(file(home)).toBe(HAND.replace("Use tabs", "Use spaces"));
});

test("a file without a final newline gets the new bullet on its own line", async () => {
  const home = await seeded("notes");
  global({ add: "Use tabs" }, home);
  expect(file(home)).toBe("notes\n- Use tabs\n");
  const other = await seeded("- One\n- Two");
  global({ remove: "One" }, other);
  expect(file(other)).toBe("- Two");
});

test("nothing is written for no argument, a remove that matches nothing or a preference already saved", async () => {
  const home = await tmp();
  expect(() => global({}, home)).toThrow("Nothing to do");
  expect(() => global({ remove: "Use tabs" }, home)).toThrow("Nothing is saved.");
  expect(existsSync(memoryPath(home))).toBe(false);
  const saved = await seeded("- Use tabs\n- Be brief\n");
  expect(() => global({ remove: "Use spaces", add: "Sign off" }, saved)).toThrow("The saved preferences:\n- Use tabs\n- Be brief");
  expect(global({ add: "Use tabs" }, saved).line).toBeUndefined();
  expect(file(saved)).toBe("- Use tabs\n- Be brief\n");
});

test("a symlinked file stays a symlink, also before its file exists", async () => {
  const home = await tmp();
  const real = join(await tmp(), "dotfiles/memory.md");
  mkdirSync(dirname(memoryPath(home)), { recursive: true });
  symlinkSync(real, memoryPath(home));
  global({ add: "Use tabs" }, home);
  global({ add: "Be brief" }, home);
  expect(lstatSync(memoryPath(home)).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toBe("- Use tabs\n- Be brief\n");
});

test("a memory that can't be read is empty, and a change doesn't write over it", async () => {
  const home = await tmp();
  mkdirSync(memoryPath(home), { recursive: true });
  expect(readMemory(join(home, "repo"), home)).toBe("");
  expect(() => global({ add: "Use tabs" }, home)).toThrow();
});

test("with no level a change is the project's, and each level acts on its own file alone", async () => {
  const home = await seeded("- Use tabs\n");
  const repo = await tmp();
  const project = () => readFileSync(projectMemoryPath(repo), "utf8");
  expect(changeMemory({ add: "Use tabs" }, repo, home).line).toBe("Remembered for this project: Use tabs");
  expect(changeMemory({ remove: "Use tabs", add: "Use spaces" }, repo, home).line).toBe(`Changed what's remembered for this project: "Use tabs" is now "Use spaces"`);
  expect(project()).toBe("- Use spaces\n");
  expect(file(home)).toBe("- Use tabs\n");
  expect(() => changeMemory({ remove: "Use tabs", level: "project" }, repo, home)).toThrow("- Use spaces");
  expect(() => global({ remove: "Use spaces" }, home)).toThrow("No preference saved for every repo");
  expect(changeMemory({ add: "Use spaces" }, repo, home).line).toBeUndefined();
  expect(changeMemory({ remove: "Use spaces" }, repo, home).line).toBe("Forgot for this project: Use spaces");
  expect(project()).toBe("");
  expect(() => changeMemory({ add: "x", level: "repo" }, repo, home)).toThrow('not "repo"');
  expect(project()).toBe("");
});

test("both levels are read under their labels, and one alone keeps its label", async () => {
  const home = await seeded("- Be brief\n");
  const repo = await tmp();
  expect(readMemory(repo, home)).toBe("For every repo (~/.config/orbit/memory.md):\n\n- Be brief");
  changeMemory({ add: "Use tabs" }, repo, home);
  expect(readMemory(repo, home)).toBe("For this project (.orbit/memory.md):\n\n- Use tabs\n\nFor every repo (~/.config/orbit/memory.md):\n\n- Be brief");
  expect(readMemory(repo, await tmp())).toBe("For this project (.orbit/memory.md):\n\n- Use tabs");
});
