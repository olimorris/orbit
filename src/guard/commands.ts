import { tmpdir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { real, scratchRepo, taskTmpOf } from "./scratch.ts";

/**
 * Which commands an agent session may run in Bash. Only Ratchet's own code merges, pushes, pulls, commits and approves,
 * so no session may, and the orchestrator can only read the repo. This is a best-effort scan of the command line, with
 * the quotes understood: a commit message or a report that only mentions `git push` still runs. A script file or an
 * alias that pushes isn't seen.
 */
export type Role = "orchestrator" | "agent";

const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")", "`"]);

/** Splits a command line into simple commands, each a list of words. A `>` or `<` is a word of its own. */
export function calls(command: string, depth = 0): string[][] {
  const out: string[][] = [[]];
  let word = "", has = false, quote = "";
  const end = () => { if (has) out.at(-1)!.push(word); word = ""; has = false; };
  const next = () => { end(); if (out.at(-1)!.length) out.push([]); };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") { if (c === "'") quote = ""; else word += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = "";
      else if (c === "\\" && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; }
    else if (c === "\\" && i + 1 < command.length) { word += command[++i]; has = true; }
    else if (c === "#" && !has) { while (i < command.length && command[i] !== "\n") i++; i--; }
    else if (c === " " || c === "\t") end();
    else if (c === ">" || c === "<") { end(); out.at(-1)!.push(c); while (command[i + 1] === c) i++; }
    else if (SEPARATORS.has(c)) next();
    else { word += c; has = true; }
  }
  end();
  // A command substitution inside double quotes runs too, so scan what's inside every $( ) and pair of backticks.
  const unquoted = command.replace(/'[^']*'/g, "''");
  if (depth < 4) for (const m of unquoted.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) out.push(...calls(m[1] ?? m[2] ?? "", depth + 1));
  return out.filter((c) => c.length);
}

const RUNNERS = new Set(["sudo", "env", "command", "exec", "time", "nohup", "nice", "xargs", "builtin", "then", "do", "else", "!", "if", "while", "until"]);

/** The command's words with env assignments, runners such as sudo and xargs, and bash -c wrappers taken off. */
function unwrap(words: string[], depth = 0): string[][] {
  let w = words;
  for (;;) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0] ?? "")) { w = w.slice(1); continue; }
    if (RUNNERS.has(basename(w[0] ?? ""))) { w = w.slice(1); while (w[0]?.startsWith("-")) w = w.slice(1); continue; }
    break;
  }
  const shell = ["sh", "bash", "zsh", "dash", "fish"].includes(basename(w[0] ?? ""));
  const c = w.indexOf("-c");
  if (shell && c > 0 && w[c + 1] && depth < 4) return calls(w[c + 1]!, depth + 1).flatMap((x) => unwrap(x, depth + 1));
  return w.length ? [w] : [];
}

const READ_GIT = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "shortlog", "describe", "cat-file", "grep", "reflog", "merge-base", "name-rev", "for-each-ref", "rev-list", "show-ref", "version", "help"]);
// These only list when they get no names and no change flags.
const LISTS = new Set(["branch", "tag", "remote", "worktree"]);
const LIST_ARGS = /^(list|show|-a|-r|-v|-vv|-l|--list|--all|--show-current|--verbose|--porcelain|--get|--get-all|--short)$/;
const NEVER_GIT = new Set(["push", "pull", "commit", "merge", "rebase", "cherry-pick", "revert", "am"]);
const NEVER_PR = new Set(["merge", "review", "ready", "close", "reopen", "create", "edit", "update-branch", "revert", "checkout", "comment"]);
const READ_GH = new Set(["pr view", "pr list", "pr diff", "pr checks", "pr status", "issue view", "issue list", "issue status", "repo view", "run list", "run view", "auth status", "--version", "help"]);
const WRITERS = new Set(["rm", "rmdir", "mv", "cp", "mkdir", "touch", "tee", "truncate", "chmod", "chown", "ln", "install", "dd", "unlink", "rsync", "patch"]);

const WHY = "Only Ratchet's own code merges, pushes, pulls, commits and approves PRs. Don't run it another way. If the user wants it done by hand, they run it themselves.";

const writesApi = (args: string[]) => args.some((a, i) => /^(-X|--method)$/.test(a) && !/^get$/i.test(args[i + 1] ?? "") || /^(-f|-F|--field|--raw-field|--input)$/.test(a) || /^--(method|field|raw-field|input)=/.test(a) && !/^--method=get$/i.test(a))
  || args.some((a) => /\/(merge|reviews?)(\/|\?|$)/.test(a));

/**
 * A worker may run any git command in a scratch repo: one inside its own task temp folder (from TMPDIR) whose remotes
 * are all local paths in that folder. The repo is reached by cwd or by -C. Anything else is checked as usual.
 */
