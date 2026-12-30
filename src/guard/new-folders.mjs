// Lets a sandboxed worker make a new folder where its task owns files, such as `lib/new/` for `lib/**/*.ts`. srt's settings
// can't say "a folder but not a file", and macOS can, so this adds that one rule to the policy srt writes. Orbit loads it into
// srt with node's --import. The folders are in a file beside the policy, as regular expressions (owned-policy.ts).
//
// It fails closed: if srt's policy no longer has the line the rule goes after, nothing is added and new folders are refused.
import child from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

/** Where srt's rules for writing start. The rules after it still win, so what the policy shuts stays shut. */
const AFTER = "\n; File write\n";

/** The command srt runs, with the rule in its policy. srt puts the policy in single quotes. */
export function withFolders(command, folders) {
  const parts = command.split(AFTER);
  if (parts.length !== 2 || !folders.length) return command;
  const rule = `(allow file-write-create (require-all (vnode-type DIRECTORY) (require-any ${folders.map((f) => `(regex ${JSON.stringify(f)})`).join(" ")})))\n`;
  return parts[0] + AFTER + rule.replaceAll("'", `'"'"'`) + parts[1];
}

const settings = process.argv.indexOf("--settings");
if (settings > 0) {
  const folders = JSON.parse(readFileSync(join(dirname(process.argv[settings + 1]), "folders.json"), "utf8"));
  const { spawn } = child;
  child.spawn = (command, ...rest) =>
    spawn(typeof command === "string" ? withFolders(command, folders) : command, ...rest);
  syncBuiltinESMExports();
}
