import { expect, test } from "bun:test";
import { lstatSync, readFileSync, symlinkSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changeMemory, memoryPath, readMemory } from "../src/memory.ts";

const tmp = () => mkdtemp(join(tmpdir(), "orbit-memory-"));
const file = (home: string) => readFileSync(memoryPath(home), "utf8");
async function seeded(text: string) {
  const home = await tmp();
  mkdirSync(dirname(memoryPath(home)), { recursive: true });
  writeFileSync(memoryPath(home), text);
  return home;
}

test("add creates the file and folder, with one bullet per preference", async () => {
  const home = await tmp();
  expect(readMemory(home)).toBe("");
  expect(changeMemory({ add: "Use tabs" }, home).line).toBe("Remembered: Use tabs");
  changeMemory({ add: "- Two\nlines" }, home);
  expect(file(home)).toBe("- Use tabs\n- Two lines\n");
});

const HAND = "# Mine\r\n\r\nSome notes.\r\n- Use tabs\r\n  - but not in yaml\r\n\r\n## Later\r\n- Be brief\r\n";

test("add, remove and change keep all other text as it was", async () => {
  const home = await seeded(HAND);
  changeMemory({ add: "Sign off" }, home);
  expect(file(home)).toBe(HAND + "- Sign off\r\n");
  expect(changeMemory({ remove: "Sign off" }, home).line).toBe("Forgot: Sign off");
  expect(file(home)).toBe(HAND);
  expect(changeMemory({ remove: "Use tabs", add: "Use spaces" }, home).line).toBe(`Changed what's remembered: "Use tabs" is now "Use spaces"`);
  expect(file(home)).toBe(HAND.replace("Use tabs", "Use spaces"));
});

test("a file without a final newline gets the new bullet on its own line", async () => {
  const home = await seeded("notes");
  changeMemory({ add: "Use tabs" }, home);
  expect(file(home)).toBe("notes\n- Use tabs\n");
  const other = await seeded("- One\n- Two");
  changeMemory({ remove: "One" }, other);
  expect(file(other)).toBe("- Two");
});

test("nothing is written for no argument, a remove that matches nothing or a preference already saved", async () => {
  const home = await tmp();
  expect(() => changeMemory({}, home)).toThrow("Nothing to do");
  expect(() => changeMemory({ remove: "Use tabs" }, home)).toThrow("Nothing is saved.");
  expect(existsSync(memoryPath(home))).toBe(false);
  const saved = await seeded("- Use tabs\n- Be brief\n");
  expect(() => changeMemory({ remove: "Use spaces", add: "Sign off" }, saved)).toThrow("The saved preferences:\n- Use tabs\n- Be brief");
  expect(changeMemory({ add: "Use tabs" }, saved).line).toBeUndefined();
  expect(file(saved)).toBe("- Use tabs\n- Be brief\n");
});

test("a symlinked file stays a symlink, also before its file exists", async () => {
  const home = await tmp();
  const real = join(await tmp(), "dotfiles/memory.md");
  mkdirSync(dirname(memoryPath(home)), { recursive: true });
  symlinkSync(real, memoryPath(home));
  changeMemory({ add: "Use tabs" }, home);
  changeMemory({ add: "Be brief" }, home);
  expect(lstatSync(memoryPath(home)).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toBe("- Use tabs\n- Be brief\n");
});

test("a memory that can't be read is empty, and a change doesn't write over it", async () => {
  const home = await tmp();
  mkdirSync(memoryPath(home), { recursive: true });
  expect(readMemory(home)).toBe("");
  expect(() => changeMemory({ add: "Use tabs" }, home)).toThrow();
});
