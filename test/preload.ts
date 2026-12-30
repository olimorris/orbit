import { afterAll, setDefaultTimeout, spyOn } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as git from "../src/tasks/git.ts";
import { stopFullRun } from "./full-run-stop.ts";
import { quickGit } from "./repo.ts";
import "./no-npm.ts";

stopFullRun();
quickGit();

// Many tests drive real git repos and fake agents. A busy machine, like CI running files in parallel, can take them
// past Bun's 5-second default. A test cut off there leaves its engine and spies running into the next one. One engine run
// has passed 30 seconds in a full run, so this is far above that. It's only for a test that hangs: a test that does several
// runs or agent starts in a row should be split, not given longer.
setDefaultTimeout(120_000);

// A test that leaves a task unfinished leaves its scratch folder in /tmp. Only the folders this process created are
// deleted, since a real Orbit or another test process may have its own there.
const made = new Set<string>();
const { makeTaskTmp, taskTmp } = git;
spyOn(git, "makeTaskTmp").mockImplementation((repo, id) => {
  const fresh = !existsSync(taskTmp(repo, id));
  const dir = makeTaskTmp(repo, id);
  if (fresh) made.add(dir);
  return dir;
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
