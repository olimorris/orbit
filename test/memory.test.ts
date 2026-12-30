import { expect, onTestFinished, test } from "bun:test";
import { lstatSync, readFileSync, readdirSync, symlinkSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { changeMemory, memoryPath, memoryUpdate, projectMemoryPath, readMemory } from "../src/memory.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const tmp = () => tempDir("orbit-memory-");
const file = (home: string) => readFileSync(memoryPath(home), "utf8");
/** A change to the global level, in a home of its own. */
const global = (c: { add?: string; remove?: string }, home: string) =>
  changeMemory({ ...c, level: "global" }, join(home, "repo"), home);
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
  expect(global({ remove: "Use tabs", add: "Use spaces" }, home).line).toBe(
    `Changed what's remembered for every repo: "Use tabs" is now "Use spaces"`,
  );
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
  expect(() => global({ remove: "Use spaces", add: "Sign off" }, saved)).toThrow(
    "The saved preferences:\n- Use tabs\n- Be brief",
  );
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

const UNREADABLE = "This file couldn't be read. Anything you were given from it before still holds.";

test("a memory that can't be read says so and logs it, and a change doesn't write over it", async () => {
  const home = await tmp();
  const repo = await tmp();
  mkdirSync(memoryPath(home), { recursive: true });
  const log = join(await tmp(), "log.jsonl");
  initLog(repo, {}, log);
  onTestFinished(stopLog);
  expect(readMemory(repo, home)).toBe(`For every repo (~/.config/orbit/memory.md):\n\n${UNREADABLE}`);
  const logged = () => existsSync(log) && readFileSync(log, "utf8").includes("read_memory");
  flushLog();
  await pollUntil(logged);
  expect(logged()).toBe(true);
  expect(() => global({ add: "Use tabs" }, home)).toThrow();
  expect(() => global({ remove: "Use tabs" }, home)).toThrow();
  expect(readdirSync(memoryPath(home))).toEqual([]);
  expect(readdirSync(dirname(memoryPath(home)))).toEqual(["memory.md"]);
});

test("one level that can't be read leaves the other's text, and an empty one is still left out", async () => {
  const home = await seeded("- Be brief\n");
  const repo = await tmp();
  mkdirSync(projectMemoryPath(repo), { recursive: true });
  const both = readMemory(repo, home);
  expect(both).toBe(
    `For this project (.orbit/memory.md):\n\n${UNREADABLE}\n\nFor every repo (~/.config/orbit/memory.md):\n\n- Be brief`,
  );
  // A live session isn't told that the new text replaces what the unreadable file gave it.
  expect(memoryUpdate(both)).toContain(
    "It replaces any memory you were given before, except from a file that couldn't be read.",
  );
  expect(readMemory(repo, await seeded("\n"))).toBe(`For this project (.orbit/memory.md):\n\n${UNREADABLE}`);
  expect(readMemory(await tmp(), await seeded("\n"))).toBe("");
});

test("with no level a change is the project's, and each level acts on its own file alone", async () => {
  const home = await seeded("- Use tabs\n");
  const repo = await tmp();
  const project = () => readFileSync(projectMemoryPath(repo), "utf8");
  expect(changeMemory({ add: "Use tabs" }, repo, home).line).toBe("Remembered for this project: Use tabs");
  expect(changeMemory({ remove: "Use tabs", add: "Use spaces" }, repo, home).line).toBe(
    `Changed what's remembered for this project: "Use tabs" is now "Use spaces"`,
  );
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
  expect(readMemory(repo, home)).toBe(
    "For this project (.orbit/memory.md):\n\n- Use tabs\n\nFor every repo (~/.config/orbit/memory.md):\n\n- Be brief",
  );
  expect(readMemory(repo, await tmp())).toBe("For this project (.orbit/memory.md):\n\n- Use tabs");
});

const TICKET = "Always put the ticket number first in PR titles";
const WRAPPED = "- Use tabs\n- Always put the ticket number\n  first\n\tin PR titles\n- Be brief\n";

test("a preference wrapped by hand is one preference, matched by its full text", async () => {
  const home = await seeded(WRAPPED);
  expect(global({ add: TICKET }, home).line).toBeUndefined();
  expect(() => global({ remove: "Always put the ticket number" }, home)).toThrow(
    `The saved preferences:\n- Use tabs\n- ${TICKET}\n- Be brief`,
  );
  expect(file(home)).toBe(WRAPPED);
  expect(global({ remove: TICKET, add: "No ticket numbers" }, home).line).toBe(
    `Changed what's remembered for every repo: "${TICKET}" is now "No ticket numbers"`,
  );
  expect(file(home)).toBe("- Use tabs\n- No ticket numbers\n- Be brief\n");
  const other = await seeded(WRAPPED);
  global({ remove: TICKET }, other);
  expect(file(other)).toBe("- Use tabs\n- Be brief\n");
  // Changed into one that's already saved, it only goes.
  const same = await seeded(WRAPPED);
  global({ remove: TICKET, add: "Be brief" }, same);
  expect(file(same)).toBe("- Use tabs\n- Be brief\n");
});

test("only the lines straight after a bullet that are indented and start no list item belong to it", async () => {
  for (const rest of [
    "  - nested\n    its own\n",
    "  * nested\n",
    "  + nested\n",
    "  1. nested\n",
    "  2) nested\n",
    "\n  indented later\n",
    "unindented\n  after it\n",
    "## Later\n",
  ]) {
    const home = await seeded(`- One\n  more\n${rest}`);
    global({ remove: "One more", add: "Two" }, home);
    expect(file(home)).toBe(`- Two\n${rest}`);
    global({ remove: "Two" }, home);
    expect(file(home)).toBe(rest);
  }
  // A dash or a number inside the text starts no list item.
  const home = await seeded("- Wait\n  -5 degrees\n  3.5 hours\n");
  global({ remove: "Wait -5 degrees 3.5 hours" }, home);
  expect(file(home)).toBe("");
});

test("a wrapped preference keeps the file's line endings and its missing final newline", async () => {
  const crlf = await seeded("- One\r\n  more\r\n\r\nnotes\r\n");
  global({ remove: "One more", add: "Two" }, crlf);
  expect(file(crlf)).toBe("- Two\r\n\r\nnotes\r\n");
  const open = await seeded("notes\r\n- One\r\n  more");
  global({ remove: "One more", add: "Two" }, open);
  expect(file(open)).toBe("notes\r\n- Two");
});
