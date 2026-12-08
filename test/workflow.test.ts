import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "../src/config/workflow.ts";

const temp = () => mkdtemp(join(tmpdir(), "ratchet-"));

test("roadmap defaults to docs/ROADMAP.md, and your own config overrides the team's", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).roadmap).toBe("docs/ROADMAP.md");
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ roadmap: "plans/road.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("plans/road.md");
  await Bun.write(join(home, ".config/ratchet/config.json"), JSON.stringify({ roadmap: "mine.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("mine.md");
});
