import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where a repo can keep its CONTRIBUTING.md, in the order Orbit looks. */
const FOLDERS = [".github", "", "docs"];

/** The path of a file in one of cwd's folders, relative to cwd: the first one found. Its name matches in any letter case. */
function findFile(cwd: string, folders: string[], file: string): string | undefined {
  for (const folder of folders) {
    let names: string[];
    try {
      names = readdirSync(join(cwd, folder));
    } catch {
      continue;
    } // No such folder.
    const name = names
      .sort()
      .find((n) => n.toLowerCase() === file && statSync(join(cwd, folder, n), { throwIfNoEntry: false })?.isFile());
    if (name) return folder ? `${folder}/${name}` : name;
  }
}

/** The path of the repo's CONTRIBUTING.md, relative to cwd. */
export const findContributing = (cwd: string) => findFile(cwd, FOLDERS, "contributing.md");

const NOT_ORBITS_STEPS = "Don't ask for changes over steps Orbit does itself, such as commits and opening the PR.";
const ORBIT_WINS = "Where it clashes with Orbit's own rules, Orbit's rules win.";

/** What each role does with the repo's CONTRIBUTING.md. */
const RULES = {
  orchestrator: "Read it before you plan. Don't sum it up in briefs: each agent reads it itself.",
  spec: "Read it before you write the spec. If its rules need another file changed, such as a changelog, put that file in the owned paths.",
  worker:
    "Read it before you build, and follow it. Whatever it says, don't commit, push or open a PR, and edit only your owned paths.",
  reviewer: `Read it before you review, and check the change against it. ${NOT_ORBITS_STEPS}`,
};

/** The paragraph a role's instructions get in a repo with a CONTRIBUTING.md. It names the path and carries none of the file's text. */
export function contributingRule(role: keyof typeof RULES, cwd: string): string | undefined {
  const path = findContributing(cwd);
  return path && `This repo's rules for contributors are in \`${path}\`. ${RULES[role]} ${ORBIT_WINS}`;
}

/** The paragraph a reviewer's instructions get in a repo with an AGENTS.md at its root. Not every agent loads the file by itself, so Orbit names its path to all of them. */
export function agentsRule(cwd: string): string | undefined {
  const path = findFile(cwd, [""], "agents.md");
  return (
    path &&
    `This repo's rules for coding agents are in \`${path}\`. Read it before you review, and check the change against it. ${NOT_ORBITS_STEPS} ${ORBIT_WINS}`
  );
}