function inScratchRepo(args: string[], cwd: string): boolean {
  const tmp = taskTmpOf(process.env.TMPDIR, true);
  if (!tmp) return false;
  let dir = cwd;
  for (let i = 0; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "-C") { if (!args[i + 1]) return false; dir = resolve(dir, args[++i]!); }
    else if (a === "-c" || /^--(git-dir|work-tree|namespace|exec-path|config-env)/.test(a)) return false;
  }
  // A URL given as an argument bypasses the remotes the repo has.
  if (args.some((a) => /:\/\/|^[^/\s]*@[^/\s]*:|^[\w.-]+:[^/]/.test(a))) return false;
  return scratchRepo(dir, tmp);
}

function git(args: string[], role: Role, cwd: string): string | undefined {
  if (role === "agent" && inScratchRepo(args, cwd)) return undefined;
  let i = 0, redirected = false;
  const valued = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "-C" || a === "--git-dir" || a === "--work-tree" || /^--(git-dir|work-tree)=/.test(a)) redirected = true;
    if (valued.has(a)) i++;
  }
  const sub = args[i], rest = args.slice(i + 1);
  if (redirected) return "Run git inside your own worktree, not on another directory with -C, --git-dir or --work-tree.";
  if (!sub) return undefined;
  if (NEVER_GIT.has(sub)) return `git ${sub} is blocked. ${WHY}`;
  if (role !== "orchestrator") return sub === "switch" || sub === "worktree" ? `git ${sub} is blocked: stay on your task's branch in your own worktree.` : undefined;
  if (READ_GIT.has(sub)) return undefined;
  if (LISTS.has(sub) && rest.every((a) => LIST_ARGS.test(a))) return undefined;
  if ((sub === "stash" && rest[0] === "list") || (sub === "config" && /^(--get|--list|-l$)/.test(rest[0] ?? ""))) return undefined;
  return `git ${sub} is blocked for the orchestrator, which only reads the repo. Hand changes to a task.`;
}

function gh(args: string[], role: Role): string | undefined {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) { if (/^(-R|--repo)$/.test(args[i]!)) i++; else if (!args[i]!.startsWith("-")) words.push(args[i]!); else if (words.length < 2 && /^--(version|help)$/.test(args[i]!)) words.push(args[i]!); }
  const [sub, action] = words;
  if (sub === "pr" && NEVER_PR.has(action ?? "")) return `gh pr ${action} is blocked. ${WHY}`;
  if (sub === "api" && writesApi(args)) return `gh api calls that write are blocked. ${WHY}`;
  if (role !== "orchestrator") return undefined;
  if (sub === "api" || READ_GH.has(`${sub} ${action}`) || READ_GH.has(sub ?? "")) return undefined;
  return `gh ${[sub, action].filter(Boolean).join(" ")} is blocked for the orchestrator, which only reads. ${WHY}`;
}

const SAFE_PLACES = () => [tmpdir(), "/tmp", "/private/tmp", "/dev/null", "/dev/stderr", "/dev/stdout"];
const inside = (cwd: string, target: string) => {
  if (target.startsWith("~")) return false;
  const abs = resolve(cwd, target);
  const rel = relative(cwd, abs);
  return (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/")) || SAFE_PLACES().some((p) => abs === p || abs.startsWith(p + "/"));
};

/** Files a command writes: the arguments of rm, mv, tee and the like, and redirect targets. */
function writeTargets(words: string[]): string[] {
  const out: string[] = [];
  words.forEach((w, i) => { if (w === ">" && words[i + 1] && !words[i + 1]!.startsWith("&")) out.push(words[i + 1]!); });
  const plain = words.filter((w, i) => w !== ">" && w !== "<" && words[i - 1] !== ">" && words[i - 1] !== "<");
  const name = basename(plain[0] ?? "");
  const inPlace = (name === "sed" || name === "perl") && plain.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a));
  if (WRITERS.has(name) || inPlace) out.push(...plain.slice(1).filter((a) => !a.startsWith("-")));
  return out;
}

/**
 * Returns why a Bash command may not run, or undefined when it may. cwd is the session's worktree (or the repo, for the
 * orchestrator): an agent worker may not write anywhere outside it, and the orchestrator may not write at all.
 */
export function forbiddenCommand(command: string, role: Role = "agent", cwd = process.cwd()): string | undefined {
  const safe = (t: string) => SAFE_PLACES().some((p) => resolve(cwd, t) === p || resolve(cwd, t).startsWith(p + "/"));
  for (const raw of calls(command)) {
    for (const words of unwrap(raw)) {
      const name = basename(words[0]!);
      const why = name === "git" ? git(words.slice(1), role, cwd) : name === "gh" ? gh(words.slice(1), role) : undefined;
      if (why) return why;
      const bad = writeTargets(words).filter((t) => (role === "orchestrator" ? !safe(t) : !inside(cwd, t)));
      if (bad.length) return role === "orchestrator"
        ? `The orchestrator only reads the repo, so it can't write ${bad[0]}. Hand the change to a task.`
        : `${bad[0]} is outside your worktree, and a session edits only its own worktree.`;
    }
  }
  return undefined;
}
