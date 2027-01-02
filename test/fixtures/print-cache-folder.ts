// Puts an orchestrator's session in a sandbox folder, for sandbox.test.ts. It's a process of its own because Bun reads the
// home folder once. It prints the session's cache folder and temp folder, and each entry with where it leads. Then the
// session ends.
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { sandboxed } from "../../src/sandbox/sandbox.ts";
import { checkedEnv } from "./checked-env.ts";
import { machine } from "../../src/sandbox/machine.ts";

// Nothing watches macOS's log.
Object.assign(machine, { platform: "darwin", log: "/usr/bin/true" });

const box = sandboxed(["x"], checkedEnv(), {
  needs: { sites: [] },
  cwd: process.cwd(),
  lock: {},
  orchestrator: {},
});
const cache = box.env.XDG_CACHE_HOME!;
const links = Object.fromEntries(readdirSync(cache).map((name) => [name, readlinkSync(join(cache, name))]));
box.remove();
console.log(JSON.stringify({ cache, tmp: box.tmp, links, tmpLeft: existsSync(box.tmp) }));
