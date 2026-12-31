import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Claude Code's name for the folder a session's transcript is in. */
export const savedAs = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/** The text with nothing that names this user, where their files are, or a login. */
export const withoutPrivateText = (
  text: string,
  { temp, home, username }: { temp: string; home: string; username: string },
) =>
  text
    .replaceAll(temp, "<temp>")
    .replaceAll(savedAs(temp), "<temp>")
    .replaceAll(home, "~")
    .replaceAll(savedAs(home), "~")
    .replaceAll(username, "<user>")
    .replace(/sk-ant-[\w-]+|gh[a-z]_\w+|github_pat_\w+/g, "<token>");

/** The most file names that are listed. */
const MOST_NAMES = 40;

const CHECK = "a check of the sandbox";
const SESSION = "a session's or build's";

/** Whose an `orbit-sandbox-*` folder was, by what's in it. Part of it can be gone, so each sign is enough alone. */
function kindOf(box: string, names: string[]) {
  if (names.includes("repo") || names.includes("tmp/allowed")) return CHECK;
  if (names.includes("folders.json") || names.includes("mounts.json")) return SESSION;
  const policy = join(box, "policy.json");
  if (!existsSync(policy)) return "unknown";
  // A check works in a made-up repo in its own folder, and its policy names that.
  return readFileSync(policy, "utf8").includes(join(box, "repo")) ? CHECK : SESSION;
}

/** What an `orbit-sandbox-*` folder that was left behind is, and the names of the files in it. Nothing in the files is given. */
export function describeBox(box: string): string {
  const names = (readdirSync(box, { recursive: true }) as string[]).sort();
  const listed = names.slice(0, MOST_NAMES).join(", ") || "nothing";
  const more = names.length > MOST_NAMES ? `, and ${names.length - MOST_NAMES} more` : "";
  return `${kindOf(box, names)}. In it: ${listed}${more}`;
}
