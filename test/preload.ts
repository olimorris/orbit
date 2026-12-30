import { afterAll, setDefaultTimeout } from "bun:test";
import { stopFullRun } from "./full-run-stop.ts";
import { quickGit } from "./repo.ts";
import { endTemp, startTemp } from "./temp.ts";
import "./no-npm.ts";

stopFullRun();
quickGit();

// Many tests drive real git repos and fake agents. A busy machine, like CI running files in parallel, can take them
// past Bun's 5-second default. A test cut off there leaves its engine and spies running into the next one. One engine run
// has passed 30 seconds in a full run, so this is far above that. It's only for a test that hangs: a test that does several
// runs or agent starts in a row should be split, not given longer.
setDefaultTimeout(120_000);

startTemp();
afterAll(endTemp);
