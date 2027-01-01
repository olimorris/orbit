import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../temp.ts";

const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

/** What `gh auth status --json hosts` prints for one login to github.com. */
export const loginStatus = (login: Record<string, unknown>) =>
  JSON.stringify({ hosts: { "github.com": [{ active: true, host: "github.com", login: "me", ...login }] } });

/** A gh that records each run's arguments and prints the answer it was last given. While held, a run doesn't end. */
export function fakeGh(answer: string) {
  const dir = tempDir("orbit-gh-");
  const at = (name: string) => join(dir, name);
  writeFileSync(at("answer"), answer);
  writeFileSync(
    at("gh"),
    `#!/bin/sh
echo "$*" >> "${at("started")}"
while [ -e "${at("hold")}" ]; do sleep 0.02; done
cat "${at("answer")}"
echo done >> "${at("finished")}"
`,
  );
  chmodSync(at("gh"), 0o755);
  return {
    command: at("gh"),
    answer: (text: string) => writeFileSync(at("answer"), text),
    hold: () => writeFileSync(at("hold"), ""),
    release: () => rmSync(at("hold"), { force: true }),
    /** The arguments of each run so far. */
    started: () => lines(at("started")),
    finished: () => lines(at("finished")).length,
  };
}
