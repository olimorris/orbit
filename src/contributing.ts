import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where a repo can keep its CONTRIBUTING.md, in the order Orbit looks. */
const FOLDERS = [".github", "", "docs"];

/** The path of the repo's CONTRIBUTING.md, relative to cwd: the first one found. Its name matches in any letter case. */
export function findContributing(cwd: string): string | undefined {
  for (const folder of FOLDERS) {
    let names: string[];
    try { names = readdirSync(join(cwd, folder)); }
    catch { continue; } // No such folder.
    const name = names.sort().find((n) => n.toLowerCase() === "contributing.md" && statSync(join(cwd, folder, n), { throwIfNoEntry: false })?.isFile());
    if (name) return folder ? `${folder}/${name}` : name;
  }
}

/** What each role does with the repo's CONTRIBUTING.md. */
const RULES = {
  orchestrator: "Read it before you plan. Don't sum it up in briefs: each agent reads it itself.",
  spec: "Read it before you write the spec. If its rules need another file changed, such as a changelog, put that file in the owned paths.",
  worker: "Read it before you build, and follow it. Whatever it says, don't commit, push or open a PR, and edit only your owned paths.",
  reviewer: "Read it before you review, and check the change against it. Don't ask for changes over steps Orbit does itself, such as commits and opening the PR.",
};

/** The paragraph a role's instructions get in a repo with a CONTRIBUTING.md. It names the path and carries none of the file's text. */
export function contributingRule(role: keyof typeof RULES, cwd: string): string | undefined {
  const path = findContributing(cwd);
  return path && `This repo's rules for contributors are in \`${path}\`. ${RULES[role]} Where it clashes with Orbit's own rules, Orbit's rules win.`;
}
